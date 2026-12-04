import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "@myrmidon/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveGitHubOperationCredentials } from "../services/github-operation-credentials.js";
import { createScopedGitLauncher } from "../services/scoped-git-launcher.js";

vi.mock("../services/github-operation-credentials.js", () => ({
  resolveGitHubOperationCredentials: vi.fn(),
}));

const resolveCredentials = vi.mocked(resolveGitHubOperationCredentials);
const db = {} as Db;
const repository = "example-org/example-repo";
const scope = { companyId: "company", agentId: "agent", runId: "run", repository };
const identity = {
  GIT_AUTHOR_NAME: "Synthetic Author",
  GIT_AUTHOR_EMAIL: "author@example.invalid",
  GIT_COMMITTER_NAME: "Synthetic Committer",
  GIT_COMMITTER_EMAIL: "committer@example.invalid",
};

function credentials(source: "pat" | "app") {
  return {
    status: "available" as const, source, repository, identityContextId: null, revision: null,
    connectionId: null, grantId: null, authenticationMode: "managed",
    env: { GH_TOKEN: "synthetic-token", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "Ignored" },
  };
}

let root: string;
let cwd: string;
let tree: string;
let hookMarker: string;

function git(...args: string[]) {
  return execFileSync("/usr/bin/git", args, {
    cwd, encoding: "utf8", env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  }).trim();
}

beforeEach(() => {
  resolveCredentials.mockReset();
  root = mkdtempSync(join(tmpdir(), "myrmidon-scoped-git-"));
  cwd = join(root, "checkout");
  mkdirSync(cwd, { mode: 0o700 });
  git("init", "--quiet", "--template=", "--shared=0600");
  git("config", "remote.origin.url", "https://github.com/Example-Org/Example-Repo.git");
  git("config", "user.name", "Checkout Default");
  git("config", "user.email", "default@example.invalid");
  git("config", "commit.gpgsign", "true");
  // The protected operation must not invoke even an installed signing helper.
  const signer = join(root, "signer");
  hookMarker = join(root, "helper-ran");
  writeFileSync(signer, `#!/bin/sh\ntouch '${hookMarker}'\nexit 1\n`, { mode: 0o700 });
  git("config", "gpg.program", signer);
  git("config", "core.hooksPath", root);
  for (const hook of ["pre-commit", "commit-msg", "post-commit", "reference-transaction"]) {
    writeFileSync(join(root, hook), `#!/bin/sh\ntouch '${hookMarker}'\n`, { mode: 0o700 });
  }
  tree = git("write-tree");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function binding() {
  return { ...scope, checkout: "checkout" };
}

function request() {
  return { operation: "commit-tree", tree, message: "synthetic message" };
}

function attribution(commit: string) {
  return git("show", "-s", "--format=%an%n%ae%n%cn%n%ce", commit).split("\n");
}

describe("server-side scoped Git launcher", () => {
  it.each(["pat", "app"] as const)("keeps %s authorization separate and applies all four fields only to the commit", async (source) => {
    const issued = credentials(source);
    resolveCredentials.mockResolvedValue(issued);
    const resolveProfile = vi.fn(async () => identity);
    const launch = createScopedGitLauncher({ db, privateRoot: root, resolveProfile });
    const neighboringGit = () => Promise.resolve().then(() => ["GIT_AUTHOR_IDENT", "GIT_COMMITTER_IDENT"].map(
      (key) => git("var", key).replace(/ \d+ [+-]\d+$/, ""),
    ));
    const neighboringBefore = await neighboringGit();
    const [result, neighboringDuring] = await Promise.all([launch(binding(), request()), neighboringGit()]);

    expect(resolveCredentials).toHaveBeenCalledExactlyOnceWith(db, scope);
    expect(resolveProfile).toHaveBeenCalledExactlyOnceWith(scope, {
      status: "available", source, repository,
    });
    expect(result).toEqual({ commitSha: expect.stringMatching(/^[0-9a-f]{40,64}$/) });
    expect(attribution(result.commitSha)).toEqual(Object.values(identity));
    expect(neighboringDuring).toEqual(neighboringBefore);
    expect(await neighboringGit()).toEqual(neighboringBefore);
    const inherited = execFileSync(process.execPath, ["-e", `console.log(JSON.stringify(Object.fromEntries(
      Object.keys(process.env).filter((key) => /^GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL)$/.test(key))
        .map((key) => [key, process.env[key]]),
    )))`], { encoding: "utf8" });
    for (const value of Object.values(identity)) expect(inherited).not.toContain(value);
    expect(existsSync(hookMarker)).toBe(false);
    expect(issued).toEqual(credentials(source));
  });

  it("keeps default attribution when the resolver finds no match for the run scope", async () => {
    resolveCredentials.mockResolvedValue(credentials("app"));
    const resolveProfile = vi.fn(async (candidate: typeof scope) => candidate.agentId === "different-agent" ? identity : undefined);
    const launch = createScopedGitLauncher({ db, privateRoot: root, resolveProfile });
    const result = await launch(binding(), request());
    expect(resolveProfile).toHaveBeenCalledWith(scope, expect.objectContaining({ source: "app", repository }));
    expect(attribution(result.commitSha)).toEqual([
      "Checkout Default", "default@example.invalid", "Checkout Default", "default@example.invalid",
    ]);
  });

  it.each(["pat", "app"] as const)("does not resolve a profile or create a commit when %s ACL denies", async (source) => {
    const denied = { ...credentials(source), status: "unavailable" as const, env: {} };
    resolveCredentials.mockResolvedValue(denied);
    const resolveProfile = vi.fn(async () => identity);
    const launch = createScopedGitLauncher({ db, privateRoot: root, resolveProfile });
    const objectsBefore = git("count-objects", "-v");
    await expect(launch(binding(), request())).rejects.toThrow("Git repository access denied");
    expect(resolveProfile).not.toHaveBeenCalled();
    expect(git("count-objects", "-v")).toBe(objectsBefore);
    expect(denied).toEqual({ ...credentials(source), status: "unavailable", env: {} });
  });

  it("rejects scope overrides, other commands, and nonliteral object names", async () => {
    const launch = createScopedGitLauncher({ db, privateRoot: root });
    await expect(launch(binding(), { ...request(), repository: "other/repo" })).rejects.toThrow("Unsupported Git operation");
    await expect(launch(binding(), { ...request(), operation: "push" })).rejects.toThrow("Unsupported Git operation");
    await expect(launch(binding(), { ...request(), tree: "HEAD^{tree}" })).rejects.toThrow("Unsupported Git operation");
    expect(resolveCredentials).not.toHaveBeenCalled();
  });

  it("rejects mismatched origin and symlinked checkouts before credentials", async () => {
    const launch = createScopedGitLauncher({ db, privateRoot: root });
    await expect(launch({ ...binding(), repository: "other/repo" }, request())).rejects.toThrow("Invalid Git checkout binding");
    symlinkSync(cwd, join(root, "alias"), "dir");
    await expect(launch({ ...binding(), checkout: "alias" }, request())).rejects.toThrow("Invalid Git checkout binding");
    expect(resolveCredentials).not.toHaveBeenCalled();
  });

  it("rejects an authorization issued for another repository", async () => {
    resolveCredentials.mockResolvedValue({ ...credentials("app"), repository: "other/repo" });
    const resolveProfile = vi.fn(async () => identity);
    const launch = createScopedGitLauncher({ db, privateRoot: root, resolveProfile });
    await expect(launch(binding(), request())).rejects.toThrow("Git repository access denied");
    expect(resolveProfile).not.toHaveBeenCalled();
  });
});
