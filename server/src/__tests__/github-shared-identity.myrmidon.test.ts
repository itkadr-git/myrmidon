// myrmidon(GITHUB-SHARED-IDENTITY): "authorize once for the whole server"
// through self-hosted GitHub Apps, end to end over embedded postgres: access
// rules, server-side installation tokens, per-repository identities,
// precedence, attribution, audit and the vendor cloud connector switch.
//
// Pins:
//   - an agent allowed by an App entry gets an installation token minted on
//     the board (JWT signed with the App key, verified here) for the ONE
//     target repository with exactly the permissions stored on the entry
//     (default: contents/pull_requests write, metadata read); the commit
//     identity is the agent's;
//   - the permission list is per entry: widened (e.g. Workflows write) the
//     broker requests exactly that; changing it re-mints (cache keyed by it);
//   - identities are chosen per target repository: product A → App A,
//     product B → App B, matched by neither → absent, matched by both →
//     error (no key read, no token);
//   - a dedicated per-agent grant wins over an App; an agent outside the
//     rules and a request without a repository stay absent;
//   - the token never lands in run_identity_contexts, the activity log, the
//     stored rules or the settings API; each issuance is audited;
//   - the vendor cloud GitHub connector is off by default: its connections
//     are ignored by the resolver;
//   - the rules round-trip through GET/PUT and apply without a restart.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { githubBrokerEnvironment, githubLauncherProgramFiles } from "@myrmidon/adapter-utils/github-launcher";
import express from "express";
import request from "supertest";
import { createPublicKey, createVerify, generateKeyPairSync, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  companies,
  companyMemberships,
  companySecrets,
  connectionGrants,
  createDb,
  heartbeatRuns,
  instanceSettings,
  issues,
  projectWorkspaces,
  projects,
  runIdentityContexts,
  toolApplications,
  toolConnectionInstalls,
  toolConnections,
} from "@myrmidon/db";
import { errorHandler } from "../middleware/index.js";
import { runtimeConnectionIntentRoutes } from "../routes/connection-intents.js";
import { scopedGitCommitRoutes } from "../routes/scoped-git-commits.js";
import { createRuntimeToolsToken } from "../runtime-tools-token.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { initializeRunIdentity } from "../services/run-identity.js";
import { resolveGitHubOperationCredentials } from "../services/github-operation-credentials.js";
import { resolveManagedGitHubIdentitySelection } from "../services/git-credentials.js";
import { myrmidonGitHubSharedIdentityRoutes } from "../myrmidon/github-shared-identity/index.js";
import { writeGitHubSharedIdentitySettings } from "../myrmidon/github-shared-identity/store.js";
import { resetGitHubAppTokenCacheForTests } from "../myrmidon/github-shared-identity/app-token.js";
import {
  assertVendorGitHubConnectorAllowed,
  vendorGitHubConnectorEnabled,
} from "../myrmidon/github-shared-identity/vendor-connector.js";
import {
  agentCommitIdentity,
  defaultGitHubSharedIdentitySettings,
  githubAppsFor,
  githubPatsFor,
  isRepositoryAllowed,
  normalizeGitHubAppPermissions,
  normalizeGitHubRepository,
  type GitHubAppEntry,
  type GitHubSharedIdentitySettings,
} from "../myrmidon/github-shared-identity/settings.js";
import { DEFAULT_GITHUB_APP_PERMISSIONS, githubAppTokenPermissionsFor, mintGitHubAppInstallationToken } from "../myrmidon/github-shared-identity/app-token.js";

const DEDICATED_TOKEN = "test-dedicated-token-not-a-secret";

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    privatePem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}
const KEY_A = keyPair();
const KEY_B = keyPair();

const vaultState = vi.hoisted(() => ({ values: new Map<string, string>() }));
const vault = vi.hoisted(() => ({
  resolveSecretValue: vi.fn(async (_companyId: string, secretId: string) => vaultState.values.get(secretId) ?? "unknown-secret"),
  resolveUserSecretValue: vi.fn(async () => ({ value: "test-user-token" })),
}));
vi.mock("../services/secrets.js", () => ({ secretService: () => vault }));

/** A fake GitHub API: verifies the App JWT, records requests, mints tokens per App. */
type GitHubCall = { method: string; url: string; body: Record<string, unknown> | null; appId: string | null };
const github = {
  calls: [] as GitHubCall[],
  apps: new Map<string, { publicPem: string; installationId: string; tokenPrefix: string; repos: string[] }>(),
};
function verifyJwt(jwt: string): string | null {
  const [header, payload, signature] = jwt.split(".");
  if (!header || !payload || !signature) return null;
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as { iss: string };
  const app = github.apps.get(claims.iss);
  if (!app) return null;
  const verifier = createVerify("RSA-SHA256");
  verifier.update(`${header}.${payload}`);
  verifier.end();
  return verifier.verify(createPublicKey(app.publicPem), Buffer.from(signature, "base64url")) ? claims.iss : null;
}
const fakeFetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
  const href = String(url);
  const auth = String((init?.headers as Record<string, string>)?.authorization ?? "");
  const appId = verifyJwt(auth.replace(/^Bearer /, ""));
  const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
  github.calls.push({ method: init?.method ?? "GET", url: href, body, appId });
  if (!appId) return new Response("{}", { status: 401 });
  const app = github.apps.get(appId)!;
  const installation = /\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(href);
  if (installation) {
    const full = `${installation[1]}/${installation[2]}`;
    return app.repos.includes(full)
      ? Response.json({ id: Number(app.installationId) })
      : new Response("{}", { status: 404 });
  }
  if (/\/app\/installations\/\d+\/access_tokens$/.test(href)) {
    return Response.json(
      { token: `${app.tokenPrefix}-${(body?.repositories as string[])[0]}`, expires_at: new Date(Date.now() + 3600_000).toISOString() },
      { status: 201 },
    );
  }
  return new Response("{}", { status: 404 });
});

describe("GitHub App identity: pure policy", () => {
  it("normalizes repository references and refuses other hosts", () => {
    expect(normalizeGitHubRepository("owner-a/repo-a.git")).toBe("owner-a/repo-a");
    expect(normalizeGitHubRepository("https://github.com/owner-a/repo-a.git")).toBe("owner-a/repo-a");
    expect(normalizeGitHubRepository("git@github.com:owner-a/repo-a.git")).toBe("owner-a/repo-a");
    expect(normalizeGitHubRepository("owner-a/repo-a.git/info/refs")).toBe("owner-a/repo-a");
    expect(normalizeGitHubRepository("https://example.com/owner-a/repo-a")).toBeNull();
    expect(normalizeGitHubRepository("../../etc/passwd")).toBeNull();
    expect(normalizeGitHubRepository(42)).toBeNull();
  });

  it("selects PAT identities only for explicit agents and repositories", () => {
    const agentId = "11111111-1111-4111-8111-111111111111";
    const settings = { ...defaultGitHubSharedIdentitySettings(), enabled: true, pats: [
      { id: randomUUID(), name: "Well", tokenSecretId: randomUUID(), agentIds: [agentId], allowedRepos: ["BastionPrime/well*"] },
    ] };
    expect(githubPatsFor(settings, agentId, "bastionprime/wellboard")).toHaveLength(1);
    expect(githubPatsFor(settings, agentId, "itkadr-git/myrmidon")).toHaveLength(0);
    expect(githubPatsFor(settings, randomUUID(), "BastionPrime/wellboard")).toHaveLength(0);
  });

  it("matches owner/repo patterns with a literal owner", () => {
    expect(isRepositoryAllowed(["owner-a/repo-a"], "owner-a/repo-a")).toBe(true);
    expect(isRepositoryAllowed(["Owner-A/Repo-A"], "owner-a/repo-a")).toBe(true);
    expect(isRepositoryAllowed(["owner-a/*"], "owner-a/anything")).toBe(true);
    expect(isRepositoryAllowed(["owner-a/service-*"], "owner-a/other")).toBe(false);
    expect(isRepositoryAllowed(["owner-a/*"], "owner-b/repo-a")).toBe(false);
    expect(isRepositoryAllowed(["*/repo-a"], "owner-a/repo-a")).toBe(false);
  });

  it("picks App entries by the agent and the target repository", () => {
    const agent = { id: "11111111-1111-4111-8111-111111111111", role: "engineer" };
    const entry = (id: string, patch: Partial<GitHubAppEntry>): GitHubAppEntry => ({
      id, name: id, appId: "1", privateKeySecretId: id, installationId: null, slug: null, roles: [], agentIds: [], allowedRepos: [], permissions: { ...DEFAULT_GITHUB_APP_PERMISSIONS }, ...patch,
    });
    const settings: GitHubSharedIdentitySettings = {
      ...defaultGitHubSharedIdentitySettings(),
      enabled: true,
      apps: [
        entry("a", { roles: ["engineer"], allowedRepos: ["owner-a/*"] }),
        entry("b", { agentIds: [agent.id], allowedRepos: ["owner-b/*", "owner-a/overlap"] }),
      ],
    };
    const ids = (repository: string | null, who = agent) => githubAppsFor(settings, who, repository).map((app) => app.id);
    expect(ids("owner-a/repo-a")).toEqual(["a"]);
    expect(ids("owner-b/app-b")).toEqual(["b"]);
    expect(ids("owner-c/repo-c")).toEqual([]);
    expect(ids("owner-a/overlap")).toEqual(["a", "b"]);
    expect(ids("owner-a/repo-a", { id: "22222222-2222-4222-8222-222222222222", role: "designer" })).toEqual([]);
    expect(ids(null)).toEqual([]);
  });

  it("normalizes the permission list and maps it to the token request", () => {
    // Absent keys fall back to the historical fixed set.
    expect(normalizeGitHubAppPermissions(undefined)).toEqual({
      actions: "none", checks: "none", contents: "write", deployments: "none",
      environments: "none", issues: "none", pull_requests: "write", workflows: "none",
    });
    expect(normalizeGitHubAppPermissions({ workflows: "write", issues: "read" })).toEqual({
      actions: "none", checks: "none", contents: "write", deployments: "none",
      environments: "none", issues: "read", pull_requests: "write", workflows: "write",
    });
    // The token request carries exactly the non-none keys plus metadata read.
    expect(githubAppTokenPermissionsFor()).toEqual({ metadata: "read", contents: "write", pull_requests: "write" });
    expect(githubAppTokenPermissionsFor({ contents: "read", workflows: "write" })).toEqual({
      metadata: "read", contents: "read", pull_requests: "write", workflows: "write",
    });
    // A stored level outside the allow-list (tampered document) is dropped, never requested.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(githubAppTokenPermissionsFor({ contents: "admin" as any, workflows: "read" as any }))
      .toEqual({ metadata: "read", pull_requests: "write" });
    // Pull-only entry: no contents at all beyond metadata.
    expect(githubAppTokenPermissionsFor({ contents: "none", pull_requests: "none" })).toEqual({ metadata: "read" });
  });

  it("derives the agent's commit identity", () => {
    expect(agentCommitIdentity({ id: "11111111-1111-4111-8111-111111111111", name: "Agent A" }, { commitEmailDomain: null }))
      .toEqual({ name: "Agent A", email: "agent-a@agents.myrmidon.invalid" });
    expect(agentCommitIdentity({ id: "11111111-1111-4111-8111-111111111111", name: "Агент" }, { commitEmailDomain: "example.com" }))
      .toEqual({ name: "Агент", email: "agent-11111111@example.com" });
  });

  it("keeps the vendor cloud GitHub connector off unless enabled", () => {
    expect(vendorGitHubConnectorEnabled({})).toBe(false);
    expect(vendorGitHubConnectorEnabled({ MYRMIDON_GITHUB_VENDOR_CONNECTOR: "0" })).toBe(false);
    expect(vendorGitHubConnectorEnabled({ MYRMIDON_GITHUB_VENDOR_CONNECTOR: "1" })).toBe(true);
    expect(() => assertVendorGitHubConnectorAllowed("github.code", {})).toThrow(/vendor cloud GitHub connector is disabled/);
    expect(() => assertVendorGitHubConnectorAllowed("github.code", { MYRMIDON_GITHUB_VENDOR_CONNECTOR: "1" })).not.toThrow();
    expect(() => assertVendorGitHubConnectorAllowed("gmail.draft", {})).not.toThrow();
  });
});

const support = await getEmbeddedPostgresTestSupport();
(support.supported ? describe : describe.skip)("GitHub App identity: broker and settings", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "test-github-app-signing-secret");
    database = await startEmbeddedPostgresTestDatabase("paperclip-github-app-");
    db = createDb(database.connectionString);
  }, 60_000);

  afterAll(async () => {
    await database?.cleanup();
    vi.unstubAllEnvs();
  }, 60_000);

  beforeEach(() => {
    vi.stubGlobal("fetch", fakeFetch);
    vault.resolveSecretValue.mockClear();
    fakeFetch.mockClear();
    github.calls = [];
    github.apps.clear();
    resetGitHubAppTokenCacheForTests();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  type Seeded = Awaited<ReturnType<typeof seed>>;

  async function seed(role = "engineer") {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: companyId, issuePrefix: companyId.slice(0, 8) });
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent A", role, adapterType: "codex_local" });
    await db.insert(issues).values({ id: issueId, companyId, title: "GitHub App identity test" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running", contextSnapshot: { issueId } });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: "user-a",
      status: "active",
      membershipRole: "member",
    });
    await initializeRunIdentity(db, { companyId, runId, responsibleUserId: "user-a", cause: "instruction" });
    return { companyId, agentId, runId, issueId };
  }

  /** Registers a fake GitHub App and stores its private key as a company secret. */
  async function registerApp(
    input: Seeded,
    options: { appId: string; key: { privatePem: string; publicPem: string }; installationId: string; tokenPrefix: string; repos: string[] },
  ) {
    const secretId = randomUUID();
    await db.insert(companySecrets).values({ id: secretId, companyId: input.companyId, key: secretId, name: `App key ${secretId}`, scope: "company" });
    vaultState.values.set(secretId, options.key.privatePem);
    github.apps.set(options.appId, {
      publicPem: options.key.publicPem,
      installationId: options.installationId,
      tokenPrefix: options.tokenPrefix,
      repos: options.repos,
    });
    return secretId;
  }

  function entry(secretId: string, patch: Partial<GitHubAppEntry> = {}): GitHubAppEntry {
    return {
      id: randomUUID(),
      name: "App A",
      appId: "101",
      privateKeySecretId: secretId,
      installationId: null,
      slug: null,
      roles: ["engineer"],
      agentIds: [],
      allowedRepos: ["owner-a/*"],
      permissions: { ...DEFAULT_GITHUB_APP_PERMISSIONS },
      ...patch,
    };
  }

  function rules(apps: GitHubAppEntry[], patch: Partial<GitHubSharedIdentitySettings> = {}): GitHubSharedIdentitySettings {
    return { ...defaultGitHubSharedIdentitySettings(), enabled: true, apps, ...patch };
  }

  async function installDedicated(input: Seeded) {
    const applicationId = randomUUID();
    const connectionId = randomUUID();
    const secretId = randomUUID();
    vaultState.values.set(secretId, DEDICATED_TOKEN);
    await db.insert(toolApplications).values({ id: applicationId, companyId: input.companyId, name: applicationId, type: "mcp_http" });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId: input.companyId,
      applicationId,
      name: connectionId,
      uid: connectionId,
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      credentialPolicy: "per_agent",
      config: { sourceTemplateKey: "github" },
    });
    await db.insert(toolConnectionInstalls).values({
      companyId: input.companyId,
      connectionId,
      targetType: "agent",
      targetId: input.agentId,
    });
    await db.insert(companySecrets).values({ id: secretId, companyId: input.companyId, key: secretId, name: `Dedicated ${secretId}`, scope: "company" });
    await db.insert(connectionGrants).values({
      companyId: input.companyId,
      connectionId,
      kind: "agent",
      subjectAgentId: input.agentId,
      status: "active",
      credentialSecretRefs: [{ secretId, configPath: "oauth.access_token", versionSelector: "latest" }],
      providerTenant: {
        github: {
          userId: "1001",
          login: "dedicated-a",
          installationCount: 1,
          repositoryCount: 1,
          repositorySelection: "selected",
          installationIds: ["1"],
          installationOwnerLogins: ["owner-a"],
        },
      },
    });
    return connectionId;
  }

  it("reuses installation tokens until five minutes before expiry", async () => {
    resetGitHubAppTokenCacheForTests();
    const start = Date.now();
    let issueCount = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const href = String(input);
      if (href.endsWith("/installation")) return new Response(JSON.stringify({ id: 5001 }), { status: 200 });
      if (href.endsWith("/access_tokens")) {
        issueCount += 1;
        return new Response(JSON.stringify({ token: `cache-token-${issueCount}`, expires_at: new Date(start + 60 * 60_000).toISOString() }), { status: 200 });
      }
      throw new Error(`unexpected GitHub request: ${href}`);
    });
    const input = { appId: "101", privateKeyPem: KEY_A.privatePem, installationId: null, repository: "owner-a/repo-a", fetchImpl, now: () => start };

    const issued = await mintGitHubAppInstallationToken(input);
    const reused = await mintGitHubAppInstallationToken(input);
    expect(issued.reused).toBe(false);
    expect(reused).toMatchObject({ token: issued.token, reused: true });
    expect(issueCount).toBe(1);

    const refreshed = await mintGitHubAppInstallationToken({ ...input, now: () => start + 56 * 60_000 });
    expect(refreshed.reused).toBe(false);
    expect(issueCount).toBe(2);
  });

  it("records the requested repository when an operation targets a different repository", async () => {
    const input = await seed();
    const secretId = await registerApp(input, { appId: "101", key: KEY_A, installationId: "5001", tokenPrefix: "tok-a", repos: ["owner-a/origin", "owner-a/target"] });
    await writeGitHubSharedIdentitySettings(db, input.companyId, rules([entry(secretId, { allowedRepos: ["owner-a/*"] })]));
    await resolveGitHubOperationCredentials(db, { ...input, repository: "owner-a/origin" });
    const result = await resolveGitHubOperationCredentials(db, { ...input, repository: "owner-a/target" });
    expect(result).toMatchObject({ status: "available", source: "app", repository: "owner-a/target" });
    const contexts = await db.select().from(runIdentityContexts).where(eq(runIdentityContexts.runId, input.runId));
    expect(contexts.some((row) => row.github?.source === "app" && row.github.repository === "owner-a/target")).toBe(true);
  });

  it("mints a single-repository installation token on the board, with the agent as author, audited without the token", async () => {
    const input = await seed();
    const secretId = await registerApp(input, { appId: "101", key: KEY_A, installationId: "5001", tokenPrefix: "tok-a", repos: ["owner-a/repo-a"] });
    const app = entry(secretId);
    await writeGitHubSharedIdentitySettings(db, input.companyId, rules([app]));
    const result = await resolveGitHubOperationCredentials(db, { ...input, repository: "owner-a/repo-a" });
    const token = "tok-a-repo-a";
    expect(result).toMatchObject({
      status: "available",
      source: "app",
      login: "App A",
      repository: "owner-a/repo-a",
      authenticationMode: "managed",
    });
    expect(result.env.GH_TOKEN).toBe(token);
    expect(result.env.GIT_AUTHOR_NAME).toBe("Agent A");
    expect(result.env.GIT_AUTHOR_EMAIL).toBe("agent-a@agents.myrmidon.invalid");
    expect(result.env.GIT_COMMITTER_EMAIL).toBe("agent-a@agents.myrmidon.invalid");

    // Discovered the installation, then asked for one repository and the minimal permissions, signed by App A.
    expect(github.calls.map((call) => [call.method, new URL(call.url).pathname, call.appId])).toEqual([
      ["GET", "/repos/owner-a/repo-a/installation", "101"],
      ["POST", "/app/installations/5001/access_tokens", "101"],
    ]);
    expect(github.calls[1]!.body).toEqual({
      repositories: ["repo-a"],
      permissions: { contents: "write", pull_requests: "write", metadata: "read" },
    });

    expect(vault.resolveSecretValue).toHaveBeenCalledWith(input.companyId, secretId, "latest", {
      accessContext: expect.objectContaining({
        consumerId: "workspace-git-credential",
        configPath: "github_app:owner-a/repo-a",
        actorId: input.agentId,
        heartbeatRunId: input.runId,
        issueId: input.issueId,
      }),
    });
    const activity = await db.select().from(activityLog).where(eq(activityLog.companyId, input.companyId));
    const issued = activity.filter((row) => row.action === "myrmidon.github_app.issued");
    expect(issued).toHaveLength(1);
    expect(issued[0]).toMatchObject({ agentId: input.agentId, runId: input.runId, entityType: "github_app_identity" });
    expect(issued[0]!.details).toMatchObject({ repository: "owner-a/repo-a", entryId: app.id, appId: "101", installationId: "5001" });

    const contexts = await db.select().from(runIdentityContexts).where(eq(runIdentityContexts.runId, input.runId));
    expect(contexts.some((row) => row.github?.source === "app" && row.github.repository === "owner-a/repo-a")).toBe(true);
    for (const stored of [contexts, activity, await db.select().from(instanceSettings)]) {
      const text = JSON.stringify(stored);
      expect(text).not.toContain(token);
      expect(text).not.toContain("PRIVATE KEY");
    }

    // A second operation reuses the cached token without another GitHub call
    // or a duplicate issuance activity row.
    github.calls = [];
    vault.resolveSecretValue.mockClear();
    expect((await resolveGitHubOperationCredentials(db, { ...input, repository: "owner-a/repo-a" })).env.GH_TOKEN).toBe(token);
    expect(github.calls).toEqual([]);
    expect(vault.resolveSecretValue).not.toHaveBeenCalled();
    const repeatedActivity = await db.select().from(activityLog).where(eq(activityLog.companyId, input.companyId));
    expect(repeatedActivity.filter((row) => row.action === "myrmidon.github_app.issued")).toHaveLength(1);

    // OPE-12537: 100 git operations in a run reuse the cached token, yielding <= 1 total secret read.
    // The per-run credentials fuse (OPE-12446) counts every broker request before the cache
    // short-circuit, so the 100-request probe raises the fuse limit — exactly as the fuse
    // tests themselves do — and asserts the secret store, not the fuse, here.
    vi.stubEnv("MYRMIDON_GITHUB_CREDENTIALS_FUSE_PER_MINUTE", "1000");
    try {
      vault.resolveSecretValue.mockClear();
      for (let i = 0; i < 100; i++) {
        await resolveGitHubOperationCredentials(db, { ...input, repository: "owner-a/repo-a" });
      }
      expect(vault.resolveSecretValue).not.toHaveBeenCalled();
    } finally {
      // Empty value → the fuse falls back to its default limit for the remaining tests.
      vi.stubEnv("MYRMIDON_GITHUB_CREDENTIALS_FUSE_PER_MINUTE", "");
    }
  });

  it("separates products: product A under App A, product B under App B, neither absent, both an error", async () => {
    const input = await seed();
    const keyA = await registerApp(input, { appId: "101", key: KEY_A, installationId: "5001", tokenPrefix: "tok-a", repos: ["owner-a/repo-a", "owner-a/overlap"] });
    const keyB = await registerApp(input, { appId: "202", key: KEY_B, installationId: "6002", tokenPrefix: "tok-b", repos: ["owner-b/app-b", "owner-a/overlap"] });
    await writeGitHubSharedIdentitySettings(
      db,
      input.companyId,
      rules([
        entry(keyA, { name: "App A", appId: "101", installationId: "5001", allowedRepos: ["owner-a/*"] }),
        entry(keyB, { name: "App B", appId: "202", installationId: "6002", allowedRepos: ["owner-b/*", "owner-a/overlap"] }),
      ]),
    );

    const a = await resolveGitHubOperationCredentials(db, { ...input, repository: "owner-a/repo-a" });
    expect(a).toMatchObject({ status: "available", source: "app", login: "App A" });
    expect(a.env.GH_TOKEN).toBe("tok-a-repo-a");

    const b = await resolveGitHubOperationCredentials(db, { ...input, repository: "owner-b/app-b" });
    expect(b).toMatchObject({ status: "available", source: "app", login: "App B" });
    expect(b.env.GH_TOKEN).toBe("tok-b-app-b");
    expect(github.calls.filter((call) => call.method === "POST").map((call) => [new URL(call.url).pathname, call.appId])).toEqual([
      ["/app/installations/5001/access_tokens", "101"],
      ["/app/installations/6002/access_tokens", "202"],
    ]);

    const neither = await resolveGitHubOperationCredentials(db, { ...input, repository: "owner-c/repo-c" });
    expect(neither).toMatchObject({ status: "absent", env: {} });

    vault.resolveSecretValue.mockClear();
    github.calls = [];
    const both = await resolveGitHubOperationCredentials(db, { ...input, repository: "owner-a/overlap" });
    expect(both).toMatchObject({ status: "unavailable", source: "app", env: {} });
    expect(both.reason).toMatch(/More than one GitHub App identity matches repository owner-a\/overlap/);
    expect(vault.resolveSecretValue).not.toHaveBeenCalled();
    expect(github.calls).toEqual([]);
  });

  it("routes Well repositories to an explicitly scoped PAT while Myrmidon remains on the App", async () => {
    const input = await seed();
    const appSecret = await registerApp(input, { appId: "101", key: KEY_A, installationId: "5001", tokenPrefix: "tok-app", repos: ["itkadr-git/myrmidon"] });
    const patSecret = randomUUID();
    const patToken = "test-well-pat-token";
    await db.insert(companySecrets).values({ id: patSecret, companyId: input.companyId, key: patSecret, name: "Well PAT", scope: "company" });
    vaultState.values.set(patSecret, patToken);
    const app = entry(appSecret, { allowedRepos: ["itkadr-git/myrmidon"] });
    const pat = { id: randomUUID(), name: "Well", tokenSecretId: patSecret, agentIds: [input.agentId], allowedRepos: ["BastionPrime/well*"] };
    await writeGitHubSharedIdentitySettings(db, input.companyId, rules([app], { pats: [pat] }));

    const well = await resolveGitHubOperationCredentials(db, { ...input, repository: "BastionPrime/wellboard" });
    expect(well).toMatchObject({ status: "available", source: "pat", login: "Well", env: { GH_TOKEN: patToken } });
    expect(github.calls).toEqual([]);
    const myrmidon = await resolveGitHubOperationCredentials(db, { ...input, repository: "itkadr-git/myrmidon" });
    expect(myrmidon).toMatchObject({ status: "available", source: "app" });
    expect(myrmidon.env.GH_TOKEN).toBe("tok-app-myrmidon");
    const stranger = await resolveGitHubOperationCredentials(db, { ...input, repository: "other-owner/private" });
    expect(stranger).toMatchObject({ status: "absent", env: {} });
    expect(vault.resolveSecretValue).toHaveBeenCalledTimes(2);
    expect(vault.resolveSecretValue.mock.calls.map(([ , id]) => id)).toContain(patSecret);
    expect(JSON.stringify(await db.select().from(runIdentityContexts).where(eq(runIdentityContexts.runId, input.runId)))).not.toContain(patToken);
  });

  it.each(["pat", "app"] as const)("applies scoped attribution through the operator route with %s authorization", async (source) => {
    const input = await seed();
    const repository = "owner-a/repo-a";
    const otherRepository = "owner-a/repo-b";
    const otherAgentId = randomUUID();
    const otherRunId = randomUUID();
    await db.insert(agents).values({ id: otherAgentId, companyId: input.companyId, name: "Agent B", role: "engineer", adapterType: "codex_local" });
    await db.insert(heartbeatRuns).values({ id: otherRunId, companyId: input.companyId, agentId: otherAgentId,
      status: "running", contextSnapshot: { issueId: input.issueId } });
    await initializeRunIdentity(db, { companyId: input.companyId, runId: otherRunId, responsibleUserId: "user-a", cause: "instruction" });
    const secretId = await registerApp(input, { appId: "101", key: KEY_A, installationId: "5001", tokenPrefix: "tok-a", repos: [repository, otherRepository] });
    const { companyId, agentId } = input;
    const profile = { companyId, agentId, repository, name: "Synthetic Committer", email: "commit@example.invalid" };
    const app = source === "app" ? [entry(secretId)] : [];
    if (source === "pat") vaultState.values.set(secretId, "synthetic-pat");
    const pat = { id: randomUUID(), name: "Scoped PAT", tokenSecretId: secretId, agentIds: [agentId, otherAgentId], allowedRepos: [repository, otherRepository] };
    await writeGitHubSharedIdentitySettings(db, companyId, rules(app, { pats: source === "pat" ? [pat] : [] }));

    const query = { ...input, repository };
    const root = await mkdtemp(join(await realpath(tmpdir()), "myrmidon-profile-"));
    const runRoot = join(root, input.runId);
    const route = express();
    route.use(express.json());
    route.use((req, _res, next) => {
      req.actor = { type: "board", source: "session", isInstanceAdmin: true,
        companyIds: [companyId], userId: "synthetic-operator" };
      next();
    });
    route.use("/api", scopedGitCommitRoutes(db, root));
    route.use(errorHandler);
    const exec = promisify(execFile);
    const defaultAttribution = ["Agent A", "agent-a@agents.myrmidon.invalid", "Agent A", "agent-a@agents.myrmidon.invalid"];
    const otherAttribution = ["Agent B", "agent-b@agents.myrmidon.invalid", "Agent B", "agent-b@agents.myrmidon.invalid"];
    async function checkout(name: string, repo: string, runId = input.runId, boundAgent = agentId) {
      const directory = join(root, runId);
      const cwd = join(directory, name);
      await mkdir(cwd, { mode: 0o700 });
      const git = async (...args: string[]) => (await exec("/usr/bin/git", args, {
        cwd, env: { PATH: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      })).stdout.trim();
      await git("init", "--quiet", "--template=", "--shared=0600");
      await git("config", "remote.origin.url", `https://github.com/${repo}.git`);
      const tree = await git("write-tree");
      const commit = async (extra: Record<string, unknown> = {}) => {
        await writeFile(join(directory, "binding.json"), JSON.stringify({
          companyId, agentId: boundAgent, runId, repository: repo, checkout: name,
        }), { mode: 0o600 });
        return request(route).post(`/api/companies/${companyId}/runs/${runId}/scoped-git-commits`)
          .send({ operation: "commit-tree", tree, message: "synthetic commit", ...extra });
      };
      return {
        commit,
        attribution: async () => {
          const response = await commit();
          expect(response.status, response.text).toBe(201);
          expect(response.body).toEqual({ commitSha: expect.stringMatching(/^[0-9a-f]{40,64}$/) });
          expect(response.headers["cache-control"]).toBe("no-store");
          return (await git("show", "-s", "--format=%an%n%ae%n%cn%n%ce", response.body.commitSha)).split("\n");
        },
      };
    }
    try {
      await mkdir(runRoot, { mode: 0o700 });
      await mkdir(join(root, otherRunId), { mode: 0o700 });
      vi.stubEnv("MYRMIDON_GIT_COMMIT_PROFILES", undefined);
      const allowed = await checkout("allowed", repository);
      const other = await checkout("other", otherRepository);
      const differentAgent = await checkout("allowed", repository, otherRunId, otherAgentId);
      const denied = await checkout("denied", "other-owner/private");
      const rejectedInput = await allowed.commit({ env: { MYRMIDON_GIT_COMMIT_PROFILES: JSON.stringify([profile]) } });
      expect(rejectedInput.status).toBe(422);
      expect(rejectedInput.body).toEqual({ error: "Unsupported Git operation" });
      expect(await allowed.attribution()).toEqual(defaultAttribution);
      vi.stubEnv("MYRMIDON_GIT_COMMIT_PROFILES", JSON.stringify([profile]));
      const scopedAttribution = [profile.name, profile.email, profile.name, profile.email];
      expect(await Promise.all([allowed.attribution(), differentAgent.attribution()]))
        .toEqual([scopedAttribution, otherAttribution]);
      const result = await resolveGitHubOperationCredentials(db, query);
      expect(result).toMatchObject({ status: "available", source, env: { GIT_AUTHOR_NAME: "Agent A" } });
      expect(JSON.stringify(result)).not.toContain(profile.email);
      expect(await other.attribution()).toEqual(defaultAttribution);
      const deniedResponse = await denied.commit();
      expect(deniedResponse.status).toBe(403);
      expect(deniedResponse.body).toEqual({ error: "Git repository access denied" });
      const stored = JSON.stringify(await db.select().from(runIdentityContexts).where(eq(runIdentityContexts.runId, input.runId)));
      expect(stored).not.toContain(profile.email);

      for (const raw of [JSON.stringify([{ ...profile, agentId: randomUUID() }]), JSON.stringify([{ ...profile, companyId: randomUUID() }]),
        JSON.stringify([{ ...profile, email: "invalid" }]), JSON.stringify([{ ...profile, repository: "owner-a/*" }]),
        JSON.stringify([profile, { ...profile, repository: "OWNER-A/REPO-A" }]), "", "{"]) {
        vi.stubEnv("MYRMIDON_GIT_COMMIT_PROFILES", raw);
        expect(await allowed.attribution()).toEqual(defaultAttribution);
      }

      vi.stubEnv("MYRMIDON_GIT_COMMIT_PROFILES", JSON.stringify([profile]));
      await writeGitHubSharedIdentitySettings(db, companyId, rules([entry(secretId)], { pats: [pat] }));
      expect((await allowed.commit()).status).toBe(403);
      const events = await db.select().from(activityLog).where(eq(activityLog.companyId, companyId));
      expect(events.some((event) => event.action === "scoped_git.commit_created")).toBe(true);
      const audit = JSON.stringify(events);
      for (const value of [profile.name, profile.email, "synthetic-pat", "tok-a-repo-a"]) {
        expect(audit).not.toContain(value);
      }
    } finally {
      vi.stubEnv("MYRMIDON_GIT_COMMIT_PROFILES", undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails closed when GitHub refuses, and stays absent outside the rules or without a repository", async () => {
    const input = await seed("designer");
    const secretId = await registerApp(input, { appId: "101", key: KEY_A, installationId: "5001", tokenPrefix: "tok-a", repos: ["owner-a/repo-a"] });
    await writeGitHubSharedIdentitySettings(db, input.companyId, rules([entry(secretId)]));
    // Role not allowed.
    expect(await resolveGitHubOperationCredentials(db, { ...input, repository: "owner-a/repo-a" }))
      .toMatchObject({ status: "absent", env: {} });

    await writeGitHubSharedIdentitySettings(db, input.companyId, rules([entry(secretId, { roles: [], agentIds: [input.agentId] })]));
    // The App is not installed on this repository: GitHub answers 404, no token.
    const notInstalled = await resolveGitHubOperationCredentials(db, { ...input, repository: "owner-a/not-installed" });
    expect(notInstalled).toMatchObject({ status: "unavailable", source: "app", env: {} });
    expect(notInstalled.reason).toMatch(/HTTP 404/);
    const activity = await db.select().from(activityLog).where(eq(activityLog.companyId, input.companyId));
    expect(activity.map((row) => row.action)).toContain("myrmidon.github_app.denied");

    // No repository named: no App identity.
    expect(await resolveGitHubOperationCredentials(db, input)).toMatchObject({ status: "absent", env: {} });

    // Switched off: absent, applied without a restart.
    await writeGitHubSharedIdentitySettings(
      db,
      input.companyId,
      rules([entry(secretId, { roles: [], agentIds: [input.agentId] })], { enabled: false }),
    );
    expect(await resolveGitHubOperationCredentials(db, { ...input, repository: "owner-a/repo-a" }))
      .toMatchObject({ status: "absent", env: {} });
  });

  it("answers absent with repository_required and the allowed repositories when none is named", async () => {
    const input = await seed();
    const secretId = await registerApp(input, { appId: "101", key: KEY_A, installationId: "5001", tokenPrefix: "tok-a", repos: ["owner-a/repo-a"] });
    await writeGitHubSharedIdentitySettings(db, input.companyId, rules([entry(secretId, { allowedRepos: ["owner-a/repo-a", "owner-a/tools-*"] })]));
    const result = await resolveGitHubOperationCredentials(db, input);
    expect(result).toMatchObject({
      status: "absent",
      reasonCode: "repository_required",
      availableRepositories: ["owner-a/repo-a", "owner-a/tools-*"],
      env: {},
    });
    expect(result.reason).toMatch(/-R owner\/repo/);
    // Neither minting nor the key read happens without a repository.
    expect(github.calls).toEqual([]);
    expect(vault.resolveSecretValue).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain("tok-a");
    const [stored] = await db.select().from(runIdentityContexts).where(eq(runIdentityContexts.runId, input.runId));
    expect(stored!.github).toMatchObject({ status: "absent", reasonCode: "repository_required" });
  });

  it("names no repositories to an agent that no entry serves, or when the feature is off", async () => {
    const input = await seed("designer");
    const secretId = await registerApp(input, { appId: "101", key: KEY_A, installationId: "5001", tokenPrefix: "tok-a", repos: [] });
    await writeGitHubSharedIdentitySettings(db, input.companyId, rules([entry(secretId)]));
    const unserved = await resolveGitHubOperationCredentials(db, input);
    expect(unserved).toMatchObject({ status: "absent", env: {} });
    expect(unserved.reasonCode).toBeUndefined();
    expect(unserved.availableRepositories).toBeUndefined();
    await writeGitHubSharedIdentitySettings(db, input.companyId, rules([entry(secretId, { roles: [], agentIds: [input.agentId] })], { enabled: false }));
    const off = await resolveGitHubOperationCredentials(db, input);
    expect(off.reasonCode).toBeUndefined();
    expect(off.availableRepositories).toBeUndefined();
  });

  it("takes the repository from the task's project workspace when the caller names none", async () => {
    const input = await seed();
    const secretId = await registerApp(input, { appId: "101", key: KEY_A, installationId: "5001", tokenPrefix: "tok-a", repos: ["owner-a/repo-a"] });
    await writeGitHubSharedIdentitySettings(db, input.companyId, rules([entry(secretId)]));
    const projectId = randomUUID();
    await db.insert(projects).values({ id: projectId, companyId: input.companyId, name: "Project A" });
    await db.insert(projectWorkspaces).values({
      companyId: input.companyId,
      projectId,
      name: "main",
      sourceType: "git_repo",
      repoUrl: "https://github.com/owner-a/repo-a.git",
      isPrimary: true,
    });
    await db.update(issues).set({ projectId }).where(eq(issues.id, input.issueId));
    const result = await resolveGitHubOperationCredentials(db, input);
    expect(result).toMatchObject({ status: "available", source: "app", repository: "owner-a/repo-a" });
    expect(result.env.GH_TOKEN).toBe("tok-a-repo-a");
    // An explicit repository still wins over the project's.
    const explicit = await resolveGitHubOperationCredentials(db, { ...input, repository: "owner-a/repo-a" });
    expect(explicit).toMatchObject({ status: "available", repository: "owner-a/repo-a" });
  });

  it("requests exactly the entry's permission list and re-mints when it is widened", async () => {
    const input = await seed();
    const secretId = await registerApp(input, { appId: "101", key: KEY_A, installationId: "5001", tokenPrefix: "tok-a", repos: ["owner-a/repo-a"] });
    const app = entry(secretId, { installationId: "5001" });
    await writeGitHubSharedIdentitySettings(db, input.companyId, rules([app]));
    expect((await resolveGitHubOperationCredentials(db, { ...input, repository: "owner-a/repo-a" })).env.GH_TOKEN)
      .toBe("tok-a-repo-a");
    expect(github.calls[github.calls.length - 1]!.body!.permissions).toEqual({
      metadata: "read", contents: "write", pull_requests: "write",
    });

    // Widen the entry: Workflows write, Issues read. The permission set is
    // part of the cache key — the next operation re-mints instead of reusing
    // the narrower token.
    github.calls = [];
    await writeGitHubSharedIdentitySettings(
      db,
      input.companyId,
      rules([{ ...app, permissions: { ...DEFAULT_GITHUB_APP_PERMISSIONS, workflows: "write", issues: "read" } }]),
    );
    const widened = await resolveGitHubOperationCredentials(db, { ...input, repository: "owner-a/repo-a" });
    expect(widened).toMatchObject({ status: "available", source: "app" });
    const mintCall = github.calls.find((call) => call.method === "POST" && /access_tokens$/.test(new URL(call.url).pathname));
    expect(mintCall!.body).toEqual({
      repositories: ["repo-a"],
      permissions: { metadata: "read", contents: "write", pull_requests: "write", issues: "read", workflows: "write" },
    });
    // The issuance audit carries the permission list, never the token.
    // The rows are ordered client-side: the migration adding
    // activity_log_company_action_created_idx (company_id, action, created_at
    // DESC) lets Postgres satisfy this company_id-only select from the new
    // index, whose (action, created_at DESC) order puts the later (widened)
    // issuance first — array order must not depend on the plan.
    const activity = await db.select().from(activityLog).where(eq(activityLog.companyId, input.companyId));
    const issued = activity
      .filter((row) => row.action === "myrmidon.github_app.issued")
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
    expect(issued).toHaveLength(2);
    expect(issued[0]!.details).toMatchObject({ permissions: { issues: "none", workflows: "none" } });
    expect(issued[1]!.details).toMatchObject({ permissions: { workflows: "write", issues: "read" } });
  });

  it("lets a dedicated per-agent grant win over an App", async () => {
    const input = await seed();
    const secretId = await registerApp(input, { appId: "101", key: KEY_A, installationId: "5001", tokenPrefix: "tok-a", repos: ["owner-a/repo-a"] });
    await installDedicated(input);
    await writeGitHubSharedIdentitySettings(db, input.companyId, rules([entry(secretId)]));
    const result = await resolveGitHubOperationCredentials(db, { ...input, repository: "owner-a/repo-a" });
    expect(result).toMatchObject({ status: "available", source: "dedicated", login: "dedicated-a" });
    expect(result.env.GH_TOKEN).toBe(DEDICATED_TOKEN);
    expect(github.calls).toEqual([]);
  });

  it("ignores vendor cloud-connector GitHub connections while the vendor connector is off", async () => {
    const input = await seed();
    const connectionId = await installDedicated(input);
    await db
      .update(toolConnections)
      .set({ config: { sourceTemplateKey: "github", oauth: { strategy: "paperclip_cloud_connector", connectorProfile: "github.code" } } })
      .where(eq(toolConnections.id, connectionId));
    vi.stubEnv("MYRMIDON_GITHUB_VENDOR_CONNECTOR", "0");
    try {
      expect(await resolveManagedGitHubIdentitySelection(db, input.companyId, { agentId: input.agentId }))
        .toEqual({ configured: false });
      // Off: the App identity serves the agent instead.
      const secretId = await registerApp(input, { appId: "101", key: KEY_A, installationId: "5001", tokenPrefix: "tok-a", repos: ["owner-a/repo-a"] });
      await writeGitHubSharedIdentitySettings(db, input.companyId, rules([entry(secretId)]));
      expect(await resolveGitHubOperationCredentials(db, { ...input, repository: "owner-a/repo-a" }))
        .toMatchObject({ status: "available", source: "app" });
    } finally {
      vi.stubEnv("MYRMIDON_GITHUB_VENDOR_CONNECTOR", "1");
    }
    expect((await resolveManagedGitHubIdentitySelection(db, input.companyId, { agentId: input.agentId })).configured).toBe(true);
  });

  it("takes the repository from the broker request body", async () => {
    const input = await seed();
    const secretId = await registerApp(input, { appId: "101", key: KEY_A, installationId: "5001", tokenPrefix: "tok-a", repos: ["owner-a/repo-a"] });
    await writeGitHubSharedIdentitySettings(db, input.companyId, rules([entry(secretId, { installationId: "5001" })]));
    const app = express();
    app.use(express.json());
    app.use(runtimeConnectionIntentRoutes(db));
    app.use(errorHandler);
    const token = createRuntimeToolsToken({ ...input, responsibleUserId: "user-a", scope: "github_credentials" })!.token;
    const allowed = await request(app)
      .post("/runtime-tools/github/credentials")
      .set("x-paperclip-github-capability", token)
      .send({ repository: "owner-a/repo-a.git" });
    expect(allowed.status).toBe(200);
    expect(allowed.body).toMatchObject({ status: "available", source: "app", repository: "owner-a/repo-a" });
    expect(allowed.body.env.GH_TOKEN).toBe("tok-a-repo-a");
    const other = await request(app)
      .post("/runtime-tools/github/credentials")
      .set("x-paperclip-github-capability", token)
      .send({ repository: "owner-b/repo-b" });
    expect(other.body).toMatchObject({ status: "absent", env: {} });
  });

  it("keeps the administrative profile out of runtime credential responses", async () => {
    const input = await seed();
    const repository = "owner-a/repo-a";
    const profile = { companyId: input.companyId, agentId: input.agentId, repository,
      name: "Synthetic Committer", email: "commit@example.invalid" };
    const secretId = await registerApp(input, { appId: "101", key: KEY_A, installationId: "5001", tokenPrefix: "tok-a", repos: [repository] });
    await writeGitHubSharedIdentitySettings(db, input.companyId, rules([entry(secretId, { installationId: "5001" })]));
    const app = express();
    app.use(express.json());
    app.use(runtimeConnectionIntentRoutes(db));
    app.use(errorHandler);
    const token = createRuntimeToolsToken({ ...input, responsibleUserId: "user-a", scope: "github_credentials" })!.token;
    vi.stubEnv("MYRMIDON_GIT_COMMIT_PROFILES", JSON.stringify([profile]));
    try {
      const response = await request(app)
        .post("/runtime-tools/github/credentials")
        .set("x-paperclip-github-capability", token)
        .send({ repository, purpose: "git" });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ status: "available", source: "app", repository, env: { GIT_AUTHOR_NAME: "Agent A" } });
      expect(response.body).not.toHaveProperty("gitIdentity");
      expect(response.text).not.toContain(profile.name);
      expect(response.text).not.toContain(profile.email);
    } finally {
      vi.stubEnv("MYRMIDON_GIT_COMMIT_PROFILES", undefined);
    }
  });

  describe("settings API", () => {
    function server(actor: Record<string, unknown>) {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        (req as unknown as { actor: unknown }).actor = actor;
        next();
      });
      app.use("/api", myrmidonGitHubSharedIdentityRoutes(db));
      app.use(errorHandler);
      return app;
    }
    const operator = { type: "board", source: "local_implicit", userId: "local-board", isInstanceAdmin: true };

    it("applies an admin-only repo and agent override through the managed launcher", async () => {
      const input = await seed();
      const other = { agentId: randomUUID(), runId: randomUUID(), companyId: input.companyId };
      await db.insert(agents).values({ id: other.agentId, companyId: input.companyId, name: "Agent B", role: "engineer", adapterType: "codex_local" });
      await db.insert(heartbeatRuns).values({ id: other.runId, companyId: input.companyId, agentId: other.agentId, status: "running", contextSnapshot: { issueId: input.issueId } });
      await initializeRunIdentity(db, { companyId: input.companyId, runId: other.runId, responsibleUserId: "user-a", cause: "instruction" });
      const secretId = randomUUID();
      const mockPat = "synthetic-test-pat";
      await db.insert(companySecrets).values({ id: secretId, companyId: input.companyId, key: secretId, name: "Scratch PAT", scope: "company" });
      vaultState.values.set(secretId, mockPat);
      const identity = { name: "ItKadr", email: "itkadr-git@users.noreply.github.com" };
      const repository = "itkadr-git/radioplan";
      const pat = { id: randomUUID(), name: "Scratch", tokenSecretId: secretId, agentIds: [input.agentId, other.agentId], allowedRepos: [repository, "itkadr-git/other"] };
      const withOverride = { ...pat, commitIdentityOverrides: [{ agentId: input.agentId, repository, ...identity }] };
      const path = `/api/myrmidon/companies/${input.companyId}/github-shared-identity`;
      const board = server(operator);
      const baseline = { enabled: true, apps: [], pats: [pat] };
      expect((await request(board).put(path).send(baseline)).status).toBe(200);
      const original = (await request(board).get(path)).body;
      const member = { type: "board", source: "session", userId: "user-a", isInstanceAdmin: false, companyIds: [input.companyId] };
      const change = { ...baseline, pats: [withOverride] };
      expect((await request(server(member)).put(path).send(change)).status).toBe(403);
      expect((await request(board).put(path).send({ ...baseline, pats: [{ ...withOverride, allowedRepos: ["itkadr-git/other"] }] })).status).toBe(400);
      expect((await request(board).get(path)).body).toEqual(original);

      const broker = express();
      broker.use(express.json());
      broker.use(runtimeConnectionIntentRoutes(db));
      broker.use(errorHandler);
      const listener = broker.listen(0, "127.0.0.1");
      const root = await mkdtemp(join(tmpdir(), "broker-identity-"));
      try {
        if (!listener.listening) await new Promise<void>((resolve, reject) => {
          listener.once("listening", resolve);
          listener.once("error", reject);
        });
        const address = listener.address();
        if (!address || typeof address === "string") throw new Error("Expected a TCP broker listener");
        const token = createRuntimeToolsToken({ ...input, responsibleUserId: "user-a", scope: "github_credentials" })!.token;
        await Promise.all(Object.entries(githubLauncherProgramFiles()).map(([name, body]) =>
          writeFile(join(root, name), body, { mode: 0o700 }),
        ));
        const env = githubBrokerEnvironment({ PATH: process.env.PATH, HOME: root, GH_CONFIG_DIR: root }, { url: `http://127.0.0.1:${address.port}`, token });
        const run = promisify(execFile);
        const git = (...args: string[]) => run(join(root, "git"), args, { cwd: root, env, timeout: 15_000 });
        const format = "%H | %an <%ae> | %cn <%ce>";
        const log = async () => (await git("log", "-1", `--format=${format}`)).stdout.trim();
        await git("init", "-q");
        await git("remote", "add", "origin", `https://github.com/${repository}.git`);
        await writeFile(join(root, "sample.txt"), "scratch only\n");
        await git("add", "sample.txt");
        await git("commit", "-m", "baseline");
        const before = await log();
        expect(before).toContain("Agent A <agent-a@agents.myrmidon.invalid>");

        const saved = await request(board).put(path).send(change);
        expect(saved.status).toBe(200);
        expect(saved.body.settings.pats[0]).toEqual(withOverride);
        expect(saved.text).not.toContain(mockPat);
        await git("commit", "--amend", "-m", "preserve historical author");
        const plain = await log();
        expect(plain).toMatch(/^[a-f0-9]{40} \| Agent A <agent-a@agents\.myrmidon\.invalid> \| ItKadr <itkadr-git@users\.noreply\.github\.com>$/);
        await git("commit", "--amend", "--reset-author", "-m", "reset author explicitly");
        const reset = await log();
        await git("commit", "--allow-empty", "-m", "new commit");
        const commit = await log();
        const expected = ` | ${identity.name} <${identity.email}> | ${identity.name} <${identity.email}>`;
        for (const result of [reset, commit]) {
          expect(result.slice(0, 40)).toMatch(/^[a-f0-9]{40}$/);
          expect(result.slice(40)).toBe(expected);
        }
        expect(new Set([before, plain, reset, commit].map((line) => line.slice(0, 40))).size).toBe(4);
        console.info(`scratch git log (${format})\nbaseline: ${before}\namend: ${plain}\namend --reset-author: ${reset}\ncommit: ${commit}`);
        const observed = await request(board).get(`${path}/runs/${input.runId}/commit-identity`);
        expect(observed.body).toEqual({ agentId: input.agentId, repository, status: "available", commitIdentity: identity });
        expect(observed.text).not.toContain(mockPat);
        expect(await resolveGitHubOperationCredentials(db, { ...other, repository })).toMatchObject({ source: "pat", env: { GIT_AUTHOR_NAME: "Agent B" } });
        expect(await resolveGitHubOperationCredentials(db, { ...input, repository: "itkadr-git/other" })).toMatchObject({ source: "pat", env: { GIT_AUTHOR_NAME: "Agent A" } });
        expect(await resolveGitHubOperationCredentials(db, { ...input, repository: "itkadr-git/not-allowed" })).toMatchObject({ status: "absent", env: {} });
        expect((await request(board).put(path).send(baseline)).status).toBe(200);
        expect(await resolveGitHubOperationCredentials(db, { ...input, repository })).toMatchObject({ source: "pat", env: { GIT_AUTHOR_NAME: "Agent A" } });
      } finally {
        listener.closeAllConnections();
        await new Promise<void>((resolve) => listener.close(() => resolve()));
        await rm(root, { recursive: true, force: true });
      }
    }, 60_000);

    it("round-trips the rules through PUT and GET without secret values", async () => {
      const input = await seed();
      const secretId = await registerApp(input, { appId: "101", key: KEY_A, installationId: "5001", tokenPrefix: "tok-a", repos: ["owner-a/repo-a"] });
      const path = `/api/myrmidon/companies/${input.companyId}/github-shared-identity`;
      const initial = await request(server(operator)).get(path);
      expect(initial.status).toBe(200);
      expect(initial.body).toEqual({ settings: defaultGitHubSharedIdentitySettings(), vendorConnectorEnabled: true });

      const id = randomUUID();
      const body = {
        enabled: true,
        apps: [{
          id,
          name: "App A",
          appId: "101",
          privateKeySecretId: secretId,
          installationId: "5001",
          roles: ["engineer", "engineer"],
          agentIds: [input.agentId],
          allowedRepos: ["owner-a/repo-a", "OWNER-A/repo-a", "owner-a/service-*"],
          permissions: { workflows: "write", issues: "read" },
        }],
        commitEmailDomain: "Example.com",
      };
      const saved = await request(server(operator)).put(path).send(body);
      expect(saved.status).toBe(200);
      const expected = {
        version: 1,
        enabled: true,
        // myrmidon(GITHUB-APP-MANIFEST): the manifest flow's slug defaults to
        // null on the manual path.
        apps: [{
          ...body.apps[0],
          slug: null,
          roles: ["engineer"],
          allowedRepos: ["owner-a/repo-a", "owner-a/service-*"],
          // Partial list normalized to complete: the defaults fill the rest.
          permissions: normalizeGitHubAppPermissions({ workflows: "write", issues: "read" }),
        }],
        pats: [],
        commitEmailDomain: "example.com",
      };
      expect(saved.body.settings).toEqual(expected);
      const reread = await request(server(operator)).get(path);
      expect(reread.body.settings).toEqual(expected);
      expect(JSON.stringify(reread.body)).not.toContain("PRIVATE KEY");

      const journal = await db.select().from(activityLog).where(eq(activityLog.companyId, input.companyId));
      expect(journal.map((row) => row.action)).toContain("myrmidon.github_app.settings_saved");
      expect(await resolveGitHubOperationCredentials(db, { ...input, repository: "owner-a/repo-a" }))
        .toMatchObject({ status: "available", source: "app" });
    });

    it("rejects foreign secrets and agents, wide patterns, key material and callers without the permission", async () => {
      const input = await seed();
      const secretId = await registerApp(input, { appId: "101", key: KEY_A, installationId: "5001", tokenPrefix: "tok-a", repos: [] });
      const other = await seed();
      const otherSecret = await registerApp(other, { appId: "202", key: KEY_B, installationId: "6002", tokenPrefix: "tok-b", repos: [] });
      const path = `/api/myrmidon/companies/${input.companyId}/github-shared-identity`;
      const app = { id: randomUUID(), name: "App A", appId: "101", privateKeySecretId: secretId, installationId: null, roles: ["engineer"], agentIds: [], allowedRepos: ["owner-a/repo-a"] };
      const base = { enabled: true, apps: [app], commitEmailDomain: null };
      const withApp = (patch: Record<string, unknown>) => ({ ...base, apps: [{ ...app, ...patch }] });
      expect((await request(server(operator)).put(path).send(withApp({ privateKeySecretId: otherSecret }))).status).toBe(422);
      expect((await request(server(operator)).put(path).send(withApp({ agentIds: [other.agentId] }))).status).toBe(422);
      expect((await request(server(operator)).put(path).send(withApp({ allowedRepos: ["*/*"] }))).status).toBe(400);
      expect((await request(server(operator)).put(path).send(withApp({ appId: "not-a-number" }))).status).toBe(400);
      expect((await request(server(operator)).put(path).send(withApp({ privateKey: KEY_A.privatePem }))).status).toBe(400);
      expect((await request(server(operator)).put(path).send({ ...base, apps: [app, app] })).status).toBe(400);
      // Permission list: only allow-listed keys, only GitHub's token levels.
      expect((await request(server(operator)).put(path).send(withApp({ permissions: { contents: "admin" } }))).status).toBe(400);
      expect((await request(server(operator)).put(path).send(withApp({ permissions: { workflows: "read" } }))).status).toBe(400);
      expect((await request(server(operator)).put(path).send(withApp({ permissions: { secrets: "write" } }))).status).toBe(400);
      expect((await request(server(operator)).put(path).send(withApp({ permissions: { administration: "write" } }))).status).toBe(400);

      const member = { type: "board", source: "session", userId: "user-without-permission", isInstanceAdmin: false, companyIds: [input.companyId] };
      expect((await request(server(member)).put(path).send(base)).status).toBe(403);
      const agentActor = { type: "agent", source: "agent_key", agentId: input.agentId, companyId: input.companyId };
      expect((await request(server(agentActor)).get(path)).status).toBe(403);
      expect((await request(server(agentActor)).put(path).send(base)).status).toBe(403);
      expect((await request(server(operator)).get(path)).body.settings).toEqual(defaultGitHubSharedIdentitySettings());

      // A widened permission list saves; GET returns it normalized to complete.
      const widened = await request(server(operator)).put(path).send(withApp({ permissions: { workflows: "write" } }));
      expect(widened.status).toBe(200);
      expect(widened.body.settings.apps[0].permissions).toEqual(normalizeGitHubAppPermissions({ workflows: "write" }));
    });
  });
});
