import fs from "node:fs/promises";
import { createHash } from "node:crypto";
// myrmidon(1.6.6-HERMES-SKILLS-A): moduleDir for the skills-source resolver.
import path from "node:path";
import { fileURLToPath } from "node:url";

import type {
  AdapterExecutionContext,
  AdapterExecutionResult,
  PromptBreakdown,
  RuntimeStatusUpdate,
  UsageSummary,
} from "@myrmidon/adapter-utils";
import { githubLauncherPayload } from "@myrmidon/adapter-utils/github-launcher";
import { measureSections } from "@myrmidon/adapter-utils/prompt-meter";
import { classifyInputOverflow } from "@myrmidon/adapter-utils/input-overflow";
import {
  INPUT_LIMIT_CONFIG_KEY,
  decideInputLimit,
  readInputLimitHint,
  trimTextToChars,
} from "@myrmidon/adapter-utils/input-limit";
// myrmidon(RUN-GUARD-HINT): the hint text is shared with the omp adapter.
import { buildRunGuardHintMessage, type RunGuardHintReason } from "@myrmidon/adapter-utils/run-guard-hint";
import {
  asNumber,
  asString,
  parseObject,
  readPaperclipIssueWorkModeFromContext,
  renderPaperclipWakePrompt,
  renderWakeBlockDelta,
  isPaperclipRecoveryWakePayload,
  resolvePaperclipWakeHistoryMode,
  selectPaperclipTaskMarkdown,
  stringifyPaperclipWakePayload,
} from "@myrmidon/adapter-utils/server-utils";
import {
  ADAPTER_TYPE,
  CREATE_CANCEL_GRACE_MS,
  resolveCreateRequestTimeoutMs,
  GATEWAY_CONNECT_RETRY_INTERVAL_MS,
  resolveGatewayReadyTimeoutMs,
  DEFAULT_EVENT_RECONNECT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_TIMEOUT_SEC,
  STOP_GRACE_MS,
  STOP_REQUEST_TIMEOUT_MS,
} from "../shared/constants.js";
// myrmidon(N4-RUN-LIVENESS): event-based run liveness behind
// MYRMIDON_RUN_LIVENESS_EVENTS (default off); see run-liveness-events.ts.
import {
  installRunLivenessWatch,
  resolveRunLivenessEvents,
  touchRunLiveness,
} from "./run-liveness-events.js";
import {
  allowsInsecureRemoteHttp,
  isRemotePlainHttp,
  remotePlainHttpDeniedMessage,
} from "./transport-security.js";
// myrmidon(G4): "┊"/"💭" line prefixes shared with hermes_local's stdout shape,
// so gateway/ui/parse-stdout.ts can hand ┊- and 💭-marked lines to the same
// local-adapter parser instead of duplicating tool/assistant/thinking parsing.
import { THINKING_PREFIX, TOOL_OUTPUT_PREFIX } from "../../shared/constants.js";
// myrmidon(G4): reuse the M1 card-model reader (adapterConfig.model/.effort/
// .models.reasoningEffort) instead of re-parsing the same fields here.
import { readHermesCardModels } from "../../server/myrmidon-profile-config.js";
// myrmidon(MEMORY-CENTRAL-B): central session history behind
// MYRMIDON_BOT_CENTRAL_HISTORY; everything is a no-op while the setting is off.
import {
  createCentralHistoryClient,
  renderRestoredHistory,
  readCentralHistorySettings,
  type CentralHistoryClient,
} from "./central-history.js";
// myrmidon(1.6.6-HERMES-SKILLS-A): gateway-side delivery of Myrmidon-managed
// skills (see ./myrmidon-skills-reconcile.ts for the route decision).
import {
  buildPaperclipSkillsField,
  factCheckGatewayPaperclipSkills,
  reconcileGatewayPaperclipSkills,
} from "./myrmidon-skills-reconcile.js";
// myrmidon(OPE-12796): same-call tool failure streaks.
import { createToolFailureRepeatTracker, type ToolFailureRepeatTracker } from "./myrmidon-tool-failure-repeat.js";

type SessionKeyStrategy = "issue" | "agent" | "run" | "none";

type SseFrame = {
  event: string | null;
  data: string;
};

type HermesHttpError = Error & {
  status?: number;
  code?: string;
  retryNotBefore?: string | null;
  body?: unknown;
};

/**
 * Test-facing mirror of HermesHttpError so the error-classification tests can
 * build the same shape without reaching into execute()'s internal state.
 */
export type HermesHttpErrorLike = HermesHttpError;

type TerminalState = {
  runId: string;
  status: string;
  eventName?: string | null;
  payload?: Record<string, unknown> | null;
  output?: string | null;
};

type ExecutionState = {
  runId: string;
  outputChunks: string[];
  lastEventName: string | null;
  terminal: TerminalState | null;
  resolveTerminal: (state: TerminalState) => void;
  terminalPromise: Promise<TerminalState>;
  /** myrmidon(G4): partial message.delta text not yet flushed as a "┊ 💬" line. */
  deltaLineBuffer: string;
  /** myrmidon(G4): FIFO queue (per tool name) of previews captured from
   * tool.started, popped by the matching tool.completed. The real gateway's
   * tool.completed payload never carries a preview/detail field itself
   * (api_server_runs.py's _FIXED_EVENT_FIELDS drops it — only tool.started
   * keeps one), matching how the vendor CLI's own completion-line renderer
   * (agent/display.py's _get_cute_tool_message) is handed the call's original
   * args, not anything from the completion event. See
   * formatCompactToolCompletedLine. */
  toolPreviews: Map<string, string[]>;
  /** myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): accumulated tool result sizes
   * (chars and estimated tokens) observed from tool.started previews during
   * the run. Used to populate toolResultsChars/toolResultsTokens in the trace. */
  toolResultCharsAccum: number;
  toolResultTokensAccum: number;
  /** myrmidon(G4): Date.now() of the last throttled onRuntimeProgress call
   * (message.delta only — see RUNTIME_PROGRESS_DELTA_THROTTLE_MS), or null
   * before the first one. */
  lastRuntimeProgressAt: number | null;
  /** myrmidon(N4-RUN-LIVENESS): Date.now() of the newest gateway event
   * (handleEvent stamps every SSE frame); the liveness watch reads it.
   * Initialized at run creation, so a run whose stream never connects still
   * stalls after its full timeoutSec. */
  lastEventAtMs: number;
  modelResponseStarted: boolean;
  /** Raw tool args are ephemeral and only passed to RunGuard's hash-only signature. */
  guardToolArguments: Map<string, unknown[]>;
  guardModelTurnObserved: boolean;
  guardPendingToolCalls: number;
  /** 1.7 AGENT-RUNTIME: повторы одинаковых ошибок инструментов (OPE-10096);
   * myrmidon(OPE-12796): one and the same call, see myrmidon-tool-failure-repeat.ts */
  toolFailureRepeat: ToolFailureRepeatTracker;
  /** The single hint-before-stop correction queued for this gateway run:
   * the RunGuard's, or the tool failure guard's (OPE-12878). */
  runGuardHintSent: { reason: RunGuardHintReason } | null;
  runGuardHintStopEmitted: boolean;
  /**
   * myrmidon(OPE-12799): the wrap-up message ("N calls left: commit, push, write
   * where you are") was steered. Kept apart from runGuardHintSent: it is not a
   * correction, is sent whether or not one was, and is not the hint-before-stop
   * that resultJson.runGuardHint measures.
   */
  runGuardWrapUpHintSent: boolean;
};

type TextRedactor = (value: string) => string;

const CRITICAL_HEADERS = new Set([
  "authorization",
  "content-type",
  "accept",
  "idempotency-key",
  "x-hermes-session-key",
]);

const SENSITIVE_KEY_PATTERN =
  /(^|[_-])(auth|authorization|token|secret|password|api[_-]?key|private[_-]?key)([_-]|$)/i;
const BEARER_TOKEN_PATTERN = /Bearer\s+\S+/gi;
const HERMES_SESSION_KEY_HEADER_PATTERN = /(X-Hermes-Session-Key\s*[:=]\s*)([^\s,;]+)/gi;
const PAPERCLIP_SESSION_KEY_PATTERN =
  // myrmidon(PERF-DIET-K): the optional trailing `:g<N>` is the session
  // generation suffix of an issue-scoped key (server/src/myrmidon/session-generations
  // in the board), so a redacted key hides its generation too.
  /\bpaperclip:(?:company:[A-Za-z0-9-]+:agent:[A-Za-z0-9-]+(?::(?:issue|run):[A-Za-z0-9-]+)?|run:[A-Za-z0-9-]+)(?::g\d+)?\b/gi;

// myrmidon(CONTAINER-GITHUB-WRITE): env names heartbeat.ts writes into
// runtimeConfig.env (services/heartbeat.ts ~21995-22015) when the run's
// GitHub credentials are board-managed. The gateway adapter is the only
// transport that can carry them to a hermes gateway inside a bot container:
// there is no run process to inherit them (the /v1/runs request body is the
// whole handoff), so buildRunBody forwards this pair as the request's
// `github_broker` field and the gateway patch binds it to that run's
// contextvars — never to the process env, which concurrent runs share.
const GITHUB_BROKER_URL_ENV_KEY = "PAPERCLIP_GITHUB_BROKER_URL";
const GITHUB_BROKER_TOKEN_ENV_KEY = "PAPERCLIP_GITHUB_BROKER_TOKEN";


const TERMINAL_STATUSES = new Set([
  "completed",
  "failed",
  "error",
  "cancelled",
  "canceled",
  "stopped",
  "interrupted",
]);

const FAILURE_STATUSES = new Set(["failed", "error"]);
const CANCELLED_STATUSES = new Set(["cancelled", "canceled", "stopped", "interrupted"]);
const DEFAULT_HERMES_DASHBOARD_PORT = "9119";
const HERMES_DASHBOARD_API_PATHS = new Set(["", "/", "/chat"]);

// myrmidon(G4): approval requests otherwise leave a run parked in
// waiting_for_approval until the adapter timeout; auto-deny keeps it moving.
const APPROVAL_REQUEST_EVENT = "approval.request";
const APPROVAL_DENY_CHOICE = "deny";

// myrmidon(G4): message.delta streams once per provider token; reporting
// onRuntimeProgress on every one of them would cost the server a
// heartbeat_runs SELECT plus a live-event broadcast per token (see
// reportRuntimeProgress). Liveness (N4) works in minutes, so this window is
// generous headroom, not a tight budget.
const RUNTIME_PROGRESS_DELTA_THROTTLE_MS = 3_000;

// myrmidon(G4): compact progress-log formatting, matching the shape
// agent/display.py's _get_cute_tool_message() fallback renderer writes
// (`┊ ⚡ {name:9} {preview}  {duration}s`) so gateway/ui/parse-stdout.ts can
// hand these lines to the shared parseHermesStdoutLine() parser.
const COMPACT_TOOL_NAME_WIDTH = 9;
const COMPACT_TOOL_PREVIEW_MAX_CHARS = 120;
const COMPACT_ASSISTANT_PREVIEW_MAX_CHARS = 200;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseNonNegativeNumber(value: unknown, fallback: number): number {
  const parsed = typeof value === "number"
    ? value
    : typeof value === "string"
      ? Number.parseFloat(value)
      : Number.NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, parsed);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

// myrmidon(PERF-DIET-K): the session-key generation the board decided for this
// run (see server/src/myrmidon/session-generations/ there). The board writes
// `sessionGeneration` into the run's adapter config only once an issue-scoped
// session has passed its threshold; a missing value, an unreadable one and the
// first generation all read as 1, which leaves the session key byte-for-byte
// the vendor's — the default behaviour is unchanged.
export function readSessionGeneration(value: unknown): number {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number.parseInt(value.trim(), 10)
        : Number.NaN;
  if (!Number.isFinite(parsed) || parsed <= 1) return 1;
  return Math.floor(parsed);
}

function normalizeSessionKeyStrategy(value: unknown): SessionKeyStrategy {
  const raw = asString(value, "issue").trim().toLowerCase();
  if (raw === "agent" || raw === "run" || raw === "none") return raw;
  return "issue";
}

function normalizeBaseUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const normalizedPath = url.pathname.replace(/\/+$/, "") || "/";
    if (
      url.port === DEFAULT_HERMES_DASHBOARD_PORT &&
      HERMES_DASHBOARD_API_PATHS.has(normalizedPath)
    ) {
      url.pathname = "/api";
    } else {
      url.pathname = url.pathname.replace(/\/+$/, "");
    }
    url.search = "";
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

function apiUrl(baseUrl: URL, path: string): string {
  const base = baseUrl.toString().replace(/\/+$/, "");
  return `${base}${path}`;
}

function issueIdFromContext(ctx: AdapterExecutionContext): string | null {
  return nonEmpty(ctx.context.taskId) ?? nonEmpty(ctx.context.issueId);
}

function sessionFingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

/**
 * The session key strategy a run actually uses.
 *
 * Alex 06.11, clarified 14.11: developers get no Hindsight memory; the task session
 * continues between runs (strategy `issue`); never an agent-wide session.
 *
 * The board sets `developerOnlyTaskSession` (derived from the agent, never from the card)
 * for developer runs. Developers respect the session key strategy from the card (`issue`,
 * `run`, `none`); `agent` is replaced with `issue`.
 *
 * Kept in step with `resolveDeveloperSessionKeyStrategy` in @myrmidon/shared,
 * which this package deliberately does not import.
 */
export function resolveEffectiveSessionKeyStrategy(input: {
  configuredStrategy: SessionKeyStrategy;
  developerOnlyTaskSession?: boolean;
}): SessionKeyStrategy {
  if (input.developerOnlyTaskSession !== true) return input.configuredStrategy;
  if (input.configuredStrategy === "run" || input.configuredStrategy === "none") {
    return input.configuredStrategy;
  }
  return "issue";
}

export function resolveSessionKey(input: {
  strategy: SessionKeyStrategy;
  companyId: string;
  agentId: string;
  runId: string;
  issueId: string | null;
  /**
   * myrmidon(PERF-DIET-K): the issue-scoped session generation. The board
   * raises it once the session passes its age/activity threshold (and, since
   * OPE-6168, after a provider input-overflow failure), so a task's
   * conversation stays bounded. Only the issue strategy carries it; generation
   * 1 keeps the key without a suffix, so nothing changes until it is crossed.
   */
  generation?: number | null;
}): string | null {
  if (input.strategy === "none") return null;
  if (input.strategy === "agent") {
    return `paperclip:company:${input.companyId}:agent:${input.agentId}`;
  }
  if (input.strategy === "run") {
    return `paperclip:run:${input.runId}`;
  }
  const issuePart = input.issueId ? `issue:${input.issueId}` : `run:${input.runId}`;
  // myrmidon(PERF-DIET-K): the generation suffix applies to an issue-scoped
  // key only — the no-issue fallback is this attempt's own run and is never
  // resumed, so it has no history to bound.
  const generation = readSessionGeneration(input.generation);
  const generationPart = input.issueId && generation > 1 ? `:g${generation}` : "";
  return `paperclip:company:${input.companyId}:agent:${input.agentId}:${issuePart}${generationPart}`;
}

function stringifyForLog(value: unknown, maxChars = 4_000): string {
  const text = JSON.stringify(value);
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}... [truncated ${text.length - maxChars} chars]`;
}

function sanitizeSensitiveText(value: string): string {
  return value
    .replace(BEARER_TOKEN_PATTERN, "Bearer [redacted]")
    .replace(HERMES_SESSION_KEY_HEADER_PATTERN, "$1[redacted]")
    .replace(PAPERCLIP_SESSION_KEY_PATTERN, "[redacted-session-key]");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function createTextRedactor(secrets: Array<string | null | undefined>): TextRedactor {
  const exactSecrets = [...new Set(secrets.filter((secret): secret is string => typeof secret === "string" && secret.length >= 4))]
    .sort((a, b) => b.length - a.length)
    .map((secret) => ({
      secret,
      regex: new RegExp(escapeRegExp(secret), "g"),
    }));

  return (value: string) => {
    let result = sanitizeSensitiveText(value);
    for (const entry of exactSecrets) {
      result = result.replace(entry.regex, `[redacted len=${entry.secret.length}]`);
    }
    return result;
  };
}

function redactForLog(value: unknown, keyPath: string[] = [], depth = 0, redactText: TextRedactor = sanitizeSensitiveText): unknown {
  const key = keyPath[keyPath.length - 1] ?? "";
  if (typeof value === "string") {
    if (SENSITIVE_KEY_PATTERN.test(key)) return `[redacted len=${value.length}]`;
    const sanitized = redactText(value);
    return sanitized.length > 500
      ? `${sanitized.slice(0, 500)}... [truncated ${sanitized.length - 500} chars]`
      : sanitized;
  }
  if (value == null || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    if (depth > 5) return "[array-truncated]";
    return value.slice(0, 40).map((entry, index) => redactForLog(entry, [...keyPath, String(index)], depth + 1, redactText));
  }
  if (typeof value === "object") {
    if (depth > 5) return "[object-truncated]";
    const out: Record<string, unknown> = {};
    for (const [entryKey, entryValue] of Object.entries(value as Record<string, unknown>).slice(0, 80)) {
      out[entryKey] = redactForLog(entryValue, [...keyPath, entryKey], depth + 1, redactText);
    }
    return out;
  }
  return redactText(String(value));
}

function parseHeaders(value: unknown): Record<string, string> {
  const source =
    typeof value === "string" && value.trim().length > 0
      ? (() => {
          try {
            return JSON.parse(value);
          } catch {
            return {};
          }
        })()
      : value;
  const parsed = parseObject(source);
  const headers: Record<string, string> = {};
  for (const [key, entry] of Object.entries(parsed)) {
    const normalized = key.trim();
    if (!normalized || CRITICAL_HEADERS.has(normalized.toLowerCase())) continue;
    if (typeof entry === "string") headers[normalized] = entry;
  }
  return headers;
}

function buildHeaders(input: {
  apiKey: string;
  sessionKey: string | null;
  runId: string;
  // myrmidon(OPE-10602): the board's own run id (always ctx.runId, never
  // modelAttemptId). The hermes gateway binds this header's value as
  // $PAPERCLIP_RUN_ID for the run's children, so agents mutate the board
  // under the heartbeat_runs row this run actually owns.
  paperclipRunId?: string;
  extraHeaders: Record<string, string>;
  accept: string;
  contentType?: string;
}): Record<string, string> {
  return {
    ...input.extraHeaders,
    Authorization: `Bearer ${input.apiKey}`,
    Accept: input.accept,
    ...(input.contentType ? { "Content-Type": input.contentType } : {}),
    "Idempotency-Key": input.runId,
    ...(input.paperclipRunId ? { "X-Paperclip-Run-Id": input.paperclipRunId } : {}),
    ...(input.sessionKey ? { "X-Hermes-Session-Key": input.sessionKey } : {}),
  };
}

function buildInput(
  ctx: AdapterExecutionContext,
  paperclipApiUrl: string | null,
  idempotencyRunId: string,
  previousDigests?: Record<string, string> | null,
): {
  text: string;
  sections: Record<string, string | null | undefined>;
  wakeBlockDigests: Record<string, string>;
} {
  // Stable session keys (issue/agent strategy) resume the same remote Hermes
  // conversation across runs; a stored session id from a prior run means that
  // conversation already received the task brief, so pick the compact
  // task-context variant under the shared resume rules.
  const sessionKeyStrategy = resolveEffectiveSessionKeyStrategy({
    configuredStrategy: normalizeSessionKeyStrategy(ctx.config.sessionKeyStrategy),
    developerOnlyTaskSession: ctx.config.developerOnlyTaskSession === true,
  });
  // A run with effective strategy "run" never resumes: it gets the full
  // task brief, whatever session id the board still has stored.
  const resumedSession =
    (sessionKeyStrategy === "issue" || sessionKeyStrategy === "agent") &&
    Boolean(nonEmpty(ctx.runtime?.sessionId));
  const sessionHandoff = nonEmpty(ctx.context.paperclipSessionHandoffMarkdown);
  const isCompacted = Boolean(sessionHandoff);
  const effectivePreviousDigests = resumedSession && !isCompacted ? (previousDigests ?? null) : null;
  const outDigests: Record<string, string> = {};

  const rawTaskMarkdown = nonEmpty(selectPaperclipTaskMarkdown(ctx.context, {
    // A compaction handoff starts a fresh provider context: restore the full
    // task brief even though the transport still reports a resumed session.
    resumedSession: resumedSession && !isCompacted,
  }));
  let taskMarkdown = rawTaskMarkdown;
  if (rawTaskMarkdown) {
    const delta = renderWakeBlockDelta({ taskMarkdown: rawTaskMarkdown }, effectivePreviousDigests);
    taskMarkdown = delta.blocks.taskMarkdown ?? rawTaskMarkdown;
    Object.assign(outDigests, delta.digests);
  }

  const wakePrompt = renderPaperclipWakePrompt(ctx.context.paperclipWake, {
    conversationMode: ctx.context.conversationMode === true,
    // The task-context markdown is the authoritative brief on this lane; keep
    // the wake prompt's description copy out so the prompt carries it once.
    suppressIssueDescription: Boolean(rawTaskMarkdown),
    // myrmidon(WAKE-HISTORY): how much task history the wake carries — the
    // card's wakeHistory, else by session strategy (run | none: summary only).
    // The effective strategy decides, so a developer run forced to "run"
    // (WAKE-9) gets the summary even when its card still says issue/agent.
    wakeHistory: resolvePaperclipWakeHistoryMode({ ...ctx.config, sessionKeyStrategy }),
    previousDigests: effectivePreviousDigests,
    outDigests,
  });
  const wakePayloadJson = stringifyPaperclipWakePayload(ctx.context.paperclipWake, {
    omitIssueDescription: Boolean(rawTaskMarkdown),
  });
  const issueWorkMode = readPaperclipIssueWorkModeFromContext(ctx.context);
  // myrmidon(1.6.5 PROMPT-BUDGET A): the identity/contract head of the input,
  // measured as its own prompt section.
  const identityContract = [
    `You are ${ctx.agent.name}, an AI agent employee in a Myrmidon-managed company.`,
    "",
    "Myrmidon runtime identity:",
    `- Agent ID: ${ctx.agent.id}`,
    `- Company ID: ${ctx.agent.companyId}`,
    // myrmidon(G4): this attempt's own ctx.runId (passed in as
    // idempotencyRunId) — see the idempotencyKey comment in execute() for
    // why it is never ctx.context.retryOfRunId.
    `- Run ID: ${idempotencyRunId}`,
    ...(paperclipApiUrl
      ? [
          `- Paperclip API URL: ${paperclipApiUrl} (as configured for the Hermes host; if curl from inside this run fails with empty reply/403, fall back to the \`$PAPERCLIP_API_URL\` env var instead of treating the board as down)`,
        ]
      : []),
    ...(issueWorkMode ? [`- Issue work mode: ${issueWorkMode}`] : []),
    "",
    ...(ctx.context.conversationMode === true || isPaperclipRecoveryWakePayload(ctx.context.paperclipWake)
      ? []
      : [
          "Execution contract:",
          "- Take concrete action in this run when the task is actionable.",
          "- Do not stop at a plan unless the issue asks for planning only.",
          "- Leave durable progress and update the issue to a clear final disposition.",
          "- Use X-Paperclip-Run-Id on mutating Paperclip API requests when a Paperclip API key is available.",
          "",
        ]),
  ].join("\n");
  const wakePayloadBlock = wakePayloadJson
    ? ["Structured wake payload JSON:", "```json", wakePayloadJson, "```"].join("\n")
    : null;
  const lines = [
    identityContract,
    wakePrompt,
    ...(sessionHandoff ? ["", sessionHandoff] : []),
    ...(taskMarkdown ? ["", taskMarkdown] : []),
    ...(wakePayloadBlock ? ["", wakePayloadBlock] : []),
  ];
  return {
    text: lines.filter((line) => line !== null && line !== undefined).join("\n").trim(),
    // myrmidon(1.6.5 PROMPT-BUDGET A): the raw prompt sections, returned so
    // buildRunBody can measure them together with the sections it owns
    // (instructions, configuredInput) in one pass. They partition the input
    // text almost exactly — only inter-section newlines are unaccounted for.
    sections: {
      identityContract,
      wakePrompt,
      sessionHandoff,
      taskMarkdown,
      wakePayloadJson: wakePayloadBlock,
    },
    wakeBlockDigests: outDigests,
  };
}

// myrmidon(G4): translate the M1 reasoning-effort card field into the
// `model_options.reasoning.effort` shape /v1/runs accepts (api_server.py's
// _request_reasoning_config); hermes itself ignores an effort it does not
// recognize, so this does not duplicate HERMES_REASONING_EFFORTS validation.
function buildModelOptions(config: Record<string, unknown>): Record<string, unknown> | undefined {
  const { reasoningEffort } = readHermesCardModels(config);
  return reasoningEffort ? { reasoning: { effort: reasoningEffort } } : undefined;
}

// myrmidon(CONTAINER-GITHUB-WRITE): the run-bound GitHub broker capability
// (broker URL + `github_credentials` runtime-tools token) heartbeat wrote into
// ctx.config.env. null when the run is in host-GitHub mode or the board has no
// managed GitHub identity — the request then simply carries no `github_broker`
// field, and the gateway runs without managed GitHub credentials, exactly as
// before this change. Values are validated as strings; the URL is passed
// through unchanged because it is board-configured (the same origin the bot
// container already reaches for PAPERCLIP_API_URL), not agent-supplied.
function buildGitHubBrokerField(
  config: Record<string, unknown>,
): { broker_url: string; capability: string } | undefined {
  const env = parseObject(config.env);
  const brokerUrl = asString(env[GITHUB_BROKER_URL_ENV_KEY], "").trim();
  const capability = asString(env[GITHUB_BROKER_TOKEN_ENV_KEY], "").trim();
  if (!brokerUrl || !capability) return undefined;
  return { broker_url: brokerUrl, capability };
}

// myrmidon(1.6.5 BOT-DISK-H5a, contract C6): the `workspace` field of a
// /v1/runs request — `{key, repo, baseRef?, branch?}` — from which the gateway runs
// `myr-ws open` before the model starts. The shapes mirror
// `runWorkspaceFieldSchema` of @myrmidon/shared (this package does not
// depend on it; execute.test.ts checks the output against the real schema).
// key: the board identifier of the run's issue; repo: `owner/name` derived
// from the project workspace's repo URL (github.com only: https, ssh:// or scp-like
// form, userinfo/.git stripped); baseRef: the workspace's repoRef when it is a
// valid git ref. A task without a usable repository or issue key yields
// undefined — the field is then absent and the bot works in /scratch.
// myrmidon(1.6.5-BOT-DISK-H4b): when the project workspace gives no usable
// repository, `context.paperclipBotDiskDefaultRepo` (the server copies
// general.botDisk.defaultRepo there, `owner/name`) is the fallback.
const WS_ISSUE_KEY_RE = /^[A-Z][A-Z0-9]*-[0-9]+$/;
const WS_REPO_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WS_GIT_REF_RE = /^[^\s~^:?*[\]\\]+$/;

function deriveWorkspaceRepoName(repoUrl: string): string | null {
  // Only github.com is accepted (myr-ws fetches from github.com): any other
  // host, including look-alikes such as github.com.evil.example, yields null.
  let path: string | null = null;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(repoUrl);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(repoUrl)) {
    try {
      const url = new URL(repoUrl);
      if (url.protocol !== "https:" && url.protocol !== "ssh:") return null;
      if (url.hostname.toLowerCase() !== "github.com") return null;
      path = url.pathname;
    } catch {
      return null;
    }
  } else if (scp) {
    if (scp[1].toLowerCase() !== "github.com") return null;
    path = scp[2];
  }
  if (!path) return null;
  const parts = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").split("/");
  if (parts.length !== 2) return null;
  const name = parts.join("/");
  return WS_REPO_NAME_RE.test(name) ? name : null;
}

function isReviewerWake(context: Record<string, unknown>): boolean {
  const wake = parseObject(context.paperclipWake);
  const stage = parseObject(context.executionStage ?? wake.executionStage);
  const role = asString(stage.wakeRole, "").trim().toLowerCase();
  return role === "reviewer" || role === "verifier";
}

// myrmidon(1.6.9 NO-COPIES-FOR-REVIEWERS-LEADS): an agent that does not write code gets no full task
// copy on ANY wake. The wake reason does not tell: a reviewer is woken with `ci_completed` without
// `wakeRole`, a lead with `auto_slice_queue_shortage` on an epic it executes. The agent is told by its
// role (caste key, `context.paperclipAgentRole`, set by the board) or, as the board has no reviewer role
// and reviewers have `qa`, by the `-review-` / `-reviewer-` / `-verifier-` / `-lead-` part of its name.
const NON_CODING_ROLES = new Set(["reviewer", "verifier", "lead"]);
const NON_CODING_NAME_RE = /(?:^|[-_ ])(?:review|reviewer|verifier|lead)(?:[-_ ]|\d|$)/i;

function isNonCodingAgent(context: Record<string, unknown>, agentName: string): boolean {
  const role = asString(context.paperclipAgentRole, "").trim().toLowerCase();
  return NON_CODING_ROLES.has(role) || NON_CODING_NAME_RE.test(agentName);
}

function buildWorkspaceField(
  context: Record<string, unknown>,
  agentName = "",
): { key: string; repo: string; baseRef?: string; branch?: string } | undefined {
  const wake = parseObject(context.paperclipWake);
  const key = asString(parseObject(wake.issue).identifier, "").trim();
  if (!WS_ISSUE_KEY_RE.test(key)) return undefined;
  // myrmidon(1.6.9, OPE-13410 item 6): a reviewer / verifier wake of an execution stage gets no
  // task copy by default. Every review run used to open a full worktree (~0.5 GB) before the
  // model started; the reviewer reads the PR through `gh pr diff`, `gh pr view` and
  // `gh api repos/<repo>/contents/<path>?ref=<sha>`. A reviewer that really needs files opens a
  // copy itself (`myr-ws open <KEY> <repo> --review`, or without --review to run tests) and closes it
  // after the verdict (`myr-ws close <KEY>`).
  if (isReviewerWake(context) || isNonCodingAgent(context, agentName)) return undefined;
  // The task's own pull request decides the repository and the branch: the project is only the
  // fallback. A PR of one repository on a project bound to another (OPE-7967: PR #82 of
  // myrmidon-deploy under a project of myrmidon) must open the PR's repository on the PR's
  // head branch, not the project's repository on `bot/<KEY>`.
  const pullRequest = parseObject(context.paperclipPullRequest);
  const prRepoRaw = asString(pullRequest.repo, "").trim();
  const prRepo = prRepoRaw && WS_REPO_NAME_RE.test(prRepoRaw) ? prRepoRaw : null;
  const prBranchRaw = asString(pullRequest.headRef, "").trim().replace(/^refs\/heads\//, "");
  const prBranch = prRepo && prBranchRaw && prBranchRaw.length <= 200 && WS_GIT_REF_RE.test(prBranchRaw) && !prBranchRaw.startsWith("-") && !prBranchRaw.includes("..") ? prBranchRaw : "";
  const workspace = parseObject(context.paperclipWorkspace);
  const repoUrl = asString(workspace.repoUrl, "").trim();
  const projectRepo = repoUrl ? deriveWorkspaceRepoName(repoUrl) : null;
  let repo = prRepo ?? projectRepo;
  let usedDefault = false;
  if (!repo) {
    const fallback = asString(context.paperclipBotDiskDefaultRepo, "").trim();
    if (fallback && WS_REPO_NAME_RE.test(fallback)) {
      repo = fallback;
      usedDefault = true;
    }
  }
  if (!repo) return undefined;
  // The ref belongs to the project workspace's own repository, not to the PR's or the fallback one.
  const baseRef = usedDefault || repo !== projectRepo ? "" : asString(workspace.repoRef, "").trim();
  return {
    key,
    repo,
    ...(baseRef && baseRef.length <= 200 && WS_GIT_REF_RE.test(baseRef) ? { baseRef } : {}),
    ...(prBranch ? { branch: prBranch } : {}),
  };
}

// myrmidon(GITHUB-SHARED-IDENTITY): the managed Git launcher, delivered as
// request content (NONCONTAINER-GITHUB-LAUNCHER).
//
// A hermes gateway run has no execution target on the board's side, so
// `prepareGitHubOperationLaunchers` (which stages git/gh/the credential helper
// on a local or SSH target) never reaches it: the gateway may run on another
// host, or in a container whose image the board cannot write into. The gateway
// therefore stages the launcher itself, from the bodies this field carries,
// next to the run's own terminals.
//
// Gated on the broker pair above: the launcher resolves credentials through
// that run's broker capability, so shipping it without one would only stage
// programs that cannot act (and would keep a static token around). Bodies are
// constants, so the field is byte-stable per run and does not disturb the
// Idempotency-Key fingerprint of a replay.
function buildGitHubLauncherField(
  broker: { broker_url: string; capability: string } | undefined,
): { version: number; files: Record<string, string> } | undefined {
  if (!broker) return undefined;
  return githubLauncherPayload();
}

function buildRunBody(
  ctx: AdapterExecutionContext,
  sessionKey: string | null,
  agentInstructionsBundle: string,
  idempotencyRunId: string,
  // myrmidon(1.6.6-HERMES-SKILLS-A): the skills field is computed by the
  // reconcile step (execute) and handed in, so a card cannot forge it through
  // payloadTemplate — same rule as github_broker (set after the spread;
  // `undefined` deletes a forged value and is dropped by JSON serialization).
  paperclipSkillsField: ReturnType<typeof buildPaperclipSkillsField> = undefined,
  generatedIssueRoute = false,
): {
  body: Record<string, unknown>;
  promptBreakdown: PromptBreakdown;
  /** myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): actual char counts per section,
   * computed from the raw strings before measureSections applies its chars/4
   * token heuristic. Needed because the trace schema stores both tokens and
   * chars per section. */
  sectionChars: Record<string, number>;
  wakeBlockDigests: Record<string, string>;
} {
  const paperclipApiUrl = nonEmpty(ctx.config.paperclipApiUrl);
  const payloadTemplate = parseObject(ctx.config.payloadTemplate);
  const configuredInput = nonEmpty(payloadTemplate.input);
  const previousDigests = (ctx.runtime?.sessionParams?.wakeBlockDigests as Record<string, string>) ?? null;
  const builtInput = buildInput(ctx, paperclipApiUrl, idempotencyRunId, previousDigests);
  const input = configuredInput && ctx.context.conversationMode === true
    ? `${configuredInput}\n\n${builtInput.text}`
    : configuredInput ?? builtInput.text;
  const cardInstructions =
    nonEmpty(ctx.config.instructions) ??
    nonEmpty(payloadTemplate.instructions) ??
    "Follow the Myrmidon wake instructions exactly. Do not expose secrets in logs, comments, or final output.";
  // myrmidon(G4): prepend the Myrmidon-managed instructions bundle (the same
  // file hermes_local injects via instructionsFilePath) ahead of the card's
  // own stable instructions string, mirroring local's `agentInstructions +
  // "\n\n---\n\n" + prompt` layering.
  const instructions = agentInstructionsBundle
    ? `${agentInstructionsBundle.trim()}\n\n---\n\n${cardInstructions}`
    : cardInstructions;
  // myrmidon(G4): per-run model/provider/reasoning override from the agent
  // card (api_server.py's _request_agent_overrides); payloadTemplate is
  // spread first so these first-class fields take precedence over it.
  const model = nonEmpty(ctx.config.model);
  const provider = nonEmpty(ctx.config.provider);
  const modelOptions = buildModelOptions(ctx.config);
  const fallbackModels = provider ? readGatewayFallbackModels(ctx.config) : [];
  const modelAttemptId = nonEmpty(ctx.config.modelAttemptId);
  const fallbackModelEntries = fallbackModels
    .map((fallbackModel) => ({ provider, model: fallbackModel }))
    .filter((entry): entry is { provider: string; model: string } => Boolean(entry.provider));
  // myrmidon(CONTAINER-GITHUB-WRITE): the run-bound GitHub broker capability.
  // Assigned after the payloadTemplate spread so a card cannot forge a
  // capability: only the env the server itself wrote into runtimeConfig.env
  // is forwarded, and the key is set unconditionally — `undefined` deletes a
  // payloadTemplate-forged value and is dropped by JSON serialization — so
  // an absent pair leaves the body without the field entirely (see
  // buildGitHubBrokerField).
  const githubBroker = buildGitHubBrokerField(ctx.config);
  // myrmidon(1.6.5 BOT-DISK-H5a): same discipline for the `workspace` field —
  // derived from the run context only, set after the spread (a card cannot
  // forge it), `undefined` when the task has no repository.
  const workspaceField = ctx.context.paperclipOfflineBotWorkspace ?? buildWorkspaceField(ctx.context, ctx.agent.name);
  // myrmidon(GITHUB-SHARED-IDENTITY): same forgery rule as github_broker —
  // set unconditionally after the payloadTemplate spread, so a card's attempt
  // to inject launcher content is deleted (`undefined` drops the key); only
  // this builder decides (see buildGitHubLauncherField).
  const githubLauncher = buildGitHubLauncherField(githubBroker);
  const runKeyEnv = nonEmpty(ctx.context.runScopedGatewayKeyEnv);
  const modelCredential = runKeyEnv ? nonEmpty(parseObject(ctx.config.env)[runKeyEnv]) : null;
  if (runKeyEnv && !modelCredential) throw new Error("Run gateway credential is unavailable");
  const body: Record<string, unknown> = {
    ...payloadTemplate,
    // A previous response can import old history even when session_id wins routing.
    ...(generatedIssueRoute ? { previous_response_id: undefined, conversation_history: undefined } : {}),
    input,
    instructions,
    ...(sessionKey ? { session_id: sessionKey } : {}),
    ...(model ? { model } : {}),
    ...(provider ? { provider } : {}),
    ...(modelOptions ? { model_options: modelOptions } : {}),
    ...(fallbackModelEntries.length ? { fallback_model: fallbackModelEntries } : {}),
    ...(modelAttemptId ? { model_attempt_id: modelAttemptId } : {}),
    github_broker: githubBroker,
    workspace: workspaceField,
    github_launcher: githubLauncher,
    model_credential: modelCredential ? { api_key: modelCredential } : undefined,
    // myrmidon(1.6.6-HERMES-SKILLS-A): Myrmidon-managed skills for the run's
    // profile (see the buildRunBody signature note); the gateway image's
    // run-scoped-skills patch materializes them before the agent starts.
    paperclip_skills: paperclipSkillsField,
  };
  // myrmidon(1.6.5 PROMPT-BUDGET A): extend buildInput's per-section
  // breakdown with the sections buildRunBody owns. `instructionsBundle` and
  // `cardInstructions` are measured separately (the bundle dominates and is
  // the first optimization target); the wire `instructions` field is their
  // join. A configured payloadTemplate input replaces the assembled input
  // text, so its sections are replaced by `configuredInput` rather than
  // summed with them. `total` is measured against the serialized run body
  // itself so it covers the JSON envelope, payloadTemplate extras and the
  // broker field too; section estimates cover only their own text, so the
  // parts need not sum exactly to `total` (unlike the joined-less contract,
  // where total is the exact parts sum).
  const sectionsForMeasurement: Record<string, string | null | undefined> = {
    instructionsBundle: agentInstructionsBundle,
    cardInstructions,
    ...(configuredInput && ctx.context.conversationMode === true
      ? // conversation mode appends the assembled input after the configured
        // input, so both are on the wire and both are measured.
        { ...builtInput.sections, configuredInput }
      : configuredInput
        ? // a configured input replaces the assembled input text: measuring
          // both would double-count a prompt only one of which was sent.
          { configuredInput }
        : builtInput.sections),
  };
  const promptBreakdown = measureSections(sectionsForMeasurement, {
    joined: JSON.stringify(body),
  });
  // myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): actual char counts per section.
  // Computed from the raw strings so the trace can store both tokens (from
  // measureSections' chars/4 heuristic) and actual chars per section.
  const sectionChars: Record<string, number> = {};
  for (const [name, value] of Object.entries(sectionsForMeasurement)) {
    if (typeof value === "string" && value.length > 0) {
      sectionChars[name] = value.length;
    }
  }
  return { body, promptBreakdown, sectionChars, wakeBlockDigests: builtInput.wakeBlockDigests };
}

async function readResponseJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

function classifyHttpError(status: number): { code: string; family: AdapterExecutionResult["errorFamily"] | null } {
  if (status === 401 || status === 403) return { code: "hermes_gateway_auth_failed", family: null };
  if (status === 404) return { code: "hermes_gateway_runs_unsupported", family: null };
  // myrmidon(G4): the idempotency store rejects a reused Idempotency-Key whose
  // request body fingerprint does not match the original (api_server_runs.py
  // _replay_or_conflict); distinct from a plain protocol error so it is
  // diagnosable instead of silently falling into the generic bucket.
  if (status === 409) return { code: "hermes_gateway_idempotency_conflict", family: null };
  if (status === 429) return { code: "hermes_gateway_rate_limited", family: "transient_upstream" };
  if (status >= 500) return { code: "hermes_gateway_upstream_error", family: "transient_upstream" };
  return { code: "hermes_gateway_protocol_error", family: null };
}

function fetchFailureMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const cause = err instanceof Error ? (err as { cause?: unknown }).cause : null;
  if (!cause || typeof cause !== "object") return message;

  const causeRecord = cause as { code?: unknown; message?: unknown };
  const causeMessage = typeof causeRecord.message === "string" ? causeRecord.message : "";
  const causeCode = typeof causeRecord.code === "string" ? causeRecord.code : "";
  if (!causeMessage || causeMessage === message) return causeCode ? `${message} (${causeCode})` : message;
  return causeCode ? `${message} (${causeCode}: ${causeMessage})` : `${message} (${causeMessage})`;
}

async function fetchJson(input: RequestInfo | URL, init: RequestInit): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(input, init);
  } catch (err) {
    const fetchErr = new Error(`Hermes gateway request failed: ${fetchFailureMessage(err)}`) as HermesHttpError;
    fetchErr.code = "hermes_gateway_connect_failed";
    // myrmidon(G4): keep fetch()'s own thrown error reachable as `.cause` —
    // it is an AbortError/TimeoutError DOMException when `init.signal` cut
    // the request off, or (fetchFailureMessage's shape) a network error
    // whose own `.cause` carries a code like ECONNREFUSED — so a caller that
    // needs to tell "cut off by our own signal" apart from "Hermes is
    // genuinely unreachable" does not have to string-match the message. See
    // execute()'s create-request handling.
    fetchErr.cause = err;
    throw fetchErr;
  }
  const body = await readResponseJson(response);
  if (!response.ok) {
    const classified = classifyHttpError(response.status);
    const err = new Error(`Hermes gateway HTTP ${response.status}`) as HermesHttpError;
    err.status = response.status;
    err.code = classified.code;
    err.retryNotBefore = response.headers.get("retry-after");
    err.body = body;
    throw err;
  }
  return body;
}

function extractRunId(value: unknown): string | null {
  const record = asRecord(value);
  return nonEmpty(record?.run_id) ?? nonEmpty(record?.runId) ?? nonEmpty(record?.id);
}

function eventNameFromData(data: unknown, fallback: string | null): string | null {
  const record = asRecord(data);
  return nonEmpty(record?.event) ?? nonEmpty(record?.type) ?? fallback;
}

function parseJsonData(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return { text: data };
  }
}

export function parseSseFramesForTest(buffer: string): { frames: SseFrame[]; rest: string } {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const frames: SseFrame[] = [];
  let offset = 0;
  while (true) {
    const idx = normalized.indexOf("\n\n", offset);
    if (idx < 0) break;
    const rawFrame = normalized.slice(offset, idx);
    offset = idx + 2;
    let event: string | null = null;
    const dataLines: string[] = [];
    for (const line of rawFrame.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        event = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trimStart());
      }
    }
    if (dataLines.length > 0) frames.push({ event, data: dataLines.join("\n") });
  }
  return { frames, rest: normalized.slice(offset) };
}

function createExecutionState(runId: string): ExecutionState {
  let resolveTerminal!: (state: TerminalState) => void;
  const terminalPromise = new Promise<TerminalState>((resolve) => {
    resolveTerminal = resolve;
  });
  return {
    runId,
    outputChunks: [],
    lastEventName: null,
    terminal: null,
    resolveTerminal,
    terminalPromise,
    deltaLineBuffer: "",
    toolPreviews: new Map(),
    toolResultCharsAccum: 0,
    toolResultTokensAccum: 0,
    lastRuntimeProgressAt: null,
    lastEventAtMs: Date.now(),
    modelResponseStarted: false,
    guardToolArguments: new Map(),
    guardModelTurnObserved: false,
    guardPendingToolCalls: 0,
    toolFailureRepeat: createToolFailureRepeatTracker(),
    runGuardHintSent: null,
    runGuardHintStopEmitted: false,
    runGuardWrapUpHintSent: false,
  };
}

function markTerminal(state: ExecutionState, terminal: TerminalState): void {
  if (state.terminal) return;
  state.terminal = terminal;
  state.resolveTerminal(terminal);
}

function extractStatus(value: unknown): string | null {
  const record = asRecord(value);
  return nonEmpty(record?.status)?.toLowerCase() ?? null;
}

function extractOutput(value: unknown): string | null {
  const record = asRecord(value);
  if (!record) return null;
  const direct =
    nonEmpty(record.output) ??
    nonEmpty(record.result) ??
    nonEmpty(record.text) ??
    nonEmpty(record.summary) ??
    nonEmpty(record.message);
  if (direct) return direct;
  const nested = asRecord(record.data) ?? asRecord(record.payload);
  return nested ? extractOutput(nested) : null;
}

// myrmidon(G4): --- compact progress logging (gateway-parity-gap.md #25) ---

function padRight(value: string, width: number): string {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

function truncateForLog(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 1))}…`;
}

/** Unlike nonEmpty(), this never trims: a delta chunk's own leading/trailing
 * whitespace (in particular a trailing "\n" ending a line) is exactly what
 * flushCompactDeltaLines()'s line splitting depends on. */
function rawDeltaText(record: Record<string, unknown> | null): string {
  const raw = record?.delta ?? record?.text_delta;
  return typeof raw === "string" ? raw : "";
}

function toolNameFromEvent(record: Record<string, unknown> | null): string {
  return nonEmpty(record?.tool) ?? nonEmpty(record?.tool_name) ?? nonEmpty(record?.name) ?? "tool";
}

function toolPreviewFromEvent(record: Record<string, unknown> | null, redactText: TextRedactor): string {
  const preview = nonEmpty(record?.preview) ?? nonEmpty(record?.detail) ?? "";
  if (!preview) return "";

  // Tool arguments may contain arbitrary secrets; redact structured values by
  // key before rendering the preview into persistent run logs.
  try {
    const parsed: unknown = JSON.parse(preview);
    if (parsed !== null && typeof parsed === "object") {
      return redactText(JSON.stringify(redactForLog(parsed, [], 0, redactText)));
    }
  } catch {
    // Keep non-JSON previews, while still applying the text redactor below.
  }
  return redactText(preview);
}

function toolDurationSeconds(record: Record<string, unknown> | null): number | null {
  const raw = record?.duration ?? record?.duration_s ?? record?.elapsed_s ?? record?.elapsed;
  const parsed = typeof raw === "number" ? raw : typeof raw === "string" ? Number.parseFloat(raw) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function toolHasError(record: Record<string, unknown> | null): boolean {
  const error = record?.error;
  if (error == null || error === false) return false;
  if (typeof error === "string") return error.trim().length > 0;
  return true;
}

/** Same field fallback chain as gateway/ui/parse-stdout.ts's reasoning extractor. */
function extractReasoningPreview(record: Record<string, unknown> | null): string {
  if (!record) return "";
  const direct =
    nonEmpty(record.reasoning) ??
    nonEmpty(record.reasoning_text) ??
    nonEmpty(record.thinking) ??
    nonEmpty(record.text) ??
    nonEmpty(record.summary) ??
    nonEmpty(record.content);
  if (direct) return direct;
  const nested = asRecord(record.data) ?? asRecord(record.payload);
  return nested ? extractReasoningPreview(nested) : "";
}

/** myrmidon(G4): remembers a tool.started preview so the matching tool.completed
 * (which carries none on the wire) can still render a rich [done] line — see
 * ExecutionState.toolPreviews and formatCompactToolCompletedLine. */
function pushToolPreview(state: ExecutionState, name: string, preview: string): void {
  const queue = state.toolPreviews.get(name);
  if (queue) {
    queue.push(preview);
  } else {
    state.toolPreviews.set(name, [preview]);
  }
}

/** myrmidon(G4): FIFO pop — concurrent tool batches (agent/tool_executor.py's
 * execute_tool_calls_concurrent) can have more than one call to the same tool
 * name in flight; the wire protocol gives us no call id to pair start/complete
 * precisely, so call order is the best available approximation. Empty when no
 * matching tool.started was ever observed (e.g. a reconnect mid-call). */
function popToolPreview(state: ExecutionState, name: string): string {
  const queue = state.toolPreviews.get(name);
  return queue?.shift() ?? "";
}

function pushGuardToolArguments(state: ExecutionState, name: string, args: unknown): void {
  const queue = state.guardToolArguments.get(name);
  if (queue) queue.push(args);
  else state.guardToolArguments.set(name, [args]);
}

function popGuardToolArguments(state: ExecutionState, name: string): unknown {
  const queue = state.guardToolArguments.get(name);
  if (!queue) return undefined;
  const args = queue.shift();
  if (queue.length === 0) state.guardToolArguments.delete(name);
  return args;
}

// myrmidon(RUN-GUARD-HINT): part B — the adapter renders the guard's single
// hint-before-stop decision as one correction message queued into the running
// agent dialog (POST /v1/runs/{id}/steer), using the epic's phrasing. The hint
// fires exactly once per run (RunGuard refuses to hint the same reason twice
// and state.runGuardHintSent blocks a second steer).
// The text itself is in @myrmidon/adapter-utils/run-guard-hint, shared with the
// omp adapter; it is re-exported here for the callers and tests of this module.
export { buildRunGuardHintMessage, type RunGuardHintReason };

async function sendRunGuardHint(input: {
  ctx: AdapterExecutionContext;
  state: ExecutionState;
  baseUrl: URL;
  headers: Record<string, string>;
  redactText: TextRedactor;
  hint: {
    reason: RunGuardHintReason;
    tool?: string;
    repeatCount?: number;
    modelCalls?: number;
    remaining?: number;
    callPreview?: string;
    errorText?: string | null;
  };
}): Promise<void> {
  const message = buildRunGuardHintMessage(input.hint);
  try {
    await fetchJson(apiUrl(input.baseUrl, `/v1/runs/${encodeURIComponent(input.state.runId)}/steer`), {
      method: "POST",
      headers: input.headers,
      body: JSON.stringify({ input: message }),
    });
    await input.ctx.onLog(
      "stdout",
      `[hermes-gateway] run guard hint delivered (${input.hint.reason})\n`,
    );
  } catch (err) {
    // The hint is advisory: a failed steer must not fail the run.
    await input.ctx.onLog(
      "stderr",
      `[hermes-gateway] run guard hint delivery failed: ${redactErrorMessage(err, input.redactText)}\n`,
    );
  }
}

// myrmidon(RUN-GUARD-HINT) part B: a run that was hinted and then reached a
// final stop (the guard stopped it, or the run ended non-completed after the
// correction) records the hint reason in resultJson for the part-D
// measurement and emits a run-log event for debugging. Shared across the
// cancelled, timeout, and terminal-result exit paths.
async function emitRunGuardHintStopIfNeeded(input: {
  ctx: AdapterExecutionContext;
  state: ExecutionState;
  outcome: TerminalState | "cancelled" | "timeout";
}): Promise<{ reason: RunGuardHintReason } | null> {
  const { ctx, state, outcome } = input;
  if (!state.runGuardHintSent) return null;
  const isStoppedOrNonCompleted =
    Boolean(ctx.runGuard?.stopped) ||
    outcome === "cancelled" ||
    outcome === "timeout" ||
    outcome.status !== "completed";
  if (!isStoppedOrNonCompleted) return null;

  const runGuardHint = { reason: state.runGuardHintSent.reason };
  if (!state.runGuardHintStopEmitted) {
    state.runGuardHintStopEmitted = true;
    await ctx.onEvent?.({
      eventType: "run_guard_hint_stop",
      stream: "system",
      level: "warn",
      message: `Run stopped after run guard hint (${runGuardHint.reason})`,
      payload: {
        runGuardHint: { reason: runGuardHint.reason },
        runGuardStopReason: ctx.runGuard?.stopReason ?? runGuardHint.reason,
      },
    });
    await ctx.onLog(
      "stderr",
      `[hermes-gateway] run guard stop after hint (${runGuardHint.reason})\n`,
    );
  }
  return runGuardHint;
}

async function observeModelTurn(input: {
  ctx: AdapterExecutionContext;
  state: ExecutionState;
  baseUrl: URL;
  headers: Record<string, string>;
  redactText: TextRedactor;
}): Promise<void> {
  const { ctx, state } = input;
  if (!ctx.runGuard || state.guardModelTurnObserved) return;
  state.guardModelTurnObserved = true;
  // myrmidon(RUN-GUARD-LOOPS): a stopped guard keeps answering stop; report the
  // stop once, on the call that made it.
  const alreadyStopped = ctx.runGuard.stopped;
  const decision = ctx.runGuard.modelCall();
  if (decision.stop && !alreadyStopped) await ctx.onRunGuardStop?.(decision.reason!);
  else if (!decision.stop && decision.hint && typeof decision.hint.remaining === "number") {
    // myrmidon(OPE-12799): the wrap-up message before the call limit; see
    // ExecutionState.runGuardWrapUpHintSent.
    if (!state.runGuardWrapUpHintSent) {
      state.runGuardWrapUpHintSent = true;
      await sendRunGuardHint({ ...input, hint: decision.hint });
    }
  } else if (!decision.stop && decision.hint && !state.runGuardHintSent) {
    state.runGuardHintSent = { reason: decision.hint.reason };
    await sendRunGuardHint({ ...input, hint: decision.hint });
  }
}

async function observeRunGuardEvent(input: {
  ctx: AdapterExecutionContext;
  state: ExecutionState;
  eventName: string | null;
  record: Record<string, unknown> | null;
  baseUrl: URL;
  headers: Record<string, string>;
  redactText: TextRedactor;
}): Promise<void> {
  const { ctx, state, eventName, record } = input;
  const guard = ctx.runGuard;
  if (!guard) return;
  if (eventName === "tool.started") {
    state.guardPendingToolCalls += 1;
    if (state.guardPendingToolCalls === 1) {
      guard.pauseIdle();
    }
    await observeModelTurn(input);
    const name = toolNameFromEvent(record);
    const args = record?.input ?? record?.arguments ?? record?.preview;
    if (args !== undefined) pushGuardToolArguments(state, name, args);
    // myrmidon(RUN-GUARD-LOOPS): the call is classified (read-only or not) and
    // counted; a long read-only streak or a thrice-repeated read stops the run.
    // The wire event carries only the tool name and a short preview of the
    // primary argument, which is all the guard hashes or inspects.
    const alreadyStopped = guard.stopped;
    const decision = guard.toolStarted(name, args);
    if (decision.stop && !alreadyStopped) await ctx.onRunGuardStop?.(decision.reason!);
    else if (!decision.stop && decision.hint && !state.runGuardHintSent) {
      state.runGuardHintSent = { reason: decision.hint.reason };
      await sendRunGuardHint({ ...input, hint: decision.hint });
    }
    return;
  }
  if (eventName === "tool.completed") {
    state.guardPendingToolCalls = Math.max(0, state.guardPendingToolCalls - 1);
    if (state.guardPendingToolCalls === 0) {
      guard.resumeIdle();
    }
    const name = toolNameFromEvent(record);
    const args = popGuardToolArguments(state, name);
    const alreadyStopped = guard.stopped;
    const decision = toolHasError(record)
      ? guard.toolFailure(name, args)
      : guard.toolSuccess();
    if (decision.stop && !alreadyStopped) await ctx.onRunGuardStop?.(decision.reason!);
    if (state.guardPendingToolCalls === 0) state.guardModelTurnObserved = false;
    return;
  }
  if (
    (eventName === "message.delta" ||
      eventName === "reasoning.available" ||
      eventName === "content" ||
      eventName === "model.request" ||
      eventName === "model.started" ||
      eventName === "llm.request" ||
      eventName === "llm.started") &&
    state.guardPendingToolCalls === 0
  ) {
    await observeModelTurn(input);
  }
  guard.event();
}

/** `  [tool] <name> <preview>` — real hermes chat prints this per agent/display.py's
 * Spinner._animate(); parseHermesStdoutLine() deliberately discards it (the [done]
 * completion line below carries the structured data), so it exists for human log
 * tails only. */
function formatCompactToolStartedLine(name: string, preview: string): string {
  return `  [tool] ${preview ? `${name} ${preview}` : name}\n`;
}

/** `  [done] ┊ ⚡ <name> <preview>  <duration>s[ [error]]` — the fallback shape
 * agent/display.py's _get_cute_tool_message() writes for a tool with no curated
 * renderer, which is all parseToolCompletionLine() in parseHermesStdoutLine()
 * needs to build a tool_call/tool_result pair.
 *
 * myrmidon(G4): `capturedPreview` must come from that tool call's earlier
 * tool.started line (see popToolPreview), never from `record` — the real
 * gateway's tool.completed payload never carries a preview/detail field
 * (api_server_runs.py's _FIXED_EVENT_FIELDS only keeps `tool`/`duration`/
 * `error` for tool.completed). When no preview was captured, "·" keeps a
 * non-whitespace token between the name and the duration: parseToolCompletionLine()
 * in ui/parse-stdout.ts splits `verb + " " + detail` on the first run of
 * whitespace, and a whitespace-only gap there makes it misparse the tool name
 * itself as the generic "tool" and shove the real name into detail. */
function formatCompactToolCompletedLine(record: Record<string, unknown> | null, name: string, capturedPreview: string): string {
  const paddedName = padRight(name, COMPACT_TOOL_NAME_WIDTH);
  const preview = capturedPreview || "·";
  const duration = toolDurationSeconds(record);
  const durationText = duration !== null ? `${duration.toFixed(1)}s` : "";
  const errorSuffix = toolHasError(record) ? " [error]" : "";
  return `  [done] ${TOOL_OUTPUT_PREFIX} ⚡ ${paddedName} ${preview}  ${durationText}${errorSuffix}\n`;
}

/** One collapsed `  💭 <text>` line; parseHermesStdoutLine()'s isThinkingLine()
 * recognizes any line containing 💭. */
function formatCompactReasoningLine(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return `  ${THINKING_PREFIX} ${truncateForLog(collapsed, COMPACT_ASSISTANT_PREVIEW_MAX_CHARS)}\n`;
}

async function logCompactEvent(input: {
  ctx: AdapterExecutionContext;
  state: ExecutionState;
  eventName: string | null;
  record: Record<string, unknown> | null;
  redactText: TextRedactor;
  baseUrl: URL;
  headers: Record<string, string>;
}): Promise<void> {
  const { ctx, state, eventName, record, redactText, baseUrl, headers } = input;
  if (eventName === "tool.started") {
    const name = toolNameFromEvent(record);
    const preview = truncateForLog(toolPreviewFromEvent(record, redactText), COMPACT_TOOL_PREVIEW_MAX_CHARS);
    pushToolPreview(state, name, preview);
    state.toolFailureRepeat.started(name, preview);
    // myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): accumulate tool result sizes
    // from the preview content. The preview is the tool arguments/result
    // snippet captured at tool.started time.
    state.toolResultCharsAccum += preview.length;
    state.toolResultTokensAccum += Math.ceil(preview.length / 4);
    await ctx.onLog("stdout", formatCompactToolStartedLine(name, preview));
  } else if (eventName === "tool.completed") {
    const name = toolNameFromEvent(record);
    const preview = popToolPreview(state, name);
    await ctx.onLog("stdout", formatCompactToolCompletedLine(record, name, preview));
    // myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): also accumulate from the
    // completed event's error/output fields if present.
    const outputStr = String(record?.output ?? record?.result ?? record?.stdout ?? "").trim();
    if (outputStr) {
      state.toolResultCharsAccum += outputStr.length;
      state.toolResultTokensAccum += Math.ceil(outputStr.length / 4);
    }

    // 1.7 AGENT-RUNTIME: лимит повторов одинаковых ошибок инструментов (OPE-10096)
    // myrmidon(OPE-12796): the gateway sends `error` as a boolean, so the old
    // string compare matched any two failures of a tool. Count only the same call
    // (name + arguments, + text when the event has one) failing again after the
    // model saw the previous failure; failures of one parallel batch count once.
    // myrmidon(OPE-12878, RUN-GUARD-HINT 2): the first trip steers one hint with
    // the call and error text instead of stopping; the run stops only when the
    // same call fails a fresh TOOL_FAILURE_REPEAT_LIMIT times after the hint.
    const failed = toolHasError(record);
    const rawError = record?.error;
    const errText = typeof rawError === "string" ? rawError.trim().slice(0, 200) : null;
    const repeat = state.toolFailureRepeat.completed(name, failed, errText);
    if (repeat) {
      if (!state.runGuardHintSent) {
        state.runGuardHintSent = { reason: "repeated_tool_failure" };
        state.toolFailureRepeat.resetStreak();
        await sendRunGuardHint({
          ctx,
          state,
          baseUrl,
          headers,
          redactText,
          hint: {
            reason: "repeated_tool_failure",
            tool: name,
            repeatCount: repeat.count,
            callPreview: repeat.preview || undefined,
            errorText: errText,
          },
        });
        return;
      }
      const errorMsg = `Repeated tool failure limit exceeded: ${name} failed ${repeat.count} times consecutively with the same error.`;
      const callText = repeat.preview ? ` Call: ${name} ${repeat.preview}.` : "";
      await ctx.onLog("stderr", `\n[agent-runtime] STOP CONDITION: ${errorMsg}${callText} Aborting run to prevent idle tool failure loop.\n`);
      markTerminal(state, {
        runId: state.runId,
        status: "failed",
        eventName: "agent.runtime.stop_condition",
        payload: { error: errorMsg },
        output: errorMsg,
      });
    }
  } else if (eventName === "reasoning.available") {
    const reasoning = redactText(extractReasoningPreview(record));
    if (reasoning) await ctx.onLog("stdout", formatCompactReasoningLine(reasoning));
  } else if (eventName === APPROVAL_REQUEST_EVENT) {
    await ctx.onLog("stdout", "[hermes-gateway] approval requested; auto-denying so the run keeps going\n");
  }
  // message.delta is buffered separately (flushCompactDeltaLines); run.* and
  // other control events need no extra line beyond the terminal-state log.
}

/** Flushes complete lines from state.deltaLineBuffer as "  ┊ 💬 <line>" entries
 * (agent/turn_tool_round.py's own `  ┊ 💬 {text}` shape); `final` also flushes a
 * trailing partial line once the run reaches a terminal status. */
async function flushCompactDeltaLines(
  ctx: AdapterExecutionContext,
  state: ExecutionState,
  options: { final?: boolean } = {},
): Promise<void> {
  let buffer = state.deltaLineBuffer;
  let newlineIndex = buffer.indexOf("\n");
  while (newlineIndex >= 0) {
    const line = buffer.slice(0, newlineIndex);
    buffer = buffer.slice(newlineIndex + 1);
    if (line.trim().length > 0) await ctx.onLog("stdout", `  ${TOOL_OUTPUT_PREFIX} 💬 ${line}\n`);
    newlineIndex = buffer.indexOf("\n");
  }
  if (options.final && buffer.trim().length > 0) {
    await ctx.onLog("stdout", `  ${TOOL_OUTPUT_PREFIX} 💬 ${buffer}\n`);
    buffer = "";
  }
  state.deltaLineBuffer = buffer;
}

/** myrmidon(G4): feeds ctx.onRuntimeProgress on every event so the platform's
 * progress-based liveness watchdog (N4) sees this run advancing. hermes_gateway
 * has none of the sandbox-provisioning phases RuntimeStatusPhase was built for
 * (git_sync/config_sync/restore/export/finalize); "adapter_startup" is the
 * closest fit for "the adapter is actively driving a remote run". */
async function reportRuntimeProgress(input: {
  ctx: AdapterExecutionContext;
  state: ExecutionState;
  eventName: string | null;
  record: Record<string, unknown> | null;
  redactText: TextRedactor;
}): Promise<void> {
  if (!input.ctx.onRuntimeProgress) return;
  const { state, eventName, record, redactText } = input;
  let message: string | null = null;
  let currentToolName: string | null = null;
  let lastAssistantSnippet: string | null = null;
  // myrmidon(G4): message.delta fires once per streamed token (Hermes emits
  // it for every provider stream chunk), and each onRuntimeProgress call
  // costs the server a heartbeat_runs SELECT plus a live-event broadcast
  // (recordCurrentHeartbeatRunRuntimeProgress) — the platform's own
  // comparably chatty journal activity is throttled for exactly this reason
  // ("to avoid churning the live event stream"). Tool/reasoning/approval
  // events are comparatively rare and are still reported immediately.
  let throttleKey = false;

  if (
    eventName === "message.delta" ||
    eventName === "message.completed" ||
    eventName === "reasoning.available"
  ) {
    state.modelResponseStarted = true;
  }

  if (eventName === "tool.started" || eventName === "tool.completed") {
    currentToolName = toolNameFromEvent(record);
    message = eventName === "tool.started" ? `Using ${currentToolName}` : `Used ${currentToolName}`;
  } else if (eventName === "message.delta") {
    // myrmidon(G4): the untrimmed chunk, not nonEmpty()'s trimmed one — same
    // reasoning as flushCompactDeltaLines below.
    const delta = rawDeltaText(record);
    if (delta.trim().length > 0) {
      lastAssistantSnippet = redactText(delta);
      message = lastAssistantSnippet;
      throttleKey = true;
    }
  } else if (eventName === "reasoning.available") {
    message = "Reasoning";
  } else if (eventName === APPROVAL_REQUEST_EVENT) {
    message = "Approval requested (auto-denied)";
  }

  if (!message) return;

  if (throttleKey) {
    const now = Date.now();
    if (state.lastRuntimeProgressAt !== null && now - state.lastRuntimeProgressAt < RUNTIME_PROGRESS_DELTA_THROTTLE_MS) {
      return;
    }
    state.lastRuntimeProgressAt = now;
  }

  const update: RuntimeStatusUpdate = {
    phase: "adapter_startup",
    message,
    currentToolName,
    lastAssistantSnippet,
    lastEventAt: new Date(),
  };
  await input.ctx.onRuntimeProgress(update);
}

/** myrmidon(G4): approval.request otherwise parks the run in
 * waiting_for_approval until the adapter timeout (gateway-parity-gap.md #23);
 * deny it immediately and log the outcome instead. */
async function denyApproval(input: {
  ctx: AdapterExecutionContext;
  state: ExecutionState;
  record: Record<string, unknown> | null;
  baseUrl: URL;
  headers: Record<string, string>;
  redactText: TextRedactor;
}): Promise<void> {
  const requestId = nonEmpty(input.record?.request_id) ?? nonEmpty(input.record?.requestId);
  const body: Record<string, unknown> = {
    choice: APPROVAL_DENY_CHOICE,
    ...(requestId ? { request_id: requestId } : {}),
  };
  try {
    await fetchJson(apiUrl(input.baseUrl, `/v1/runs/${encodeURIComponent(input.state.runId)}/approval`), {
      method: "POST",
      headers: input.headers,
      body: JSON.stringify(body),
    });
    await input.ctx.onLog(
      "stdout",
      `[hermes-gateway] approval auto-denied${requestId ? ` (request_id=${requestId})` : ""}\n`,
    );
  } catch (err) {
    await input.ctx.onLog(
      "stderr",
      `[hermes-gateway] approval auto-deny request failed: ${redactErrorMessage(err, input.redactText)}\n`,
    );
  }
}

async function handleEvent(input: {
  ctx: AdapterExecutionContext;
  state: ExecutionState;
  frame: SseFrame;
  redactText: TextRedactor;
  debugEvents: boolean;
  baseUrl: URL;
  approvalHeaders: Record<string, string>;
}): Promise<void> {
  const { ctx, state, frame, redactText, debugEvents, baseUrl, approvalHeaders } = input;
  const parsed = parseJsonData(frame.data);
  const record = asRecord(parsed);
  const eventName = eventNameFromData(parsed, frame.event);
  state.lastEventName = eventName;
  // myrmidon(N4-RUN-LIVENESS): every gateway event is proof of life; the
  // liveness watch (when enabled) reads this stamp instead of the wall clock.
  touchRunLiveness(state);
  await observeRunGuardEvent({
    ctx,
    state,
    eventName,
    record,
    baseUrl,
    headers: approvalHeaders,
    redactText,
  });

  if (debugEvents) {
    // myrmidon(G4): raw event JSON is now opt-in (adapterConfig.debugEvents);
    // see logCompactEvent for the default, hermes-chat-shaped log lines.
    await ctx.onLog(
      "stdout",
      `[hermes-gateway:event] run=${state.runId} event=${eventName ?? "message"} data=${stringifyForLog(redactForLog(parsed, [], 0, redactText), 8_000)}\n`,
    );
  } else {
    await logCompactEvent({ ctx, state, eventName, record, redactText, baseUrl, headers: approvalHeaders });
  }

  await reportRuntimeProgress({ ctx, state, eventName, record, redactText });

  const eventRecord = asRecord(parsed);
  if (
    eventRecord?.model_response_started === true ||
    eventRecord?.modelResponseStarted === true ||
    nonEmpty(eventRecord?.first_token_at) ||
    nonEmpty(eventRecord?.firstTokenAt) ||
    eventName === "message.delta" ||
    eventName === "message.completed" ||
    eventName === "reasoning.available" ||
    eventName === "tool.started" ||
    eventName === "tool.completed" ||
    eventName === "model.started" ||
    eventName === "model.response.started" ||
    eventName === "response.started" ||
    Boolean(nonEmpty(eventRecord?.delta) ?? nonEmpty(eventRecord?.text_delta))
  ) {
    state.modelResponseStarted = true;
  }

  const delta = nonEmpty(record?.delta) ?? nonEmpty(record?.text_delta);
  if (eventName === "message.delta" && delta) {
    const sanitizedDelta = redactText(delta);
    state.outputChunks.push(sanitizedDelta);
    if (debugEvents) {
      await ctx.onLog("stdout", sanitizedDelta);
    } else {
      // myrmidon(G4): the raw (untrimmed) chunk — nonEmpty()'s trimmed
      // `delta` above would swallow the very newline flushCompactDeltaLines
      // splits lines on, so a chunk ending a line would never flush.
      state.deltaLineBuffer += redactText(rawDeltaText(record));
      await flushCompactDeltaLines(ctx, state);
    }
  }

  if (eventName === APPROVAL_REQUEST_EVENT) {
    await denyApproval({ ctx, state, record, baseUrl, headers: approvalHeaders, redactText });
  }

  // myrmidon(G4): only a run.* event can end the run. Hermes forwards a
  // per-child "status" (completed/failed/interrupted/error) on
  // subagent.start/subagent.complete events, and the delegating parent run
  // keeps going after its first child finishes — reading `status` off any
  // event would end this execution on the first subagent with partial output,
  // leave the Hermes run unsupervised, and let the cancellation branch
  // acknowledge a stop that never happened. The real terminal events are
  // run.<status> (completed/failed/cancelled/interrupted).
  const status = eventName?.startsWith("run.") ? (extractStatus(parsed) ?? eventName.slice(4)) : null;
  if (status && TERMINAL_STATUSES.has(status)) {
    if (!debugEvents) await flushCompactDeltaLines(ctx, state, { final: true });
    markTerminal(state, {
      runId: state.runId,
      status,
      eventName,
      payload: record,
      output: extractOutput(parsed),
    });
  }
}

async function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    // myrmidon(GATEWAY-DELAY-LEAK): the abort listener must go when the timer
    // fires. `{ once: true }` only removes it on abort, so every poll tick of a
    // long run left one more listener on the run's signal; with thousands of
    // them each add/remove on that signal (undici fetch adds one per request)
    // walked the whole list and the board's single process spent ~40 % of its
    // CPU there (live profile 06.10).
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function pollStatus(input: {
  ctx: AdapterExecutionContext;
  baseUrl: URL;
  headers: Record<string, string>;
  state: ExecutionState;
  signal: AbortSignal;
  intervalMs: number;
  redactText?: TextRedactor;
}): Promise<void> {
  while (!input.signal.aborted && !input.state.terminal) {
    await delay(input.intervalMs, input.signal);
    if (input.signal.aborted || input.state.terminal) break;
    try {
      const status = await fetchJson(apiUrl(input.baseUrl, `/v1/runs/${encodeURIComponent(input.state.runId)}`), {
        method: "GET",
        headers: input.headers,
        signal: input.signal,
      });
      const normalized = extractStatus(status);
      if (normalized && TERMINAL_STATUSES.has(normalized)) {
        markTerminal(input.state, {
          runId: input.state.runId,
          status: normalized,
          payload: asRecord(status),
          output: extractOutput(status),
        });
      }
    } catch (err) {
      if (input.signal.aborted) return;
      await input.ctx.onLog("stderr", `[hermes-gateway] status poll failed: ${redactErrorMessage(err, input.redactText)}\n`);
    }
  }
}

async function consumeEvents(input: {
  ctx: AdapterExecutionContext;
  baseUrl: URL;
  headers: Record<string, string>;
  approvalHeaders: Record<string, string>;
  state: ExecutionState;
  signal: AbortSignal;
  reconnectMs: number;
  redactText?: TextRedactor;
  debugEvents: boolean;
}): Promise<void> {
  while (!input.signal.aborted && !input.state.terminal) {
    try {
      const response = await fetch(apiUrl(input.baseUrl, `/v1/runs/${encodeURIComponent(input.state.runId)}/events`), {
        method: "GET",
        headers: input.headers,
        signal: input.signal,
      });
      if (!response.ok) {
        await input.ctx.onLog("stderr", `[hermes-gateway] event stream HTTP ${response.status}; falling back to polling\n`);
        await delay(input.reconnectMs, input.signal);
        continue;
      }
      if (!response.body) {
        await input.ctx.onLog("stderr", "[hermes-gateway] event stream response had no body; falling back to polling\n");
        await delay(input.reconnectMs, input.signal);
        continue;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (!input.signal.aborted && !input.state.terminal) {
        const { value, done } = await reader.read();
        if (done) {
          if (buffer.trim().length > 0) {
            const parsed = parseSseFramesForTest(`${buffer}\n\n`);
            buffer = parsed.rest;
            for (const frame of parsed.frames) {
              await handleEvent({
                ctx: input.ctx,
                state: input.state,
                frame,
                redactText: input.redactText ?? sanitizeSensitiveText,
                debugEvents: input.debugEvents,
                baseUrl: input.baseUrl,
                approvalHeaders: input.approvalHeaders,
              });
              if (input.state.terminal) break;
            }
          }
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSseFramesForTest(buffer);
        buffer = parsed.rest;
        for (const frame of parsed.frames) {
          await handleEvent({
            ctx: input.ctx,
            state: input.state,
            frame,
            redactText: input.redactText ?? sanitizeSensitiveText,
            debugEvents: input.debugEvents,
            baseUrl: input.baseUrl,
            approvalHeaders: input.approvalHeaders,
          });
          if (input.state.terminal) break;
        }
      }
    } catch (err) {
      if (input.signal.aborted || input.state.terminal) return;
      await input.ctx.onLog("stderr", `[hermes-gateway] event stream disconnected: ${redactErrorMessage(err, input.redactText)}\n`);
    }
    if (!input.state.terminal) await delay(input.reconnectMs, input.signal);
  }
}

function parseUsage(value: unknown): UsageSummary | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const source = asRecord(record.usage) ?? record;
  const inputTokens = asNumber(source.input_tokens ?? source.inputTokens ?? source.input, 0);
  const outputTokens = asNumber(source.output_tokens ?? source.outputTokens ?? source.output, 0);
  const cachedInputTokens = asNumber(source.cached_input_tokens ?? source.cachedInputTokens, 0);
  if (inputTokens <= 0 && outputTokens <= 0 && cachedInputTokens <= 0) return undefined;
  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
  };
}

function parseGatewayCallIds(value: unknown): {
  gatewayCallIds: string[];
  gatewayCallIdsTruncated: boolean;
  litellmRequestIds: string[];
  litellmRequestIdsTruncated: boolean;
} {
  const record = asRecord(value);
  if (!record) {
    return {
      gatewayCallIds: [], gatewayCallIdsTruncated: false,
      litellmRequestIds: [], litellmRequestIdsTruncated: false,
    };
  }
  const usage = asRecord(record.usage);
  const gatewayCallIds = new Set<string>();
  const litellmRequestIds = new Set<string>();
  const addIds = (target: Set<string>, candidate: unknown) => {
    for (const raw of Array.isArray(candidate) ? candidate : [candidate]) {
      if (typeof raw !== "string") continue;
      const id = raw.trim();
      if (id.length > 0 && id.length <= 256) target.add(id);
    }
  };
  for (const source of [record, usage]) {
    if (!source) continue;
    addIds(gatewayCallIds, source.gateway_call_ids);
    addIds(gatewayCallIds, source.gatewayCallIds);
    addIds(litellmRequestIds, source.litellm_request_ids);
    addIds(litellmRequestIds, source.litellmRequestIds);
    for (const candidate of [source.model_call_ids, source.call_ids, source.model_call_id, source.call_id]) {
      addIds(gatewayCallIds, candidate);
    }
  }
  const gatewayCallIdsTruncated = gatewayCallIds.size > 500;
  const litellmRequestIdsTruncated = litellmRequestIds.size > 500;
  return {
    gatewayCallIds: [...gatewayCallIds].slice(0, 500),
    gatewayCallIdsTruncated,
    litellmRequestIds: [...litellmRequestIds].slice(0, 500),
    litellmRequestIdsTruncated,
  };
}

function parseModelCallCount(value: unknown): number | null {
  const record = asRecord(value);
  const usage = asRecord(record?.usage);
  const readCount = (candidate: unknown): number | null => {
    const count = typeof candidate === "number" ? candidate : typeof candidate === "string" ? Number(candidate) : Number.NaN;
    return Number.isSafeInteger(count) && count >= 0 ? Math.min(count, 100_000) : null;
  };
  for (const candidate of [record?.model_call_count, record?.modelCallCount, usage?.model_call_count, usage?.modelCallCount]) {
    const count = readCount(candidate);
    if (count !== null) return count;
  }
  const nested = asRecord(record?.model_calls) ?? asRecord(usage?.model_calls);
  for (const candidate of [nested?.count, nested?.total]) {
    const count = readCount(candidate);
    if (count !== null) return count;
  }
  return null;
}

function parseOutputCallCount(outputChunks: string[]): number | null {
  let count = 0;
  for (const chunk of outputChunks) {
    for (const line of chunk.split(/\r?\n/)) {
      if (/^\s*(?:┊\s*)?🔧\s*Calling\s+/.test(line)) count += 1;
    }
  }
  return count > 0 ? Math.min(count, 100_000) : null;
}

function parseGatewayCallCount(value: unknown): number | null {
  const record = asRecord(value);
  const usage = asRecord(record?.usage);
  for (const candidate of [record?.model_call_count, record?.modelCallCount, usage?.model_call_count, usage?.modelCallCount]) {
    const count = typeof candidate === "number" ? candidate : typeof candidate === "string" ? Number(candidate) : Number.NaN;
    if (Number.isSafeInteger(count) && count >= 0) return Math.min(count, 100_000);
  }
  return null;
}

function parseCostUsd(value: unknown): number | null {
  const record = asRecord(value);
  const raw = record?.cost_usd ?? record?.costUsd ?? asRecord(record?.usage)?.cost_usd ?? asRecord(record?.usage)?.costUsd;
  const parsed = typeof raw === "number" ? raw : typeof raw === "string" ? Number.parseFloat(raw) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function extractSessionId(value: unknown): string | null {
  const record = asRecord(value);
  return nonEmpty(record?.session_id) ?? nonEmpty(record?.sessionId) ?? nonEmpty(asRecord(record?.data)?.session_id);
}

// myrmidon(F06-MODEL-TELEMETRY): a payload that echoes the run journal's own
// sentinel back ("unknown") is not naming a model, so it falls through to the
// next source exactly like an absent field does.
function nonEmptyModel(value: unknown): string | null {
  const text = nonEmpty(value);
  return text !== null && text.toLowerCase() !== "unknown" ? text : null;
}

// myrmidon(F06-MODEL-TELEMETRY): the terminal payload of the gateway does not
// always carry the model, so most runs landed in heartbeat_runs.usageJson.model
// as "unknown". Sources, in order: the `model` the gateway reports (top level,
// then inside `usage`), then the LiteLLM route name `model_group` (the name
// LiteLLM writes into its own spend log — top level, then inside `usage`); the
// caller supplies the run's configured model as the final fallback.
function extractModel(value: unknown): string | null {
  const record = asRecord(value);
  const usage = asRecord(record?.usage);
  return (
    nonEmptyModel(record?.model) ??
    nonEmptyModel(usage?.model) ??
    nonEmptyModel(record?.model_group) ??
    nonEmptyModel(usage?.model_group)
  );
}

function extractErrorMessage(value: unknown): string | null {
  const record = asRecord(value);
  return nonEmpty(record?.error) ?? nonEmpty(record?.message) ?? nonEmpty(record?.detail) ?? extractOutput(value);
}

function terminalResultCode(status: string): { exitCode: number; signal: string | null; errorCode: string | null } {
  if (status === "completed") return { exitCode: 0, signal: null, errorCode: null };
  if (FAILURE_STATUSES.has(status)) return { exitCode: 1, signal: null, errorCode: "hermes_gateway_run_failed" };
  if (CANCELLED_STATUSES.has(status)) return { exitCode: 1, signal: "SIGTERM", errorCode: "hermes_gateway_cancelled" };
  return { exitCode: 1, signal: null, errorCode: "hermes_gateway_protocol_error" };
}

// myrmidon(RECOVERY-HERMES-GATEWAY): the upstream-restart signature. When the
// model gateway behind Hermes is restarted (a rolling deploy, a crash), the
// in-flight turn ends with a "Connection error." message even though the task
// itself is fine. That is a transient upstream condition, not a provider
// verdict, so the run is marked for the platform's bounded transient retry
// instead of a reconciliation hold. Only this family: every other
// hermes_gateway_run_failed keeps the vendor's hold-and-ask behavior.
const HERMES_GATEWAY_CONNECTION_ERROR_SIGNATURE = "Connection error.";

// myrmidon(PERF-DIET-I): the LiteLLM key-permission signature. When the key a
// bot runs with is not allowed to serve the requested model, the gateway
// returns 403 and the turn ends with a "key not allowed to access model
// <model>" message. Retrying re-issues the same 403 forever (257 empty
// retries a day, perf-plan-v2 §1.4), so this family is permanent_config_error:
// the recovery classifier blocks the issue instead of scheduling a retry.
const HERMES_GATEWAY_KEY_NOT_ALLOWED_SIGNATURE = "key not allowed";

// myrmidon(OPE-11947): Hermes' own give-up notice. When the model pool is out of
// quota (or the model never answers) Hermes retries, then ends the turn with
// "⚠️ No reply: <model> didn't produce a reply this time, even after retries.
// Send `continue` to try again, or switch models with /model." as the final
// response. The turn "completes", so the board recorded a succeeded run whose
// comment was that notice and re-woke the agent every few minutes (1709 of 5998
// runs in 24 h). The notice is anchored at the start and bounded in length so a
// long agent report that merely quotes it is never reclassified.
export const HERMES_NO_REPLY_SENTINEL_RE =
  /^\u26A0\uFE0F?\s*No reply:.{0,300}didn['\u2019]t produce a reply.{0,300}$/i;

export function isHermesNoReplySentinel(response: string): boolean {
  return HERMES_NO_REPLY_SENTINEL_RE.test(response.trim().replace(/\s+/g, " "));
}

export const PROVIDER_ERROR_AS_CONTENT_PATTERNS: readonly RegExp[] = [
  HERMES_NO_REPLY_SENTINEL_RE,
  // myrmidon(OPE-10494): provider maintenance / resource-exhaustion replies.
  // The upstream proxy answers with a bilingual Vietnamese/English notice
  // ("Tạm bảo trì vì hết tài nguyên… / Temporarily under maintenance due to
  // resource exhaustion…") that must be classified as a provider error, not
  // agent output. Match either language fragment; the separator split in
  // isProviderErrorAsContent below covers the joined " | " and " / " forms.
  /^(?:tạm bảo trì|bảo trì).*(?:hết tài nguyên|tài nguyên)[.!…]?$/i,
  /^(?:temporarily )?(?:under )?maintenance.*(?:resource exhaustion|out of resources|insufficient resources|try again later)[.!…]?$/i,
  /^(?:(?:server )?(?:\(đôi khi\) )?quá tải.*(?:vui lòng retry|thử lại).*\|\s*)?(?:the )?server is (?:(?:\(sometimes\)|sometimes) )?overloaded.*(?:please retry|try again)[.!]?$/i,
  /^(?:server )?(?:\(đôi khi\) )?quá tải.*(?:vui lòng retry|thử lại)[.!]?$/i,
  /^(?:rate limit|too many requests|quota exceeded).*(?:retry|try again)[.!]?$/i,
  /^(?:provider|service) (?:is )?(?:temporarily )?(?:unavailable|overloaded).*(?:retry|try again)[.!]?$/i,
  /^(?:insufficient quota|billing limit reached).*(?:retry|contact)[.!]?$/i,
];

export function isProviderErrorAsContent(response: string): boolean {
  const normalized = response.trim().replace(/\s+/g, " ");
  if (PROVIDER_ERROR_AS_CONTENT_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return true;
  }
  // myrmidon(OPE-10494): the bilingual maintenance notice joins its two
  // halves with " / " (e.g. "Tạm bảo trì… / Temporarily under maintenance…"),
  // so the split covers both separators.
  const tails = normalized
    .split(/\s*(?:\||\/)\s*/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  // The full text was already tested above; test the last segment and any
  // segment that looks like a self-contained notice.
  for (const segment of tails) {
    if (segment !== normalized && PROVIDER_ERROR_AS_CONTENT_PATTERNS.some((pattern) => pattern.test(segment))) {
      return true;
    }
  }
  return false;
}

/** Parse explicit fallback models in the card's models.fallbacks field. */
export function readGatewayFallbackModels(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
  const config = value as Record<string, unknown>;
  const models = config.models;
  const nested = typeof models === "object" && models !== null && !Array.isArray(models)
    ? (models as Record<string, unknown>).fallbacks
    : undefined;
  const fallbacks = Array.isArray(config.fallbacks) ? config.fallbacks : nested;
  if (!Array.isArray(fallbacks)) return [];
  return fallbacks.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
}

const LITELLM_DEPLOYMENT_COOLDOWN_RE =
  /\b(?:no deployments available|(?:all )?deployments(?: [^\r\n.]{0,120}?)? (?:are )?in cooldown)\b/i;

function parseRetryAfterSeconds(value: unknown): number | null {
  if (typeof value === "number" && !Number.isNaN(value) && value > 0) return value;
  if (typeof value === "string") {
    const parsed = Number(value.trim());
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function extractUsageLimitReset(value: unknown): string | null {
  const record = asRecord(value);
  if (!record) return null;
  const absolute =
    record.resets_at ?? record.resetsAt ?? record.reset_at ?? record.resetAt;
  const absoluteIso =
    typeof absolute === "string" ? parseRetryAfterToIso(absolute) : null;
  if (absoluteIso) return absoluteIso;
  const seconds =
    record.resets_in_seconds ?? record.resetsInSeconds ?? record.reset_in_seconds ?? record.resetInSeconds;
  const resetSeconds = parseRetryAfterSeconds(seconds);
  return resetSeconds === null
    ? null
    : new Date(Date.now() + resetSeconds * 1000).toISOString();
}

function extractUsageLimitResetFromWindows(value: unknown): string | null {
  const record = asRecord(value);
  if (!record) return null;
  const direct = extractUsageLimitReset(record);
  if (direct) return direct;
  for (const key of ["windows", "usage_windows", "usageWindows", "wham_usage", "whamUsage"]) {
    const windows = record[key];
    if (!Array.isArray(windows)) continue;
    const resets = windows
      .map((window) => extractUsageLimitReset(window))
      .filter((reset): reset is string => reset !== null)
      .sort();
    if (resets[0]) return resets[0];
  }
  return null;
}

function extractCooldownRetryNotBefore(
  payload: Record<string, unknown>,
): string | null {
  const errorRecord = asRecord(payload.error);
  const usageLimitReset =
    extractUsageLimitReset(errorRecord) ??
    extractUsageLimitReset(payload) ??
    extractUsageLimitResetFromWindows(payload.usage) ??
    extractUsageLimitResetFromWindows(payload.wham_usage) ??
    extractUsageLimitResetFromWindows(payload.whamUsage);
  if (usageLimitReset) return usageLimitReset;
  const explicitIso = parseRetryAfterToIso(
    nonEmpty(payload.retry_not_before) ??
      nonEmpty(payload.retryNotBefore) ??
      nonEmpty(errorRecord?.retry_not_before) ??
      nonEmpty(errorRecord?.retryNotBefore),
  );
  if (explicitIso) {
    return explicitIso;
  }
  const rawSeconds =
    payload.retry_after ??
    payload.retryAfter ??
    errorRecord?.retry_after ??
    errorRecord?.retryAfter;
  const rawMs =
    payload.retry_after_ms ??
    payload.retryAfterMs ??
    errorRecord?.retry_after_ms ??
    errorRecord?.retryAfterMs;
  const msToSec = typeof rawMs === "number" ? rawMs / 1000 : null;
  const retryAfterSec =
    parseRetryAfterSeconds(rawSeconds) ??
    (msToSec !== null && msToSec > 0 ? msToSec : null);
  if (retryAfterSec !== null && retryAfterSec > 0) {
    return new Date(Date.now() + retryAfterSec * 1000).toISOString();
  }
  return null;
}

function isCooldownOrRateLimit(
  payload: Record<string, unknown>,
  errorMessage: string | null,
): boolean {
  const errorRecord = asRecord(payload.error);
  const errorCode = payload.error_code ?? payload.errorCode ?? errorRecord?.code;
  const errorType = payload.error_type ?? payload.errorType ?? errorRecord?.type;
  if (
    errorCode === 429 ||
    errorCode === "429" ||
    errorCode === "rate_limit_error" ||
    errorType === "usage_limit_reached" ||
    errorType === "rate_limit_error" ||
    errorType === "cooldown_error" ||
    payload.cooldown === true ||
    errorRecord?.cooldown === true
  ) {
    return true;
  }
  return (
    errorMessage !== null &&
    LITELLM_DEPLOYMENT_COOLDOWN_RE.test(errorMessage)
  );
}

function parseRetryAfterToIso(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  const seconds = Number(trimmed);
  if (!Number.isNaN(seconds) && seconds >= 0) {
    return new Date(Date.now() + seconds * 1000).toISOString();
  }
  const date = new Date(trimmed);
  if (!Number.isNaN(date.getTime())) {
    return date.toISOString();
  }
  return null;
}

/**
 * myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): build per-call trace entries for
 * the server to persist into llm_call_traces. Content-free — only section
 * sizes (chars/tokens), provider usage, cost, and the tools revision hash.
 *
 * A single gateway run may make multiple model calls (multi-turn loop).
 * When the gateway payload carries a `model_calls` array with per-call usage,
 * we emit one trace per call. Otherwise we fall back to aggregate usage per
 * run (callIndex=0) because the per-call breakdown is only available inside
 * the gateway runtime. When the payload carries explicit call ids
 * (litellmRequestIds / gatewayCallIds) we attach the first id so the server
 * can reconcile against litellm_cost_events.
 */
function buildLlmCallTraces(input: {
  promptBreakdown?: PromptBreakdown;
  /** myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): actual char counts per section
   * from buildRunBody, parallel to promptBreakdown.parts (which holds token
   * estimates). Keyed by the same section names. */
  sectionChars?: Record<string, number>;
  usage: UsageSummary | undefined;
  costUsd: number | null;
  payload: Record<string, unknown>;
  toolsRev: string | null;
  toolCount: number | null;
  modelAttemptId?: string | null;
  /** myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): estimated tool schema sizes
   * derived from the paperclip_skills field sent to the gateway. The gateway
   * builds actual JSON schemas from these skills; we estimate the size from
   * the skill metadata to give the server a rough sense of tool schema bloat. */
  toolSchemaChars?: number | null;
  toolSchemaTokens?: number | null;
  /** myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): accumulated tool result sizes
   * observed from tool.started/tool.completed events during the run. */
  toolResultChars?: number | null;
  toolResultTokens?: number | null;
  /** myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): session compaction info from
   * the server-side session rotation evaluation. Set by the server when
   * persisting the trace; the adapter leaves this false. */
  compacted?: boolean;
  preCompactChars?: number | null;
  postCompactChars?: number | null;
}): Array<Record<string, unknown>> {
  const sections = (input.promptBreakdown?.parts ?? {}) as Record<string, unknown>;
  const chars = input.sectionChars ?? {};
  const breakdownTotal = (input.promptBreakdown?.total ?? 0) as number;
  const breakdownChars = Object.values(chars).reduce((sum, n) => sum + n, 0);

  // Extract per-call ids from the payload when available.
  // parseGatewayCallIds reads both payload-level and usage-level id arrays, so
  // we reuse it here instead of only looking at payload.litellm_request_ids.
  const litellmIds = parseGatewayCallIds(input.payload).litellmRequestIds;

  // myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): per-call usage from gateway
  // payload. When the gateway emits a `model_calls` array with per-call
  // usage objects, we build one trace per call. Each element should have:
  //   - usage: { input_tokens, output_tokens, cached_input_tokens? }
  //   - litellm_request_id?: string
  //   - section_chars?: Record<string, number>  (per-call section sizes)
  //   - model?: string
  const modelCalls = Array.isArray(input.payload.model_calls)
    ? (input.payload.model_calls as Array<Record<string, unknown>>)
    : null;

  const hasAnyData =
    (input.usage?.inputTokens ?? 0) > 0 ||
    (input.usage?.outputTokens ?? 0) > 0 ||
    breakdownTotal > 0 ||
    breakdownChars > 0;

  if (!hasAnyData && !modelCalls) return [];

  // Section mapping: the adapter's prompt assembly produces these sections:
  //   instructionsBundle + cardInstructions  → system instructions
  //   identityContract + wakePrompt + wakePayloadJson  → wake data
  //   sessionHandoff + taskMarkdown  → history/context
  // Tool schemas and tool results are NOT available at the adapter level —
  // they live inside the gateway's LLM request/response, not in the adapter's
  // prompt assembly. The trace schema allows null for these fields.
  const systemTokens = (typeof sections.instructionsBundle === "number" ? sections.instructionsBundle : 0)
    + (typeof sections.cardInstructions === "number" ? sections.cardInstructions : 0);
  const systemChars = (chars.instructionsBundle ?? 0) + (chars.cardInstructions ?? 0);
  const wakeTokens = (typeof sections.identityContract === "number" ? sections.identityContract : 0)
    + (typeof sections.wakePrompt === "number" ? sections.wakePrompt : 0)
    + (typeof sections.wakePayloadJson === "number" ? sections.wakePayloadJson : 0);
  const wakeChars = (chars.identityContract ?? 0) + (chars.wakePrompt ?? 0) + (chars.wakePayloadJson ?? 0);
  const historyTokens = (typeof sections.sessionHandoff === "number" ? sections.sessionHandoff : 0)
    + (typeof sections.taskMarkdown === "number" ? sections.taskMarkdown : 0);
  const historyChars = (chars.sessionHandoff ?? 0) + (chars.taskMarkdown ?? 0);

  // myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): per-call trace emission.
  // When the gateway provides model_calls with per-call usage, emit one
  // trace per call. This is the "трейс каждого LLM-вызова" requirement.
  if (modelCalls && modelCalls.length > 0) {
    return modelCalls.map((callData, idx) => {
      const callUsage = asRecord(callData.usage) ?? {};
      const callSections = asRecord(callData.section_chars) ?? {};
      const callLitellmId = typeof callData.litellm_request_id === "string"
        ? callData.litellm_request_id
        : litellmIds[idx] ?? litellmIds[0] ?? null;
      const callModel = typeof callData.model === "string"
        ? callData.model
        : typeof input.payload.model === "string" ? input.payload.model : null;

      // Per-call section sizes: use gateway-provided if available, else adapter-computed
      const callSystemChars = (typeof callSections.instructionsBundle === "number" ? callSections.instructionsBundle : 0)
        + (typeof callSections.cardInstructions === "number" ? callSections.cardInstructions : 0)
        || systemChars;
      const callWakeChars = (typeof callSections.identityContract === "number" ? callSections.identityContract : 0)
        + (typeof callSections.wakePrompt === "number" ? callSections.wakePrompt : 0)
        + (typeof callSections.wakePayloadJson === "number" ? callSections.wakePayloadJson : 0)
        || wakeChars;
      const callHistoryChars = (typeof callSections.sessionHandoff === "number" ? callSections.sessionHandoff : 0)
        + (typeof callSections.taskMarkdown === "number" ? callSections.taskMarkdown : 0)
        || historyChars;

      return {
        version: 1,
        callIndex: idx,
        langfuseTraceId: null,
        langfuseObservationId: null,
        litellmRequestId: callLitellmId,
        provider: typeof input.payload.provider === "string" ? input.payload.provider : null,
        model: callModel,
        toolsRev: input.toolsRev,
        toolCount: input.toolCount,
        sections: {
          systemTokens: systemTokens > 0 ? systemTokens : undefined,
          systemChars: callSystemChars > 0 ? callSystemChars : undefined,
          toolsTokens: input.toolSchemaTokens ?? undefined,
          toolsChars: input.toolSchemaChars ?? undefined,
          wakeTokens: wakeTokens > 0 ? wakeTokens : undefined,
          wakeChars: callWakeChars > 0 ? callWakeChars : undefined,
          historyTokens: historyTokens > 0 ? historyTokens : undefined,
          historyChars: callHistoryChars > 0 ? callHistoryChars : undefined,
          toolResultsTokens: input.toolResultTokens ?? undefined,
          toolResultsChars: input.toolResultChars ?? undefined,
          totalTokens: breakdownTotal > 0 ? breakdownTotal : undefined,
          totalChars: breakdownChars > 0 ? breakdownChars : undefined,
        },
        usage: {
          promptTokens: asNumber(callUsage.input_tokens ?? callUsage.inputTokens, 0),
          cachedPromptTokens: asNumber(callUsage.cached_input_tokens ?? callUsage.cachedInputTokens, 0),
          completionTokens: asNumber(callUsage.output_tokens ?? callUsage.outputTokens, 0),
          costMicroUsd: input.costUsd !== null ? Math.round(input.costUsd * 1_000_000) : undefined,
        },
        compacted: input.compacted ?? false,
        preCompactChars: input.preCompactChars ?? undefined,
        postCompactChars: input.postCompactChars ?? undefined,
      };
    });
  }

  // Fallback: single trace per run when gateway does not provide model_calls
  const call: Record<string, unknown> = {
    version: 1,
    callIndex: 0,
    langfuseTraceId: null,
    langfuseObservationId: null,
    litellmRequestId: litellmIds[0] ?? null,
    provider: typeof input.payload.provider === "string" ? input.payload.provider : null,
    model: typeof input.payload.model === "string" ? input.payload.model : null,
    toolsRev: input.toolsRev,
    toolCount: input.toolCount,
    sections: {
      systemTokens: systemTokens > 0 ? systemTokens : undefined,
      systemChars: systemChars > 0 ? systemChars : undefined,
      // Tool schemas: the exact paperclip_skills JSON payload sent to the
      // gateway. The gateway builds actual JSON tool schemas from these;
      // the transformed schema size is gateway-internal, not visible here.
      toolsTokens: input.toolSchemaTokens ?? undefined,
      toolsChars: input.toolSchemaChars ?? undefined,
      wakeTokens: wakeTokens > 0 ? wakeTokens : undefined,
      wakeChars: wakeChars > 0 ? wakeChars : undefined,
      historyTokens: historyTokens > 0 ? historyTokens : undefined,
      historyChars: historyChars > 0 ? historyChars : undefined,
      // Tool results: accumulated from tool.started/tool.completed event
      // previews observed during the run. The actual result content is
      // embedded in the conversation history for subsequent provider calls
      // within the same run; the gateway constructs those payloads and the
      // per-call breakout is not visible to the adapter.
      toolResultsTokens: input.toolResultTokens ?? undefined,
      toolResultsChars: input.toolResultChars ?? undefined,
      totalTokens: breakdownTotal > 0 ? breakdownTotal : undefined,
      totalChars: breakdownChars > 0 ? breakdownChars : undefined,
    },
    usage: {
      promptTokens: input.usage?.inputTokens ?? 0,
      cachedPromptTokens: input.usage?.cachedInputTokens ?? 0,
      completionTokens: input.usage?.outputTokens ?? 0,
      costMicroUsd:
        input.costUsd !== null ? Math.round(input.costUsd * 1_000_000) : undefined,
    },
    // Compaction is a server-side decision (session rotation in heartbeat.ts),
    // not something the adapter can observe. The server sets this flag when
    // persisting the trace based on sessionCompaction.rotate.
    compacted: input.compacted ?? false,
    preCompactChars: input.preCompactChars ?? undefined,
    postCompactChars: input.postCompactChars ?? undefined,
  };

  // myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): when the gateway does not provide
  // model_calls, we emit exactly one trace entry per run (callIndex=0) with
  // the aggregate usage. This is the fallback for gateways that have not yet
  // been updated to emit per-call data. The reconcile endpoint joins to
  // litellm_cost_events on the server side, so per-call usage is recoverable
  // from spend logs even when the gateway only reports aggregates.
  return [call];
}

export function mapFinalResultForTest(input: {
  terminal: TerminalState;
  outputChunks: string[];
  sessionKey: string | null;
  strategy: SessionKeyStrategy;
  redactText?: TextRedactor;
  /** myrmidon(1.6.5 PROMPT-BUDGET A): per-section prompt-token breakdown of
   * the run's request body, recorded on resultJson for the server to persist
   * into heartbeat_runs.usageJson.promptBreakdown. Optional so existing test
   * callers that exercise only the result mapping keep their shape. */
  promptBreakdown?: PromptBreakdown;
  /** myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): actual char counts per section
   * from buildRunBody, parallel to promptBreakdown.parts. Optional so existing
   * test callers that exercise only the result mapping keep their shape. */
  sectionChars?: Record<string, number>;
  /** myrmidon(F06-MODEL-TELEMETRY): the model the run was configured with
   * (ctx.config.model). Used only as the last resort when the terminal payload
   * names no model, so usageJson.model stops reading "unknown" for runs whose
   * gateway answer omits it. Optional so existing test callers that exercise
   * only the result mapping keep their shape. */
  configuredModel?: string | null;
  modelResponseStarted?: boolean;
  /** myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): hash of the tool-schema set
   * the gateway will offer for this run. Computed from the sorted
   * paperclip_skills paths (skills drive the tool catalogue) so the server
   * can group calls by tools revision without seeing the schemas themselves.
   * Optional — omitting it yields a null tools_rev in the trace. */
  toolsRev?: string | null;
  /** myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): number of distinct tool
   * schemas the gateway registered for this run, when known. */
  toolCount?: number | null;
  /** myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): tool schema sizes measured
   * from the exact paperclip_skills JSON field sent to the gateway. The
   * gateway transforms these into actual JSON tool schemas; the transformed
   * size is gateway-internal. */
  toolSchemaChars?: number | null;
  toolSchemaTokens?: number | null;
  /** myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): accumulated tool result sizes
   * observed from tool.started/tool.completed events during the run. */
  toolResultChars?: number | null;
  toolResultTokens?: number | null;
  /** myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): session compaction info from
   * the server-side session rotation evaluation. Set by the server when
   * persisting the trace; the adapter leaves this false. */
  compacted?: boolean;
  preCompactChars?: number | null;
  postCompactChars?: number | null;
  /** Overrides payload model metadata for an adapter-dispatched retry attempt. */
  modelAttemptId?: string | null;
  /** Digests of static wake blocks to persist for delta computation on next turn. */
  wakeBlockDigests?: Record<string, string>;
  /** myrmidon(RUN-GUARD-HINT) part B: set when the run reached its final stop
   * after the guard's hint-before-stop correction was queued — the server
   * persists it into resultJson for the part-D measurement. */
  runGuardHint?: { reason: RunGuardHintReason } | null;
}): AdapterExecutionResult {
  const redactText = input.redactText ?? sanitizeSensitiveText;
  const payload = input.terminal.payload ?? {};
  const output = redactText(
    input.terminal.output ?? extractOutput(payload) ?? input.outputChunks.join("").trim(),
  );
  const sessionId = extractSessionId(payload) ?? input.sessionKey;
  const sessionDisplayId = sessionId ? redactText(sessionId) : null;
  const hasToolCalls = Array.isArray(payload.tool_calls) && payload.tool_calls.length > 0;
  // myrmidon(OPE-11947): Hermes' "No reply" give-up notice is the gateway's own
  // text, never a tool result, so it is a provider failure even when the turn
  // made tool calls earlier. Without tool calls nothing was acted on and the
  // run is safe to replay (see executionRecovery below).
  const hermesNoReply = input.terminal.status === "completed" && isHermesNoReplySentinel(output);
  const providerErrorAsContent = Boolean(
    hermesNoReply ||
      (input.terminal.status === "completed" && !hasToolCalls && isProviderErrorAsContent(output)),
  );
  const mapped = providerErrorAsContent
    ? { exitCode: 1, signal: null, errorCode: "hermes_gateway_run_failed" }
    : terminalResultCode(input.terminal.status);
  const usage = parseUsage(payload);
  const costUsd = parseCostUsd(payload);
  const payloadCallIds = parseGatewayCallIds(payload);
  const gatewayModelCallCount = parseGatewayCallCount(payload);
  const explicitCallCount = gatewayModelCallCount ?? parseGatewayCallCount(usage);
  const metadataCallCount = parseModelCallCount(payload) ?? parseOutputCallCount(input.outputChunks);
  const modelCallCount = explicitCallCount ?? metadataCallCount;
  const modelCallCountSource = explicitCallCount !== null ? "gateway_count" : metadataCallCount !== null ? "gateway_metadata" : "unknown";
  // A completed turn reports no error. extractErrorMessage() falls back to the
  // output text, so reading it for a completed turn turned every successful
  // run into a failed one carrying its own final answer as the error (rc.22,
  // 01.11). Only a failed, cancelled or protocol-error turn reports a message.
  const rawErrorMessage = providerErrorAsContent
    ? "Provider returned an overload or quota error as successful response content"
    : mapped.errorCode
      ? extractErrorMessage(payload) ?? `Hermes run ${input.terminal.status}`
      : null;
  const errorMessage = rawErrorMessage ? redactText(rawErrorMessage) : null;

  const explicitModelStarted =
    payload.model_response_started === true ||
    payload.modelResponseStarted === true ||
    Boolean(nonEmpty(payload.first_token_at) ?? nonEmpty(payload.firstTokenAt));
  const explicitModelNotStarted =
    payload.model_response_started === false ||
    payload.modelResponseStarted === false;

  const modelResponseStarted = explicitModelStarted
    ? true
    : explicitModelNotStarted
      ? false
      : (input.modelResponseStarted ??
        (input.outputChunks.length > 0 ||
          output.length > 0 ||
          (usage?.outputTokens ?? 0) > 0));

  const isFailed = input.terminal.status === "failed" || mapped.errorCode !== null;
  const failedBeforeModel = isFailed && !modelResponseStarted;

  const isCooldown = isCooldownOrRateLimit(payload, errorMessage);
  const overflow = mapped.errorCode === "hermes_gateway_run_failed"
    ? classifyInputOverflow(rawErrorMessage)
    : null;
  // myrmidon(RECOVERY-HERMES-GATEWAY): see the signature constant above — a
  // failed turn whose message carries the upstream-connection signature is
  // transient, so it is marked for a bounded retry. Any other failed turn
  // stays a plain provider failure.
  // myrmidon(PERF-DIET-I): a failed turn carrying the LiteLLM key-permission
  // signature is permanent_config_error (case-insensitive — the 403 body's
  // casing varies with the gateway version), so recovery blocks the issue
  // instead of retrying the same 403.
  const errorFamily =
    overflow?.provider === "hermes"
      ? "input_overflow"
      : mapped.errorCode === "hermes_gateway_run_failed" &&
    providerErrorAsContent
      ? "transient_upstream"
      : mapped.errorCode === "hermes_gateway_run_failed" &&
          errorMessage !== null &&
          errorMessage.includes(HERMES_GATEWAY_CONNECTION_ERROR_SIGNATURE)
        ? "transient_upstream"
      : mapped.errorCode === "hermes_gateway_run_failed" &&
          errorMessage !== null &&
          (errorMessage.toLowerCase().includes(HERMES_GATEWAY_KEY_NOT_ALLOWED_SIGNATURE) ||
            /\bkey_model_access_denied\b/i.test(errorMessage))
        ? "permanent_config_error"
        : overflow
          ? "input_overflow"
          : isCooldown
            ? "provider_quota"
            : null;

  const retryNotBefore = isCooldown
    ? extractCooldownRetryNotBefore(payload)
    : null;

  if (providerErrorAsContent) {
    console.warn("provider_error_as_content", { model: extractModel(payload) ?? input.configuredModel ?? "unknown" });
  }
  return {
    exitCode: mapped.exitCode,
    signal: mapped.signal,
    timedOut: false,
    provider: "hermes_gateway",
    // myrmidon(F06-MODEL-TELEMETRY): payload first, configured model last —
    // see extractModel().
    model: extractModel(payload) ?? nonEmptyModel(input.configuredModel),
    ...(input.promptBreakdown ? { promptBreakdown: input.promptBreakdown } : {}),
    ...(input.sectionChars ? { sectionChars: input.sectionChars } : {}),
    ...(input.toolSchemaChars != null ? { toolSchemaChars: input.toolSchemaChars } : {}),
    ...(input.toolSchemaTokens != null ? { toolSchemaTokens: input.toolSchemaTokens } : {}),
    ...(input.toolResultChars != null ? { toolResultChars: input.toolResultChars } : {}),
    ...(input.toolResultTokens != null ? { toolResultTokens: input.toolResultTokens } : {}),
    ...(input.compacted != null ? { compacted: input.compacted } : {}),
    ...(input.preCompactChars != null ? { preCompactChars: input.preCompactChars } : {}),
    ...(input.postCompactChars != null ? { postCompactChars: input.postCompactChars } : {}),
    ...(mapped.errorCode ? { errorCode: mapped.errorCode } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    ...(errorFamily ? { errorFamily } : {}),
    // myrmidon(OPE-11947): the model returned nothing and no tool ran, so the
    // retry scheduler may replay the run (absent evidence never authorizes it).
    ...(hermesNoReply && !hasToolCalls
      ? { executionRecovery: { kind: "bootstrap", providerWorkStarted: false } as const }
      : {}),
    failedBeforeModel,
    retryNotBefore,
    ...(usage ? { usage } : {}),
    ...(costUsd !== null ? { costUsd } : {}),
    // myrmidon(TG-REPLY-FULL): the summary is the text the chat bridge delivers to
    // the owner when the run has no separate final message, so it must carry the
    // complete answer. A 2,000-character cut here reached Telegram as a
    // silently truncated reply; length is handled downstream by splitting.
    ...(output && !providerErrorAsContent ? { summary: output } : {}),
    sessionId: sessionDisplayId,
    sessionParams: {
      hermesRunId: input.terminal.runId,
      ...(sessionId && sessionDisplayId === sessionId ? { hermesSessionId: sessionId } : {}),
      strategy: input.strategy,
      ...(input.wakeBlockDigests && Object.keys(input.wakeBlockDigests).length > 0
        ? { wakeBlockDigests: input.wakeBlockDigests }
        : {}),
    },
    sessionDisplayId,
    resultJson: {
      run_id: input.terminal.runId,
      status: input.terminal.status,
      session_id: sessionDisplayId,
      last_event: input.terminal.eventName ?? null,
      // myrmidon(1.6.4-HERMES-LONG-RESPONSE): the full agent answer lives here
      // under the standard `result` key the comment builder reads, while the
      // top-level `summary` stays a bounded copy for run lists/journals. The
      // `output` key is kept for existing gateway-specific consumers.
      result: providerErrorAsContent ? "" : output ?? "",
      output: providerErrorAsContent ? "" : output ?? "",
      usage: usage ?? null,
      cost_usd: costUsd,
      modelCallCount: modelCallCount,
      modelCallCountSource,
      gatewayCallIds: payloadCallIds.gatewayCallIds,
      gatewayCallIdsTruncated: payloadCallIds.gatewayCallIdsTruncated,
      litellmRequestIds: payloadCallIds.litellmRequestIds,
      litellmRequestIdsTruncated: payloadCallIds.litellmRequestIdsTruncated,
      modelResponseStarted,
      failedBeforeModel,
      ...(failedBeforeModel ? { failed_before_model: true } : {}),
      ...(isCooldown ? { cooldown: true } : {}),
      ...(retryNotBefore ? { retryNotBefore } : {}),
      ...(input.promptBreakdown ? { promptBreakdown: input.promptBreakdown } : {}),
      // myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): per-call LLM trace emitted
      // for the server to persist into llm_call_traces. Content-free — only
      // sizes, hashes, usage. See server/src/myrmidon/tokens-trace/domain.ts.
      ...((): Record<string, unknown> => {
        const traces = buildLlmCallTraces({
          promptBreakdown: input.promptBreakdown,
          sectionChars: input.sectionChars,
          usage,
          costUsd,
          payload,
          toolsRev: input.toolsRev ?? null,
          toolCount: input.toolCount ?? null,
          modelAttemptId: input.modelAttemptId,
          toolSchemaChars: input.toolSchemaChars ?? null,
          toolSchemaTokens: input.toolSchemaTokens ?? null,
          toolResultChars: input.toolResultChars ?? null,
          toolResultTokens: input.toolResultTokens ?? null,
          compacted: input.compacted ?? false,
          preCompactChars: input.preCompactChars ?? null,
          postCompactChars: input.postCompactChars ?? null,
        });
        return traces.length > 0 ? { llmCallTraces: { version: 1, calls: traces } } : {};
      })(),
      ...(providerErrorAsContent ? { provider_error_as_content: true } : {}),
      // myrmidon(OPE-11947): the board defers the retry of a model-unavailable
      // run by 30 min and up instead of the 30 s transient pair, and auto-resume
      // returns the agent on the same long schedule. Every provider-error-as-content text
      // (Hermes' "No reply" notice, an overload, a quota or maintenance reply)
      // means the model pool did not answer, so the marker follows
      // providerErrorAsContent, not only the "No reply" sentinel. Replay safety
      // is a separate question, answered by executionRecovery above.
      ...(providerErrorAsContent ? { model_unavailable: true } : {}),
      // myrmidon(RUN-GUARD-HINT) part B: a run stopped after the guard's
      // hint-before-stop correction carries the hint reason in resultJson for
      // the part-D measurement and debugging.
      ...(input.runGuardHint ? { runGuardHint: input.runGuardHint } : {}),
    },
  };
}

async function stopRun(input: {
  ctx: AdapterExecutionContext;
  baseUrl: URL;
  headers: Record<string, string>;
  runId: string;
  redactText?: TextRedactor;
}): Promise<Record<string, unknown> | null> {
  try {
    // myrmidon(G4): bound this request so a hung gateway cannot block
    // execute()'s return past the platform's own stop-verification deadline
    // — see STOP_REQUEST_TIMEOUT_MS.
    const stopped = await fetchJson(apiUrl(input.baseUrl, `/v1/runs/${encodeURIComponent(input.runId)}/stop`), {
      method: "POST",
      headers: input.headers,
      signal: AbortSignal.timeout(STOP_REQUEST_TIMEOUT_MS),
    });
    const cancellation = input.ctx.paperclipCancellation?.current;
    await input.ctx.onLog(
      "stdout",
      `[hermes-gateway] stop requested for run ${input.runId} correlationId=${cancellation?.correlationId ?? "unknown"} sender=${cancellation?.source.actor ?? cancellation?.source.code ?? "unknown"}\n`,
    );
    return asRecord(stopped);
  } catch (err) {
    await input.ctx.onLog("stderr", `[hermes-gateway] stop request failed: ${redactErrorMessage(err, input.redactText)}\n`);
    return null;
  }
}

/**
 * myrmidon(HERMES-GATEWAY-CLOSE, OPE-11889): provenance travels as HTTP header
 * values, which must be single-line Latin-1. An operator's cancellation reason
 * is free text (often Russian); one character above U+00FF makes fetch throw
 * before the request is sent, and the best-effort stop then silently never
 * reached the gateway. Non-ASCII text is percent-encoded, control characters
 * dropped, length bounded.
 */
function headerSafe(value: string): string {
  const flat = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 160);
  return /^[\x20-\x7e]*$/.test(flat) ? flat : encodeURIComponent(flat);
}

/**
 * myrmidon(HERMES-RUN-REATTACH): board-side stop for a gateway run the board
 * is not actively supervising (no live adapter execution): the heartbeat
 * cancellation path calls this with the run's persisted externalRunId so the
 * gateway slot frees immediately instead of staying occupied until the
 * gateway's own timeout sweeps it. Best-effort and bounded: a failed stop is
 * logged by the caller and never blocks the cancellation itself.
 */
export async function stopGatewayRunForBoard(input: {
  baseUrl: string;
  apiKey: string;
  gatewayRunId: string;
  cancellation?: {
    correlationId: string;
    source: { code: string; endpoint?: string; actor?: string };
    reason: string;
  };
}): Promise<{ stopped: boolean }> {
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  if (!baseUrl) return { stopped: false };
  try {
    await fetchJson(apiUrl(baseUrl, `/v1/runs/${encodeURIComponent(input.gatewayRunId)}/stop`), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.apiKey}`,
        ...(input.cancellation
          ? {
              "x-paperclip-correlation-id": headerSafe(input.cancellation.correlationId),
              "x-paperclip-cancellation-source": headerSafe(input.cancellation.source.code),
              ...(input.cancellation.source.endpoint ? { "x-paperclip-cancellation-endpoint": headerSafe(input.cancellation.source.endpoint) } : {}),
              ...(input.cancellation.source.actor ? { "x-paperclip-cancellation-actor": headerSafe(input.cancellation.source.actor) } : {}),
              "x-paperclip-cancellation-reason": headerSafe(input.cancellation.reason),
            }
          : {}),
      },
      signal: AbortSignal.timeout(STOP_REQUEST_TIMEOUT_MS),
    });
    return { stopped: true };
  } catch {
    // 404 means the gateway already forgot the run; anything else (network,
    // auth) is the operator's signal to check the gateway. Either way the
    // board-side cancellation proceeds.
    return { stopped: false };
  }
}

/**
 * myrmidon(HERMES-RUN-REATTACH, OPE-10023): probe whether a remote gateway run
 * is still alive on the bot gateway, completed, missing (404), or unreachable.
 */
export async function probeGatewayRunForBoard(input: {
  baseUrl: string;
  apiKey?: string | null;
  headers?: Record<string, string> | string | null;
  gatewayRunId: string;
  timeoutMs?: number;
}): Promise<{
  state: "live" | "terminal" | "not_found" | "unreachable";
  status: string | null;
  error?: string;
}> {
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  if (!baseUrl) {
    return { state: "unreachable", status: null, error: "Missing or invalid baseUrl" };
  }
  const extraHeaders = parseHeaders(input.headers);
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...extraHeaders,
  };
  if (input.apiKey) {
    headers.Authorization = `Bearer ${input.apiKey}`;
  }
  const timeoutMs = input.timeoutMs ?? STOP_REQUEST_TIMEOUT_MS;
  try {
    const observed = await fetchJson(
      apiUrl(baseUrl, `/v1/runs/${encodeURIComponent(input.gatewayRunId)}`),
      {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    const status = extractStatus(observed);
    if (!status) {
      return { state: "not_found", status: null };
    }
    if (TERMINAL_STATUSES.has(status)) {
      return { state: "terminal", status };
    }
    return { state: "live", status };
  } catch (err) {
    const hermesError = err as HermesHttpError;
    if (hermesError && hermesError.status === 404) {
      return { state: "not_found", status: null };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { state: "unreachable", status: null, error: message };
  }
}


async function fetchFinalStatus(input: {
  baseUrl: URL;
  headers: Record<string, string>;
  runId: string;
  deadlineMs: number;
}): Promise<Record<string, unknown> | null> {
  const deadline = Date.now() + input.deadlineMs;
  while (Date.now() < deadline) {
    try {
      // myrmidon(G4): same request-timeout reasoning as stopRun above — this
      // loop's own Date.now() deadline check cannot bound a single hung
      // request.
      const status = await fetchJson(apiUrl(input.baseUrl, `/v1/runs/${encodeURIComponent(input.runId)}`), {
        method: "GET",
        headers: input.headers,
        signal: AbortSignal.timeout(STOP_REQUEST_TIMEOUT_MS),
      });
      const record = asRecord(status);
      const normalized = extractStatus(status);
      if (normalized && TERMINAL_STATUSES.has(normalized)) return record;
    } catch {
      // myrmidon(G4): one failed GET (a 5xx, or the STOP_REQUEST_TIMEOUT_MS
      // guard above firing) says nothing about the run — keep polling until
      // the deadline, so a stop that lands a moment later is still confirmed
      // instead of the whole verification giving up on the first blip.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return null;
}

function redactErrorMessage(err: unknown, redactText: TextRedactor = sanitizeSensitiveText): string {
  if (err instanceof Error) return redactText(err.message);
  return redactText(String(err));
}

/** myrmidon(RECOVERY-HERMES-GATEWAY): the gateway run id the previous attempt
 * left in this task session (sessionCodec, gateway/server/index.ts, persists
 * sessionParams.hermesRunId). sessionParams is keyed by the task session, so
 * this is the run that was working this issue before this attempt. */
function readPredecessorRunId(ctx: AdapterExecutionContext): string | null {
  const params = ctx.runtime?.sessionParams;
  if (!params || typeof params !== "object") return null;
  const value = (params as Record<string, unknown>).hermesRunId;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * myrmidon(HERMES-RUN-REATTACH): the gateway run id the heartbeat service
 * persisted on THIS run's row (externalRunId) before the board restarted, and
 * re-injected into the context (context.reattachGatewayRunId) when it
 * re-dispatches the same run after startup. Distinct from the predecessor
 * guard: the reattach id is the same logical attempt resuming supervision of
 * the very run it created, not a previous turn that must be stopped.
 */
export function readReattachGatewayRunId(ctx: AdapterExecutionContext): string | null {
  const value = ctx.context?.reattachGatewayRunId;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** Test alias for readReattachGatewayRunId. */
export const readReattachGatewayRunIdForTest = readReattachGatewayRunId;

/**
 * myrmidon(HERMES-RUN-REATTACH): decide whether the run can be reattached.
 * A single bounded GET /v1/runs/{id} (same request bound as the stop path):
 * - a live (non-terminal) status → attach and keep supervising;
 * - a terminal status → attach too: consumeEvents/pollStatus will resolve the
 *   terminal state and the run's result lands on the board as if it never
 *   restarted (the result is read back from the gateway, not replayed);
 * - unknown (404) or unreachable → do not attach; the caller falls back to the
 *   ordinary create path with this attempt's own Idempotency-Key.
 */
async function probeReattachRun(input: {
  ctx: AdapterExecutionContext;
  baseUrl: URL;
  headers: Record<string, string>;
  runId: string;
  redactText: TextRedactor;
}): Promise<{ attached: boolean; status: string | null }> {
  try {
    const observed = await fetchJson(apiUrl(input.baseUrl, `/v1/runs/${encodeURIComponent(input.runId)}`), {
      method: "GET",
      headers: input.headers,
      signal: AbortSignal.timeout(STOP_REQUEST_TIMEOUT_MS),
    });
    const status = extractStatus(observed);
    // A readable status (live or terminal) proves the gateway still owns the
    // run; reattach either way. No status shape we can parse → treat as
    // unknown and fall back to create.
    return { attached: status !== null, status };
  } catch (err) {
    await input.ctx.onLog(
      "stderr",
      `[hermes-gateway] reattach probe for run ${input.runId} failed (${redactErrorMessage(err, input.redactText)}); creating a fresh run instead\n`,
    );
    return { attached: false, status: null };
  }
}

/**
 * myrmidon(RECOVERY-HERMES-GATEWAY): make sure a predecessor gateway run is no
 * longer live before this attempt creates its own run — never start a second
 * turn over a live one.
 *
 * Returns true when this attempt may proceed:
 * - the predecessor already reports a terminal status;
 * - its status cannot be read at all (unreachable gateway, 404 for a run the
 *   gateway no longer knows): nothing proves a live turn, and the create
 *   below still carries its own Idempotency-Key, so a duplicate cannot happen
 *   for this attempt;
 * - a stop was requested and a terminal status followed within STOP_GRACE_MS.
 *
 * Returns false only when the predecessor answered and stayed non-terminal
 * after the stop: the caller then fails with a retryable error instead of
 * creating a run beside it.
 */
async function settlePredecessorRun(input: {
  ctx: AdapterExecutionContext;
  baseUrl: URL;
  headers: Record<string, string>;
  runId: string;
  redactText: TextRedactor;
}): Promise<boolean> {
  let observedStatus: string | null = null;
  try {
    // Same per-request bound as fetchFinalStatus's poll: a hung gateway must
    // not block this attempt past the platform's own stop-verification
    // deadline (STOP_REQUEST_TIMEOUT_MS).
    const observed = await fetchJson(apiUrl(input.baseUrl, `/v1/runs/${encodeURIComponent(input.runId)}`), {
      method: "GET",
      headers: input.headers,
      signal: AbortSignal.timeout(STOP_REQUEST_TIMEOUT_MS),
    });
    observedStatus = extractStatus(observed);
  } catch {
    return true;
  }
  if (observedStatus && TERMINAL_STATUSES.has(observedStatus)) return true;
  await input.ctx.onLog(
    "stdout",
    `[hermes-gateway] predecessor run ${input.runId} is still live (${observedStatus ?? "unknown status"}); stopping it before a new turn\n`,
  );
  await stopRun({
    ctx: input.ctx,
    baseUrl: input.baseUrl,
    headers: input.headers,
    runId: input.runId,
    redactText: input.redactText,
  });
  const finalStatus = await fetchFinalStatus({
    baseUrl: input.baseUrl,
    headers: input.headers,
    runId: input.runId,
    deadlineMs: STOP_GRACE_MS,
  });
  return finalStatus !== null;
}

export function errorResult(
  err: unknown,
  redactText: TextRedactor = sanitizeSensitiveText,
  stateOrModelResponseStarted?: ExecutionState | { modelResponseStarted?: boolean } | boolean,
): AdapterExecutionResult {
  const hermesError = err as HermesHttpError;
  const code = hermesError.code ?? "hermes_gateway_protocol_error";
  const classified = hermesError.status ? classifyHttpError(hermesError.status) : null;
  const errorBody = asRecord(hermesError.body);
  const nestedError = asRecord(errorBody?.error);
  const usageLimitError =
    nestedError?.type === "usage_limit_reached" ||
    errorBody?.error_type === "usage_limit_reached" ||
    errorBody?.type === "usage_limit_reached";
  const bodyErrorMessage =
    nonEmpty(nestedError?.message) ??
    nonEmpty(errorBody?.message) ??
    nonEmpty(errorBody?.detail);
  const baseMessage = bodyErrorMessage ? redactText(bodyErrorMessage) : redactErrorMessage(err, redactText);
  const errorMessage = code === "hermes_gateway_auth_failed"
    ? `${baseMessage}. Check adapterConfig.apiKey matches the Hermes API_SERVER_KEY for the running gateway.`
    : baseMessage;

  const isDeploymentCooldown =
    errorMessage !== null && LITELLM_DEPLOYMENT_COOLDOWN_RE.test(errorMessage);

  const isCooldown =
    isDeploymentCooldown ||
    usageLimitError ||
    errorBody?.cooldown === true ||
    nestedError?.cooldown === true ||
    errorBody?.error_type === "cooldown_error" ||
    nestedError?.type === "cooldown_error";

  const rawRetryNotBefore =
    (isCooldown ? extractCooldownRetryNotBefore(errorBody ?? {}) : null) ??
    hermesError.retryNotBefore ??
    nonEmpty(errorBody?.retry_not_before) ??
    nonEmpty(errorBody?.retryNotBefore) ??
    nonEmpty(nestedError?.retry_not_before) ??
    nonEmpty(nestedError?.retryNotBefore) ??
    (errorBody?.retry_after ? String(errorBody.retry_after) : null) ??
    (nestedError?.retry_after ? String(nestedError.retry_after) : null);

  const parsedRetryNotBefore = parseRetryAfterToIso(rawRetryNotBefore);

  const retryNotBefore = parsedRetryNotBefore ?? undefined;
  // Provider-quota (deployment cooldown) must outrank the generic 429
  // classification, or every structured cooldown arriving on HTTP 429 would
  // be misfiled as transient_upstream.
  const errorFamily =
    (isCooldown
      ? "provider_quota"
      : classified?.family) ??
    (code === "hermes_gateway_connect_failed" ? "transient_upstream" : null);

  const modelResponseStarted =
    typeof stateOrModelResponseStarted === "boolean"
      ? stateOrModelResponseStarted
      : Boolean(stateOrModelResponseStarted?.modelResponseStarted);
  const failedBeforeModel = !modelResponseStarted;

  return {
    exitCode: 1,
    signal: null,
    timedOut: false,
    errorCode: code,
    errorFamily,
    retryNotBefore,
    errorMessage,
    failedBeforeModel,
    errorMeta: {
      ...(hermesError.status ? { status: hermesError.status } : {}),
      ...(hermesError.body ? { body: redactForLog(hermesError.body, [], 0, redactText) as Record<string, unknown> } : {}),
    },
    resultJson: {
      status: "failed",
      errorCode: code,
      errorFamily,
      errorMessage,
      retryNotBefore,
      modelResponseStarted,
      failedBeforeModel,
      ...(failedBeforeModel ? { failed_before_model: true } : {}),
      ...(isCooldown ? { cooldown: true } : {}),
    },
  };
}

/** myrmidon(G4): a signal that aborts CREATE_CANCEL_GRACE_MS after `source`
 * aborts (or never, if `source` is undefined or never aborts) — gives an
 * in-flight create request a short window to resolve on its own (the
 * response, with a run_id, may already be on the wire) once operator
 * cancellation arrives, instead of cutting it off the instant `source`
 * aborts. */
function delayedAbortSignal(source: AbortSignal | undefined, delayMs: number): AbortSignal {
  const controller = new AbortController();
  const arm = () => {
    // unref: if the create request already settled on its own (the common
    // case — this grace timer firing is the exception, not the rule), this
    // must not be the thing that keeps the process alive for delayMs.
    setTimeout(() => controller.abort(source?.reason), delayMs).unref();
  };
  if (source) {
    if (source.aborted) arm();
    else source.addEventListener("abort", arm, { once: true });
  }
  return controller.signal;
}

/** myrmidon(G4): fetchJson preserves fetch()'s own thrown error as `.cause`
 * (see fetchJson above) and that error's own `.cause` is where a network
 * failure's code (e.g. "ECONNREFUSED") lives — the same one level
 * fetchFailureMessage already reads to build the log message. Two hops from
 * the error execute() catches: its `.cause` is fetch()'s error, and that
 * error's `.cause` is the `{code}` record. */
function connectErrorCode(err: unknown): string | null {
  const outer = err instanceof Error ? (err as { cause?: unknown }).cause : null;
  const inner = outer instanceof Error ? (outer as { cause?: unknown }).cause : null;
  const code = inner && typeof inner === "object" ? (inner as { code?: unknown }).code : null;
  if (typeof code === "string") return code;
  const outerCode = outer && typeof outer === "object" ? (outer as { code?: unknown }).code : null;
  if (typeof outerCode === "string") return outerCode;
  const errCode = err && typeof err === "object" ? (err as { code?: unknown }).code : null;
  if (typeof errCode === "string") return errCode;
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (msg.includes("EAI_AGAIN")) return "EAI_AGAIN";
  if (msg.includes("ECONNREFUSED")) return "ECONNREFUSED";
  if (msg.includes("ENOTFOUND")) return "ENOTFOUND";
  if (msg.includes("EHOSTUNREACH")) return "EHOSTUNREACH";
  return null;
}

// myrmidon(G4): network failures that unambiguously never reached Hermes at
// all (refused, unresolvable, or unroutable host). ECONNRESET is deliberately
// NOT here: a reset can arrive after the request was already written, when
// Hermes may have admitted the run, and the error code alone cannot tell the
// two cases apart — the same goes for a timeout.
const UNAMBIGUOUS_PRE_SEND_CONNECT_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "EAI_AGAIN",
]);

/** myrmidon(G4): true only when a failed POST /v1/runs proves Hermes never
 * admitted the run — either it answered outright with a 4xx (including 429),
 * or the connection itself never reached it. Anything else (a 5xx, a reset,
 * our own create-request timeout/cancellation cutoff, or a 409 — the
 * idempotency store saying a run under this key WAS admitted) is ambiguous:
 * Hermes may already have accepted the run under this Idempotency-Key. See
 * execute()'s create-request catch block. */
function isUnambiguousCreateNonStart(err: unknown): boolean {
  const hermesError = err as HermesHttpError;
  if (typeof hermesError.status === "number") {
    return hermesError.status >= 400 && hermesError.status < 500 && hermesError.status !== 409;
  }
  const code = connectErrorCode(err);
  return code !== null && UNAMBIGUOUS_PRE_SEND_CONNECT_ERROR_CODES.has(code);
}

export async function execute(ctx: AdapterExecutionContext): Promise<AdapterExecutionResult> {
  const fallbackModels = readGatewayFallbackModels(ctx.config);
  const apiBaseUrlValue = asString(ctx.config.apiBaseUrl ?? ctx.config.url, "").trim();
  if (!apiBaseUrlValue) {
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorCode: "hermes_gateway_api_base_url_missing",
      errorMessage: "Hermes gateway adapter requires apiBaseUrl.",
      failedBeforeModel: true,
      resultJson: {
        failedBeforeModel: true,
        failed_before_model: true,
      },
    };
  }

  const baseUrl = normalizeBaseUrl(apiBaseUrlValue);
  if (!baseUrl) {
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorCode: "hermes_gateway_api_base_url_invalid",
      errorMessage: `Invalid Hermes gateway apiBaseUrl: ${apiBaseUrlValue}`,
      failedBeforeModel: true,
      resultJson: {
        failedBeforeModel: true,
        failed_before_model: true,
      },
    };
  }
  // myrmidon(H3): pass the URL so the check can trust the fleet's own
  // bot-container host names without any card flag (see transport-security).
  if (isRemotePlainHttp(baseUrl) && !allowsInsecureRemoteHttp(baseUrl, ctx.config)) {
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorCode: "hermes_gateway_plain_http_remote_denied",
      errorMessage: remotePlainHttpDeniedMessage(baseUrl.hostname),
      failedBeforeModel: true,
      resultJson: {
        failedBeforeModel: true,
        failed_before_model: true,
      },
    };
  }

  const apiKey = nonEmpty(ctx.config.apiKey) ?? nonEmpty(ctx.config.token);
  if (!apiKey) {
    return {
      exitCode: 1,
      signal: null,
      timedOut: false,
      errorCode: "hermes_gateway_api_key_missing",
      errorMessage: "Hermes gateway adapter requires apiKey.",
      failedBeforeModel: true,
      resultJson: {
        failedBeforeModel: true,
        failed_before_model: true,
      },
    };
  }

  const timeoutSec = parseNonNegativeNumber(ctx.config.timeoutSec, DEFAULT_TIMEOUT_SEC);
  const timeoutMs = timeoutSec > 0 ? Math.ceil(timeoutSec * 1000) : 0;
  const reconnectMs = Math.floor(clamp(parseNonNegativeNumber(ctx.config.eventReconnectMs, DEFAULT_EVENT_RECONNECT_MS), 250, 30_000));
  const pollIntervalMs = Math.floor(clamp(parseNonNegativeNumber(ctx.config.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS), 250, 10_000));
  const strategy = resolveEffectiveSessionKeyStrategy({
    configuredStrategy: normalizeSessionKeyStrategy(ctx.config.sessionKeyStrategy),
    developerOnlyTaskSession: ctx.config.developerOnlyTaskSession === true,
  });
  // myrmidon(G4): raw debug JSON is opt-in; see handleEvent/logCompactEvent.
  const debugEvents = ctx.config.debugEvents === true;
  // myrmidon(G4): the Idempotency-Key, the "run" session-key strategy, and
  // buildInput()'s "Run ID:" line are all keyed on this attempt's own
  // ctx.runId — never on ctx.context.retryOfRunId, even when it is set.
  // heartbeat.ts sets retryOfRunId on far more than a process-lost retry:
  // enqueueMissingIssueCommentRetry and the planned-continuation paths
  // (around heartbeat.ts:15671/:15721, covering missing_issue_comment and
  // transient_failure among others) all chain retryOfRunId to the
  // predecessor's run id, and each such retry carries its own
  // wakeReason/paperclipWake, so its /v1/runs body legitimately differs
  // from the predecessor's. Keying off the predecessor's id would fingerprint
  // that different body against the predecessor's stored one and get a 409
  // conflict (api_server_runs.py's idempotency reserve/lookup) instead of a
  // fresh run — or, once the predecessor's 24h idempotency record has
  // expired, silently try to attach to a run this adapter has no live
  // process for (SESSIONED_LOCAL_ADAPTERS omits hermes_gateway, so the
  // pid-tracked process_lost retry this was originally written for never
  // actually reaches this adapter). ctx.runId is unique per attempt, so a
  // `replayed:true` response from Hermes is now only ever a genuine
  // duplicate create for this very attempt; that handling is kept below.
  const idempotencyKey = nonEmpty(ctx.config.modelAttemptId) ?? ctx.runId;
  // myrmidon(PERF-DIET-K): the board's session generation for this issue (see
  // server/src/myrmidon/session-generations/); 1 = the vendor's unsuffixed key.
  const sessionGeneration = readSessionGeneration(ctx.config.sessionGeneration);
  const sessionKey = resolveSessionKey({
    strategy,
    companyId: ctx.agent.companyId,
    agentId: ctx.agent.id,
    runId: idempotencyKey,
    issueId: issueIdFromContext(ctx),
    generation: sessionGeneration,
  });
  const extraHeaders = parseHeaders(ctx.config.headers);
  // myrmidon(MEMORY-CENTRAL-B): create the client here (no network yet); the
  // read happens below once the redactor exists, before the run body is
  // built. Off/unconfigured => null and every branch below is untouched
  // vendor behavior.
  const centralHistorySettings = readCentralHistorySettings(ctx);
  const centralHistoryClient: CentralHistoryClient | null = createCentralHistoryClient(centralHistorySettings);
  const runHeaders = buildHeaders({
    apiKey,
    sessionKey,
    runId: idempotencyKey,
    // myrmidon(OPE-10602): the board's run id for the gateway to bind as
    // $PAPERCLIP_RUN_ID — always ctx.runId (see buildHeaders note).
    paperclipRunId: ctx.runId,
    extraHeaders,
    accept: "application/json",
    contentType: "application/json",
  });
  const eventHeaders = buildHeaders({
    apiKey,
    sessionKey,
    runId: idempotencyKey,
    paperclipRunId: ctx.runId,
    extraHeaders,
    accept: "text/event-stream",
  });
  const cancellation = ctx.paperclipCancellation?.current;
  if (cancellation) {
    runHeaders["X-Paperclip-Cancellation-Id"] = cancellation.correlationId;
    runHeaders["X-Paperclip-Cancellation-Source"] = cancellation.source.code;
    eventHeaders["X-Paperclip-Cancellation-Id"] = cancellation.correlationId;
    eventHeaders["X-Paperclip-Cancellation-Source"] = cancellation.source.code;
  }
  const redactText = createTextRedactor([
    apiKey,
    sessionKey,
    runHeaders.Authorization,
    runHeaders["X-Hermes-Session-Key"],
    // myrmidon(CONTAINER-GITHUB-WRITE): the GitHub broker capability rides the
    // request body; any future body echo (error detail, debug log) must not
    // print it. The body itself is only ever serialized into the POST, never
    // logged (onMeta carries command/urls only), so this is belt-and-braces.
    // Read from the same env buildRunBody forwards (parseObject accepts both
    // a record and a JSON string), so the two stay in sync.
    asString(parseObject(ctx.config.env)[GITHUB_BROKER_TOKEN_ENV_KEY], ""),
  ]);

  // myrmidon(G4): the instructions bundle Paperclip materializes for managed
  // agents (same instructionsFilePath hermes_local reads — execute.ts
  // ~422-447); supportsInstructionsBundle: true (gateway/index.ts) makes the
  // server populate this key.
  const instructionsFilePath = nonEmpty(ctx.config.instructionsFilePath);
  let agentInstructionsBundle = "";
  if (instructionsFilePath) {
    try {
      agentInstructionsBundle = await fs.readFile(instructionsFilePath, "utf-8");
      await ctx.onLog(
        "stdout",
        `[hermes-gateway] Loaded agent instructions from ${instructionsFilePath} (${agentInstructionsBundle.length} chars)\n`,
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await ctx.onLog(
        "stdout",
        `[hermes-gateway] Warning: could not read agent instructions file "${instructionsFilePath}": ${reason}\n`,
      );
    }
  }

  // myrmidon(1.6.6-HERMES-SKILLS-A): deliver the Myrmidon-managed skills
  // before POST /v1/runs, at the same boundary hermes_local reconcile skills
  // (execute.ts:372-389). The preferred route — reading/writing the gateway
  // profile's skills.external_dirs over the API — does not exist on the
  // pinned image (no profile/skills write endpoint in api_server.py's route
  // table), so the skills ride the run body as paperclip_skills and the
  // image's run-scoped-skills patch materializes them into the run profile's
  // skills root before the agent starts. Without the key in ctx.config the
  // whole block is a no-op (a developer outside the board is unaffected) —
  // buildPaperclipSkillsField returns undefined and JSON drops the field.
  // Any reconcile/fact-check failure aborts before the run is created, with
  // the same "Cannot start without the required Myrmidon-managed skills"
  // message as hermes_local; the redactor is applied defensively even though
  // the module's own messages never carry secrets.
  let paperclipSkillsField: ReturnType<typeof buildPaperclipSkillsField> = undefined;
  if (Object.prototype.hasOwnProperty.call(ctx.config, "paperclipRuntimeSkills")) {
    try {
      const skillsReconcile = await reconcileGatewayPaperclipSkills(ctx.config, {
        moduleDir: path.dirname(fileURLToPath(import.meta.url)),
        onLog: (line) => ctx.onLog("stdout", line),
      });
      paperclipSkillsField = buildPaperclipSkillsField(skillsReconcile);
      if (skillsReconcile && paperclipSkillsField) {
        // The fact-check verifies the assembled field carries every desired
        // entry before the POST sends it; the image patch re-verifies by
        // reading the profile's skills root after materialization and fails
        // the run loudly when an entry did not land.
        factCheckGatewayPaperclipSkills({
          skills: paperclipSkillsField,
          expected: skillsReconcile.expected,
        });
        await ctx.onLog(
          "stdout",
          `[hermes-gateway] skills fact-check: ${paperclipSkillsField.length} Myrmidon-managed skill(s) verified in the run-body field\n`,
        );
      }
    } catch (err) {
      const reason = redactErrorMessage(err, redactText);
      await ctx.onLog(
        "stderr",
        `[hermes-gateway] Cannot start without the required Myrmidon-managed skills: ${reason}\n`,
      );
      return {
        exitCode: 1,
        signal: null,
        timedOut: false,
        errorCode: "paperclip_skills_unavailable",
        errorMessage: `Cannot start without the required Myrmidon-managed skills: ${reason}`,
        provider: "hermes_gateway",
        sessionParams: { strategy },
        sessionDisplayId: sessionKey ? redactText(sessionKey) : null,
      };
    }
  }

  const body = buildRunBody(ctx, sessionKey, agentInstructionsBundle, idempotencyKey, paperclipSkillsField,
    strategy === "issue" && Boolean(issueIdFromContext(ctx)) && sessionGeneration > 1);
  // myrmidon(1.6.5 PROMPT-BUDGET A): the per-section prompt-token breakdown
  // of the request body. Recorded on every return path's resultJson so the
  // server can persist it into heartbeat_runs.usageJson.promptBreakdown even
  // for a run that never reached a terminal provider usage report.
  // Note: the breakdown is measured on the wake input BEFORE the central
  // history block below is appended, so `input` sections reflect the prompt
  // as assembled by buildInput — not the post-restore wake text.
  const promptBreakdown = body.promptBreakdown;
  // myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): actual char counts per section,
  // parallel to promptBreakdown.parts. Passed through to buildLlmCallTraces.
  const sectionChars = body.sectionChars;
  // myrmidon(MEMORY-CENTRAL-B): the read happens before the run body is
  // consumed — a store failure never blocks a run: the wake proceeds without
  // the restored block, the reason is logged.
  let restoredHistoryBlock = "";
  if (centralHistoryClient && sessionKey) {
    try {
      const storedTurns = await centralHistoryClient.loadTurns({
        sessionKey,
        maxTurns: centralHistorySettings.maxTurns,
      });
      restoredHistoryBlock = renderRestoredHistory(storedTurns, centralHistorySettings.maxTurns);
      if (restoredHistoryBlock) {
        body.body.input = `${body.body.input}\n\n---\n\n${restoredHistoryBlock}`;
        await ctx.onLog(
          "stdout",
          `[hermes-gateway] central history: restored ${storedTurns.length} turn(s) into the wake input\n`,
        );
      }
    } catch (err) {
      await ctx.onLog(
        "stderr",
        `[hermes-gateway] central history: read failed (${redactErrorMessage(err, redactText)}); continuing without restored turns\n`,
      );
    }
  }
  // myrmidon(OPE-6168): the model input limit, checked before the request is
  // sent. The board puts the limit of the agent's model (catalog or override)
  // into config.inputLimit; a request over its budget is trimmed here (head and
  // tail of the input kept, the cut named in the middle) instead of being sent
  // to a provider that rejects it. Whether the session itself still has room
  // is the board's decision (it starts a fresh session generation).
  const inputLimitHint = readInputLimitHint(ctx.config[INPUT_LIMIT_CONFIG_KEY]);
  if (inputLimitHint) {
    const requestBody = body.body;
    const inputText = typeof requestBody.input === "string" ? requestBody.input : "";
    const instructionsText = typeof requestBody.instructions === "string" ? requestBody.instructions : "";
    const decision = decideInputLimit({
      hint: inputLimitHint,
      instructionsChars: instructionsText.length,
      inputChars: inputText.length,
    });
    if (decision.action === "trim") {
      const trimmed = trimTextToChars(inputText, decision.targetInputChars);
      requestBody.input = trimmed.text;
      await ctx.onLog(
        "stdout",
        `[hermes-gateway] input limit: the request (${decision.promptChars} chars) exceeds the budget of ${decision.budgetChars} chars for model ${inputLimitHint.model ?? "(unknown)"}; trimmed ${trimmed.removedChars} chars from the input before sending\n`,
      );
    }
  }
  const createRunUrl = apiUrl(baseUrl, "/v1/runs");

  await ctx.onMeta?.({
    adapterType: ADAPTER_TYPE,
    command: "POST /v1/runs",
    commandArgs: [createRunUrl],
    context: {
      runId: ctx.runId,
      timeoutSec,
      eventReconnectMs: reconnectMs,
      sessionKeyStrategy: strategy,
      hasSessionKey: Boolean(sessionKey),
      ...(sessionKey ? { sessionRouteFingerprint: sessionFingerprint(sessionKey) } : {}),
      // myrmidon(PERF-DIET-K): only reported once there is something to see —
      // generation 1 is the ordinary, unsuffixed session.
      ...(sessionGeneration > 1 ? { sessionGeneration } : {}),
    },
  });
  await ctx.onLog("stdout", `[hermes-gateway] creating run at ${createRunUrl} (timeout=${timeoutSec}s, session=${strategy}${sessionGeneration > 1 ? `, generation=g${sessionGeneration}` : ""})\n`);
  await ctx.onLog("stdout", `[hermes-gateway] request headers (redacted): ${stringifyForLog(redactForLog(runHeaders, [], 0, redactText), 3_000)}\n`);

  // myrmidon(G4): opt into signal-based cancellation before any provider
  // work starts (types.ts's AdapterExecutionContext.onCancellationReady:
  // "Opt in to signal-based cancellation before starting provider work"),
  // matching acpx-engine/execute.ts's own opt-in-then-check-aborted shape.
  // Registering only after POST /v1/runs (the previous order) let an abort
  // that arrived during or before that request race past this check and
  // still create a Hermes run for an already-cancelled Paperclip run.
  await ctx.onCancellationReady?.();
  if (ctx.signal?.aborted) {
    return {
      exitCode: 1,
      signal: "SIGTERM",
      timedOut: false,
      errorCode: "hermes_gateway_cancelled",
      errorMessage: "Hermes gateway run was cancelled before it started.",
      provider: "hermes_gateway",
      executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
      resultJson: {
        promptBreakdown,
        executionCancellation: {
          state: "acknowledged",
          acknowledgedAt: new Date().toISOString(),
          forced: false,
        },
      },
      sessionParams: { strategy },
      sessionDisplayId: sessionKey ? redactText(sessionKey) : null,
    };
  }

  // myrmidon(HERMES-RUN-REATTACH): after a board restart, the reattach sweep
  // re-dispatches the SAME heartbeat run (still status=running) with the
  // gateway run id it persisted when the run was created. The adapter then
  // attaches to the provider run instead of creating a second one: consumeEvents
  // and pollStatus below key off the run id either way, so attachment is just
  // "skip the create and use this id". A gateway that no longer knows the run
  // (404) or answers unreachable falls back to the ordinary create path — the
  // idempotency key of this attempt is unchanged, so no duplicate turn can
  // happen either way.
  const reattachRunId = readReattachGatewayRunId(ctx);
  let runId: string | null = null;
  let replayed = false;
  if (reattachRunId) {
    const reattached = await probeReattachRun({
      ctx,
      baseUrl,
      headers: eventHeaders,
      runId: reattachRunId,
      redactText,
    });
    if (reattached.attached) {
      runId = reattachRunId;
      await ctx.onExternalRunId?.(reattachRunId);
      await ctx.onLog(
        "stdout",
        `[hermes-gateway] reattached to gateway run ${reattachRunId} (${reattached.status ?? "unknown status"}) after board restart; no new run created\n`,
      );
    }
  }
  // myrmidon(RECOVERY-HERMES-GATEWAY): never start a second turn over a live
  // predecessor. The task session carries the previous attempt's gateway run
  // id, so a resumed/re-woken task whose earlier turn is still running on the
  // gateway would otherwise get a second turn over the same provider session.
  // A predecessor that is already terminal, unknown or unreachable is no
  // reason to hold this attempt back (see settlePredecessorRun). The create
  // below keeps this attempt's own Idempotency-Key either way — never the
  // predecessor's (see the idempotencyKey comment above).
  const predecessorRunId = readPredecessorRunId(ctx);
  if (predecessorRunId) {
    const predecessorSettled = await settlePredecessorRun({
      ctx,
      baseUrl,
      headers: eventHeaders,
      runId: predecessorRunId,
      redactText,
    });
    if (!predecessorSettled) {
      await ctx.onLog(
        "stderr",
        `[hermes-gateway] predecessor run ${predecessorRunId} did not stop; not creating a second turn\n`,
      );
      return {
        exitCode: 1,
        signal: null,
        timedOut: false,
        errorCode: "hermes_gateway_predecessor_running",
        errorFamily: "transient_upstream",
        errorMessage: `Hermes gateway run ${predecessorRunId} from the previous attempt is still running; waiting for it to stop instead of running two turns at once.`,
        provider: "hermes_gateway",
        resultJson: { promptBreakdown },
        // Keep the predecessor's id in the task session: the transient retry
        // must check the same live run again rather than start a fresh one
        // beside it.
        sessionParams: { ...(ctx.runtime?.sessionParams ?? {}), strategy },
        sessionDisplayId: sessionKey ? redactText(sessionKey) : null,
      };
    }
  }
  // myrmidon(G4): bound the create request itself, the same way
  // STOP_REQUEST_TIMEOUT_MS bounds the stop path — see CREATE_REQUEST_TIMEOUT_MS
  // and CREATE_CANCEL_GRACE_MS. onCancellationReady has already been awaited
  // above, so ctx.signal is live for the whole request; a cancellation that
  // lands here now gets CREATE_CANCEL_GRACE_MS to let the request settle on
  // its own before this cuts it off.
  // myrmidon(G5): per-agent / per-instance create timeout.
  const createTimeoutMs = resolveCreateRequestTimeoutMs(ctx.config.createRequestTimeoutSec);
  const createSignal = AbortSignal.any([
    AbortSignal.timeout(createTimeoutMs),
    delayedAbortSignal(ctx.signal, CREATE_CANCEL_GRACE_MS),
  ]);
  // myrmidon(HERMES-RUN-REATTACH): an attached reattach (or a replayed create)
  // already has its gateway run id — the create request is skipped entirely.
  // Reuse the existing run's idempotency header shape for consistency.
  if (!runId) {
  try {
    // This adapter has no local child process, so crossing into the first
    // remote create request is its dispatch boundary. Report it before the
    // request can block so continuation gates may release their issue lock.
    ctx.onDispatch?.();
  // myrmidon(OPE-11677): when waking stopped containers, wait for gateway readiness
  // (DNS resolution and TCP listen) before failing the run. EAI_AGAIN and ECONNREFUSED
  // are unambiguous pre-send connect errors that can resolve once the container is ready.
  const gatewayReadyTimeoutMs = resolveGatewayReadyTimeoutMs(ctx.config.gatewayReadyTimeoutMs);
  const createStartMs = Date.now();
  let created: unknown;
  while (true) {
    try {
      created = await fetchJson(createRunUrl, {
        method: "POST",
        headers: runHeaders,
        body: JSON.stringify(body.body),
        signal: createSignal,
      });
      break;
    } catch (err) {
      const code = connectErrorCode(err);
      const isRetryableConnect = code === "EAI_AGAIN" || code === "ECONNREFUSED";
      const elapsed = Date.now() - createStartMs;
      if (
        isRetryableConnect &&
        !ctx.signal?.aborted &&
        !createSignal.aborted &&
        elapsed + GATEWAY_CONNECT_RETRY_INTERVAL_MS < gatewayReadyTimeoutMs
      ) {
        await ctx.onLog("stdout", `[hermes-gateway] waiting for gateway readiness (${code}, elapsed ${elapsed}ms / timeout ${gatewayReadyTimeoutMs}ms)...\\n`);
        await new Promise((resolve) => setTimeout(resolve, GATEWAY_CONNECT_RETRY_INTERVAL_MS));
        continue;
      }
      throw err;
    }
  }
    runId = extractRunId(created);
    replayed = asRecord(created)?.replayed === true; // myrmidon(G4)
    if (!runId) {
      return {
        exitCode: 1,
        signal: null,
        timedOut: false,
        errorCode: "hermes_gateway_protocol_error",
        errorMessage: "Hermes /v1/runs response did not include run_id.",
        errorMeta: { response: redactForLog(created, [], 0, redactText) as Record<string, unknown> },
        resultJson: { promptBreakdown },
      };
    }
    // myrmidon(HERMES-RUN-REATTACH): report the provider run id to the host the
    // moment the provider admits the run, so the heartbeat run row carries it
    // for a restart reattach even if this process dies before the result.
    await ctx.onExternalRunId?.(runId);
  } catch (err) {
    if (createSignal.aborted) {
      // myrmidon(G4): the create request was cut off by our own guard, not
      // rejected or refused by Hermes — fetchJson would otherwise fold this
      // into the generic hermes_gateway_connect_failed/transient_upstream
      // bucket, which both misreports "Hermes is unreachable" and, if the
      // branch below treated it as unambiguous, would wrongly tell the
      // platform provider work never started even though Hermes may already
      // have admitted the run under this Idempotency-Key. Operator
      // cancellation reports hermes_gateway_cancelled (like the other
      // cancelled outcomes) but, unlike the before-dispatch branch, carries
      // neither executionCancellation nor executionRecovery: the outcome is
      // unverified. A create that merely timed out gets its own code.
      // timedOut stays false in both cases: the platform maps timedOut to
      // outcome "timed_out" and overwrites the run's errorCode with a bare
      // "timeout", which would both drop hermes_gateway_create_timeout and
      // present a create failure as a timeout of the whole run (even
      // with timeoutSec=1800). As a plain failure the adapter's errorCode is
      // kept; with no executionRecovery evidence the platform still holds
      // any automatic retry for reconciliation, as for any other create
      // failure that may have reached Hermes.
      const cancelled = Boolean(ctx.signal?.aborted);
      return {
        exitCode: 1,
        signal: cancelled ? "SIGTERM" : null,
        timedOut: false,
        errorCode: cancelled ? "hermes_gateway_cancelled" : "hermes_gateway_create_timeout",
        errorMessage: cancelled
          ? "Hermes gateway run was cancelled while POST /v1/runs was still in flight; whether Hermes accepted it could not be confirmed."
          : `Hermes /v1/runs did not respond within ${createTimeoutMs}ms.`,
        errorFamily: cancelled ? null : "transient_upstream",
        provider: "hermes_gateway",
        resultJson: { promptBreakdown },
        sessionParams: { strategy },
        sessionDisplayId: sessionKey ? redactText(sessionKey) : null,
      };
    }
    if (ctx.signal?.aborted && isUnambiguousCreateNonStart(err)) {
      // myrmidon(G4): cancellation arrived while POST /v1/runs was in
      // flight, and this failure (an HTTP 4xx/429 response, or a connection
      // error from before any bytes could have been sent) proves Hermes
      // never admitted the run — the same guarantee the before-dispatch
      // abort branch above gives. Report the same acknowledged,
      // provider-never-started outcome instead of leaving this run stuck on
      // a 409 for manual reconciliation.
      return {
        exitCode: 1,
        signal: "SIGTERM",
        timedOut: false,
        errorCode: "hermes_gateway_cancelled",
        errorMessage: "Hermes gateway run was cancelled before it started.",
        provider: "hermes_gateway",
        executionRecovery: { kind: "bootstrap", providerWorkStarted: false },
        resultJson: {
          promptBreakdown,
          executionCancellation: {
            state: "acknowledged",
            acknowledgedAt: new Date().toISOString(),
            forced: false,
          },
        },
        sessionParams: { strategy },
        sessionDisplayId: sessionKey ? redactText(sessionKey) : null,
      };
    }
    const createFailure = errorResult(err, redactText);
    if (createFailure.errorFamily === "provider_quota" && fallbackModels.length > 0) {
      await ctx.onLog(
        "stderr",
        `[hermes-gateway] provider_quota on run creation; retrying with configured fallback ${fallbackModels[0]}\n`,
      );
      const fallbackAttemptId = `${ctx.runId}:fallback:${fallbackModels[0]}`;
      return execute({
        ...ctx,
        runId: fallbackAttemptId,
        config: {
          ...ctx.config,
          model: fallbackModels[0],
          models: { fallbacks: fallbackModels.slice(1) },
          modelAttemptId: fallbackAttemptId,
        },
        onDispatch: undefined,
        onExternalRunId: undefined,
        onMeta: undefined,
      });
    }
    return createFailure;
  }
  }

  // myrmidon(G4): a replayed create attaches to the run Hermes already
  // admitted for this Idempotency-Key; consumeEvents/pollStatus below key off
  // the returned run_id either way, so no other branch is needed to "attach".
  await ctx.onLog(
    "stdout",
    replayed
      ? `[hermes-gateway] idempotent replay: attaching to existing run ${runId} instead of starting a new one\n`
      : reattachRunId && runId === reattachRunId
        ? `[hermes-gateway] supervising reattached gateway run ${runId}\n`
        : `[hermes-gateway] run created: ${runId}\n`,
  );

  const state = createExecutionState(runId);
  const controller = new AbortController();
  try {
    void consumeEvents({
    ctx,
    baseUrl,
    headers: eventHeaders,
    approvalHeaders: runHeaders,
    state,
    signal: controller.signal,
    reconnectMs,
    redactText,
    debugEvents,
  }).catch(() => undefined);
  void pollStatus({
    ctx,
    baseUrl,
    headers: eventHeaders,
    state,
    signal: controller.signal,
    intervalMs: pollIntervalMs,
    redactText,
  }).catch(() => undefined);

  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let disposeLivenessWatch: (() => void) | null = null;
  // myrmidon(N4-RUN-LIVENESS): with MYRMIDON_RUN_LIVENESS_EVENTS (or the
  // card's livenessEvents) on, the fixed wall-clock timer is replaced by a
  // silence watch — a run that keeps emitting gateway events past its
  // timeoutSec is alive and is left alone; only a run whose event stream has
  // been silent for the whole budget is reported timed out. Off (default) —
  // the vendor's fixed timer below, unchanged.
  const livenessByEvents = timeoutMs > 0 && resolveRunLivenessEvents(ctx.config.livenessEvents);
  let fireTimeout: () => void = () => undefined;
  const timeoutPromise = new Promise<"timeout">((resolve) => {
    if (timeoutMs <= 0) return;
    if (livenessByEvents) {
      fireTimeout = () => resolve("timeout");
      return;
    }
    timeoutTimer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  if (livenessByEvents) {
    disposeLivenessWatch = installRunLivenessWatch({
      state,
      timeoutMs,
      onStalled: fireTimeout,
    });
  }
  // myrmidon(G4): operator cancellation — see gateway-parity-gap.md #22.
  const cancelPromise = new Promise<"cancelled">((resolve) => {
    if (!ctx.signal) return;
    if (ctx.signal.aborted) {
      resolve("cancelled");
      return;
    }
    ctx.signal.addEventListener("abort", () => resolve("cancelled"), { once: true });
  });

  const outcome = await Promise.race([state.terminalPromise, timeoutPromise, cancelPromise]);
  if (timeoutTimer) clearTimeout(timeoutTimer);
  // myrmidon(N4-RUN-LIVENESS): the silence watch reschedules itself; without
  // the disposer its next tick would outlive a finished/cancelled run.
  disposeLivenessWatch?.();
  controller.abort();
  // myrmidon(G4): handleEvent's SSE terminal branch already flushes the
  // trailing partial delta line, but pollStatus's terminal branch (the
  // documented fallback while SSE is reconnecting) calls markTerminal()
  // directly and never does. Flush here too so a run whose terminal status
  // is first observed through polling doesn't silently drop the last,
  // not-yet-newline-terminated line of the compact progress transcript.
  // flushCompactDeltaLines() is a no-op once nothing is buffered (already
  // flushed via SSE, or debugEvents never buffers at all), so this is safe
  // to call unconditionally on every outcome.
  await flushCompactDeltaLines(ctx, state, { final: true });

  if (outcome === "cancelled") {
    const runGuardHint = await emitRunGuardHintStopIfNeeded({ ctx, state, outcome });
    await stopRun({ ctx, baseUrl, headers: eventHeaders, runId, redactText });
    const finalStatus = await fetchFinalStatus({ baseUrl, headers: eventHeaders, runId, deadlineMs: STOP_GRACE_MS });
    // myrmidon(G4): only claim the cancellation acknowledged once
    // fetchFinalStatus actually observed a terminal Hermes status. The
    // platform's own cancelRun (heartbeat.ts) writes
    // resultJson.executionCancellation.state="requested" the moment it asks
    // this adapter to stop, then 409s the pause request
    // ("provider termination could not be verified") unless this run's
    // final resultJson later confirms "acknowledged" — omitting the field
    // whenever termination was verified (the previous behavior, unconditional
    // on the outcome of fetchFinalStatus) meant even a clean stop 409'd.
    // When fetchFinalStatus comes back null (stop request failed, or no
    // terminal status inside STOP_GRACE_MS), leave the field out rather than
    // claim something unverified.
    const terminationVerified = finalStatus !== null;
    return {
      exitCode: 1,
      signal: "SIGTERM",
      timedOut: false,
      errorCode: "hermes_gateway_cancelled",
      errorMessage: "Hermes gateway run was cancelled.",
      provider: "hermes_gateway",
      resultJson: {
        run_id: runId,
        status: extractStatus(finalStatus) ?? "cancelled",
        last_event: state.lastEventName,
        promptBreakdown,
        final_status: redactForLog(finalStatus, [], 0, redactText),
        ...(runGuardHint ? { runGuardHint } : {}),
        ...(terminationVerified
          ? {
              executionCancellation: {
                state: "acknowledged",
                acknowledgedAt: new Date().toISOString(),
                forced: false,
              },
            }
          : {}),
      },
      sessionParams: {
        hermesRunId: runId,
        strategy,
        ...(body.wakeBlockDigests && Object.keys(body.wakeBlockDigests).length > 0
          ? { wakeBlockDigests: body.wakeBlockDigests }
          : {}),
      },
      sessionDisplayId: sessionKey ? redactText(sessionKey) : null,
    };
  }

  if (outcome === "timeout") {
    const runGuardHint = await emitRunGuardHintStopIfNeeded({ ctx, state, outcome });
    await stopRun({ ctx, baseUrl, headers: eventHeaders, runId, redactText });
    const finalStatus = await fetchFinalStatus({ baseUrl, headers: eventHeaders, runId, deadlineMs: STOP_GRACE_MS });
    // myrmidon(G4): operator cancellation can race in after Promise.race
    // already picked "timeout" (during the stop/fetchFinalStatus calls
    // above, or in the window right before them), or arrive concurrently
    // with the timeout itself. A terminal Hermes status observed by
    // fetchFinalStatus here is the same verified termination the
    // "cancelled" branch above requires before it claims acknowledged, so
    // give the same answer instead of leaving the platform's own Stop
    // request to 409 on a run that in fact already stopped.
    const cancelledToo = Boolean(ctx.signal?.aborted) && finalStatus !== null;
    return {
      exitCode: 1,
      signal: null,
      timedOut: true,
      errorCode: "hermes_gateway_timeout",
      errorMessage: `Hermes gateway run timed out after ${timeoutSec}s.`,
      provider: "hermes_gateway",
      resultJson: {
        run_id: runId,
        status: extractStatus(finalStatus) ?? "timeout",
        last_event: state.lastEventName,
        promptBreakdown,
        final_status: redactForLog(finalStatus, [], 0, redactText),
        ...(runGuardHint ? { runGuardHint } : {}),
        ...(cancelledToo
          ? {
              executionCancellation: {
                state: "acknowledged",
                acknowledgedAt: new Date().toISOString(),
                forced: false,
              },
            }
          : {}),
      },
      sessionParams: {
        hermesRunId: runId,
        strategy,
        ...(body.wakeBlockDigests && Object.keys(body.wakeBlockDigests).length > 0
          ? { wakeBlockDigests: body.wakeBlockDigests }
          : {}),
      },
      sessionDisplayId: sessionKey ? redactText(sessionKey) : null,
    };
  }

  // myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): hash the sorted skill paths so
  // the server can group calls by tools revision. Skills drive the gateway's
  // tool catalogue; a change in the skill set (or order) changes the hash.
  const toolsRev = paperclipSkillsField
    ? createHash("sha256")
        .update(
          JSON.stringify(
            [...paperclipSkillsField]
              .map((s) => s.path)
              .sort(),
          ),
        )
        .digest("hex")
    : null;
  const toolCount = paperclipSkillsField?.length ?? null;

  // myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): measure tool schema sizes from
  // the exact paperclip_skills JSON field sent to the gateway. This IS the
  // actual serialized payload the adapter puts on the wire — not an estimate.
  // The gateway transforms these skills into JSON tool schemas for the
  // provider; that transformed size is gateway-internal and not visible here.
  let toolSchemaChars: number | null = null;
  let toolSchemaTokens: number | null = null;
  if (paperclipSkillsField && paperclipSkillsField.length > 0) {
    const skillsJson = JSON.stringify(paperclipSkillsField);
    toolSchemaChars = skillsJson.length;
    // Token estimate: ~4 chars per token for JSON
    toolSchemaTokens = Math.ceil(skillsJson.length / 4);
  }

  // myrmidon(1.6.7 TOKENS-TRACE / OPE-10727): accumulate tool result sizes from
  // tool events observed during the run. We track the preview/detail content
  // sizes from tool.started events (the tool.completed payload doesn't carry
  // the result content).
  const toolResultChars = state.toolResultCharsAccum ?? null;
  const toolResultTokens = state.toolResultTokensAccum ?? null;

  // myrmidon(RUN-GUARD-HINT) part B: a run that was hinted and then reached a
  // final stop (the guard stopped it, or the run ended non-completed after the
  // correction) records the hint reason in resultJson for the part-D
  // measurement and emits a run-log event for debugging.
  const runGuardHint = await emitRunGuardHintStopIfNeeded({ ctx, state, outcome });

  const finalResult = mapFinalResultForTest({
    terminal: outcome,
    outputChunks: state.outputChunks,
    sessionKey,
    strategy,
    redactText,
    promptBreakdown,
    sectionChars,
    modelAttemptId: nonEmpty(ctx.config.modelAttemptId),
    configuredModel: nonEmpty(ctx.config.model),
    modelResponseStarted: state.modelResponseStarted,
    toolsRev,
    toolCount,
    toolSchemaChars,
    toolSchemaTokens,
    toolResultChars,
    toolResultTokens,
    wakeBlockDigests: body.wakeBlockDigests,
    ...(runGuardHint ? { runGuardHint } : {}),
  });
  let terminalSessionId = extractSessionId(outcome.payload);
  // The terminal SSE can omit session_id. Read the gateway's status record,
  // never infer the canonical ID from the requested route.
  if (!terminalSessionId && strategy === "issue" && outcome.eventName?.startsWith("run.")) {
    try {
      const status = await fetchJson(apiUrl(baseUrl, `/v1/runs/${encodeURIComponent(outcome.runId)}`), {
        method: "GET", headers: eventHeaders, signal: AbortSignal.timeout(1_000),
      });
      if (extractStatus(status) === outcome.status) terminalSessionId = extractSessionId(status);
    } catch { /* Missing evidence does not change the terminal outcome. */ }
  }
  if (strategy === "issue" && issueIdFromContext(ctx)) {
    finalResult.sessionParams = { ...finalResult.sessionParams, dispatchedIssueSessionGeneration: sessionGeneration };
  }
  finalResult.resultJson = {
    ...finalResult.resultJson,
    ...(sessionKey ? { sessionRouteFingerprint: sessionFingerprint(sessionKey) } : {}),
    ...(strategy === "issue" && issueIdFromContext(ctx) ? { dispatchedIssueSessionGeneration: sessionGeneration } : {}),
    ...(terminalSessionId ? { canonicalSessionFingerprint: sessionFingerprint(terminalSessionId) } : {}),
  };
  // myrmidon(MEMORY-CENTRAL-B): remember this turn in the central store once
  // the run reached a terminal outcome (whatever it was — a failed turn's
  // output is history too). Only the run's own final output is stored; the
  // write is best-effort: a store failure is logged and never changes the
  // run's result. Skipped when the output redacts away to nothing.
  if (centralHistoryClient && sessionKey && finalResult.summary) {
    try {
      await centralHistoryClient.saveTurn({
        sessionKey,
        runId,
        output: finalResult.summary,
        model: finalResult.model,
      });
      await ctx.onLog("stdout", "[hermes-gateway] central history: turn saved\n");
    } catch (err) {
      await ctx.onLog(
        "stderr",
        `[hermes-gateway] central history: save failed (${redactErrorMessage(err, redactText)}); history for this turn stays volume-only\n`,
      );
    }
  }
  // myrmidon(G4): outcome === terminal means state.terminalPromise won the
  // race — Hermes reported completion — but ctx.signal may have been
  // aborted concurrently, or in the window after the race resolved (e.g.
  // during the flushCompactDeltaLines() await above). A terminal Hermes
  // status is itself verified termination, so acknowledge cancellation the
  // same way the "cancelled" branch does instead of returning a result the
  // platform's cancelRun will 409 despite the run being genuinely done.
    if (ctx.signal?.aborted) {
      return {
        ...finalResult,
        resultJson: {
          ...finalResult.resultJson,
          executionCancellation: {
            state: "acknowledged",
            acknowledgedAt: new Date().toISOString(),
            forced: false,
          },
        },
      };
    }

    const isProviderError =
      finalResult.errorCode === "hermes_gateway_run_failed" &&
      finalResult.errorFamily === "transient_upstream" &&
      (Boolean(finalResult.resultJson?.provider_error_as_content) ||
        finalResult.errorMessage === "Provider returned an overload or quota error as successful response content");

    const shouldTryFallback =
      finalResult.errorCode === "hermes_gateway_run_failed" &&
      (finalResult.errorFamily === "transient_upstream" ||
        finalResult.errorFamily === "provider_quota") &&
      fallbackModels.length > 0;

    if (shouldTryFallback) {
      await ctx.onLog(
        "stderr",
        `[hermes-gateway] ${isProviderError ? "provider_error_as_content" : "transient_upstream"}; retrying with configured fallback ${fallbackModels[0]}\n`,
      );
      const fallbackAttemptId = `${ctx.runId}:fallback:${fallbackModels[0]}`;
      const fallbackResult = await execute({
        ...ctx,
        runId: fallbackAttemptId,
        config: {
          ...ctx.config,
          model: fallbackModels[0],
          models: { fallbacks: fallbackModels.slice(1) },
          modelAttemptId: fallbackAttemptId,
        },
        onDispatch: undefined,
        onExternalRunId: undefined,
        onMeta: undefined,
      });
      if (fallbackResult.exitCode === 0) return fallbackResult;
      if (isProviderError) {
        return {
          ...finalResult,
          summary: undefined,
          resultJson: {
            ...finalResult.resultJson,
            result: "",
            output: "",
            provider_error_as_content: true,
          },
        };
      }
      return fallbackResult;
    }

    if (isProviderError) {
      return {
        ...finalResult,
        summary: undefined,
        resultJson: {
          ...finalResult.resultJson,
          result: "",
          output: "",
          provider_error_as_content: true,
        },
      };
    }

    return finalResult;
  } catch (err) {
    controller.abort();
    return errorResult(err, redactText, state);
  }
}
