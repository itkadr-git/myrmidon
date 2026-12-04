import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

// GITHUB-SHARED-IDENTITY: the bot image's GitHub broker wrappers name the target
// repository to the board's broker, so the broker can mint a GitHub App
// installation token for that one repository. The board side is covered by vitest; this
// pins the container half: what the git credential helper and the gh wrapper
// send, and that they answer git/gh only with what the broker returned.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const BROKER_DIR = path.join(ROOT, "docker/bot-runtime/github-broker");
const GITCONFIG = path.join(BROKER_DIR, "gitconfig");
// The wrappers are CommonJS scripts installed under /opt (no package.json).
// Inside this repository the root package.json says "type": "module", so run
// copies from a scratch directory, exactly as the image runs them.
const INSTALL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "myrmidon-github-broker-test-"));
const HELPER = path.join(INSTALL_DIR, "git-credential-paperclip");
const GH_WRAPPER = path.join(INSTALL_DIR, "gh");
for (const name of ["git-credential-paperclip", "gh"]) {
  fs.copyFileSync(path.join(BROKER_DIR, name), path.join(INSTALL_DIR, name));
}

const TEST_TOKEN = "test-token-value-not-a-secret";

let server;
let baseUrl;
let requests = [];
let reply = { status: 200, body: {} };

before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requests.push({ url: req.url, headers: req.headers, body });
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(INSTALL_DIR, { recursive: true, force: true });
});

beforeEach(() => {
  requests = [];
  reply = { status: 200, body: {} };
});

function run(command, args, { input = "", env = {}, cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [command, ...args], {
      cwd,
      env: {
        PATH: env.PATH ?? process.env.PATH,
        HOME: os.tmpdir(),
        PAPERCLIP_GITHUB_BROKER_URL: baseUrl,
        PAPERCLIP_GITHUB_BROKER_TOKEN: "test-capability",
        ...env,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

const available = {
  status: "available",
  source: "app",
  login: "bot-a",
  repository: "owner-a/repo-a",
  env: { GH_TOKEN: TEST_TOKEN, GITHUB_TOKEN: TEST_TOKEN },
};

describe("docker/bot-runtime/github-broker/gitconfig", () => {
  it("makes git hand the helper the repository path for github.com", () => {
    const text = fs.readFileSync(GITCONFIG, "utf8");
    for (const host of ["https://github.com", "https://www.github.com"]) {
      const section = text.split(`[credential "${host}"]`)[1]?.split("[")[0] ?? "";
      assert.match(section, /helper = !\/opt\/paperclip\/bin\/git-credential-paperclip/);
      assert.match(section, /useHttpPath = true/);
    }
  });
});

describe("docker/bot-runtime/github-broker/git-credential-paperclip", () => {
  it("forwards owner/repo from git's path and answers with the issued credential", async () => {
    reply = { status: 200, body: available };
    const result = await run(HELPER, ["get"], {
      input: "protocol=https\nhost=github.com\npath=owner-a/repo-a.git\n\n",
    });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, `username=x-access-token\npassword=${TEST_TOKEN}\n`);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "/runtime-tools/github/credentials");
    assert.deepEqual(JSON.parse(requests[0].body), { repository: "owner-a/repo-a" });
    assert.equal(requests[0].headers["x-paperclip-github-capability"], "test-capability");
    assert.doesNotMatch(result.stderr, new RegExp(TEST_TOKEN));
  });

  it("answers nothing when the broker refuses the repository", async () => {
    reply = {
      status: 200,
      body: {
        status: "unavailable",
        source: "app",
        reason: "Repository owner-a/other is not in the allowed list of the GitHub App identity",
        env: {},
      },
    };
    const result = await run(HELPER, ["get"], {
      input: "protocol=https\nhost=github.com\npath=owner-a/other.git\n\n",
    });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /not in the allowed list/);
    assert.deepEqual(JSON.parse(requests[0].body), { repository: "owner-a/other" });
  });

  it("sends an empty body when git names no usable path", async () => {
    reply = { status: 200, body: { status: "absent", reason: "No GitHub identity connected", env: {} } };
    for (const input of [
      "protocol=https\nhost=github.com\n\n",
      "protocol=https\nhost=github.com\npath=only-owner\n\n",
      "protocol=https\nhost=github.com\npath=../../etc/passwd\n\n",
    ]) {
      requests = [];
      const result = await run(HELPER, ["get"], { input });
      assert.equal(result.stdout, "");
      assert.deepEqual(JSON.parse(requests[0].body), {});
    }
  });

  it("never asks the broker for another host", async () => {
    reply = { status: 200, body: available };
    const result = await run(HELPER, ["get"], {
      input: "protocol=https\nhost=example.com\npath=owner-a/repo-a.git\n\n",
    });
    assert.equal(result.stdout, "");
    assert.equal(requests.length, 0);
  });

  // myrmidon(OPE-12446): acceptance — 100 credential requests of ONE run
  // against ONE repository mint at most one token: the first call walks the
  // broker and stores the answer in the run-scoped cache; the other 99 are
  // answered from the cache without contacting the broker at all.
  it("serves 100 gets of one run from a single mint (run-scoped cache)", async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "ope12446-helper-cache-"));
    try {
      reply = { status: 200, body: available };
      const input = "protocol=https\nhost=github.com\npath=owner-a/repo-a.git\n\n";
      const runEnv = { PAPERCLIP_GITHUB_CREDENTIALS_CACHE_DIR: cacheDir };
      for (let i = 0; i < 100; i++) {
        const result = await run(HELPER, ["get"], { input, env: runEnv });
        assert.equal(result.code, 0);
        assert.equal(result.stdout, `username=x-access-token\npassword=${TEST_TOKEN}\n`);
        assert.doesNotMatch(result.stderr, new RegExp(TEST_TOKEN));
      }
      assert.ok(requests.length <= 1, `expected at most 1 mint, got ${requests.length}`);
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it("does not cache across runs (different capability or cache dir = new mint)", async () => {
    const cacheDirA = fs.mkdtempSync(path.join(os.tmpdir(), "ope12446-run-a-"));
    const cacheDirB = fs.mkdtempSync(path.join(os.tmpdir(), "ope12446-run-b-"));
    try {
      reply = { status: 200, body: available };
      const input = "protocol=https\nhost=github.com\npath=owner-a/repo-a.git\n\n";
      await run(HELPER, ["get"], { input, env: { PAPERCLIP_GITHUB_CREDENTIALS_CACHE_DIR: cacheDirA } });
      await run(HELPER, ["get"], { input, env: { PAPERCLIP_GITHUB_CREDENTIALS_CACHE_DIR: cacheDirB } });
      assert.equal(requests.length, 2, "a second run must mint its own token");
    } finally {
      fs.rmSync(cacheDirA, { recursive: true, force: true });
      fs.rmSync(cacheDirB, { recursive: true, force: true });
    }
  });

  it("expired cache entries are re-minted, never served", async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "ope12446-expiry-"));
    try {
      const input = "protocol=https\nhost=github.com\npath=owner-a/repo-a.git\n\n";
      reply = { status: 200, body: available };
      await run(HELPER, ["get"], { input, env: { PAPERCLIP_GITHUB_CREDENTIALS_CACHE_DIR: cacheDir } });
      // Age the stored entry past its validity window (issuedAt far in the past,
      // expiresAt already behind the 60s reuse margin).
      const entryPath = path.join(cacheDir, ".paperclip-broker-cache");
      const file = fs.readdirSync(entryPath).find((name) => name.endsWith(".json"));
      const entry = JSON.parse(fs.readFileSync(path.join(entryPath, file), "utf8"));
      entry.expiresAt = Date.now() - 120_000;
      fs.writeFileSync(path.join(entryPath, file), JSON.stringify(entry));
      requests = [];
      const result = await run(HELPER, ["get"], { input, env: { PAPERCLIP_GITHUB_CREDENTIALS_CACHE_DIR: cacheDir } });
      assert.equal(result.stdout, `username=x-access-token\npassword=${TEST_TOKEN}\n`);
      assert.equal(requests.length, 1, "an expired entry must go back to the broker");
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});

describe("docker/bot-runtime/github-broker/gh", () => {
  let fakeBin;

  before(() => {
    // A stand-in for the real gh, found on PATH after the wrapper's own directory.
    fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), "myrmidon-gh-wrapper-test-"));
    fs.writeFileSync(
      path.join(fakeBin, "gh"),
      '#!/bin/sh\nprintf "token=%s args=%s\\n" "$GH_TOKEN" "$*"\n',
      { mode: 0o755 },
    );
  });

  after(() => fs.rmSync(fakeBin, { recursive: true, force: true }));

  for (const [label, args, env] of [
    ["-R", ["-R", "owner-a/repo-a", "pr", "list"], {}],
    ["--repo=", ["--repo=https://github.com/owner-a/repo-a.git", "pr", "list"], {}],
    ["GH_REPO", ["pr", "list"], { GH_REPO: "github.com/owner-a/repo-a" }],
  ]) {
    it(`forwards the target repository from ${label} and runs gh with the issued token`, async () => {
      reply = { status: 200, body: available };
      const result = await run(GH_WRAPPER, args, {
        env: { PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`, ...env },
        cwd: fakeBin,
      });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(requests.length, 1);
      assert.deepEqual(JSON.parse(requests[0].body), { repository: "owner-a/repo-a" });
      assert.match(result.stdout, new RegExp(`^token=${TEST_TOKEN} args=`));
    });
  }

  it("forwards positional repo view and clone targets instead of origin", async () => {
    reply = { status: 200, body: available };
    for (const args of [
      ["repo", "view", "owner-b/repo-b"],
      ["repo", "clone", "owner-b/repo-b"],
      ["repo", "view", "--json", "name", "owner-b/repo-b"],
      ["repo", "view", "--web", "owner-b/repo-b"],
      ["repo", "clone", "--no-upstream", "owner-b/repo-b", "local/dir"],
      ["repo", "view", "--template", "other/value", "owner-b/repo-b"],
      ["repo", "clone", "--branch", "other/value", "owner-b/repo-b"],
      ["repo", "clone", "https://github.com/owner-b/repo-b.git"],
      ["repo", "clone", "git@github.com:owner-b/repo-b.git"],
    ]) {
      requests = [];
      const result = await run(GH_WRAPPER, args, {
        env: { PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` }, cwd: ROOT,
      });
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(requests[0].body), { repository: "owner-b/repo-b" });
    }
  });

  it("preserves explicit and endpoint priority and ignores slash arguments of other commands", async () => {
    const cases = [
      { args: ["repo", "view", "owner/target", "-R", "owner/override"], expected: "owner/override" },
      { args: ["repo", "clone", "owner/target"], env: { GH_REPO: "owner/override" }, expected: "owner/override" },
      { args: ["api", "repos/owner/target/pulls"], expected: "owner/target" },
      { args: ["api", "--input", "repos/fixtures/payloads/body.json", "repos/example/widgets/issues"], expected: "example/widgets" },
      { args: ["repo", "view", "--", "owner/target.git"], expected: "owner/target" },
      { args: ["repo", "clone", "github.com/owner/target"], expected: "owner/target" },
      { args: ["repo", "clone", "owner/target", "origin/main"], expected: "owner/target" },
      { args: ["pr", "checkout", "origin/main"], expected: "itkadr-git/myrmidon" },
      { args: ["repo", "view", "--json", "owner/target"], expected: "itkadr-git/myrmidon" },
      { args: ["repo", "view", "other.example/owner/target"], expected: "itkadr-git/myrmidon" },
      { args: ["repo", "clone", "https://github.com.evil/owner/target"], expected: "itkadr-git/myrmidon" },
      { args: ["repo", "clone", "--upstream-remote-name", "owner/target"], expected: "itkadr-git/myrmidon" },
    ];
    for (const { args, env, expected } of cases) {
      requests = [];
      const result = await run(GH_WRAPPER, args, {
        env: { PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`, ...env }, cwd: ROOT,
      });
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(requests[0].body), { repository: expected });
    }
  });

  it("runs gh without a token when the broker refuses", async () => {
    reply = { status: 200, body: { status: "unavailable", source: "app", reason: "not allowed", env: {} } };
    const result = await run(GH_WRAPPER, ["-R", "owner-b/repo-b", "pr", "list"], {
      env: { PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` },
      cwd: fakeBin,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(requests[0].body), { repository: "owner-b/repo-b" });
    assert.match(result.stdout, /^token= args=/);
    assert.match(result.stderr, /GitHub access unavailable: not allowed/);
  });

  const required = {
    status: "absent",
    source: "app",
    reasonCode: "repository_required",
    reason: "GitHub access is configured, but no repository was named",
    availableRepositories: ["owner-a/repo-a", "owner-a/tools-*"],
    env: {},
  };

  it("takes the repository from the endpoint of gh api", async () => {
    reply = { status: 200, body: available };
    for (const endpoint of ["repos/owner-a/repo-a/pulls", "/repos/owner-a/repo-a"]) {
      requests = [];
      const result = await run(GH_WRAPPER, ["api", "--method", "GET", endpoint], {
        env: { PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` },
        cwd: fakeBin,
      });
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(requests[0].body), { repository: "owner-a/repo-a" });
      assert.match(result.stdout, new RegExp(`^token=${TEST_TOKEN} args=`));
    }
  });

  it("explains repository_required instead of leaving gh to say unauthenticated", async () => {
    reply = { status: 200, body: required };
    const result = await run(GH_WRAPPER, ["api", "user"], {
      env: { PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` },
      cwd: fakeBin,
    });
    assert.deepEqual(JSON.parse(requests[0].body), {});
    assert.match(result.stderr, /GitHub access is available through the Paperclip broker, but no repository is set/);
    assert.match(result.stderr, /-R owner\/repo/);
    assert.match(result.stderr, /allowed: owner-a\/repo-a, owner-a\/tools-\*/);
    assert.match(result.stdout, /^token= args=api user/);
  });

  it("reports the broker's state for gh auth status when no repository is known", async () => {
    reply = { status: 200, body: required };
    const result = await run(GH_WRAPPER, ["auth", "status"], {
      env: { PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` },
      cwd: fakeBin,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /GitHub access is available through the Paperclip broker/);
    assert.match(result.stdout, /Allowed repositories: owner-a\/repo-a, owner-a\/tools-\*/);
    assert.match(result.stdout, /-R owner\/repo/);
    assert.doesNotMatch(result.stdout, /unauthenticated|not logged in/i);
    assert.doesNotMatch(result.stdout, /^token=/);
  });

  it("reports the issued identity for gh auth status without printing the token", async () => {
    reply = { status: 200, body: available };
    const result = await run(GH_WRAPPER, ["auth", "status", "-R", "owner-a/repo-a"], {
      env: { PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` },
      cwd: fakeBin,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Logged in through the Paperclip broker as bot-a \(GitHub App identity\)/);
    assert.match(result.stdout, /Repository: owner-a\/repo-a/);
    assert.doesNotMatch(result.stdout + result.stderr, new RegExp(TEST_TOKEN));
  });

  it("rewrites base branch from bot/* to main when running gh pr create", async () => {
    reply = { status: 200, body: available };
    const cases = [
      {
        args: ["-R", "owner-a/repo-a", "pr", "create", "-B", "bot/OPE-9334", "--title", "test"],
        expectedArgs: "-R owner-a/repo-a pr create -B main --title test",
      },
      {
        args: ["-R", "owner-a/repo-a", "pr", "create", "--base", "bot/foo", "--title", "test"],
        expectedArgs: "-R owner-a/repo-a pr create --base main --title test",
      },
      {
        args: ["-R", "owner-a/repo-a", "pr", "create", "--base=bot/bar", "--title", "test"],
        expectedArgs: "-R owner-a/repo-a pr create --base=main --title test",
      },
      {
        args: ["-R", "owner-a/repo-a", "pr", "create", "-B", "rel/1.6.7", "--title", "test"],
        expectedArgs: "-R owner-a/repo-a pr create -B rel/1.6.7 --title test",
      },
    ];
    for (const { args, expectedArgs } of cases) {
      const result = await run(GH_WRAPPER, args, {
        env: { PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` },
        cwd: fakeBin,
      });
      assert.equal(result.code, 0, result.stderr);
      assert.ok(result.stdout.includes(`args=${expectedArgs}`));
    }
  });

  it("says why when the broker has no identity for the run", async () => {
    reply = { status: 200, body: { status: "absent", reason: "No GitHub identity connected", env: {} } };
    const result = await run(GH_WRAPPER, ["pr", "list"], {
      env: { PATH: `${fakeBin}${path.delimiter}${process.env.PATH}` },
      cwd: fakeBin,
    });
    assert.match(result.stderr, /no managed GitHub identity for this run \(No GitHub identity connected\)/);
    assert.match(result.stdout, /^token= args=/);
  });
});
