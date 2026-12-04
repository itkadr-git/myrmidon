import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@myrmidon/db";
import { errorHandler } from "../middleware/error-handler.js";
import { scopedGitCommitRoutes } from "../routes/scoped-git-commits.js";
import { resolveGitHubOperationCredentials } from "../services/github-operation-credentials.js";
import { logActivity } from "../services/activity-log.js";

vi.mock("../services/github-operation-credentials.js", () => ({ resolveGitHubOperationCredentials: vi.fn() }));
vi.mock("../services/activity-log.js", () => ({ logActivity: vi.fn() }));

const broker = vi.mocked(resolveGitHubOperationCredentials);
const db = {} as Db;
const companyId = randomUUID();
const runId = randomUUID();
const agentId = randomUUID();
const repository = "example-org/server-copy";
const checkout = "private-checkout";
const binding = { companyId, runId, agentId, repository, checkout };
const url = `/api/companies/${companyId}/runs/${runId}/scoped-git-commits`;
const identity = { GIT_AUTHOR_NAME: "Synthetic Author", GIT_AUTHOR_EMAIL: "author@example.invalid" };
const authorization = {
  status: "available" as const, source: "pat" as const, repository, identityContextId: null,
  revision: null, connectionId: null, grantId: null, authenticationMode: "managed",
  env: { ...identity, GH_TOKEN: "synthetic-token" },
};

let root: string;
let cwd: string;
let tree: string;
let manifest: string;

function git(...args: string[]) {
  return execFileSync("/usr/bin/git", args, {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
}

function provision(record = binding) {
  writeFileSync(manifest, JSON.stringify(record), { mode: 0o600 });
}

function post(asAgent = false) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.assign(req, { actor: asAgent
      ? { type: "agent", source: "agent_jwt", companyId, runId, agentId }
      : { type: "board", source: "session", isInstanceAdmin: true, companyIds: [companyId], userId: "operator" } });
    next();
  });
  app.use("/api", scopedGitCommitRoutes(db, root));
  app.use(errorHandler);
  return request(app).post(url);
}

function operation() {
  return { operation: "commit-tree", tree, message: "synthetic operation" };
}

function objects() {
  return git("cat-file", "--batch-all-objects", "--batch-check=%(objecttype) %(objectname)");
}

beforeEach(() => {
  vi.resetAllMocks();
  broker.mockResolvedValue(authorization);
  root = mkdtempSync(join(realpathSync(tmpdir()), "scoped-git-commits-"));
  cwd = join(root, runId, checkout);
  manifest = join(root, runId, "binding.json");
  mkdirSync(join(root, runId), { mode: 0o700 });
  mkdirSync(cwd, { mode: 0o700 });
  git("init", "--quiet", "--template=", "--shared=0600");
  git("config", "remote.origin.url", `https://github.com/${repository}.git`);
  git("config", "user.name", "Checkout Default");
  git("config", "user.email", "default@example.invalid");
  tree = git("write-tree");
});

afterEach(() => rmSync(root, { force: true, recursive: true }));

describe("operator scoped Git commit with a provisioned server checkout", () => {
  it("creates only a commit object with the authorized identity and returns only its SHA", async () => {
    provision();
    const response = await post().send(operation());
    expect(response.status, response.text).toBe(201);
    expect(response.body).toEqual({ commitSha: expect.stringMatching(/^[0-9a-f]{40,64}$/) });
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(git("cat-file", "-t", response.body.commitSha)).toBe("commit");
    expect(git("show", "-s", "--format=%an <%ae>", response.body.commitSha)).toBe("Synthetic Author <author@example.invalid>");
    expect(git("for-each-ref")).toBe("");
    expect(broker).toHaveBeenCalledExactlyOnceWith(db, { companyId, runId, agentId, repository });
    expect(logActivity).toHaveBeenCalledWith(db, expect.objectContaining({ details: response.body }));
  });

  it.each(["missing manifest", "wrong run", "wrong company", "wrong repository", "writable manifest", "request binding", "agent run token"])(
    "rejects %s without asking the broker or writing an object", async (kind) => {
      if (kind !== "missing manifest") provision({
        ...binding,
        runId: kind === "wrong run" ? randomUUID() : runId,
        companyId: kind === "wrong company" ? randomUUID() : companyId,
        repository: kind === "wrong repository" ? "example-org/other-copy" : repository,
      });
      if (kind === "writable manifest") chmodSync(manifest, 0o622);
      const before = objects();
      const body = kind === "request binding" ? { ...operation(), checkout } : operation();
      expect((await post(kind === "agent run token").send(body)).status).toBe(kind === "request binding" ? 422 : 403);
      expect(broker).not.toHaveBeenCalled();
      expect(logActivity).not.toHaveBeenCalled();
      expect(objects()).toBe(before);
    },
  );

  it("does not write an object when the broker denies the bound scope", async () => {
    provision();
    broker.mockResolvedValue({ ...authorization, status: "unavailable", env: {} });
    const before = objects();
    expect((await post().send(operation())).status).toBe(403);
    expect(broker).toHaveBeenCalledExactlyOnceWith(db, { companyId, runId, agentId, repository });
    expect(logActivity).not.toHaveBeenCalled();
    expect(objects()).toBe(before);
  });
});