// myrmidon(OPE-10045, OPE-10063): reads the CI state of the head of an issue's
// open pull request, so a reviewer that waits for CI is not treated as a
// stalled review.
//
// CI of the head is finished only when its final `CI result` check exists and
// is completed (policy.ts). Everything else on the head is ignored.
//
// The token path is the one the task-pr-sync PR reads use
// (github-external-object-provider.ts): a company secret named in
// DEFAULT_GITHUB_TOKEN_SECRET_NAMES, otherwise a read-only installation token
// of the shared GitHub App identity, otherwise no token. The review-routing
// lane reads the company secrets only. On the release board no secret has one
// of those names, so the App path (or an anonymous read of the public
// repository) is what makes this read work at all. Any trouble — network,
// GitHub error, unreadable payload — answers "unknown" with a short reason
// (never a token); the recovery then waits for CI the same bounded way as for
// a running CI and logs the reason.
//
// myrmidon(OPE-12397): the reads are cached per process (see the read cache
// below) and nothing is sent to GitHub while the shared rate-limit state says
// the budget is gone. The stranded-issue sweep asks for the CI of every review
// stage with an open PR on each heartbeat tick, which made "review-recovery"
// the largest user of the App's 5000/h budget.
//
// myrmidon(OPE-15004): the resolver serves two kinds of readers and they do
// not share one freshness contract. Review admission (the write verdict gate
// and the review hand-off admission) must never be answered from memory: it
// passes `admission: true`, which skips the read cache on every GitHub read.
// OPE-15127: admission does not trust a stored verdict at all — not even a
// webhook one for a head a fresh pull read confirms. A rerun of that same
// head can sit queued while the stored verdict still says complete, so the
// head CI is re-read fresh on every admission call; and a fresh head that
// differs from the reviewed head the board stored is `head_moved` before any
// CI read, even when the new head is fully green. Non-admission consumers
// (the stranded-issue sweep, the Review CI wait monitor tick, idle pickup,
// the wake CI gate, the review-routing sweep) keep the cache: their ticks ask
// every few seconds and must not turn into a request storm, and they never
// decide the verdict — the write gate the reviewer hits afterwards re-reads
// GitHub fresh and fails closed.

import { createHash } from "node:crypto";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { connectionEventDeliveries, issueWorkProducts, type Db } from "@myrmidon/db";
import { DEFAULT_GITHUB_TOKEN_SECRET_NAMES } from "../../services/git-credentials.js";
import { getGitHubRateLimitMetrics, isGitHubRateLimited, recordGitHubRequest } from "../../services/github-rate-limit.js";
import { GitHubReviewBudgetError, withGitHubReviewBudget, type ReviewBudgetSnapshot } from "../../services/github-review-budget.js";
import { readFreshReviewCiSnapshot } from "../../services/github-pull-request-ci.js";
import { ghFetch, gitHubApiBase } from "../../services/github-fetch.js";
import { repositoryHasHostedCi } from "../../services/github-hosted-ci.js";
import { defaultTokenProvider as resolveGitHubReadToken } from "../../services/github-external-object-provider.js";
import {
  extractGitHubPullRequestReferences,
  type GitHubPullRequestReference,
} from "../../services/github-pull-request-merge.js";
import {
  REVIEW_CI_FINAL_CHECK_NAME,
  pullRequestHeadCiStateFromAllChecks,
  pullRequestHeadCiStateFromChecks,
  pullRequestHeadFinalCheckConclusion,
  selectOpenPullRequestWorkProduct,
  type ReviewPullRequestCiFacts,
} from "./policy.js";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type ReviewPullRequestCiResolver = (input: {
  companyId: string;
  issueId: string;
}) => Promise<ReviewPullRequestCiFacts>;

/** One GitHub read must not hold the recovery pass: the vendor ghFetch has no timeout of its own. */
const READ_TIMEOUT_MS = 15_000;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function headers(token: string | null): Record<string, string> {
  return {
    accept: "application/vnd.github+json",
    "user-agent": "myrmidon-review-stage-recovery",
    "x-github-api-version": "2022-11-28",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

type JsonRead =
  | { ok: true; json: unknown }
  | { ok: false; code: string; status: number | null; rateLimit?: RateLimitFacts | null };

/** The measured budget of one GitHub answer (x-ratelimit-* headers; no token, OPE-10246). */
type RateLimitFacts = {
  remaining: number | null;
  limit: number | null;
  resetEpochSeconds: number | null;
};

function rateLimitFactsOf(response: Response): RateLimitFacts | null {
  const read = (name: string): number | null => {
    const raw = response.headers.get(`x-ratelimit-${name}`);
    if (raw === null || raw.trim() === "") return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const facts: RateLimitFacts = {
    remaining: read("remaining"),
    limit: read("limit"),
    resetEpochSeconds: read("reset"),
  };
  return facts.remaining !== null || facts.limit !== null || facts.resetEpochSeconds !== null ? facts : null;
}

/** The budget as the shared rate-limit state knows it (the same fields a 403 answer reports). */
function currentRateLimitFacts(): RateLimitFacts {
  const { remaining, limit, resetEpochSeconds } = getGitHubRateLimitMetrics();
  return { remaining, limit, resetEpochSeconds };
}

async function readJson(fetchImpl: FetchLike, url: string, token: string | null): Promise<JsonRead> {
  // myrmidon(OPE-12397): the shared budget is gone, so no request is sent; the answer is the one a
  // 403 rate limit gives, with the time to come back, and the recovery waits for it.
  if (isGitHubRateLimited()) {
    return { ok: false, code: "skipped_rate_limited", status: null, rateLimit: currentRateLimitFacts() };
  }
  let response: Response;
  try {
    response = await fetchImpl(url, { headers: headers(token), signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    recordGitHubRequest("review-recovery", response);
  } catch (error) {
    return { ok: false, code: error instanceof GitHubReviewBudgetError ? error.reason : "network_error", status: null };
  }
  if (!response.ok) {
    const rateLimited = response.status === 429 ||
      (response.status === 403 && (response.headers.get("x-ratelimit-remaining") === "0" || response.statusText?.toLowerCase().includes("rate limit")));
    return {
      ok: false,
      code: `http_${response.status}${rateLimited ? "_rate_limited" : ""}`,
      status: response.status,
      rateLimit: rateLimitFactsOf(response),
    };
  }
  try {
    return { ok: true, json: await response.json() };
  } catch {
    return { ok: false, code: "unreadable_payload", status: response.status };
  }
}

/**
 * One GitHub read. A token GitHub refuses for this resource (an App token
 * without the checks permission, a revoked one) must not hide data that is
 * public, so a 401/403/404 is retried once without the token.
 */
async function readGitHub(
  fetchImpl: FetchLike,
  url: string,
  token: string | null,
  what: string,
): Promise<{ ok: true; json: unknown } | { ok: false; reason: string; rateLimit?: RateLimitFacts | null }> {
  const first = await readJson(fetchImpl, url, token);
  if (first.ok) return first;
  if (token && (first.status === 401 || first.status === 403 || first.status === 404)) {
    // An exhausted authenticated installation budget applies to the installation,
    // not just this endpoint. Anonymous fallback burns the shared IP quota too;
    // preserve the reset time so the monitor can retry after GitHub's reset.
    if (first.code.endsWith("_rate_limited")) {
      return { ok: false, reason: `${what}:${first.code}`, rateLimit: first.rateLimit };
    }
    const anonymous = await readJson(fetchImpl, url, null);
    if (anonymous.ok) return anonymous;
    return {
      ok: false,
      reason: `${what}:${first.code}+anonymous:${anonymous.code}`,
      rateLimit: anonymous.rateLimit ?? first.rateLimit,
    };
  }
  return { ok: false, reason: `${what}:${first.code}${token ? "" : " (anonymous)"}`, rateLimit: first.rateLimit };
}

// myrmidon(OPE-12397): read cache of the CI reads, one per process.
//
// The stranded-issue sweep asks for the CI of the open PR of every review stage on each
// heartbeat tick (30 s), and each ask was 2-4 GETs that nothing remembered: ~2400 requests an
// hour from "review-recovery" alone, against the App's budget of 5000. Three reads are kept:
//   pull    the head of an open PR (repository#number)       for MYRMIDON_REVIEW_CI_PULL_CACHE_TTL_SEC (60 s)
//   ci      the CI verdict of a head commit (repository@sha)  for the same TTL, but for
//           MYRMIDON_REVIEW_CI_COMPLETE_CACHE_TTL_SEC (600 s) once the CI of the head is complete
//   failed  the failed checks of a head commit               with the same two TTLs
// 0 for both turns the cache off (the stop while the rate limit is exhausted stays). An error is
// never stored, a result read with one token is never served to a caller with another (the key
// holds a hash of the token), reads of one key that run at the same time share one request, and
// at most REVIEW_CI_CACHE_MAX_ENTRIES entries are kept, the oldest leave first. Expired entries
// are never authoritative during rate limits: the PR head or CI rerun may have changed.
const PULL_CACHE_TTL_ENV = "MYRMIDON_REVIEW_CI_PULL_CACHE_TTL_SEC";
const COMPLETE_CACHE_TTL_ENV = "MYRMIDON_REVIEW_CI_COMPLETE_CACHE_TTL_SEC";
const DEFAULT_PULL_CACHE_TTL_SECONDS = 60;
const DEFAULT_COMPLETE_CACHE_TTL_SECONDS = 600;
export const REVIEW_CI_CACHE_MAX_ENTRIES = 5000;

/** A TTL from the environment in ms: 0 turns it off, anything but a non-negative integer is the default. */
function ttlMsFromEnv(name: string, fallbackSeconds: number): number {
  const raw = process.env[name]?.trim();
  return (raw && /^\d+$/.test(raw) ? Number(raw) : fallbackSeconds) * 1000;
}

/** How long a PR head is remembered, and a verdict that is not final yet. */
function pullTtlMs(): number {
  return ttlMsFromEnv(PULL_CACHE_TTL_ENV, DEFAULT_PULL_CACHE_TTL_SECONDS);
}

/** How long a verdict is remembered once the CI of the head is complete. */
function completeTtlMs(): number {
  return ttlMsFromEnv(COMPLETE_CACHE_TTL_ENV, DEFAULT_COMPLETE_CACHE_TTL_SECONDS);
}

type ReadFailure = { ok: false; reason: string; rateLimit?: RateLimitFacts | null };
type CachedRead<T> = { ok: true; value: T } | ReadFailure;
/** What a loader hands back: the value and how long to remember it (0 = not at all). */
type LoadedRead<T> = { ok: true; value: T; ttlMs: number } | ReadFailure;

const readCache = new Map<string, { value: unknown; expiresAt: number }>();
const readsInFlight = new Map<string, Promise<unknown>>();
/** Bumped by the test reset: a read that started before it must not be stored. */
let readCacheEpoch = 0;

export function resetReviewCiCacheForTests(): void {
  readCacheEpoch += 1;
  readCache.clear();
  readsInFlight.clear();
}

/** What the token may see, without the token itself: the hash never leaves the cache key. */
function tokenScope(token: string | null): string {
  return token ? createHash("sha256").update(token).digest("hex").slice(0, 16) : "anonymous";
}

function repositoryKey(reference: GitHubPullRequestReference): string {
  return `${reference.host}/${reference.owner}/${reference.repo}`.toLowerCase();
}

function rememberRead(key: string, value: unknown, ttlMs: number): void {
  readCache.delete(key);
  while (readCache.size >= REVIEW_CI_CACHE_MAX_ENTRIES) {
    const oldest = readCache.keys().next().value;
    if (oldest === undefined) break;
    readCache.delete(oldest);
  }
  readCache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function cachedRead<T>(key: string, load: () => Promise<LoadedRead<T>>, fresh = false): Promise<CachedRead<T>> {
  if (pullTtlMs() === 0 && completeTtlMs() === 0) return load();
  if (!fresh) {
    const entry = readCache.get(key);
    if (entry && entry.expiresAt > Date.now()) {
      return Promise.resolve<CachedRead<T>>({ ok: true, value: entry.value as T });
    }
    const running = readsInFlight.get(key);
    if (running) return running as Promise<CachedRead<T>>;
  }
  const epoch = readCacheEpoch;
  const read: Promise<CachedRead<T>> = load()
    .then((loaded) => {
      // Fresh reads still warm the cache for non-admission consumers.
      if (loaded.ok && loaded.ttlMs > 0 && epoch === readCacheEpoch) rememberRead(key, loaded.value, loaded.ttlMs);
      return loaded;
    })
    .finally(() => {
      if (readsInFlight.get(key) === read) readsInFlight.delete(key);
    });
  if (!fresh) readsInFlight.set(key, read);
  return read;
}

type PullHead = { open: boolean; headSha: string | null };

type HeadCiOutcome = {
  state: "pending" | "complete" | "unknown" | "not_configured";
  /** Only for "unknown": a short code of what was read, never a token. */
  reason?: string;
  /**
   * myrmidon(OPE-12176): the conclusion of the finished final `CI result` check
   * ("green"/"red" verdict of the head), when the state is "complete". Cached
   * with the state: it belongs to the same head read.
   */
  finalCheckConclusion?: string | null;
};

/** A verdict that is read without an error: remembered long once the CI of the head is complete. */
function settledHeadCi(outcome: HeadCiOutcome): LoadedRead<HeadCiOutcome> {
  return { ok: true, value: outcome, ttlMs: outcome.state === "complete" ? completeTtlMs() : pullTtlMs() };
}

/** The CI verdict of one head commit from GitHub; no cache here. */
async function readHeadCi(input: {
  fetchImpl: FetchLike;
  reference: GitHubPullRequestReference;
  token: string | null;
  headSha: string;
  apiBase: string;
  repository: string;
}): Promise<LoadedRead<HeadCiOutcome>> {
  const { fetchImpl, headSha, apiBase, repository } = input;
  // The hosted-CI probe does not go through readJson, so the stop is repeated before it.
  if (isGitHubRateLimited()) {
    return {
      ok: false,
      reason: `check_runs:skipped_rate_limited${input.token ? "" : " (anonymous)"}`,
      rateLimit: currentRateLimitFacts(),
    };
  }
  const hostedCi = await repositoryHasHostedCi({ ...input.reference, token: input.token, fetch: fetchImpl });
  if (hostedCi === false) return settledHeadCi({ state: "not_configured" });
  // Only the final check is asked for; `filter=all` keeps the check runs of earlier workflow
  // runs of the same head too, which the policy then discards when they were cancelled/skipped.
  // OPE-12175: the policy additionally requires the record's head_sha to match the current
  // head, so a completed `CI result` of a superseded head is never a verdict.
  const checkRunsUrl =
    `${apiBase}/repos/${repository}/commits/${encodeURIComponent(headSha)}/check-runs` +
    `?check_name=${encodeURIComponent(REVIEW_CI_FINAL_CHECK_NAME)}&filter=all&per_page=100`;
  const checkRuns = await readGitHub(fetchImpl, checkRunsUrl, input.token, "check_runs");
  if (!checkRuns.ok) return checkRuns;
  const checkPayload = asRecord(checkRuns.json);
  const runs = checkPayload?.check_runs;
  if (!Array.isArray(runs)) return { ok: false, reason: "check_runs:unreadable_payload" };
  if (typeof checkPayload?.total_count === "number" && checkPayload.total_count > runs.length) {
    return { ok: false, reason: "check_runs:more_than_one_page" };
  }
  const stateFromFinalCheck = pullRequestHeadCiStateFromChecks({ checkRuns: runs, headSha });
  if (stateFromFinalCheck === "complete") {
    return settledHeadCi({ state: "complete", finalCheckConclusion: pullRequestHeadFinalCheckConclusion({ checkRuns: runs, headSha }) });
  }
  // myrmidon(OPE-12048): a repository without the aggregate `CI result` check
  // (any third-party workflow, e.g. plain build/test lanes) never completes the
  // filtered read above, so its verdict gate waited forever. When the head has
  // no run of that name at all, read the latest run of every check and decide
  // from the whole head. A run named `CI result` that exists but is queued or
  // in progress keeps the aggregate-check semantics: pending.
  const hasFinalCheckRun = runs.some((entry) => {
    const record = asRecord(entry);
    return record?.name === REVIEW_CI_FINAL_CHECK_NAME && (!record.head_sha || record.head_sha === headSha);
  });
  if (hasFinalCheckRun) return settledHeadCi({ state: stateFromFinalCheck });
  const allRunsUrl =
    `${apiBase}/repos/${repository}/commits/${encodeURIComponent(headSha)}/check-runs` +
    `?filter=latest&per_page=100`;
  const allRuns = await readGitHub(fetchImpl, allRunsUrl, input.token, "check_runs");
  if (!allRuns.ok) return allRuns;
  const allRunsPayload = asRecord(allRuns.json);
  const allRunsList = allRunsPayload?.check_runs;
  if (!Array.isArray(allRunsList)) return { ok: false, reason: "check_runs:unreadable_payload" };
  // A partial list could hide a queued check: decide only from a complete page.
  const totalCount = typeof allRunsPayload?.total_count === "number" ? allRunsPayload.total_count : allRunsList.length;
  if (totalCount > allRunsList.length) {
    return settledHeadCi({ state: "unknown", reason: "check_runs:more_than_one_page" });
  }
  // The aggregate run exists after all (queued or in progress, e.g. between the
  // lanes finishing and the aggregate starting): the aggregate decides, pending.
  const hasAggregateRun = allRunsList.some(
    (entry) => asRecord(entry)?.name === REVIEW_CI_FINAL_CHECK_NAME,
  );
  if (hasAggregateRun) return settledHeadCi({ state: stateFromFinalCheck });
  const pendingSuites = new Set(allRunsList.flatMap((entry) => {
    const run = asRecord(entry);
    const suite = asRecord(run?.check_suite);
    return run?.status !== "completed" && typeof suite?.id === "number" ? [suite.id] : [];
  }));
  if (pendingSuites.size > 0) {
    const workflows = await readGitHub(fetchImpl, `${apiBase}/repos/${repository}/actions/runs?head_sha=${encodeURIComponent(headSha)}&per_page=100`, input.token, "workflow_runs");
    if (!workflows.ok) return workflows;
    const payload = asRecord(workflows.json);
    const workflowRuns = payload?.workflow_runs;
    if (!Array.isArray(workflowRuns) || typeof payload?.total_count !== "number" || payload.total_count > workflowRuns.length) {
      return { ok: false, reason: "workflow_runs:incomplete_payload" };
    }
    const excludedSuites = new Set([...pendingSuites].filter((suiteId) => {
      const matches = workflowRuns.map(asRecord).filter((run) => run?.check_suite_id === suiteId);
      const run = matches[0];
      return matches.length === 1 && run?.head_sha === headSha && run.event === "pull_request" &&
        run.path === ".github/workflows/review-label-sync.yml";
    }));
    if (excludedSuites.size > 0) {
      const relevant = allRunsList.filter((entry) => {
        const suite = asRecord(asRecord(entry)?.check_suite);
        return typeof suite?.id !== "number" || !excludedSuites.has(suite.id);
      });
      const outcome = resolveFallbackHeadCi(relevant, headSha);
      return settledHeadCi(outcome.finalCheckConclusion === "failure" ? { state: "pending" } : outcome);
    }
  }
  return settledHeadCi(resolveFallbackHeadCi(allRunsList, headSha));
}

/** Without an aggregate check, only the complete exact-head list can certify green. */
function resolveFallbackHeadCi(checkRuns: readonly unknown[], headSha: string): HeadCiOutcome {
  const state = pullRequestHeadCiStateFromAllChecks({ checkRuns });
  if (state !== "complete") return { state };
  if (checkRuns.some((entry) => asRecord(entry)?.head_sha !== headSha)) {
    return { state: "unknown", reason: "check_runs:head_mismatch" };
  }
  return {
    state: "complete",
    finalCheckConclusion: checkRuns.every((entry) => asRecord(entry)?.conclusion === "success") ? "success" : "failure",
  };
}

/** The current PR head as GitHub reports it right now; no CI read, cached like the pull read below. */
async function resolvePullRequestCurrentHead(input: {
  reference: GitHubPullRequestReference;
  /** Null reads anonymously: the repository may be public. */
  token: string | null;
  fetch?: FetchLike;
  /** Admission reads pass fresh: skip the cache, always ask GitHub. */
  fresh?: boolean;
}): Promise<
  | { state: "ok"; headSha: string }
  | { state: "closed"; headSha: string | null }
  | { state: "unknown"; reason: string; rateLimit?: RateLimitFacts | null }
> {
  const fetchImpl = input.fetch ?? ghFetch;
  const apiBase = gitHubApiBase(input.reference.host);
  const repository = `${encodeURIComponent(input.reference.owner)}/${encodeURIComponent(input.reference.repo)}`;
  const keyBase = `${tokenScope(input.token)}|${repositoryKey(input.reference)}`;
  const pull = await cachedRead<PullHead>(`pull|${keyBase}#${input.reference.number}`, async (): Promise<LoadedRead<PullHead>> => {
    const read = await readGitHub(fetchImpl, `${apiBase}/repos/${repository}/pulls/${input.reference.number}`, input.token, "pull");
    if (!read.ok) return read;
    const pullRecord = asRecord(read.json);
    if (!pullRecord) return { ok: false, reason: "pull:unreadable_payload" };
    const headRecord = asRecord(pullRecord.head);
    return {
      ok: true,
      value: { open: pullRecord.state === "open", headSha: typeof headRecord?.sha === "string" ? headRecord.sha : null },
      ttlMs: pullTtlMs(),
    };
  }, input.fresh);
  if (!pull.ok) return { state: "unknown", reason: pull.reason, ...(pull.rateLimit ? { rateLimit: pull.rateLimit } : {}) };
  if (!pull.value.open) return { state: "closed", headSha: pull.value.headSha };
  if (!pull.value.headSha) return { state: "unknown", reason: "pull:no_head_sha" };
  return { state: "ok", headSha: pull.value.headSha };
}

/** CI state of the current head of one pull request; network only, injected fetch for tests. */
export async function resolvePullRequestHeadCi(input: {
  reference: GitHubPullRequestReference;
  /** Null reads anonymously: the repository may be public. */
  token: string | null;
  fetch?: FetchLike;
  /** Admission reads pass fresh: skip the cache, always ask GitHub. */
  fresh?: boolean;
  /**
   * myrmidon(OPE-15127): a review admission made on a known reviewed head A is
   * never answered for a different current head B, even when B is fully green.
   * Admission readers pass the reviewed head the board stored; a fresh head
   * that differs answers `unknown / head_moved` before any CI read.
   */
  expectedHeadSha?: string;
}): Promise<{
  state: "pending" | "complete" | "unknown" | "not_configured" | "no_pull_request";
  headSha: string | null;
  /** Only for "unknown": a short code of what failed, never a token. */
  reason?: string;
  /**
   * myrmidon(OPE-12176): the conclusion of the finished final `CI result` check
   * when the state is "complete" (null when the finished run carries no
   * conclusion), so the caller can tell green from red without another read.
   */
  finalCheckConclusion?: string | null;
  /** GitHub budget headers for a failed read, for operator diagnostics and reset scheduling. */
  rateLimit?: RateLimitFacts | null;
}> {
  const fetchImpl = input.fetch ?? ghFetch;
  const head = await resolvePullRequestCurrentHead(input);
  if (head.state === "unknown") {
    return {
      state: "unknown",
      headSha: null,
      reason: head.reason,
      ...(head.rateLimit ? { rateLimit: head.rateLimit } : {}),
    };
  }
  // A merged or closed pull request has no CI to wait for; the PR sync owns it.
  if (head.state === "closed") return { state: "no_pull_request", headSha: head.headSha };
  // OPE-15127: the admission was made on the reviewed head A. A different
  // current head B never inherits it, even when B is fully green — and the CI
  // read below is skipped entirely: its verdict could only belong to B.
  if (input.expectedHeadSha && head.headSha !== input.expectedHeadSha) {
    return { state: "unknown", headSha: head.headSha, reason: "head_moved" };
  }
  const headSha = head.headSha;
  const apiBase = gitHubApiBase(input.reference.host);
  const repository = `${encodeURIComponent(input.reference.owner)}/${encodeURIComponent(input.reference.repo)}`;
  const keyBase = `${tokenScope(input.token)}|${repositoryKey(input.reference)}`;
  const ci = await cachedRead<HeadCiOutcome>(
    `ci|${keyBase}@${headSha}`,
    () => readHeadCi({ fetchImpl, reference: input.reference, token: input.token, headSha, apiBase, repository }),
    input.fresh,
  );
  if (!ci.ok) {
    return {
      state: "unknown",
      headSha,
      reason: ci.reason,
      ...(ci.rateLimit ? { rateLimit: ci.rateLimit } : {}),
    };
  }
  return {
    state: ci.value.state,
    headSha,
    // myrmidon(OPE-12176): the verdict travels with the state so review
    // admission can tell green from red without a second GitHub read. A
    // completed check without a conclusion carries no verdict: the key stays
    // away instead of shadowing the state with a null.
    ...(typeof ci.value.finalCheckConclusion === "string"
      ? { finalCheckConclusion: ci.value.finalCheckConclusion }
      : {}),
    ...(ci.value.reason ? { reason: ci.value.reason } : {}),
  };
}

/** The pull request work product of an issue and its GitHub reference, as far as the board can read them. */
export type IssuePullRequestTarget =
  | { kind: "none" }
  | { kind: "unreadable"; pullRequestUrl: string | null }
  | { kind: "ok"; pullRequestUrl: string | null; reference: GitHubPullRequestReference; knownHeadSha: string | null };

export async function loadIssuePullRequestTarget(
  db: Db,
  companyId: string,
  issueId: string,
): Promise<IssuePullRequestTarget> {
  let products: Array<{
    id: string;
    type: string;
    status: string;
    url: string | null;
    metadata: unknown;
    isPrimary: boolean | null;
    updatedAt: Date;
  }>;
  try {
    products = await db
      .select({
        id: issueWorkProducts.id,
        type: issueWorkProducts.type,
        status: issueWorkProducts.status,
        url: issueWorkProducts.url,
        metadata: issueWorkProducts.metadata,
        isPrimary: issueWorkProducts.isPrimary,
        updatedAt: issueWorkProducts.updatedAt,
      })
      .from(issueWorkProducts)
      .where(
        and(
          eq(issueWorkProducts.companyId, companyId),
          eq(issueWorkProducts.issueId, issueId),
          eq(issueWorkProducts.type, "pull_request"),
        ),
      );
  } catch {
    // myrmidon(OPE-12146): a work-product read that fails (storage degraded,
    // network loss) is NOT proof that no PR exists. Report it as `unreadable`
    // so the self-check gate treats it as unknown evidence (a counted
    // technical rejection), while recovery callers keep their bounded wait.
    // Only a genuinely empty product list below answers `none`.
    return { kind: "unreadable", pullRequestUrl: null };
  }
  const product = selectOpenPullRequestWorkProduct(products);
  if (!product) return { kind: "none" };
  const metadata = asRecord(product.metadata) ?? {};
  const repo = typeof metadata.repo === "string" ? metadata.repo
    : typeof metadata.repository === "string" ? metadata.repository
    : null;
  const number = typeof metadata.number === "number" ? metadata.number : null;
  const metadataUrl = typeof metadata.url === "string" && metadata.url.trim() !== "" ? metadata.url : null;
  // OPE-12024: a stored empty string is as good as NULL for readability; the
  // effective url prefers the column and falls back to metadata.url.
  const effectiveUrl = (product.url !== null && product.url !== "") ? product.url : metadataUrl;
  const reference = extractGitHubPullRequestReferences([effectiveUrl, repo && number ? `${repo}#${number}` : null])[0] ?? null;
  if (!reference) return { kind: "unreadable", pullRequestUrl: effectiveUrl };
  const knownHeadSha = typeof metadata.headSha === "string" && metadata.headSha.trim() ? metadata.headSha.trim() : null;
  return { kind: "ok", pullRequestUrl: effectiveUrl, reference, knownHeadSha };
}

/**
 * myrmidon(OPE-12177): the head SHA of the issue's open pull request as the
 * stored work-product metadata holds it (kept fresh by the PR sync sweep and
 * the GitHub webhook). No GitHub read and no token; the review-admission
 * dedup key uses it so the same head dedups and a moved head wakes again.
 */
export async function readReviewPullRequestHeadSha(input: {
  db: Db;
  companyId: string;
  issueId: string;
}): Promise<string | null> {
  try {
    const products = await input.db
      .select({
        id: issueWorkProducts.id,
        type: issueWorkProducts.type,
        status: issueWorkProducts.status,
        isPrimary: issueWorkProducts.isPrimary,
        updatedAt: issueWorkProducts.updatedAt,
        metadata: issueWorkProducts.metadata,
      })
      .from(issueWorkProducts)
      .where(
        and(
          eq(issueWorkProducts.companyId, input.companyId),
          eq(issueWorkProducts.issueId, input.issueId),
          eq(issueWorkProducts.type, "pull_request"),
        ),
      );
    const product = selectOpenPullRequestWorkProduct(products);
    const metadata = asRecord(product?.metadata);
    const headSha = metadata?.headSha;
    return typeof headSha === "string" && headSha.trim() !== "" ? headSha.trim() : null;
  } catch {
    // An unreadable store must not fail the wake path: the key falls back to
    // the legacy agent-keyed format.
    return null;
  }
}

/** Only a matching, recent PR head and final check are authoritative together. */
type WebhookCi = {
  headSha: string;
  /** Null: the head is known from webhooks, its final check is not (ask GitHub for the check only). */
  verdict: { state: "complete"; finalCheckConclusion: string } | { state: "pending" } | null;
};

async function readWebhookCi(db: Db, companyId: string, reference: GitHubPullRequestReference): Promise<WebhookCi | null> {
  try {
    const rows = await db.select({
      event: connectionEventDeliveries.event,
      createdAt: connectionEventDeliveries.createdAt,
      normalizedPayload: connectionEventDeliveries.normalizedPayload,
    }).from(connectionEventDeliveries).where(and(
      eq(connectionEventDeliveries.companyId, companyId),
      eq(connectionEventDeliveries.provider, "github"),
      eq(connectionEventDeliveries.status, "processed"),
      inArray(connectionEventDeliveries.event, ["pull_request", "check_run"]),
      gte(connectionEventDeliveries.createdAt, new Date(Date.now() - 30 * 60_000)),
      sql`lower(${connectionEventDeliveries.normalizedPayload}->>'repository') = lower(${`${reference.owner}/${reference.repo}`})`,
      sql`coalesce(${connectionEventDeliveries.normalizedPayload}->>'pullRequestNumber', ${connectionEventDeliveries.normalizedPayload}->>'number') = ${String(reference.number)}`,
    )).orderBy(desc(connectionEventDeliveries.createdAt)).limit(200);
    // A truncated window may omit a later run delivered out of order.
    if (rows.length >= 200) return null;
    const sorted = [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    // Receipt order is not event order: pick the newest pull_request event by the
    // time GitHub stamped on the PR (updatedAt), falling back to receipt order, so
    // a delayed `opened` cannot hide a newer `synchronize` (stale head, stale verdict).
    const stamp = (row: { createdAt: Date; normalizedPayload: unknown }): number => {
      const updated = Date.parse(String(asRecord(row.normalizedPayload)?.updatedAt ?? ""));
      return Number.isFinite(updated) ? updated : 0;
    };
    const pull = sorted.filter((row) => row.event === "pull_request")
      .sort((a, b) => stamp(b) - stamp(a) || b.createdAt.getTime() - a.createdAt.getTime())[0];
    const payload = asRecord(pull?.normalizedPayload);
    if (payload?.state !== "open" || typeof payload.headSha !== "string" || !payload.headSha) return null;
    const headSha = payload.headSha;
    const checks = sorted.filter((row) => {
      const value = asRecord(row.normalizedPayload);
      return row.event === "check_run" && value !== null && value.headSha === headSha && value.checkName === REVIEW_CI_FINAL_CHECK_NAME;
    });
    // Receipt order is not run order: a delayed completion from an older run
    // must not override a newer rerun. Ask GitHub when multiple runs are seen.
    const runIds = new Set(checks.map((row) => asRecord(row.normalizedPayload)?.runId).filter((id): id is string => typeof id === "string" && id.length > 0));
    // Without identities, multiple deliveries may belong to different reruns.
    if (runIds.size > 1 || (checks.length > 1 && checks.some((row) => {
      const id = asRecord(row.normalizedPayload)?.runId;
      return typeof id !== "string" || !id;
    }))) return { headSha, verdict: null };
    // `completed` is terminal for a run: a late `in_progress` must not undo it.
    const completed = checks.map((row) => asRecord(row.normalizedPayload))
      .find((value) => value?.status === "completed" && typeof value.conclusion === "string" && !["cancelled", "skipped"].includes(value.conclusion));
    if (completed) return { headSha, verdict: { state: "complete", finalCheckConclusion: completed.conclusion as string } };
    const running = asRecord(checks[0]?.normalizedPayload);
    if (running?.status === "queued" || running?.status === "in_progress" || running?.status === "waiting") {
      return { headSha, verdict: { state: "pending" } };
    }
    return { headSha, verdict: null };
  } catch {
    return null;
  }
}

export function createReviewPullRequestCiResolver(input: {
  db: Db;
  fetch?: FetchLike;
  tokenProvider?: (companyId: string, repository: string) => Promise<string | null>;
  onDiagnostic?: (diagnostic: { transportCalls: number; budget: ReviewBudgetSnapshot | null }) => void;
  /**
   * Review-admission reads GitHub fresh, rejecting a moved head before CI.
   * Other readers share the process read cache (OPE-12397).
   */
  admission?: boolean;
  /** Only an existing review's changes-requested verdict may use this fallback. */
  allowCachedReviewReturn?: boolean;
}): ReviewPullRequestCiResolver {
  const fresh = input.admission === true;
  return async ({ companyId, issueId }) => {
    let transportCalls = 0;
    let budget: ReviewBudgetSnapshot | null = null;
    const budgetedFetch = withGitHubReviewBudget(input.db, "review-recovery", async (url, init) => {
      transportCalls += 1;
      return (input.fetch ?? ghFetch)(url, init);
    }, 5000, (snapshot) => { budget = snapshot; });
    const fetchImpl: FetchLike = async (url, init) => {
      try {
        return await budgetedFetch(url, init);
      } catch (error) {
        if (error instanceof GitHubReviewBudgetError && error.budget) budget = error.budget;
        throw error;
      }
    };
    const tokenProvider = input.tokenProvider ?? ((id: string, repository: string) =>
      resolveGitHubReadToken(input.db, id, repository, DEFAULT_GITHUB_TOKEN_SECRET_NAMES, fetchImpl));
    try {
    const target = await loadIssuePullRequestTarget(input.db, companyId, issueId);
    if (target.kind === "none") return { state: "no_pull_request", pullRequestUrl: null, headSha: null };
    if (target.kind === "unreadable") {
      return { state: "unknown", pullRequestUrl: target.pullRequestUrl, headSha: null, reason: "pull_request_reference_unreadable" };
    }
    const { reference, pullRequestUrl } = target;
    if (!fresh) {
      // Non-admission consumer (monitor tick, sweep, wake gate): the stored
      // webhook verdict names the same head the work product knows, and this
      // reader never decides the verdict — the reviewer's write gate re-reads
      // GitHub fresh. Serve it without a token request and without a GitHub
      // read (the pre-OPE-15114 fast path for non-admission readers).
      const webhook = await readWebhookCi(input.db, companyId, reference);
      const matchingWebhook = webhook && target.knownHeadSha && target.knownHeadSha === webhook.headSha ? webhook : null;
      if (matchingWebhook?.verdict) {
        return { ...matchingWebhook.verdict, headSha: matchingWebhook.headSha, pullRequestUrl };
      }
    }
    let token: string | null = null;
    let tokenError: string | null = null;
    try {
      token = (await tokenProvider(companyId, `${reference.owner}/${reference.repo}`))?.trim() || null;
    } catch (error) {
      tokenError = error instanceof GitHubReviewBudgetError ? `token_provider:${error.reason}` : "token provider failed";
    }
    // Prefer live admission evidence to detect reruns and moved heads. Only
    // budget exhaustion permits the bounded authoritative snapshot fallback below.
    try {
      const head = await resolvePullRequestHeadCi({
        reference,
        token,
        fetch: fetchImpl,
        fresh,
        ...(fresh && target.knownHeadSha ? { expectedHeadSha: target.knownHeadSha } : {}),
      });
      if (head.state !== "unknown") {
        // myrmidon(OPE-12176): the verdict of the final check travels with the
        // state; review admission tells green from red without a second read.
        return {
          state: head.state,
          pullRequestUrl,
          headSha: head.headSha,
          ...(typeof head.finalCheckConclusion === "string" ? { finalCheckConclusion: head.finalCheckConclusion } : {}),
        };
      }
      if (fresh && input.allowCachedReviewReturn && head.reason?.includes("budget_exhausted")) {
        const snapshot = readFreshReviewCiSnapshot(companyId, reference, target.knownHeadSha);
        if (snapshot && ["success", "failure"].includes(snapshot.finalCheckConclusion)) {
          return { ...snapshot, pullRequestUrl, reason: `budget_exhausted_cached_${snapshot.finalCheckConclusion}` };
        }
      }
      return {
        state: "unknown",
        pullRequestUrl,
        headSha: head.headSha,
        reason: `${head.reason ?? "read_failed"}${tokenError ? `; ${tokenError}` : ""}`,
        ...(head.rateLimit ? { rateLimit: head.rateLimit } : {}),
      };
    } catch {
      return { state: "unknown", pullRequestUrl, headSha: null, reason: "read_failed" };
    }
    } finally {
      try { input.onDiagnostic?.({ transportCalls, budget }); } catch { /* Diagnostics must not affect admission. */ }
    }
  };
}

/** Conclusions of a finished check run that mean the check itself failed (cancelled and skipped runs are not failures). */
const FAILED_CHECK_CONCLUSIONS: ReadonlySet<string> = new Set(["failure", "timed_out", "startup_failure", "action_required"]);

export type ReviewHeadFailedChecks =
  /** `failed` are the names of the checks that finished with a failing conclusion on the head (latest run per check). */
  | { state: "ok"; headSha: string; pullRequestUrl: string | null; failed: string[] }
  /** The board could not read the check runs; the caller keeps its normal behaviour. */
  | { state: "unknown"; reason: string };

export type ReviewHeadFailedChecksResolver = (input: {
  companyId: string;
  issueId: string;
  /** The head the review decision was made on; a pull request whose head moved since is "unknown". */
  headSha: string;
}) => Promise<ReviewHeadFailedChecks>;

type HeadFailedChecks = { state: "ok"; failed: string[] } | { state: "unknown"; reason: string };

/**
 * Names of the checks that failed on one head commit. Network only, injected
 * fetch for tests. `filter=latest` keeps the newest run of every check name, so
 * a check that failed and was re-run green is not listed. A list that does not
 * fit one page is "unknown": a partial list could hide a code failure.
 * myrmidon(OPE-12397): remembered like the CI verdict of the head; the list is
 * final for the long TTL once every check of the head has finished.
 */
export async function resolvePullRequestHeadFailedChecks(input: {
  reference: GitHubPullRequestReference;
  token: string | null;
  headSha: string;
  fetch?: FetchLike;
}): Promise<HeadFailedChecks> {
  const fetchImpl = input.fetch ?? ghFetch;
  const apiBase = gitHubApiBase(input.reference.host);
  const repository = `${encodeURIComponent(input.reference.owner)}/${encodeURIComponent(input.reference.repo)}`;
  const url =
    `${apiBase}/repos/${repository}/commits/${encodeURIComponent(input.headSha)}/check-runs` +
    `?filter=latest&per_page=100`;
  const key = `failed|${tokenScope(input.token)}|${repositoryKey(input.reference)}@${input.headSha}`;
  const checks = await cachedRead<HeadFailedChecks>(key, async (): Promise<LoadedRead<HeadFailedChecks>> => {
    const read = await readGitHub(fetchImpl, url, input.token, "check_runs");
    if (!read.ok) return read;
    const body = asRecord(read.json);
    const runs = body?.check_runs;
    if (!body || !Array.isArray(runs)) return { ok: false, reason: "check_runs:unreadable_payload" };
    const totalCount = body.total_count;
    const total = typeof totalCount === "number" ? totalCount : runs.length;
    if (total > runs.length) {
      return { ok: true, value: { state: "unknown", reason: "check_runs:more_than_one_page" }, ttlMs: pullTtlMs() };
    }
    const failed: string[] = [];
    let finished = runs.length > 0;
    for (const entry of runs) {
      const run = asRecord(entry);
      if (!run || typeof run.name !== "string") continue;
      if (run.status !== "completed") {
        finished = false;
        continue;
      }
      if (typeof run.conclusion === "string" && FAILED_CHECK_CONCLUSIONS.has(run.conclusion) && !failed.includes(run.name)) {
        failed.push(run.name);
      }
    }
    return { ok: true, value: { state: "ok", failed }, ttlMs: finished ? completeTtlMs() : pullTtlMs() };
  });
  if (!checks.ok) return { state: "unknown", reason: checks.reason };
  // A copy: the caller may keep or change the list, the cached one stays as it was read.
  return checks.value.state === "ok" ? { state: "ok", failed: [...checks.value.failed] } : checks.value;
}

export function createReviewHeadFailedChecksResolver(input: {
  db: Db;
  fetch?: FetchLike;
  tokenProvider?: (companyId: string, repository: string) => Promise<string | null>;
}): ReviewHeadFailedChecksResolver {
  const fetchImpl = withGitHubReviewBudget(input.db, "review-recovery", input.fetch ?? ghFetch);
  const tokenProvider =
    input.tokenProvider ??
    ((companyId: string, repository: string) =>
      resolveGitHubReadToken(input.db, companyId, repository, DEFAULT_GITHUB_TOKEN_SECRET_NAMES, fetchImpl));

  return async ({ companyId, issueId, headSha }) => {
    const target = await loadIssuePullRequestTarget(input.db, companyId, issueId);
    if (target.kind !== "ok") return { state: "unknown", reason: target.kind === "none" ? "no_pull_request" : "pull_request_reference_unreadable" };
    let token: string | null = null;
    try {
      token = (await tokenProvider(companyId, `${target.reference.owner}/${target.reference.repo}`))?.trim() || null;
    } catch {
      // Anonymous read: the repository may be public; a failed read answers "unknown" below.
    }
    try {
      const failed = await resolvePullRequestHeadFailedChecks({ reference: target.reference, token, headSha, fetch: fetchImpl });
      if (failed.state === "unknown") return failed;
      return { state: "ok", headSha, pullRequestUrl: target.pullRequestUrl, failed: failed.failed };
    } catch {
      return { state: "unknown", reason: "read_failed" };
    }
  };
}

/**
 * myrmidon(EMPTY-RUNS-3): the check runs of one head commit as GitHub reports
 * them right now, for the decision whether a failed CI returns a task from
 * review (review-return-guard/ci-failure-return.ts).
 *
 * This read is deliberately NOT cached. The decision is made once, on the
 * webhook delivery of the final check, and nothing asks again afterwards: a
 * list remembered a few seconds earlier, while a lane was still running, would
 * hide the final verdict for good. The shared rate-limit stop still applies
 * (`readGitHub`), and a list that does not fit one page is "unknown".
 */
export type PullRequestHeadCheckRunsNow =
  | {
      state: "ok";
      /** Names of the checks whose latest run finished with a failing conclusion. */
      failed: string[];
      /** The head has at least one check run and every one of them has finished. */
      finished: boolean;
      /** The head has a run of the final `CI result` check, whatever its state. */
      hasFinalCheck: boolean;
      /** Conclusion of the finished final check of this head; null while it is missing, running, cancelled or skipped. */
      finalCheckConclusion: string | null;
    }
  | { state: "unknown"; reason: string };

export async function readPullRequestHeadCheckRunsNow(input: {
  reference: GitHubPullRequestReference;
  token: string | null;
  headSha: string;
  fetch?: FetchLike;
}): Promise<PullRequestHeadCheckRunsNow> {
  const fetchImpl = input.fetch ?? ghFetch;
  const apiBase = gitHubApiBase(input.reference.host);
  const repository = `${encodeURIComponent(input.reference.owner)}/${encodeURIComponent(input.reference.repo)}`;
  const url =
    `${apiBase}/repos/${repository}/commits/${encodeURIComponent(input.headSha)}/check-runs` +
    `?filter=latest&per_page=100`;
  const read = await readGitHub(fetchImpl, url, input.token, "check_runs");
  if (!read.ok) return { state: "unknown", reason: read.reason };
  const body = asRecord(read.json);
  const runs = body?.check_runs;
  if (!body || !Array.isArray(runs)) return { state: "unknown", reason: "check_runs:unreadable_payload" };
  const totalCount = body.total_count;
  const total = typeof totalCount === "number" ? totalCount : runs.length;
  if (total > runs.length) return { state: "unknown", reason: "check_runs:more_than_one_page" };
  const failed: string[] = [];
  let finished = runs.length > 0;
  let hasFinalCheck = false;
  for (const entry of runs) {
    const run = asRecord(entry);
    if (!run || typeof run.name !== "string") continue;
    if (run.name === REVIEW_CI_FINAL_CHECK_NAME) hasFinalCheck = true;
    if (run.status !== "completed") {
      finished = false;
      continue;
    }
    if (typeof run.conclusion === "string" && FAILED_CHECK_CONCLUSIONS.has(run.conclusion) && !failed.includes(run.name)) {
      failed.push(run.name);
    }
  }
  return {
    state: "ok",
    failed,
    finished,
    hasFinalCheck,
    finalCheckConclusion: pullRequestHeadFinalCheckConclusion({ checkRuns: runs, headSha: input.headSha }),
  };
}
