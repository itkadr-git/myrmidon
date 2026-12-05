import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { Db } from "@myrmidon/db";
import { forbidden, unprocessable } from "../errors.js";
import { resolveScopedGitCommitProfile } from "../myrmidon/github-shared-identity/broker.js";
import { normalizeGitHubRepository } from "../myrmidon/github-shared-identity/settings.js";
import { resolveGitHubOperationCredentials, type GitHubCredentialSummary } from "./github-operation-credentials.js";

const exec = promisify(execFile);
const identityKeys = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"] as const;
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const repositoryName = /^[a-z0-9-]+\/[a-z0-9_.-]+$/;
const originUrl = /^(?:https:\/\/(?:www\.)?github\.com\/|ssh:\/\/git@(?:www\.)?github\.com\/|git@(?:www\.)?github\.com:)[a-z0-9-]+\/[a-z0-9_.-]+\/?$/i;

type IdentityKey = (typeof identityKeys)[number];
type GitIdentity = Readonly<Record<IdentityKey, string>>;
type ProfileAuthorization = Readonly<Pick<GitHubCredentialSummary, "status" | "source" | "repository">>;
type Scope = Readonly<{ companyId: string; agentId: string; runId: string; repository: string }>;
type TrustedCheckoutBinding = Scope & Readonly<{ checkout: string }>;

type LauncherOptions = {
  db: Db;
  privateRoot: string;
  resolveProfile?: (scope: Scope, authorization: ProfileAuthorization) => Promise<GitIdentity | undefined>;
};

// Do not inherit the server or agent environment, even on the preflight call.
const cleanEnv = {
  PATH: "/dev/null",
  GIT_EXEC_PATH: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_ALLOW_PROTOCOL: "",
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
};

async function runGit(cwd: string, args: string[], identity?: Partial<GitIdentity>): Promise<string> {
  try {
    const { stdout } = await exec("/usr/bin/git", [
      "--git-dir=.git", "--work-tree=.", "--no-pager",
      "-c", "core.hooksPath=/dev/null", "-c", "credential.helper=", ...args,
    ], {
      cwd,
      env: { ...cleanEnv, ...identity },
      encoding: "utf8",
      maxBuffer: 16 * 1024,
      timeout: 15_000,
    });
    return stdout;
  } catch {
    // Child output and error objects can include identity and repository config.
    throw unprocessable("Scoped Git operation failed");
  }
}

function commitArgs(request: unknown): string[] {
  if (typeof request === "object" && request !== null) {
    const input = request as Record<string, unknown>;
    if (Object.keys(input).every((key) => key === "operation" || key === "tree" || key === "message" || key === "parent")
      && input.operation === "commit-tree"
      && typeof input.tree === "string" && objectId.test(input.tree)
      && typeof input.message === "string" && input.message.length > 0
      && Buffer.byteLength(input.message) <= 8192 && !input.message.includes("\0")
      && (input.parent === undefined || (typeof input.parent === "string" && objectId.test(input.parent)))) {
      return ["commit-tree", "--no-gpg-sign", input.tree, "-m", input.message,
        ...(typeof input.parent === "string" ? ["-p", input.parent] : [])];
    }
  }
  throw unprocessable("Unsupported Git operation");
}

async function boundCheckout(privateRoot: string, checkout: string, repository: string): Promise<string> {
  try {
    if (!path.isAbsolute(privateRoot) || !/^[a-zA-Z0-9_-]+$/.test(checkout)
      || !repositoryName.test(repository) || normalizeGitHubRepository(repository) !== repository) throw new Error();
    const root = path.resolve(privateRoot);
    const cwd = path.join(root, checkout);
    const gitDir = path.join(cwd, ".git");
    const [rootStat, worktreeStat, gitStat] = await Promise.all([lstat(root), lstat(cwd), lstat(gitDir)]);
    const uid = process.getuid?.();
    if (uid === undefined || (rootStat.mode & 0o077) !== 0 || await realpath(root) !== root
      || [rootStat, worktreeStat, gitStat].some((entry) => !entry.isDirectory() || entry.uid !== uid || (entry.mode & 0o022) !== 0)) {
      throw new Error();
    }
    const output = await runGit(cwd, ["config", "--local", "--no-includes", "--null", "--get-all", "remote.origin.url"]);
    const origins = output.split("\0");
    const origin = origins[0];
    if (origins.length !== 2 || !origin || !originUrl.test(origin)
      || normalizeGitHubRepository(origin)?.toLowerCase() !== repository) throw new Error();
    return cwd;
  } catch {
    throw forbidden("Invalid Git checkout binding");
  }
}

/**
 * Server-only entry point. The caller must take the binding from trusted checkout
 * provisioning, never from a runtime request. The private root and its parent
 * path must be outside agent mounts and writable only by trusted services.
 */
export function createScopedGitLauncher({
  db, privateRoot, resolveProfile = (scope, authorization) => resolveScopedGitCommitProfile(db, scope, authorization),
}: LauncherOptions) {
  return async (binding: TrustedCheckoutBinding, request: unknown): Promise<{ commitSha: string }> => {
    const args = commitArgs(request);
    const { checkout, companyId, agentId, runId, repository } = binding;
    const scope = { companyId, agentId, runId, repository };
    const cwd = await boundCheckout(privateRoot, checkout, scope.repository);
    const authorization = await resolveGitHubOperationCredentials(db, scope);
    if (authorization.status !== "available" || (authorization.source !== "pat" && authorization.source !== "app")
      || authorization.repository?.toLowerCase() !== scope.repository) {
      throw forbidden("Git repository access denied");
    }
    // Only the four identity keys can reach Git. Credentials and broker-provided
    // Git config (including helper commands) are not needed for this operation.
    const { status, source, repository: authorizedRepository, env } = authorization;
    let profile: GitIdentity | undefined;
    try {
      profile = await resolveProfile(scope, { status, source, repository: authorizedRepository });
    } catch {
      throw unprocessable("Scoped Git profile resolution failed");
    }
    const identity: Partial<Record<IdentityKey, string>> = {};
    for (const key of identityKeys) {
      const value = profile === undefined ? env[key] : profile[key];
      if (value !== undefined) identity[key] = value;
    }
    const commitSha = (await runGit(cwd, args, identity)).trim();
    if (!objectId.test(commitSha)) throw unprocessable("Scoped Git operation failed");
    return { commitSha };
  };
}
