import { describe, expect, it, vi, beforeEach } from "vitest";
import { getTableName } from "drizzle-orm";
import { issueWorkProducts, issues, issueComments } from "@myrmidon/db";
import {
  fetchCommitCheckRuns,
  formatAuthoritativeCiOutput,
  summarizeCheckRuns,
  createPullRequestCiResolver,
  withCiResolveDeadline,
  clearCiCacheForTests,
  readFreshReviewCiSnapshot,
  invalidateCiCacheForHead,
  summarizeHeadLaneEvidence,
  resolveCiFailureTails,
  fetchJobLog,
  formatJobLogTail,
  type PullRequestCiJob,
} from "../github-pull-request-ci.js";
import type { FetchLike } from "../github-external-object-provider.js";
import { buildPaperclipTaskMarkdown } from "../heartbeat.js";

describe("summarizeCheckRuns", () => {
  it("returns no_checks and non-authoritative for empty runs", () => {
    const summary = summarizeCheckRuns([]);
    expect(summary.status).toBe("pending");
    expect(summary.conclusion).toBe("no_checks");
    expect(summary.authoritative).toBe(false);
    expect(summary.totalRuns).toBe(0);
    expect(summary.failedJobs).toEqual([]);
  });

  it("returns success and authoritative: true when all check runs succeed or are skipped", () => {
    const runs: PullRequestCiJob[] = [
      {
        id: 1,
        name: "test",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon-deploy/actions/runs/1/job/1",
        startedAt: "2026-10-30T04:00:00Z",
        completedAt: "2026-10-30T04:05:00Z",
      },
      {
        id: 2,
        name: "lint",
        status: "completed",
        conclusion: "skipped",
        url: "https://github.com/itkadr-git/myrmidon-deploy/actions/runs/1/job/2",
        startedAt: "2026-10-30T04:00:00Z",
        completedAt: "2026-10-30T04:01:00Z",
      },
    ];

    const summary = summarizeCheckRuns(runs);
    expect(summary.status).toBe("completed");
    expect(summary.conclusion).toBe("success");
    expect(summary.authoritative).toBe(true);
    expect(summary.totalRuns).toBe(2);
    expect(summary.successfulRuns).toBe(2);
    expect(summary.failedRuns).toBe(0);
    expect(summary.failedJobs).toEqual([]);
    expect(summary.completedAt).toBe("2026-10-30T04:05:00Z");
  });

  it("returns failure with failedJobs list and authoritative: true when any check run fails", () => {
    const runs: PullRequestCiJob[] = [
      {
        id: 101,
        name: "unit-tests",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/10/job/1",
        startedAt: "2026-10-30T04:00:00Z",
        completedAt: "2026-10-30T04:05:00Z",
      },
      {
        id: 102,
        name: "e2e-matrix",
        status: "completed",
        conclusion: "failure",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/10/job/2",
        startedAt: "2026-10-30T04:00:00Z",
        completedAt: "2026-10-30T04:10:00Z",
      },
      {
        id: 103,
        name: "typecheck",
        status: "completed",
        conclusion: "timed_out",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/10/job/3",
        startedAt: "2026-10-30T04:00:00Z",
        completedAt: "2026-10-30T04:12:00Z",
      },
    ];

    const summary = summarizeCheckRuns(runs);
    expect(summary.status).toBe("completed");
    expect(summary.conclusion).toBe("failure");
    expect(summary.authoritative).toBe(true);
    expect(summary.totalRuns).toBe(3);
    expect(summary.successfulRuns).toBe(1);
    expect(summary.failedRuns).toBe(2);
    expect(summary.failedJobs).toEqual([
      {
        id: 102,
        name: "e2e-matrix",
        conclusion: "failure",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/10/job/2",
        completedAt: "2026-10-30T04:10:00Z",
      },
      {
        id: 103,
        name: "typecheck",
        conclusion: "timed_out",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/10/job/3",
        completedAt: "2026-10-30T04:12:00Z",
      },
    ]);
    expect(summary.completedAt).toBe("2026-10-30T04:12:00Z");
  });

  it("marks missing or denied or incomplete runs as non-authoritative", () => {
    const deniedRuns = Object.assign([] as PullRequestCiJob[], {
      authoritative: false,
      conclusion: "denied" as const,
      status: "unavailable" as const,
      summary: "checks unavailable (access denied)",
    });
    const deniedSummary = summarizeCheckRuns(deniedRuns);
    expect(deniedSummary.authoritative).toBe(false);
    expect(deniedSummary.conclusion).toBe("denied");
    expect(deniedSummary.status).toBe("unavailable");

    const incompleteRuns = Object.assign(
      [
        {
          id: 1,
          name: "test-1",
          status: "completed" as const,
          conclusion: "success" as const,
          url: "https://example.com",
          startedAt: null,
          completedAt: null,
        },
      ],
      {
        authoritative: false,
        conclusion: "incomplete" as const,
        status: "in_progress" as const,
        summary: "incomplete checks",
      },
    );
    const incSummary = summarizeCheckRuns(incompleteRuns);
    expect(incSummary.authoritative).toBe(false);
    expect(incSummary.conclusion).toBe("incomplete");
  });

  it("distinguishes required checks from optional checks (such as main-green)", () => {
    const runs: PullRequestCiJob[] = [
      {
        id: 1,
        name: "CI result",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/1/job/1",
        startedAt: null,
        completedAt: "2026-11-09T18:00:00Z",
      },
      {
        id: 2,
        name: "hot files review",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/1/job/2",
        startedAt: null,
        completedAt: "2026-11-09T18:05:00Z",
      },
      {
        id: 3,
        name: "main-green",
        status: "completed",
        conclusion: "failure",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/1/job/3",
        startedAt: null,
        completedAt: "2026-11-09T18:10:00Z",
      },
    ];

    const summary = summarizeCheckRuns(runs);
    expect(summary.status).toBe("completed");
    expect(summary.conclusion).toBe("success");
    expect(summary.failedRuns).toBe(0);
    expect(summary.failedJobs).toEqual([]);
    expect(summary.optionalFailedJobs).toHaveLength(1);
    expect(summary.optionalFailedJobs?.[0].name).toBe("main-green");
    expect(summary.summary).toContain("success");
    expect(summary.summary).toContain("optional failed (не влияет)");
  });

  it("fails conclusion when a required check fails", () => {
    const runs: PullRequestCiJob[] = [
      {
        id: 1,
        name: "CI result",
        status: "completed",
        conclusion: "failure",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/1/job/1",
        startedAt: null,
        completedAt: "2026-11-09T18:00:00Z",
      },
      {
        id: 2,
        name: "main-green",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/1/job/2",
        startedAt: null,
        completedAt: "2026-11-09T18:05:00Z",
      },
    ];

    const summary = summarizeCheckRuns(runs);
    expect(summary.status).toBe("completed");
    expect(summary.conclusion).toBe("failure");
    expect(summary.failedRuns).toBe(1);
    expect(summary.failedJobs[0].name).toBe("CI result");
  });

  it("returns in_progress and pending when some checks are running without failures", () => {
    const runs: PullRequestCiJob[] = [
      {
        id: 201,
        name: "lint",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/20/job/1",
        startedAt: "2026-10-30T04:00:00Z",
        completedAt: "2026-10-30T04:02:00Z",
      },
      {
        id: 202,
        name: "build",
        status: "in_progress",
        conclusion: null,
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/20/job/2",
        startedAt: "2026-10-30T04:00:00Z",
        completedAt: null,
      },
    ];

    const summary = summarizeCheckRuns(runs);
    expect(summary.status).toBe("in_progress");
    expect(summary.conclusion).toBe("pending");
    expect(summary.totalRuns).toBe(2);
    expect(summary.successfulRuns).toBe(1);
    expect(summary.failedRuns).toBe(0);
    expect(summary.failedJobs).toEqual([]);
  });

  it("returns in_progress and failure when a check has failed while another is still running", () => {
    const runs: PullRequestCiJob[] = [
      {
        id: 301,
        name: "lint",
        status: "completed",
        conclusion: "failure",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/30/job/1",
        startedAt: "2026-10-30T04:00:00Z",
        completedAt: "2026-10-30T04:02:00Z",
      },
      {
        id: 302,
        name: "build",
        status: "in_progress",
        conclusion: null,
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/30/job/2",
        startedAt: "2026-10-30T04:00:00Z",
        completedAt: null,
      },
    ];

    const summary = summarizeCheckRuns(runs);
    expect(summary.status).toBe("in_progress");
    expect(summary.conclusion).toBe("failure");
    expect(summary.failedRuns).toBe(1);
  });

  it("collapses an older cancelled run when the same check has a newer successful run (OPE-12624)", () => {
    const runs: PullRequestCiJob[] = [
      {
        id: 401,
        name: "CI result",
        status: "completed",
        conclusion: "cancelled",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/40/job/1",
        startedAt: "2026-11-09T18:00:00Z",
        completedAt: "2026-11-09T18:01:00Z",
      },
      {
        id: 402,
        name: "CI result",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/40/job/2",
        startedAt: "2026-11-09T18:10:00Z",
        completedAt: "2026-11-09T18:20:00Z",
      },
      {
        id: 403,
        name: "hot files review",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/40/job/3",
        startedAt: "2026-11-09T18:00:00Z",
        completedAt: "2026-11-09T18:05:00Z",
      },
    ];

    const summary = summarizeCheckRuns(runs);
    expect(summary.status).toBe("completed");
    expect(summary.conclusion).toBe("success");
    expect(summary.failedRuns).toBe(0);
    expect(summary.failedJobs).toEqual([]);
    expect(summary.optionalFailedJobs).toEqual([]);
    expect(summary.totalRuns).toBe(2);
    expect(summary.successfulRuns).toBe(2);
    // completedAt of the dropped cancelled run must not surface
    expect(summary.completedAt).toBe("2026-11-09T18:20:00Z");
  });

  it("a lone cancelled run is not a failure: conclusion cancelled, listed in cancelledJobs (CI-SNAPSHOT-CANCELLED)", () => {
    const runs: PullRequestCiJob[] = [
      {
        id: 411,
        name: "CI result",
        status: "completed",
        conclusion: "cancelled",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/41/job/1",
        startedAt: "2026-11-09T18:00:00Z",
        completedAt: "2026-11-09T18:01:00Z",
      },
      {
        id: 412,
        name: "hot files review",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/41/job/2",
        startedAt: "2026-11-09T18:00:00Z",
        completedAt: "2026-11-09T18:05:00Z",
      },
    ];

    const summary = summarizeCheckRuns(runs);
    expect(summary.status).toBe("completed");
    expect(summary.conclusion).toBe("cancelled");
    expect(summary.failedRuns).toBe(0);
    expect(summary.failedJobs).toEqual([]);
    expect(summary.summary).toContain("cancelled, not a test failure");
    expect(summary.cancelledJobs).toEqual([
      {
        id: 411,
        name: "CI result",
        conclusion: "cancelled",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/41/job/1",
        completedAt: "2026-11-09T18:01:00Z",
      },
    ]);
    expect(summary.totalRuns).toBe(2);
  });

  // Since CI-SNAPSHOT-CANCELLED the rule is "the last COMPLETED record that carries a
  // verdict represents the check": the later success of a re-run replaces the older
  // failure (this test used to pin the older failure as red, OPE-12624). What still
  // protects against a false green: a later `skipped`/`neutral`/`cancelled` record
  // never displaces an earlier verdict (see the tests below).
  it("an older failure of a check is superseded by its newer success: SUCCESS (CI-SNAPSHOT-CANCELLED)", () => {
    const runs: PullRequestCiJob[] = [
      {
        id: 421,
        name: "CI result",
        status: "completed",
        conclusion: "failure",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/42/job/1",
        startedAt: "2026-11-09T18:00:00Z",
        completedAt: "2026-11-09T18:01:00Z",
      },
      {
        id: 422,
        name: "CI result",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/42/job/2",
        startedAt: "2026-11-09T18:10:00Z",
        completedAt: "2026-11-09T18:20:00Z",
      },
    ];

    const summary = summarizeCheckRuns(runs);
    expect(summary.status).toBe("completed");
    expect(summary.conclusion).toBe("success");
    expect(summary.failedRuns).toBe(0);
    expect(summary.failedJobs).toEqual([]);
    expect(summary.totalRuns).toBe(1);
  });

  it("a cancelled check stays cancelled (not failure) when the newer run belongs to a different check (OPE-12624)", () => {
    const runs: PullRequestCiJob[] = [
      {
        id: 431,
        name: "CI result",
        status: "completed",
        conclusion: "cancelled",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/43/job/1",
        startedAt: "2026-11-09T18:00:00Z",
        completedAt: "2026-11-09T18:01:00Z",
      },
      {
        id: 432,
        name: "hot files review",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/43/job/2",
        startedAt: "2026-11-09T18:10:00Z",
        completedAt: "2026-11-09T18:20:00Z",
      },
    ];

    const summary = summarizeCheckRuns(runs);
    expect(summary.status).toBe("completed");
    expect(summary.conclusion).toBe("cancelled");
    expect(summary.failedRuns).toBe(0);
    expect(summary.cancelledJobs?.[0].name).toBe("CI result");
  });

  it("collapses by id when same-named cancelled and success runs have equal startedAt (OPE-12624)", () => {
    const runs: PullRequestCiJob[] = [
      {
        id: 441,
        name: "CI result",
        status: "completed",
        conclusion: "cancelled",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/44/job/1",
        startedAt: "2026-11-09T18:00:00Z",
        completedAt: "2026-11-09T18:01:00Z",
      },
      {
        id: 442,
        name: "CI result",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/44/job/2",
        startedAt: "2026-11-09T18:00:00Z",
        completedAt: "2026-11-09T18:05:00Z",
      },
    ];

    const summary = summarizeCheckRuns(runs);
    expect(summary.status).toBe("completed");
    expect(summary.conclusion).toBe("success");
    expect(summary.failedRuns).toBe(0);
    expect(summary.failedJobs).toEqual([]);
    expect(summary.totalRuns).toBe(1);
    expect(summary.successfulRuns).toBe(1);
  });

  it("matches same check names case-insensitively when collapsing cancelled runs (OPE-12624)", () => {
    const runs: PullRequestCiJob[] = [
      {
        id: 451,
        name: " ci result ",
        status: "completed",
        conclusion: "cancelled",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/45/job/1",
        startedAt: "2026-11-09T18:00:00Z",
        completedAt: "2026-11-09T18:01:00Z",
      },
      {
        id: 452,
        name: "CI RESULT",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/45/job/2",
        startedAt: "2026-11-09T18:10:00Z",
        completedAt: "2026-11-09T18:20:00Z",
      },
    ];

    const summary = summarizeCheckRuns(runs);
    expect(summary.status).toBe("completed");
    expect(summary.conclusion).toBe("success");
    expect(summary.failedRuns).toBe(0);
    expect(summary.failedJobs).toEqual([]);
    expect(summary.totalRuns).toBe(1);
  });

  it("drops an outdated cancelled optional check from optionalFailedJobs and totalRuns (OPE-12624)", () => {
    const runs: PullRequestCiJob[] = [
      {
        id: 461,
        name: "CI result",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/46/job/1",
        startedAt: "2026-11-09T18:00:00Z",
        completedAt: "2026-11-09T18:05:00Z",
      },
      {
        id: 462,
        name: "main-green",
        status: "completed",
        conclusion: "cancelled",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/46/job/2",
        startedAt: null,
        completedAt: "2026-11-09T18:01:00Z",
      },
      {
        id: 463,
        name: "main-green",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/46/job/3",
        startedAt: null,
        completedAt: "2026-11-09T18:10:00Z",
      },
    ];

    const summary = summarizeCheckRuns(runs);
    expect(summary.status).toBe("completed");
    expect(summary.conclusion).toBe("success");
    expect(summary.failedRuns).toBe(0);
    expect(summary.failedJobs).toEqual([]);
    expect(summary.optionalFailedJobs).toEqual([]);
    expect(summary.totalRuns).toBe(2);
    expect(summary.successfulRuns).toBe(2);
    expect(summary.summary).toBe("success (2/2 passed)");
  });
  describe("CI-SNAPSHOT-CANCELLED", () => {
    it("(a) a cancelled replaced run followed by a successful run of the same checks is SUCCESS and not in failedJobs", () => {
      const runs: PullRequestCiJob[] = [
      {
        id: 501,
        name: "CI result",
        status: "completed",
        conclusion: "cancelled",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/501",
        startedAt: "2026-11-14T01:00:00Z",
        completedAt: "2026-11-14T01:05:00Z",
      },
      {
        id: 502,
        name: "tests (affected)",
        status: "completed",
        conclusion: "cancelled",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/502",
        startedAt: "2026-11-14T01:00:00Z",
        completedAt: "2026-11-14T01:05:00Z",
      },
      {
        id: 503,
        name: "plugin readiness timing",
        status: "completed",
        conclusion: "cancelled",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/503",
        startedAt: "2026-11-14T01:00:00Z",
        completedAt: "2026-11-14T01:05:00Z",
      },
      {
        id: 511,
        name: "CI result",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/511",
        startedAt: "2026-11-14T01:06:00Z",
        completedAt: "2026-11-14T01:30:00Z",
      },
      {
        id: 512,
        name: "tests (affected)",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/512",
        startedAt: "2026-11-14T01:06:00Z",
        completedAt: "2026-11-14T01:20:00Z",
      },
      {
        id: 513,
        name: "plugin readiness timing",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/513",
        startedAt: "2026-11-14T01:06:00Z",
        completedAt: "2026-11-14T01:10:00Z",
      },
      ];
      const summary = summarizeCheckRuns(runs);
      expect(summary.conclusion).toBe("success");
      expect(summary.status).toBe("completed");
      expect(summary.failedJobs).toEqual([]);
      expect(summary.cancelledJobs).toEqual([]);
      expect(summary.totalRuns).toBe(3);
    });

    it("a successful CI result absorbs a cancelled required check only of its own workflow run", () => {
      const runs: PullRequestCiJob[] = [
        { id: 521, name: "tests (affected)", status: "completed", conclusion: "cancelled", url: "https://github.com/itkadr-git/myrmidon/actions/runs/900/job/521", startedAt: "2026-11-14T01:00:00Z", completedAt: "2026-11-14T01:00:00Z" },
        { id: 522, name: "CI result", status: "completed", conclusion: "success", url: "https://github.com/itkadr-git/myrmidon/actions/runs/900/job/522", startedAt: "2026-11-14T01:06:00Z", completedAt: "2026-11-14T01:06:00Z" },
      ];
      const summary = summarizeCheckRuns(runs, { requiredChecks: ["CI result", "tests (affected)"] });
      expect(summary.conclusion).toBe("success");
      expect(summary.failedJobs).toEqual([]);
      expect(summary.cancelledJobs).toEqual([]);
    });

    it("CI result success + cancelled required hot files review of another run or unknown run is NOT success", () => {
      for (const reviewUrl of [
        "https://github.com/itkadr-git/myrmidon/actions/runs/901/job/1",
        "https://github.com/itkadr-git/myrmidon/runs/77",
      ]) {
        const runs: PullRequestCiJob[] = [
        { id: 531, name: "CI result", status: "completed", conclusion: "success", url: "https://github.com/itkadr-git/myrmidon/actions/runs/900/job/531", startedAt: "2026-11-14T01:06:00Z", completedAt: "2026-11-14T01:06:00Z" },
          { id: 532, name: "hot files review", status: "completed", conclusion: "cancelled", url: reviewUrl, startedAt: "2026-11-14T01:06:00Z", completedAt: "2026-11-14T01:07:00Z" },
        ];
        const summary = summarizeCheckRuns(runs);
        expect(summary.conclusion).toBe("cancelled");
        expect(summary.cancelledJobs?.map((j) => j.name)).toEqual(["hot files review"]);
      }
    });

    it("a later skipped record does not displace an earlier failure of the same check: FAILURE", () => {
      const runs: PullRequestCiJob[] = [
        { id: 541, name: "CI result", status: "completed", conclusion: "failure", url: "https://github.com/itkadr-git/myrmidon/actions/runs/910/job/541", startedAt: "2026-11-14T10:00:00Z", completedAt: "2026-11-14T10:00:00Z" },
        { id: 542, name: "CI result", status: "completed", conclusion: "skipped", url: "https://github.com/itkadr-git/myrmidon/actions/runs/911/job/542", startedAt: "2026-11-14T10:05:00Z", completedAt: "2026-11-14T10:05:00Z" },
      ];
      const summary = summarizeCheckRuns(runs);
      expect(summary.conclusion).toBe("failure");
      expect(summary.failedJobs.map((j) => j.id)).toEqual([541]);
    });

    it("a later cancelled record without replacement does not hide an earlier failure: FAILURE", () => {
      const runs: PullRequestCiJob[] = [
        { id: 551, name: "CI result", status: "completed", conclusion: "failure", url: "https://github.com/itkadr-git/myrmidon/actions/runs/920/job/551", startedAt: "2026-11-14T10:00:00Z", completedAt: "2026-11-14T10:00:00Z" },
        { id: 552, name: "CI result", status: "completed", conclusion: "cancelled", url: "https://github.com/itkadr-git/myrmidon/actions/runs/921/job/552", startedAt: "2026-11-14T10:05:00Z", completedAt: "2026-11-14T10:05:00Z" },
      ];
      const summary = summarizeCheckRuns(runs);
      expect(summary.conclusion).toBe("failure");
      expect(summary.failedJobs.map((j) => j.id)).toEqual([551]);
      expect(summary.cancelledJobs).toEqual([]);
    });

    it("a head with only skipped / neutral records of a check behaves as before (latest of them, success)", () => {
      const runs: PullRequestCiJob[] = [
        { id: 561, name: "lint", status: "completed", conclusion: "skipped", url: "https://github.com/itkadr-git/myrmidon/actions/runs/930/job/561", startedAt: "2026-11-14T10:00:00Z", completedAt: "2026-11-14T10:00:00Z" },
        { id: 562, name: "lint", status: "completed", conclusion: "neutral", url: "https://github.com/itkadr-git/myrmidon/actions/runs/931/job/562", startedAt: "2026-11-14T10:05:00Z", completedAt: "2026-11-14T10:05:00Z" },
      ];
      const summary = summarizeCheckRuns(runs);
      expect(summary.conclusion).toBe("success");
      expect(summary.totalRuns).toBe(1);
      expect(summary.failedJobs).toEqual([]);
    });

    it("a skipped record of another run replaces an older cancelled one; a skipped gate of the same run does not", () => {
      const other: PullRequestCiJob[] = [
        { id: 571, name: "hot files review", status: "completed", conclusion: "cancelled", url: "https://github.com/itkadr-git/myrmidon/actions/runs/940/job/571", startedAt: "2026-11-14T10:00:00Z", completedAt: "2026-11-14T10:00:00Z" },
        { id: 572, name: "hot files review", status: "completed", conclusion: "skipped", url: "https://github.com/itkadr-git/myrmidon/actions/runs/941/job/572", startedAt: "2026-11-14T10:05:00Z", completedAt: "2026-11-14T10:05:00Z" },
      ];
      expect(summarizeCheckRuns(other).conclusion).toBe("success");
      const same: PullRequestCiJob[] = [
        { id: 581, name: "CI result", status: "completed", conclusion: "cancelled", url: "https://github.com/itkadr-git/myrmidon/actions/runs/950/job/581", startedAt: "2026-11-14T10:00:00Z", completedAt: "2026-11-14T10:00:00Z" },
        { id: 582, name: "CI result", status: "completed", conclusion: "skipped", url: "https://github.com/itkadr-git/myrmidon/actions/runs/950/job/582", startedAt: "2026-11-14T10:05:00Z", completedAt: "2026-11-14T10:05:00Z" },
      ];
      expect(summarizeCheckRuns(same).conclusion).toBe("cancelled");
    });

    it("the choice of the latest record does not depend on input order; a record without time is the newest", () => {
      const runs: PullRequestCiJob[] = [
        { id: 592, name: "CI result", status: "completed", conclusion: "success", url: "https://github.com/itkadr-git/myrmidon/actions/runs/961/job/592", startedAt: "2026-11-14T10:05:00Z", completedAt: "2026-11-14T10:05:00Z" },
        { id: 593, name: "CI result", status: "queued", conclusion: null, url: "", startedAt: null, completedAt: null },
      ];
      expect(summarizeCheckRuns(runs).conclusion).toBe("pending");
      expect(summarizeCheckRuns([...runs].reverse()).conclusion).toBe("pending");
    });

    it("(b) a head with only a cancelled run is neither failure nor success", () => {
      const runs: PullRequestCiJob[] = [
      {
        id: 531,
        name: "CI result",
        status: "completed",
        conclusion: "cancelled",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/531",
        startedAt: "2026-11-14T01:00:00Z",
        completedAt: "2026-11-14T01:05:00Z",
      },
      {
        id: 532,
        name: "tests (affected)",
        status: "completed",
        conclusion: "cancelled",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/532",
        startedAt: "2026-11-14T01:00:00Z",
        completedAt: "2026-11-14T01:05:00Z",
      },
      ];
      const summary = summarizeCheckRuns(runs);
      expect(summary.conclusion).toBe("cancelled");
      expect(summary.conclusion).not.toBe("failure");
      expect(summary.conclusion).not.toBe("success");
      expect(summary.failedRuns).toBe(0);
      expect(summary.failedJobs).toEqual([]);
      // only the required check is listed ("tests (affected)" is not required once "CI result" is present)
      expect(summary.cancelledJobs?.map((j) => j.name)).toEqual(["CI result"]);
      expect(summary.summary).toContain("cancelled, not a test failure");
    });

    it("(c) a real failure in the latest record is still FAILURE, cancelled ones are not mixed into failedJobs", () => {
      const runs: PullRequestCiJob[] = [
      {
        id: 541,
        name: "tests (affected)",
        status: "completed",
        conclusion: "failure",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/541",
        startedAt: "2026-11-14T01:06:00Z",
        completedAt: "2026-11-14T01:20:00Z",
      },
      {
        id: 542,
        name: "lint",
        status: "completed",
        conclusion: "cancelled",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/542",
        startedAt: "2026-11-14T01:00:00Z",
        completedAt: "2026-11-14T01:05:00Z",
      },
      {
        id: 543,
        name: "timeout check",
        status: "completed",
        conclusion: "timed_out",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/543",
        startedAt: "2026-11-14T01:06:00Z",
        completedAt: "2026-11-14T01:20:00Z",
      },
      ];
      const summary = summarizeCheckRuns(runs);
      expect(summary.conclusion).toBe("failure");
      expect(summary.failedJobs.map((j) => j.name)).toEqual(["tests (affected)", "timeout check"]);
      expect(summary.cancelledJobs?.map((j) => j.name)).toEqual(["lint"]);
    });

    it("(d) an old failure followed by a later success of the same check (re-run) is SUCCESS", () => {
      const runs: PullRequestCiJob[] = [
      {
        id: 551,
        name: "tests (affected)",
        status: "completed",
        conclusion: "failure",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/551",
        startedAt: "2026-11-14T01:00:00Z",
        completedAt: "2026-11-14T01:10:00Z",
      },
      {
        id: 552,
        name: "tests (affected)",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/552",
        startedAt: "2026-11-14T01:15:00Z",
        completedAt: "2026-11-14T01:25:00Z",
      },
      ];
      const summary = summarizeCheckRuns(runs);
      expect(summary.conclusion).toBe("success");
      expect(summary.failedJobs).toEqual([]);
    });

    it("a re-run still in progress supersedes an older cancelled run: pending, not cancelled", () => {
      const runs: PullRequestCiJob[] = [
      {
        id: 561,
        name: "CI result",
        status: "completed",
        conclusion: "cancelled",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/561",
        startedAt: "2026-11-14T01:00:00Z",
        completedAt: "2026-11-14T01:05:00Z",
      },
      {
        id: 562,
        name: "CI result",
        status: "in_progress",
        conclusion: null,
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/562",
        startedAt: "2026-11-14T01:06:00Z",
        completedAt: null,
      },
      ];
      const summary = summarizeCheckRuns(runs);
      expect(summary.conclusion).toBe("pending");
      expect(summary.cancelledJobs).toEqual([]);
    });
  });
});

describe("fetchCommitCheckRuns", () => {
  it("distinguishes review budget denial from a transport failure without exposing errors", async () => {
    const { GitHubReviewBudgetError } = await import("../github-review-budget.js");
    const denied = await fetchCommitCheckRuns("acme", "app", "abc123", null, async () => {
      throw new GitHubReviewBudgetError("budget_exhausted");
    });
    const network = await fetchCommitCheckRuns("acme", "app", "abc123", null, async () => {
      throw new Error("synthetic-secret");
    });
    expect(denied.authoritative).toBe(false);
    expect(denied.summary).toContain("budget_exhausted");
    expect(network.summary).toContain("network_error");
    expect(JSON.stringify(network)).not.toContain("synthetic-secret");
  });

  it("fetches check runs for exact head SHA with authorization header", async () => {
    const mockCheckRuns = [
      {
        id: 11,
        name: "ci/test",
        status: "completed",
        conclusion: "success",
        html_url: "https://github.com/itkadr-git/myrmidon-deploy/runs/11",
        started_at: "2026-10-30T03:00:00Z",
        completed_at: "2026-10-30T03:05:00Z",
      },
    ];

    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        total_count: 1,
        check_runs: mockCheckRuns,
      }),
    });

    const result = await fetchCommitCheckRuns(
      "itkadr-git",
      "myrmidon-deploy",
      "abcdef1234567890abcdef1234567890abcdef12",
      "mock-app-token",
      mockFetch as never,
    );

    expect(mockFetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/itkadr-git/myrmidon-deploy/commits/abcdef1234567890abcdef1234567890abcdef12/check-runs?per_page=100&page=1&filter=latest",
      {
        headers: {
          accept: "application/vnd.github+json",
          "user-agent": "myrmidon-ci-resolver",
          authorization: "Bearer mock-app-token",
        },
      },
    );

    expect(result.authoritative).toBe(true);
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      id: 11,
      name: "ci/test",
      status: "completed",
      conclusion: "success",
      url: "https://github.com/itkadr-git/myrmidon-deploy/runs/11",
      startedAt: "2026-10-30T03:00:00Z",
      completedAt: "2026-10-30T03:05:00Z",
    });
  });

  it("paginates through multiple pages when total_count > 100", async () => {
    const page1Runs = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      name: `job-${i + 1}`,
      status: "completed",
      conclusion: "success",
      html_url: `https://github.com/itkadr-git/myrmidon/runs/${i + 1}`,
      started_at: "2026-10-30T04:00:00Z",
      completed_at: "2026-10-30T04:01:00Z",
    }));
    const page2Runs = [
      {
        id: 101,
        name: "job-101",
        status: "completed",
        conclusion: "success",
        html_url: "https://github.com/itkadr-git/myrmidon/runs/101",
        started_at: "2026-10-30T04:00:00Z",
        completed_at: "2026-10-30T04:01:00Z",
      },
    ];

    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("&page=1")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            total_count: 101,
            check_runs: page1Runs,
          }),
        };
      }
      if (url.includes("&page=2")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            total_count: 101,
            check_runs: page2Runs,
          }),
        };
      }
      return { ok: false, status: 404, headers: new Headers() };
    });

    const result = await fetchCommitCheckRuns(
      "itkadr-git",
      "myrmidon",
      "head-sha-with-many-runs",
      "mock-token",
      mockFetch as never,
    );

    expect(result).toHaveLength(101);
    expect(result.authoritative).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("marks 404 and 403 as non-authoritative missing/denied", async () => {
    const mockFetch404 = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      headers: new Headers(),
    });

    const result404 = await fetchCommitCheckRuns(
      "itkadr-git",
      "myrmidon-deploy",
      "missing-sha",
      null,
      mockFetch404 as never,
    );

    expect(result404.authoritative).toBe(false);
    expect(result404.conclusion).toBe("missing");
    expect(result404).toHaveLength(0);

    const mockFetch403 = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      headers: new Headers(),
    });

    const result403 = await fetchCommitCheckRuns(
      "itkadr-git",
      "myrmidon-deploy",
      "denied-sha",
      null,
      mockFetch403 as never,
    );

    expect(result403.authoritative).toBe(false);
    expect(result403.conclusion).toBe("denied");

    const mockFetch403Pat = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ message: "Resource not accessible by personal access token" }),
    });
    const result403WithToken = await fetchCommitCheckRuns(
      "itkadr-git",
      "myrmidon-deploy",
      "denied-sha",
      "pat-token",
      mockFetch403Pat as never,
    );
    expect(result403WithToken.summary).toBe("checks unavailable (token lacks checks/actions read)");
  });
});

describe("createPullRequestCiResolver", () => {
  beforeEach(() => {
    clearCiCacheForTests();
  });
  it("resolves CI result for pull request with caching", async () => {
    const mockDb = {
      select: vi.fn(),
    };

    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/pulls/124")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            state: "open",
            head: { sha: "head-sha-deploy-124", ref: "bot/OPE-9525" },
            base: { ref: "main" },
            draft: false,
          }),
        };
      }
      if (url.includes("/commits/head-sha-deploy-124/check-runs")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            total_count: 2,
            check_runs: [
              {
                id: 1,
                name: "deploy-test",
                status: "completed",
                conclusion: "success",
                html_url: "https://github.com/itkadr-git/myrmidon-deploy/runs/1",
                started_at: "2026-10-30T04:00:00Z",
                completed_at: "2026-10-30T04:05:00Z",
              },
              {
                id: 2,
                name: "deploy-smoke",
                status: "completed",
                conclusion: "success",
                html_url: "https://github.com/itkadr-git/myrmidon-deploy/runs/2",
                started_at: "2026-10-30T04:00:00Z",
                completed_at: "2026-10-30T04:06:00Z",
              },
            ],
          }),
        };
      }
      return { ok: false, status: 404, headers: new Headers() };
    });

    const resolver = createPullRequestCiResolver(mockDb as never, {
      source: "ui-refresh",
      fetch: mockFetch as never,
      tokenProvider: async () => "token-123",
    });

    const ciResult = await resolver.resolveForPullRequest("company-1", {
      host: "github.com",
      owner: "itkadr-git",
      repo: "myrmidon-deploy",
      number: 124,
    });

    expect(ciResult.repository).toBe("itkadr-git/myrmidon-deploy");
    expect(ciResult.pullNumber).toBe(124);
    expect(ciResult.headSha).toBe("head-sha-deploy-124");
    expect(ciResult.headRef).toBe("bot/OPE-9525");
    expect(ciResult.status).toBe("completed");
    expect(ciResult.conclusion).toBe("success");
    expect(ciResult.authoritative).toBe(true);
    expect(ciResult.totalRuns).toBe(2);
    expect(ciResult.failedJobs).toHaveLength(0);

    // Call again to verify cache hit
    const cachedResult = await resolver.resolveForPullRequest("company-1", {
      host: "github.com",
      owner: "itkadr-git",
      repo: "myrmidon-deploy",
      number: 124,
    });
    expect(cachedResult).toEqual(ciResult);
  });

  it("handles denied access or missing head SHA as non-authoritative", async () => {
    const mockDb = { select: vi.fn() };
    const resolver = createPullRequestCiResolver(mockDb as never, {
      prResolver: async () => ({
        headSha: null,
        headRef: null,
        access: "denied",
      }),
    });

    const res = await resolver.resolveForPullRequest("company-1", {
      host: "github.com",
      owner: "itkadr-git",
      repo: "myrmidon-deploy",
      number: 57,
    });

    expect(res.authoritative).toBe(false);
    expect(res.status).toBe("unavailable");
    expect(res.conclusion).toBe("denied");
  });

  it("resolves CI for linked deploy PR discovered via issue work products and comments", async () => {
    // Mock DB queries for resolveForIssue
    const mockWorkProducts = [
      { type: "pull_request", status: "draft", url: "https://github.com/itkadr-git/myrmidon-deploy/pull/57", title: "Secondary" },
      {
        type: "pull_request", status: "open", isPrimary: true,
        url: "https://github.com/itkadr-git/myrmidon/pull/2024",
        title: "PR #2024",
        metadata: {
          repo: "itkadr-git/myrmidon-deploy",
          number: 57,
        },
      },
    ];
    const mockIssue = {
      title: "Task with deploy",
      description: "Deployment PR: https://github.com/itkadr-git/myrmidon-deploy/pull/57",
    };
    const mockComments = [
      {
        body: "Verified against itkadr-git/myrmidon-deploy#57 head",
      },
    ];

    const mockDb = {
      select: vi.fn().mockImplementation((fields?: unknown) => {
        return {
          from: vi.fn().mockImplementation((table: unknown) => {
            return {
              where: vi.fn().mockImplementation(async () => {
                // Table checks
                let tableName: string | undefined;
                try {
                  tableName = getTableName(table as Parameters<typeof getTableName>[0]);
                } catch {
                  tableName = (table as { _?: { name?: string } })?._?.name;
                }
                if (table === issueWorkProducts || tableName === "issue_work_products") {
                  return mockWorkProducts;
                }
                if (table === issueComments || tableName === "issue_comments") {
                  return mockComments;
                }
                if (table === issues || tableName === "issues") {
                  if (fields && typeof fields === "object" && "parentId" in (fields as Record<string, unknown>)) {
                    return [];
                  }
                  return [mockIssue];
                }
                return [];
              }),
            };
          }),
        };
      }),
    };

    const resolver = createPullRequestCiResolver(mockDb as never, {
      prResolver: async (_companyId, ref) => {
        if (ref.repo === "myrmidon-deploy" && ref.number === 57) {
          return {
            headSha: "028fc07deploy",
            headRef: "bot/OPE-7264",
          };
        }
        return {
          headSha: "2588e25myrmidon",
          headRef: "bot/OPE-9964",
        };
      },
      fetch: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          total_count: 1,
          check_runs: [
            {
              id: 99,
              name: "deploy-validation",
              status: "completed",
              conclusion: "success",
              html_url: "https://github.com/itkadr-git/myrmidon-deploy/runs/99",
              started_at: "2026-10-30T05:00:00Z",
              completed_at: "2026-10-30T05:05:00Z",
            },
          ],
        }),
      }) as never,
      tokenProvider: async () => "mock-token",
    });

    const results = await resolver.resolveForIssue("comp-1", "issue-1");
    expect(results).toHaveLength(2);
    expect(results[0].pullNumber).toBe(2024);
    const read = resolver.resolveForPullRequest.bind(resolver);
    vi.spyOn(resolver, "resolveForPullRequest").mockImplementation((companyId, ref) => {
      if (ref.number === 2024) return Promise.reject(new Error("primary CI read failed"));
      return read(companyId, ref);
    });
    const unavailable = await resolver.resolveForIssue("comp-1", "issue-1");
    expect(unavailable[0]).toMatchObject({ pullNumber: 2024, status: "unavailable", authoritative: false });
    expect(unavailable[1]).toMatchObject({ pullNumber: 57, conclusion: "success", secondary: true });
    expect(formatAuthoritativeCiOutput(unavailable)).toContain("PR #2024");
    expect(formatAuthoritativeCiOutput(unavailable)).not.toContain("PR #57");

    const deployCi = results.find((r) => r.repository === "itkadr-git/myrmidon-deploy");
    expect(deployCi).toBeDefined();
    expect(deployCi?.pullNumber).toBe(57);
    expect(deployCi?.headSha).toBe("028fc07deploy");
    expect(deployCi?.status).toBe("completed");
    expect(deployCi?.conclusion).toBe("success");
    expect(deployCi?.authoritative).toBe(true);

    const myrmidonCi = results.find((r) => r.repository === "itkadr-git/myrmidon");
    expect(myrmidonCi).toBeDefined();
    expect(myrmidonCi?.pullNumber).toBe(2024);

    // Behavioral test: verify reviewer-run context includes exact deploy PR CI and directive
    const reviewerMarkdown = buildPaperclipTaskMarkdown({
      issue: {
        id: "issue-1",
        identifier: "OPE-9964",
        title: "Task with deploy",
        status: "in_review",
        workMode: "standard",
      },
      wakePayload: {
        pullRequestsCi: results,
      },
    });

    expect(reviewerMarkdown).toContain("Pull Request CI Status (board-verified on exact head SHA):");
    expect(reviewerMarkdown).toContain("- Repository: itkadr-git/myrmidon-deploy (PR #57)");
    expect(reviewerMarkdown).toContain("  - Head SHA: 028fc07deploy");
    expect(reviewerMarkdown).toContain("  - CI Result: SUCCESS (success (1/1 passed))");
    expect(reviewerMarkdown).toContain("  - Authoritative: true");
    expect(reviewerMarkdown).toContain("Reviewer directive:");
    expect(reviewerMarkdown).toContain(
      "Base your review verdict strictly on this board-provided CI status for the exact head SHA. Do not call `gh pr checks`.",
    );
  });

  it("renders non-authoritative warning in reviewer context when deploy PR checks are denied or incomplete", () => {
    const markdown = buildPaperclipTaskMarkdown({
      issue: {
        id: "issue-1",
        identifier: "OPE-9964",
        title: "Task with deploy",
        status: "in_review",
        workMode: "standard",
      },
      wakePayload: {
        pullRequestsCi: [
          {
            repository: "itkadr-git/myrmidon-deploy",
            pullNumber: 57,
            headSha: "028fc07deploy",
            headRef: "bot/OPE-7264",
            status: "unavailable",
            conclusion: "denied",
            summary: "checks unavailable (access denied)",
            authoritative: false,
            checkedAt: "2026-10-30T05:00:00Z",
            completedAt: null,
            totalRuns: 0,
            successfulRuns: 0,
            failedRuns: 0,
            failedJobs: [],
            runs: [],
          },
        ],
      },
    });

    expect(markdown).toContain("- Repository: itkadr-git/myrmidon-deploy (PR #57)");
    expect(markdown).toContain("  - Authoritative: false");
    expect(markdown).toContain("  - CI Result: DENIED (checks unavailable (access denied))");
    expect(markdown).toContain("Reviewer directive:");
    expect(markdown).toContain(
      "Some or all PR check runs are non-authoritative (missing, denied, or incomplete). Do not assume unverified checks passed.",
    );
  });

  it("renders live pullRequestsCi over stale wakePayload when provided", () => {
    const markdown = buildPaperclipTaskMarkdown({
      issue: {
        id: "issue-1",
        identifier: "OPE-12534",
        title: "Reviewer CI test",
        status: "in_review",
        workMode: "standard",
      },
      wakePayload: {
        pullRequestsCi: [
          {
            repository: "itkadr-git/myrmidon",
            pullNumber: 2800,
            headSha: "head-sha-123",
            headRef: "bot/OPE-12534",
            status: "completed",
            conclusion: "failure",
            summary: "failure (1 failed, 1 passed)",
            authoritative: true,
            checkedAt: "2026-11-09T18:00:00Z",
            completedAt: "2026-11-09T18:00:00Z",
            totalRuns: 2,
            successfulRuns: 1,
            failedRuns: 1,
            failedJobs: [
              {
                id: 3,
                name: "main-green",
                conclusion: "failure",
                url: "https://example.com/job/3",
                completedAt: "2026-11-09T18:00:00Z",
              },
            ],
            runs: [],
          },
        ],
      },
      pullRequestsCi: [
        {
          repository: "itkadr-git/myrmidon",
          pullNumber: 2800,
          headSha: "head-sha-123",
          headRef: "bot/OPE-12534",
          status: "completed",
          conclusion: "success",
          summary: "success (2/2 passed)",
          authoritative: true,
          checkedAt: "2026-11-09T18:30:00Z",
          completedAt: "2026-11-09T18:30:00Z",
          totalRuns: 2,
          successfulRuns: 2,
          failedRuns: 0,
          failedJobs: [],
          optionalFailedJobs: [],
          runs: [],
        },
      ],
    });

    expect(markdown).toContain("- CI Result: SUCCESS (success (2/2 passed))");
    expect(markdown).toContain("Checked at: 2026-11-09T18:30:00Z");
    expect(markdown).not.toContain("CI Result: FAILURE");
  });

  it("handles fetch network failure or timeout as non-authoritative unavailable without throwing", async () => {
    const mockDb = { select: vi.fn() };
    const mockFetch = vi.fn().mockRejectedValue(new Error("fetch timeout / abort"));
    const resolver = createPullRequestCiResolver(mockDb as never, {
      fetch: mockFetch as never,
      prResolver: async () => ({
        headSha: "head-sha-fetch-fail",
        headRef: "bot/test",
      }),
      tokenProvider: async () => "token-123",
    });

    const result = await resolver.resolveForPullRequest("company-1", {
      owner: "itkadr-git",
      repo: "myrmidon",
      number: 10,
    });

    expect(result.status).toBe("unavailable");
    expect(result.conclusion).toBe("unavailable");
    expect(result.authoritative).toBe(false);
    expect(result.summary).toContain("checks unavailable");
  });

  it("handles tokenProvider failure as non-authoritative unavailable without throwing", async () => {
    const mockDb = { select: vi.fn() };
    const resolver = createPullRequestCiResolver(mockDb as never, {
      prResolver: async () => ({
        headSha: "head-sha-token-fail",
        headRef: "bot/test",
      }),
      tokenProvider: async () => {
        throw new Error("vault inaccessible");
      },
    });

    const result = await resolver.resolveForPullRequest("company-1", {
      owner: "itkadr-git",
      repo: "myrmidon",
      number: 10,
    });

    expect(result.status).toBe("unavailable");
    expect(result.conclusion).toBe("unavailable");
    expect(result.authoritative).toBe(false);
    expect(result.summary).toContain("token provider error");
  });

  it("withCiResolveDeadline returns fallback when resolution exceeds deadline", async () => {
    const slowPromise = new Promise<string[]>((resolve) => {
      setTimeout(() => resolve(["result"]), 100);
    });

    const result = await withCiResolveDeadline(slowPromise, ["fallback"], 10);
    expect(result).toEqual(["fallback"]);
  });

  it("acceptance: rate limit 403 gives rate_limited, not denied", async () => {
    const mockDb = { select: vi.fn() };
    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("/pulls/10")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            state: "open",
            head: { sha: "head-sha-rate-limit", ref: "bot/rate-limit" },
            base: { ref: "main" },
            draft: false,
          }),
        };
      }
      if (url.includes("/commits/head-sha-rate-limit/check-runs")) {
        return {
          ok: false,
          status: 403,
          headers: new Headers({
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": "1800000000",
          }),
          clone: () => ({ text: async () => "API rate limit exceeded" }),
          text: async () => "API rate limit exceeded",
        };
      }
      return { ok: false, status: 404, headers: new Headers() };
    });

    const resolver = createPullRequestCiResolver(mockDb as never, {
      fetch: mockFetch as never,
      tokenProvider: async () => "token-123",
      prResolver: async () => ({ headSha: "head-sha-rate-limit", headRef: "bot/rate-limit" }),
    });

    const res = await resolver.resolveForPullRequest("company-1", {
      owner: "itkadr-git",
      repo: "myrmidon",
      number: 10,
    });

    expect(res.status).toBe("unavailable");
    expect(res.conclusion).toBe("rate_limited");
    expect(res.authoritative).toBe(false);
    expect(res.summary).toContain("checks unavailable (GitHub rate limit until");
  });

  it("acceptance: response 200 with remaining=935 and reset in future executes request and does not mark rate_limited", async () => {
    const mockDb = { select: vi.fn() };
    let callsCount = 0;
    const futureReset = String(Math.floor(Date.now() / 1000) + 1800);
    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      callsCount++;
      if (url.includes("/pulls/10")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({
            "x-ratelimit-remaining": "936",
            "x-ratelimit-limit": "5000",
            "x-ratelimit-reset": futureReset,
          }),
          json: async () => ({
            state: "open",
            head: { sha: "head-sha-200-test", ref: "bot/test-200" },
            base: { ref: "main" },
            draft: false,
          }),
        };
      }
      if (url.includes("/commits/head-sha-200-test/check-runs")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({
            "x-ratelimit-remaining": "935",
            "x-ratelimit-limit": "5000",
            "x-ratelimit-reset": futureReset,
          }),
          json: async () => ({
            total_count: 1,
            check_runs: [
              {
                id: 1,
                name: "test",
                status: "completed",
                conclusion: "success",
                html_url: "https://github.com/itkadr-git/myrmidon/actions/runs/1/job/1",
                started_at: "2026-11-05T04:00:00Z",
                completed_at: "2026-11-05T04:05:00Z",
              },
            ],
          }),
        };
      }
      return { ok: false, status: 404, headers: new Headers() };
    });

    const resolver = createPullRequestCiResolver(mockDb as never, {
      fetch: mockFetch as never,
      tokenProvider: async () => "token-123",
      prResolver: async () => ({ headSha: "head-sha-200-test", headRef: "bot/test-200" }),
    });

    const res = await resolver.resolveForPullRequest("company-1", {
      owner: "itkadr-git",
      repo: "myrmidon",
      number: 10,
    });

    expect(callsCount).toBeGreaterThan(0);
    expect(res.status).toBe("completed");
    expect(res.conclusion).toBe("success");
    expect(res.authoritative).toBe(true);
    expect(res.summary).toContain("success (1/1 passed)");
  });

  it("acceptance: repeated call before reset does not call GitHub", async () => {
    const mockDb = { select: vi.fn() };
    let callsCount = 0;
    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      callsCount++;
      if (url.includes("/pulls/10")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            state: "open",
            head: { sha: "head-sha-repeat-test", ref: "bot/repeat" },
            base: { ref: "main" },
          }),
        };
      }
      if (url.includes("/commits/head-sha-repeat-test/check-runs")) {
        return {
          ok: false,
          status: 403,
          headers: new Headers({
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
          }),
          clone: () => ({ text: async () => "API rate limit exceeded" }),
          text: async () => "API rate limit exceeded",
        };
      }
      return { ok: false, status: 404, headers: new Headers() };
    });

    const resolver = createPullRequestCiResolver(mockDb as never, {
      fetch: mockFetch as never,
      tokenProvider: async () => "token-123",
      prResolver: async () => ({ headSha: "head-sha-repeat-test", headRef: "bot/repeat" }),
    });

    const first = await resolver.resolveForPullRequest("company-1", {
      owner: "itkadr-git",
      repo: "myrmidon",
      number: 10,
    });
    expect(first.conclusion).toBe("rate_limited");
    expect(first.summary).toContain("checks unavailable (GitHub rate limit until");
    const countAfterFirst = callsCount;

    const second = await resolver.resolveForPullRequest("company-1", {
      owner: "itkadr-git",
      repo: "myrmidon",
      number: 10,
    });
    expect(callsCount).toBe(countAfterFirst);
    expect(second.conclusion).toBe("rate_limited");
    expect(second.summary).toContain("checks unavailable (GitHub rate limit until");
  });

  it("acceptance: repeated call after previous fetch returns stale cached results marked as устарел", async () => {
    const mockDb = { select: vi.fn() };
    let callsCount = 0;
    let failCheckRuns = false;
    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      callsCount++;
      if (url.includes("/pulls/12")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            state: "open",
            head: { sha: "head-sha-stale-cached", ref: "bot/stale" },
            base: { ref: "main" },
          }),
        };
      }
      if (url.includes("/commits/head-sha-stale-cached/check-runs")) {
        if (!failCheckRuns) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ etag: '"etag-init"' }),
            json: async () => ({
              total_count: 1,
              check_runs: [
                {
                  id: 201,
                  name: "ci-check",
                  status: "in_progress",
                  conclusion: null,
                  started_at: "2026-11-03T10:00:00Z",
                  completed_at: null,
                },
              ],
            }),
          };
        }
        return {
          ok: false,
          status: 403,
          headers: new Headers({
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
          }),
          clone: () => ({ text: async () => "API rate limit exceeded" }),
          text: async () => "API rate limit exceeded",
        };
      }
      return { ok: false, status: 404, headers: new Headers() };
    });

    const resolver = createPullRequestCiResolver(mockDb as never, {
      fetch: mockFetch as never,
      tokenProvider: async () => "token-123",
      prResolver: async () => ({ headSha: "head-sha-stale-cached", headRef: "bot/stale" }),
    });

    const initial = await resolver.resolveForPullRequest("company-1", {
      owner: "itkadr-git",
      repo: "myrmidon",
      number: 12,
    });
    expect(initial.status).toBe("in_progress");

    failCheckRuns = true;
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    try {
      const second = await resolver.resolveForPullRequest("company-1", {
        owner: "itkadr-git",
        repo: "myrmidon",
        number: 12,
      });
      expect(second.conclusion).toBe("rate_limited");
      expect(second.summary).toContain("устарел");
      expect(second.summary).toContain("GitHub rate limit until");
    } finally {
      now.mockRestore();
    }
  });

  it("acceptance: completed CI for same head is taken from cache", async () => {
    const mockDb = { select: vi.fn() };
    let callsCount = 0;
    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      callsCount++;
      if (url.includes("/pulls/11")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            state: "open",
            head: { sha: "head-sha-completed-cached", ref: "bot/cached" },
            base: { ref: "main" },
          }),
        };
      }
      if (url.includes("/commits/head-sha-completed-cached/check-runs")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ etag: '"etag-c1"' }),
          json: async () => ({
            total_count: 1,
            check_runs: [
              {
                id: 101,
                name: "unit-test",
                status: "completed",
                conclusion: "success",
                started_at: "2026-11-03T10:00:00Z",
                completed_at: "2026-11-03T10:05:00Z",
              },
            ],
          }),
        };
      }
      return { ok: false, status: 404, headers: new Headers() };
    });

    const resolver = createPullRequestCiResolver(mockDb as never, {
      source: "ui-refresh",
      fetch: mockFetch as never,
      tokenProvider: async () => "token-123",
    });

    const res1 = await resolver.resolveForPullRequest("company-1", {
      owner: "itkadr-git",
      repo: "myrmidon",
      number: 11,
    });
    expect(res1.status).toBe("completed");
    expect(res1.conclusion).toBe("success");
    const countAfterFirst = callsCount;

    const res2 = await resolver.resolveForPullRequest("company-1", {
      owner: "itkadr-git",
      repo: "myrmidon",
      number: 11,
    });
    expect(callsCount).toBe(countAfterFirst);
    expect(res2).toEqual(res1);
  });

  it("acceptance: 304 with ETag returns cached result", async () => {
    const mockDb = { select: vi.fn() };
    let fetchRunsCalls = 0;
    const mockFetch = vi.fn().mockImplementation(async (url: string, init?: { headers?: Record<string, string> }) => {
      if (url.includes("/pulls/12")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ etag: '"pr-etag-1"' }),
          json: async () => ({
            state: "open",
            head: { sha: "head-sha-etag-304", ref: "bot/etag" },
            base: { ref: "main" },
          }),
        };
      }
      if (url.includes("/commits/head-sha-etag-304/check-runs")) {
        fetchRunsCalls++;
        if (
          (init?.headers?.["If-None-Match"] === '"etag-checkruns-1"' ||
            init?.headers?.["if-none-match"] === '"etag-checkruns-1"')
        ) {
          return {
            ok: false,
            status: 304,
            headers: new Headers({ etag: '"etag-checkruns-1"' }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ etag: '"etag-checkruns-1"' }),
          json: async () => ({
            total_count: 1,
            check_runs: [
              {
                id: 201,
                name: "lint",
                status: "completed",
                conclusion: "success",
                started_at: "2026-11-03T10:00:00Z",
                completed_at: "2026-11-03T10:05:00Z",
              },
            ],
          }),
        };
      }
      return { ok: false, status: 404, headers: new Headers() };
    });

    const resolver = createPullRequestCiResolver(mockDb as never, {
      fetch: mockFetch as never,
      tokenProvider: async () => "token-123",
    });

    const res1 = await resolver.resolveForPullRequest("company-1", {
      owner: "itkadr-git",
      repo: "myrmidon",
      number: 12,
    });
    expect(res1.status).toBe("completed");
    expect(res1.conclusion).toBe("success");
    expect(fetchRunsCalls).toBe(1);

    const runs304 = await fetchCommitCheckRuns(
      "itkadr-git",
      "myrmidon",
      "head-sha-etag-304",
      "token-123",
      mockFetch as never,
      { etag: '"etag-checkruns-1"' },
    );
    expect(runs304.summary).toBe("checks unchanged (not modified)");
    expect(fetchRunsCalls).toBe(2);
  });

  describe("PF-RED-CI-IN-WAKE: failing job log tails and directives", () => {
    it("renders failing jobs, ids, and log tail in wake markdown when red CI", () => {
      const pcpPrefix = ["pc", "p_"].join("");
      const dummyPcp = `${pcpPrefix}mysecrettoken12345678901234567890`;
      const ghsPrefix = ["gh", "s_"].join("");
      const dummyGhs = `${ghsPrefix}myapptoken12345678901234567890`;
      const patPrefix = ["github", "_pat_"].join("");
      const dummyPat = `${patPrefix}mypattoken12345678901234567890`;

      const rawLog = [
        "Starting test runner...",
        "Running vitest suite...",
        `Error: unauthorized access with token ${dummyPcp} and ${dummyGhs} and ${dummyPat}`,
        "FAIL server/src/test.ts > suite > test 1",
        "  AssertionError: expected true to be false",
      ].join("\n");

      const markdown = buildPaperclipTaskMarkdown({
        issue: {
          id: "issue-ci-fail",
          identifier: "OPE-13078",
          title: "Red CI Wake Test",
          status: "in_progress",
        },
        wakePayload: {
          ciResult: {
            repository: "itkadr-git/myrmidon",
            pullNumber: 999,
            headSha: "failed-sha-123",
            headRef: "bot/OPE-13078",
            status: "completed",
            conclusion: "failure",
            summary: "failure (1 failed)",
            authoritative: true,
            checkedAt: "2026-11-14T02:00:00Z",
            completedAt: "2026-11-14T02:00:00Z",
            totalRuns: 1,
            successfulRuns: 0,
            failedRuns: 1,
            failedJobs: [
              {
                id: 12345,
                name: "test (vitest)",
                conclusion: "failure",
                url: "https://github.com/itkadr-git/myrmidon/actions/runs/888888/job/12345",
                completedAt: "2026-11-14T02:00:00Z",
              },
            ],
            runs: [],
          },
          ciFailureTails: [
            {
              jobId: 12345,
              jobName: "test (vitest)",
              logTail: [
                "Starting test runner...",
                "Running vitest suite...",
                "Error: unauthorized access with token <redacted_secret> and <redacted_secret> and <redacted_secret>",
                "FAIL server/src/test.ts > suite > test 1",
                "  AssertionError: expected true to be false",
              ].join("\n"),
            },
          ],
        },
      });

      expect(markdown).toContain("Failed jobs:");
      expect(markdown).toContain("- test (vitest) (id: 12345): failure");
      expect(markdown).toContain("gh run view 888888 --job 12345 --log-failed | tail -80");
      expect(markdown).toContain("Do not poll CI: the failing output is below.");
      expect(markdown).toContain("Job test (vitest) (id: 12345) log tail");
      expect(markdown).toContain("FAIL server/src/test.ts > suite > test 1");
      expect(markdown).toContain("<redacted_secret>");
      expect(markdown).not.toContain(dummyPcp);
      expect(markdown).not.toContain(dummyGhs);
      expect(markdown).not.toContain(dummyPat);
    });

    it("renders fallback message when log is unavailable (e.g. 403 or no token)", () => {
      const markdown = buildPaperclipTaskMarkdown({
        issue: {
          id: "issue-ci-fail-2",
          identifier: "OPE-13078",
          title: "Red CI Wake Fallback Test",
          status: "in_progress",
        },
        wakePayload: {
          ciResult: {
            repository: "itkadr-git/myrmidon",
            pullNumber: 999,
            headSha: "failed-sha-123",
            headRef: "bot/OPE-13078",
            status: "completed",
            conclusion: "failure",
            summary: "failure (1 failed)",
            authoritative: true,
            checkedAt: "2026-11-14T02:00:00Z",
            completedAt: "2026-11-14T02:00:00Z",
            totalRuns: 1,
            successfulRuns: 0,
            failedRuns: 1,
            failedJobs: [
              {
                id: 54321,
                name: "lint (eslint)",
                conclusion: "failure",
                url: "https://github.com/itkadr-git/myrmidon/actions/runs/999999/job/54321",
                completedAt: "2026-11-14T02:00:00Z",
              },
            ],
            runs: [],
          },
          ciFailureTails: [
            {
              jobId: 54321,
              jobName: "lint (eslint)",
              logTail: null,
              unavailableReason: "token lacks actions:read permission or access denied (403)",
            },
          ],
        },
      });

      expect(markdown).toContain("Failed jobs:");
      expect(markdown).toContain("- lint (eslint) (id: 54321): failure");
      expect(markdown).toContain("gh run view 999999 --job 54321 --log-failed | tail -80");
      expect(markdown).not.toContain("Do not poll CI");
      expect(markdown).toContain("Job lint (eslint) (id: 54321) log unavailable: token lacks actions:read permission or access denied (403)");
    });
  });
  it("shares a fresh authoritative exact-head failure with review without another GitHub read", async () => {
    clearCiCacheForTests();
    const mockFetch = vi.fn(async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ total_count: 1, check_runs: [{ id: 1, name: "CI result", status: "completed", conclusion: "failure", html_url: "https://github.com/acme/app/runs/1", started_at: "2026-11-14T08:00:00Z", completed_at: "2026-11-14T08:01:00Z" }] }) }));
    const resolver = createPullRequestCiResolver({ select: vi.fn() } as never, {
      source: "run-context", fetch: mockFetch as never, tokenProvider: async () => "token",
      prResolver: async () => ({ headSha: "exact-head", headRef: "branch" }),
    });
    const reference = { host: "github.com" as const, owner: "acme", repo: "app", number: 42 };
    await resolver.resolveForPullRequest("company-1", reference);
    expect(readFreshReviewCiSnapshot("company-1", reference, "exact-head")).toEqual({ state: "complete", headSha: "exact-head", finalCheckConclusion: "failure" });
    expect(readFreshReviewCiSnapshot("company-1", reference, "changed-head")).toBeNull();
    expect(readFreshReviewCiSnapshot("company-2", reference, "exact-head")).toBeNull();
    invalidateCiCacheForHead("company-1", "acme/app", "exact-head");
    expect(readFreshReviewCiSnapshot("company-1", reference, "exact-head")).toBeNull();
  });

  it("invalidates a failed completed result when the retried check_run webhook arrives", async () => {
    const mockDb = { select: vi.fn() };
    let conclusion = "failure";
    const mockFetch = vi.fn(async (url: string) => {
      if (url.includes("/commits/retry-head/check-runs")) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ total_count: 1, check_runs: [{ id: conclusion === "failure" ? 1 : 2, name: "CI result", status: "completed", conclusion, html_url: "https://github.com/acme/app/runs/1", started_at: "2026-11-14T08:00:00Z", completed_at: conclusion === "failure" ? "2026-11-14T08:01:00Z" : "2026-11-14T08:45:00Z" }] }),
        };
      }
      return { ok: false, status: 404, headers: new Headers() };
    });
    const resolver = createPullRequestCiResolver(mockDb as never, {
      source: "ui-refresh",
      fetch: mockFetch as never,
      tokenProvider: async () => "token-123",
      prResolver: async () => ({ headSha: "retry-head", headRef: "bot/OPE-13123" }),
    });
    const reference = { owner: "acme", repo: "app", number: 7 };

    expect((await resolver.resolveForPullRequest("company-1", reference)).conclusion).toBe("failure");
    conclusion = "success";
    invalidateCiCacheForHead("company-1", "acme/app", "retry-head");
    expect((await resolver.resolveForPullRequest("company-1", reference)).conclusion).toBe("success");
  });

  it("retains the completed result cache when no invalidation event arrives", async () => {
    const mockDb = { select: vi.fn() };
    const mockFetch = vi.fn(async (url: string) => {
      if (url.includes("/commits/ttl-head/check-runs")) {
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({ total_count: 1, check_runs: [{ id: 1, name: "CI result", status: "completed", conclusion: "failure", html_url: "https://github.com/acme/app/runs/1", started_at: "2026-11-14T08:00:00Z", completed_at: "2026-11-14T08:01:00Z" }] }) };
      }
      return { ok: false, status: 404, headers: new Headers() };
    });
    const resolver = createPullRequestCiResolver(mockDb as never, {
      source: "ui-refresh",
      fetch: mockFetch as never,
      tokenProvider: async () => "token-123",
      prResolver: async () => ({ headSha: "ttl-head", headRef: "bot/OPE-13123" }),
    });
    const reference = { owner: "acme", repo: "app", number: 8 };

    const first = await resolver.resolveForPullRequest("company-1", reference);
    const second = await resolver.resolveForPullRequest("company-1", reference);
    expect(second).toBe(first);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("reuses cached checks without attributing another PR's identity to a shared head", async () => {
    const mockFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        total_count: 1,
        check_runs: [{ id: 1, name: "CI result", status: "completed", conclusion: "success" }],
      }),
    }));
    const resolver = createPullRequestCiResolver({ select: vi.fn() } as never, {
      source: "ui-refresh",
      fetch: mockFetch as never,
      tokenProvider: async () => "token-123",
      prResolver: async (_companyId, reference) => ({
        headSha: "shared-head",
        headRef: `bot/pr-${reference.number}`,
      }),
    });
    const secondary = await resolver.resolveForPullRequest("company-1", { owner: "acme", repo: "app", number: 8 });
    const primary = await resolver.resolveForPullRequest("company-1", { owner: "acme", repo: "app", number: 9 });

    expect(secondary).toMatchObject({ pullNumber: 8, headRef: "bot/pr-8", conclusion: "success" });
    expect(primary).toMatchObject({ pullNumber: 9, headRef: "bot/pr-9", conclusion: "success" });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("refreshes a completed run-context result to observe a newer rerun", async () => {
    const mockDb = { select: vi.fn() };
    let conclusion = "failure";
    const mockFetch = vi.fn(async (url: string) => {
      if (url.includes("/commits/context-head/check-runs")) {
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({ total_count: 1, check_runs: [{ id: conclusion === "failure" ? 1 : 2, name: "CI result", status: "completed", conclusion, html_url: "https://github.com/acme/app/runs/1", started_at: "2026-11-14T08:00:00Z", completed_at: conclusion === "failure" ? "2026-11-14T08:01:00Z" : "2026-11-14T08:45:00Z" }] }) };
      }
      return { ok: false, status: 404, headers: new Headers() };
    });
    const resolver = createPullRequestCiResolver(mockDb as never, {
      fetch: mockFetch as never,
      tokenProvider: async () => "token-123",
      prResolver: async () => ({ headSha: "context-head", headRef: "bot/OPE-13123" }),
    });
    const reference = { owner: "acme", repo: "app", number: 9 };
    expect((await resolver.resolveForPullRequest("company-1", reference)).conclusion).toBe("failure");
    conclusion = "success";
    expect((await resolver.resolveForPullRequest("company-1", reference)).conclusion).toBe("success");
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});

describe("summarizeHeadLaneEvidence (LANE-EVIDENCE-CANCELLED, OPE-13072)", () => {
  it("treats test lane as green when head has successful CI result and an older cancelled check", () => {
    const runs: PullRequestCiJob[] = [
      {
        id: 101,
        name: "test",
        status: "completed",
        conclusion: "cancelled",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/1/job/101",
        startedAt: "2026-11-14T01:00:00Z",
        completedAt: "2026-11-14T01:02:00Z",
      },
      {
        id: 102,
        name: "lint",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/1/job/102",
        startedAt: "2026-11-14T01:00:00Z",
        completedAt: "2026-11-14T01:03:00Z",
      },
      {
        id: 103,
        name: "CI result",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/1/job/103",
        startedAt: "2026-11-14T01:04:00Z",
        completedAt: "2026-11-14T01:05:00Z",
      },
    ];

    const lanes = summarizeHeadLaneEvidence(runs, { headSha: "sha-head-1" });
    const testLane = lanes.find((l) => l.lane === "test");
    const lintLane = lanes.find((l) => l.lane === "lint");

    expect(testLane).toBeDefined();
    expect(testLane?.state).toBe("success");
    expect(testLane?.status).toBe("completed");
    expect(testLane?.conclusion).toBe("success");
    expect(testLane?.headSha).toBe("sha-head-1");

    expect(lintLane).toBeDefined();
    expect(lintLane?.state).toBe("success");
    expect(lintLane?.status).toBe("completed");
    expect(lintLane?.conclusion).toBe("success");
  });

  it("does not change behavior for real failure even with successful CI result", () => {
    const runs: PullRequestCiJob[] = [
      {
        id: 201,
        name: "test",
        status: "completed",
        conclusion: "failure",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/2/job/201",
        startedAt: "2026-11-14T01:00:00Z",
        completedAt: "2026-11-14T01:02:00Z",
      },
      {
        id: 202,
        name: "CI result",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/2/job/202",
        startedAt: "2026-11-14T01:04:00Z",
        completedAt: "2026-11-14T01:05:00Z",
      },
    ];

    const lanes = summarizeHeadLaneEvidence(runs, { headSha: "sha-head-2" });
    const testLane = lanes.find((l) => l.lane === "test");

    expect(testLane).toBeDefined();
    expect(testLane?.state).toBe("failure");
    expect(testLane?.conclusion).toBe("failure");
  });

  it("does not change behavior for timed_out even with successful CI result", () => {
    const runs: PullRequestCiJob[] = [
      {
        id: 301,
        name: "test",
        status: "completed",
        conclusion: "timed_out",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/3/job/301",
        startedAt: "2026-11-14T01:00:00Z",
        completedAt: "2026-11-14T01:02:00Z",
      },
      {
        id: 302,
        name: "CI result",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/3/job/302",
        startedAt: "2026-11-14T01:04:00Z",
        completedAt: "2026-11-14T01:05:00Z",
      },
    ];

    const lanes = summarizeHeadLaneEvidence(runs, { headSha: "sha-head-3" });
    const testLane = lanes.find((l) => l.lane === "test");

    expect(testLane).toBeDefined();
    expect(testLane?.state).toBe("failure");
    expect(testLane?.conclusion).toBe("timed_out");
  });

  it("marks lane as failure if cancelled check is newer than successful CI result", () => {
    const runs: PullRequestCiJob[] = [
      {
        id: 401,
        name: "CI result",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/4/job/401",
        startedAt: "2026-11-14T01:04:00Z",
        completedAt: "2026-11-14T01:05:00Z",
      },
      {
        id: 402,
        name: "test",
        status: "completed",
        conclusion: "cancelled",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/4/job/402",
        startedAt: "2026-11-14T01:06:00Z",
        completedAt: "2026-11-14T01:07:00Z",
      },
    ];

    const lanes = summarizeHeadLaneEvidence(runs, { headSha: "sha-head-4" });
    const testLane = lanes.find((l) => l.lane === "test");

    expect(testLane).toBeDefined();
    expect(testLane?.state).toBe("failure");
    expect(testLane?.conclusion).toBe("cancelled");
  });

  it("marks lane as failure if cancelled check exists without successful CI result", () => {
    const runs: PullRequestCiJob[] = [
      {
        id: 501,
        name: "test",
        status: "completed",
        conclusion: "cancelled",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/5/job/501",
        startedAt: "2026-11-14T01:00:00Z",
        completedAt: "2026-11-14T01:02:00Z",
      },
    ];

    const lanes = summarizeHeadLaneEvidence(runs, { headSha: "sha-head-5" });
    const testLane = lanes.find((l) => l.lane === "test");

    expect(testLane).toBeDefined();
    expect(testLane?.state).toBe("failure");
    expect(testLane?.conclusion).toBe("cancelled");
  });

  it("treats test lane as green when check has newer success displacing earlier cancelled run even if CI result is unfinished (LANE-EVIDENCE-CANCELLED-2, OPE-13089)", () => {
    const runs: PullRequestCiJob[] = [
      {
        id: 601,
        name: "tests (server 1/6)",
        status: "completed",
        conclusion: "cancelled",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/1/job/601",
        startedAt: "2026-11-14T01:00:00Z",
        completedAt: "2026-11-14T01:02:00Z",
      },
      {
        id: 602,
        name: "tests (server 1/6)",
        status: "completed",
        conclusion: "success",
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/2/job/602",
        startedAt: "2026-11-14T01:05:00Z",
        completedAt: "2026-11-14T01:10:00Z",
      },
      {
        id: 603,
        name: "CI result",
        status: "in_progress",
        conclusion: null,
        url: "https://github.com/itkadr-git/myrmidon/actions/runs/2/job/603",
        startedAt: "2026-11-14T01:05:00Z",
        completedAt: null,
      },
    ];

    const lanes = summarizeHeadLaneEvidence(runs, { headSha: "sha-head-6" });
    const testLane = lanes.find((l) => l.lane === "test");

    expect(testLane).toBeDefined();
    expect(testLane?.state).toBe("success");
    expect(testLane?.conclusion).toBe("success");
  });
});


describe("resolveCiFailureTails (red CI log tails, OPE-13078)", () => {
  const esc = String.fromCharCode(27);
  const ghp = ["gh", "p_"].join("") + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  const gho = ["gh", "o_"].join("") + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  const sk = ["sk", "-"].join("") + "abcdefghijklmnopqrstuvwx0123456789";
  const authToken = "opaque-credential-1234567890";
  const urlPass = "hunter2pass";
  const akia = ["AK", "IA"].join("") + "ABCDEFGHIJKLMNOP";
  const awsSecret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";

  function makeJobs(n: number) {
    return Array.from({ length: n }, (_, i) => ({
      id: 1000 + i,
      name: `job-${i}`,
      conclusion: "failure",
      url: `https://github.com/o/r/actions/runs/777/job/${1000 + i}`,
      completedAt: "2026-11-14T02:00:00Z",
    })) as any;
  }

  function hostileLog(): string {
    const lines: string[] = [];
    for (let i = 0; i < 100; i++) lines.push(`${esc}[31mline ${i} some output${esc}[0m`);
    lines[90] = `token ${ghp} and ${gho}`;
    lines[91] = `key ${sk}`;
    lines[92] = `Authorization: token ${authToken}`;
    lines[93] = `clone https://user:${urlPass}@example.com/repo.git`;
    lines[94] = `id ${akia} aws_secret_access_key = ${awsSecret}`;
    lines[95] = "##[error]Process completed with exit code 1.";
    lines.push("Post job cleanup.");
    return lines.join("\n");
  }

  const secrets = [ghp, gho, sk, authToken, urlPass, akia, awsSecret];

  beforeEach(() => {
    clearCiCacheForTests();
  });

  it("masks secrets, strips ANSI, caps lines, jobs and total size", async () => {
    const fetchImpl = vi.fn(async () => new Response(hostileLog(), { status: 200 })) as any;
    const tails = await resolveCiFailureTails(makeJobs(5), { owner: "o", repo: "r", token: "t", fetchImpl });
    expect(tails).toHaveLength(3);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    let total = 0;
    for (const t of tails) {
      const text = t.logTail ?? "";
      total += text.length;
      for (const secret of secrets) expect(text).not.toContain(secret);
      expect(text).not.toContain(esc);
      expect(text.split("\n").length).toBeLessThanOrEqual(60);
      expect(text).toContain("<redacted_secret>");
      expect(text).toContain("##[error]Process completed");
      expect(text).not.toContain("Post job cleanup");
    }
    expect(total).toBeLessThanOrEqual(12000);
  });

  it("caps total characters across jobs", async () => {
    const big = Array.from({ length: 100 }, (_, i) => `line ${i} ${"x".repeat(300)}`).join("\n");
    const fetchImpl = vi.fn(async () => new Response(big, { status: 200 })) as any;
    const tails = await resolveCiFailureTails(makeJobs(3), { owner: "o", repo: "r", token: "t", fetchImpl });
    const total = tails.reduce((sum, t) => sum + (t.logTail?.length ?? 0), 0);
    expect(total).toBeLessThanOrEqual(12000);
  });

  it.each([403, 404, 429])("returns empty logTail without throwing on HTTP %i", async (status) => {
    clearCiCacheForTests();
    const fetchImpl = vi.fn(async () => new Response("nope", { status })) as any;
    const tails = await resolveCiFailureTails(makeJobs(1), { owner: "o", repo: "r", token: "t", fetchImpl });
    expect(tails).toHaveLength(1);
    expect(tails[0]!.logTail ?? null).toBeNull();
    expect(tails[0]!.unavailableReason).toBeTruthy();
  });

  it("windows the tail around the last ##[error] instead of the end of the log", () => {
    const lines = Array.from({ length: 200 }, (_, i) => `l${i}`);
    lines[120] = "##[error]boom";
    const tail = formatJobLogTail(lines.join("\n"));
    expect(tail).toContain("##[error]boom");
    expect(tail).not.toContain("l199");
    expect(tail.split("\n").length).toBeLessThanOrEqual(60);
    const plain = formatJobLogTail(Array.from({ length: 200 }, (_, i) => `l${i}`).join("\n"));
    expect(plain).toContain("l199");
  });

  it("aborts fetchJobLog when options.signal is triggered", async () => {
    const abortController = new AbortController();
    let capturedSignal: AbortSignal | undefined;
    const fetchImpl: FetchLike = async (_url, init) => {
      capturedSignal = init?.signal as AbortSignal | undefined;
      return new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(init.signal.reason);
          return;
        }
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    };

    const logPromise = fetchJobLog("owner", "repo", 9999, "ghp_tok", fetchImpl, {
      signal: abortController.signal,
    });

    abortController.abort(new Error("deadline reached"));
    const result = await logPromise;

    expect(result.ok).toBe(false);
    expect(result.unavailableReason).toContain("request aborted");
    expect(capturedSignal?.aborted).toBe(true);
  });

  it("respects timeoutMs in fetchJobLog when hanging", async () => {
    const fetchImpl: FetchLike = async (_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(init.signal.reason);
          return;
        }
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    };

    const result = await fetchJobLog("owner", "repo", 9999, "ghp_tok", fetchImpl, {
      timeoutMs: 25,
    });

    expect(result.ok).toBe(false);
    expect(result.unavailableReason).toContain("timed out after 25ms");
  });

  it("fetches multiple logs concurrently in resolveCiFailureTails", async () => {
    let activeRequests = 0;
    let maxConcurrent = 0;
    const fetchImpl: FetchLike = async () => {
      activeRequests++;
      if (activeRequests > maxConcurrent) {
        maxConcurrent = activeRequests;
      }
      await new Promise((r) => setTimeout(r, 20));
      activeRequests--;
      return new Response("line 1\nline 2", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      }) as unknown as Response;
    };

    const jobs = [
      { id: 101, name: "job-1", conclusion: "failure" as const, url: "https://github.com/o/r/actions/runs/1/job/101", completedAt: null },
      { id: 102, name: "job-2", conclusion: "failure" as const, url: "https://github.com/o/r/actions/runs/1/job/102", completedAt: null },
    ];

    const tails = await resolveCiFailureTails(jobs, {
      owner: "o",
      repo: "r",
      token: "tok",
      fetchImpl,
    });

    expect(tails).toHaveLength(2);
    expect(maxConcurrent).toBe(2);
  });
});
