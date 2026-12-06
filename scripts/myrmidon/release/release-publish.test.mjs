import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildBody,
  buildManifest,
  COMPONENTS,
  MANIFEST_NAME,
  componentDigest,
  componentDigests,
  extractChangelogSection,
  previousMinorPatch,
} from "./release-body.mjs";

// RELEASE-PUBLISH (the 02.10 gap): integration tests of the automatic GitHub
// Release flow. The real script (publish-github-release.sh) runs against a
// fake `gh` and `node` in PATH; no test touches GitHub, the registry or a
// real tag. Same harness pattern as deploy/release-gate.test.mjs.
//
// The body builder (release-body.mjs) is covered separately with an
// injected fetch: changelog section extraction, missing-section refusal,
// digest resolution, missing-digest refusal, the full body shape.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "publish-github-release.sh");
const SCRIPT_TEXT = fs.readFileSync(SCRIPT, "utf8");
const BUILDER = path.join(HERE, "release-body.mjs");
const REPO = "itkadr-git/myrmidon";
const COMMIT = "c78a6c9fde4992a98e5e76d3fd556e33bb87935a";
const TAG_OBJECT = "0123456789abcdef0123456789abcdef01234567";

// The shared HMAC secret the tests sign/verify the verdict with.  The real
// key is the GitHub Actions secret MYRMIDON_RELEASE_VERIFICATION_KEY on the
// release workflow; the tests only need a stable non-empty value.
const VERIFICATION_KEY = "test-verification-key";
// Sign exactly as the publish script verifies: HMAC-SHA256 over
// verdict|deployedVersion|checkedAt|issueId, hex output.
function signVerdict({ verdict, deployedVersion, checkedAt, issueId, key = VERIFICATION_KEY }) {
  const canonical = `${verdict}|${deployedVersion}|${checkedAt}|${issueId}`;
  return spawnSync("openssl", ["dgst", "-sha256", "-hmac", key, "-r"], {
    input: canonical, encoding: "utf8",
  }).stdout.trim().split(/\s+/)[0];
}

const CHANGELOG = `# Myrmidon changelog

## 1.6.0

- New thing A.
- New thing B.

## 1.5.0

- Old thing.

## 1.4.0

- Older thing.
`;

// The fake gh answers by URL/argument shape. State lives in the sandbox dir:
//   runs.json          workflow runs for the tag commit (API answers)
//   releases.json      existing releases (tag -> {name, body})
//   ref-tag.json       the tag ref (annotated -> tag object)
//   tag-object.json    the annotated tag object (-> commit)
// The fake records every release mutation into mutations.log for assertions.
const FAKE_GH = `#!/usr/bin/env bash
# Fake gh: answers the API GETs from files in $SANDBOX, records release
# mutations into mutations.log. Argument parsing is a plain loop so the
# embedded script survives being a JS template literal.
echo "gh $*" >> "$SANDBOX/calls.log"
set -euo pipefail
sub="$1"; shift
case "$sub" in
  api)
    # collect: first non-flag argument is the URL, --jq carries the filter
    url=""; jq_filter=""
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --jq) shift; jq_filter="$1" ;;
        -*) ;; # --paginate and friends
        *) if [ -z "$url" ]; then url="$1"; fi ;;
      esac
      shift
    done
    body=""
    case "$url" in
      *"/git/ref/tags/"*)
        if [ -f "$SANDBOX/ref-read" ] && [ -f "$SANDBOX/ref-after.json" ]; then
          body="$(cat "$SANDBOX/ref-after.json")"
        else
          body="$(cat "$SANDBOX/ref-tag.json")"
          touch "$SANDBOX/ref-read"
        fi ;;
      *"/git/tags/"*)     body="$(cat "$SANDBOX/tag-object.json")" ;;
      *"actions/runs?head_sha="*)
        # RELEASE-PUBLISH-WAIT: scripted progression — when $SANDBOX/runs-after.json
        # exists, the first GH_RUNS_SWITCH_AFTER reads answer "before" (the
        # state runs.json holds), the rest answer "after". Lets a test watch
        # the publish WAIT while the tag's image run is still building, then
        # succeed when it completes. GH_RUNS_SWITCH_AFTER is always exported
        # by the test harness (0 = switch on the first read).
        # TAG-CI-RETRY (the 1.6.5 rc.13 incident): $SANDBOX/runs-fault.json
        # holds a number of LEADING failed reads (transient gh api failure —
        # 5xx / secondary rate limit: exit 1, empty stdout). The gate must
        # retry and keep waiting instead of dying with an empty conclusion.
        fault_left=0
        if [ -f "$SANDBOX/runs-fault.json" ]; then
          fault_left="$(cat "$SANDBOX/runs-fault.json")"
        fi
        fault_seen=0
        if [ -f "$SANDBOX/runs-fault.count" ]; then
          fault_seen="$(cat "$SANDBOX/runs-fault.count")"
        fi
        if [ "$fault_seen" -lt "$fault_left" ]; then
          echo $(( fault_seen + 1 )) > "$SANDBOX/runs-fault.count"
          # A transient API failure: nothing on stdout, failure exit.
          exit 1
        fi
        if [ -f "$SANDBOX/runs-after.json" ]; then
          count_file="$SANDBOX/runs-reads.count"
          reads=$(( $(cat "$count_file" 2>/dev/null || echo 0) + 1 ))
          echo "$reads" > "$count_file"
          if [ "$reads" -gt "$GH_RUNS_SWITCH_AFTER" ]; then
            body="$(cat "$SANDBOX/runs-after.json")"
          else
            body="$(cat "$SANDBOX/runs.json")"
          fi
        else
          body="$(cat "$SANDBOX/runs.json")"
        fi ;;
      *"actions/runs?per_page=100"*)
        # OPE-13002 queue-priority gate: the whole-runs listing used by the
        # publish gate to verify observed dispatch order. A dedicated fixture
        # (queue-runs.json) holds the pending-runs state; absent, an empty
        # listing (no pending runs competing) answers.
        if [ -f "$SANDBOX/queue-runs.json" ]; then
          body="$(cat "$SANDBOX/queue-runs.json")"
        else
          body='{"total_count":0,"workflow_runs":[]}'
        fi ;;
      *) body="{}" ;;
    esac
    if [ -n "$jq_filter" ]; then
      jq "$jq_filter" <<<"$body"
    else
      printf '%s\n' "$body"
    fi ;;
  release)
    verb="$1"; shift
    tag=""; title=""; notes=""; jq_filter=""; prerelease=0; latest=0
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --title) shift; title="$1" ;;
        --notes-file) shift; notes="$1" ;;
        --prerelease) prerelease=1 ;;
        --latest) latest=1 ;;
        --json) shift ;; # promote-latest.sh: --json isPrerelease,isLatest
        --jq) shift; jq_filter="$1" ;;
        myr-v*) tag="$1" ;;
      esac
      shift
    done
    case "$verb" in
      view)
        # The script calls: gh release view <tag> --json name --jq '.name'
        # (--json without --jq prints the object). The filter applies to the
        # release object, not the whole map.
        if jq -e --arg t "$tag" 'has($t)' "$SANDBOX/releases.json" >/dev/null; then
          if [ -n "$jq_filter" ]; then
            # gh --jq prints raw strings (jq -r semantics)
            jq -r --arg t "$tag" '.[$t] | '"$jq_filter" "$SANDBOX/releases.json"
          else
            jq --arg t "$tag" '{name: .[$t].name, body: .[$t].body, isPrerelease: (.[$t].isPrerelease // false), isLatest: (.[$t].isLatest // false)}' "$SANDBOX/releases.json"
          fi
        else
          echo "release not found: $tag" >&2
          exit 1
        fi ;;
      upload)
        printf 'upload tag=%s manifest=%s\n' "$tag" "$(jq -c . release-components.json)" >> "$SANDBOX/mutations.log" ;;
      create)
        printf 'create tag=%s title=%s prerelease=%s latest=%s notes=%s\n' "$tag" "$title" "$prerelease" "$latest" "$(cat "$notes")" >> "$SANDBOX/mutations.log"
        jq --arg t "$tag" --arg n "$title" --arg b "$(cat "$notes")" --argjson pre "$prerelease" \
          '.[$t] = {name: $n, body: $b, isPrerelease: $pre}' "$SANDBOX/releases.json" > "$SANDBOX/releases.json.tmp"
        mv "$SANDBOX/releases.json.tmp" "$SANDBOX/releases.json" ;;
      edit)
        # Record the mutation with the notes CONTENT (when a file is given),
        # then apply it to the state file so a later view sees the edit.
        notes_content=""
        if [ -n "$notes" ] && [ -f "$notes" ]; then notes_content="$(cat "$notes")"; fi
        printf 'edit target=%s title=%s prerelease=%s latest=%s notes=%s\n' "$tag" "$title" "$prerelease" "$latest" "$notes_content" >> "$SANDBOX/mutations.log"
        if [ -n "$tag" ]; then
          new_title="$title"
          if jq -e --arg t "$tag" 'has($t)' "$SANDBOX/releases.json" >/dev/null 2>&1; then
            if [ "$latest" = "1" ]; then
              jq --arg t "$tag" '.[$t].isLatest = true' "$SANDBOX/releases.json" > "$SANDBOX/releases.json.tmp"
              mv "$SANDBOX/releases.json.tmp" "$SANDBOX/releases.json"
            fi
            if [ -n "$notes_content" ] || { [ "$new_title" != "null" ] && [ -n "$new_title" ]; }; then
              jq --arg t "$tag" --arg n "$new_title" '.[$t].name = $n' "$SANDBOX/releases.json" > "$SANDBOX/releases.json.tmp"
              mv "$SANDBOX/releases.json.tmp" "$SANDBOX/releases.json"
            fi
          fi
        fi ;;
    esac ;;
  *) echo "unexpected gh subcommand: $sub" >&2; exit 1 ;;
esac
`;

function writeFakeGh(dir) {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "gh"), FAKE_GH, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "git"), '#!/usr/bin/env bash\nprintf "%s\\n" "$CHECKOUT_SHA"\n', { mode: 0o755 });
  return bin;
}

function sandbox({ runs = [], releases = {}, changelog = CHANGELOG, auditReport = "# DB audit\n\nDone.\n" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "myrmidon-release-publish-"));
  const bin = writeFakeGh(dir);
  // The checkout the script runs in (cwd): the changelog and release docs.
  fs.mkdirSync(path.join(dir, "docs/myrmidon/releases"), { recursive: true });
  fs.writeFileSync(path.join(dir, "docs/myrmidon/CHANGELOG.md"), changelog);
  if (auditReport !== null) {
    fs.writeFileSync(path.join(dir, "docs/myrmidon/releases/1.6.0-db-audit.md"), auditReport);
  }
  fs.writeFileSync(path.join(dir, "ref-tag.json"),
    JSON.stringify({ object: { sha: TAG_OBJECT, type: "tag" } }));
  fs.writeFileSync(path.join(dir, "tag-object.json"),
    JSON.stringify({ object: { sha: COMMIT, type: "commit" } }));
  fs.writeFileSync(path.join(dir, "runs.json"), JSON.stringify({ total_count: runs.length, workflow_runs: runs }));
  fs.writeFileSync(path.join(dir, "releases.json"), JSON.stringify(releases));
  // Offline digest simulation for release-body.mjs (the same state shape the
  // real registry probe answers): every component present by default.
  const registryState = {};
  for (const { repository } of COMPONENTS) registryState[repository] = `sha256:${repository.length.toString(16).padStart(64, "d")}`;
  fs.writeFileSync(path.join(dir, "registry-state.json"), JSON.stringify(registryState));
  fs.writeFileSync(path.join(dir, "calls.log"), "");
  fs.writeFileSync(path.join(dir, "mutations.log"), "");
  // A default verified verdict (confirmed, matching the fake tag commit,
  // SIGNED with the test HMAC key) so the publish-path tests reach the
  // publish step; the verification-gate describe block overrides this with
  // its own files via extraEnv.
  const defaultVerdict = {
    verdict: "confirmed",
    deployedVersion: COMMIT,
    checkedAt: "2026-11-13T16:00:00Z",
    issueId: "5f38f2aa-381b-476c-97a8-d8ba190c099b",
    reason: "all members present",
  };
  fs.writeFileSync(path.join(dir, "verification.json"), JSON.stringify({
    ...defaultVerdict,
    signature: signVerdict(defaultVerdict),
  }));
  return { dir, bin };
}

// head_branch mirrors the GitHub API: for a push of tag myr-vX.Y.Z the runs
// started by that push report head_branch = the tag; runs of the same commit
// pushed to main earlier report head_branch = "main".
const run = (sha, pathOfWf, conclusion, status = "completed", headBranch = "myr-v1.6.0", event = "push") => ({
  head_sha: sha, path: pathOfWf, status, conclusion, head_branch: headBranch, event,
});

function runScript(sb, tag, { extraEnv = {}, args = [] } = {}) {
  const result = spawnSync("bash", [SCRIPT, "--tag", tag, ...args], {
    cwd: sb.dir,
    env: {
      ...process.env,
      BASH_ENV: "",
      PATH: `${sb.bin}:${process.env.PATH}`,
      SANDBOX: sb.dir,
      GITHUB_REPOSITORY: REPO,
      CHECKOUT_SHA: COMMIT,
      // offline digest simulation + fast gate polls (the defaults are sized
      // for CI; the tests must not sleep 20 s per poll)
      MYRMIDON_RELEASE_REGISTRY_STATE: path.join(sb.dir, "registry-state.json"),
      MYRMIDON_RELEASE_POLL_SECONDS: "0",
      MYRMIDON_RELEASE_POLL_MAX: "4",
      // The verification gate is MANDATORY (OPE-13017): the publish-path
      // tests below are not about the gate itself, so they carry the
      // sandbox's default confirmed verdict; the verification-gate describe
      // block overrides this with its own files via extraEnv. Tests that
      // exercise the no-verdict refusal clear MYRMIDON_RELEASE_VERIFICATION_RESULT.
      MYRMIDON_RELEASE_VERIFICATION_RESULT: path.join(sb.dir, "verification.json"),
      // The HMAC shared secret for the verdict signature (the publish script
      // refuses to publish without it — fail closed).  Tests that exercise
      // the missing-key refusal clear this.
      MYRMIDON_RELEASE_VERIFICATION_KEY: VERIFICATION_KEY,
      // RELEASE-PUBLISH-WAIT: the fake gh's runs-state switch (absent fixtures never read
      // it; 0 = the first runs read already answers "after")
      GH_RUNS_SWITCH_AFTER: "0",
      ...extraEnv,
    },
    encoding: "utf8",
  });
  // A spawn that never ran (bash missing, ENOBUFS, a kill) leaves stdout and
  // stderr undefined; without this the assertions saw "undefinedundefined"
  // instead of the real reason. Surface the spawn error itself.
  if (result.error) throw new Error(`publish-github-release.sh did not run: ${result.error.message}`);
  return { code: result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
const mutations = (sb) => read(path.join(sb.dir, "mutations.log"));

const GREEN_RUNS = [
  run(COMMIT, ".github/workflows/myrmidon-ci-tag.yml", "success"),
  run(COMMIT, ".github/workflows/myrmidon-image.yml", "success"),
  run(COMMIT, ".github/workflows/myrmidon-dockergate.yml", "success"),
  run(COMMIT, ".github/workflows/myrmidon-fleetd.yml", "success"),
];

describe("publish-github-release.sh: release-stage gate", () => {
  it("refuses to publish when no release-stage authorization exists", () => {
    const sb = sandbox({ runs: GREEN_RUNS });
    const result = runScript(sb, "myr-v1.6.0");
    assert.notEqual(result.code, 0, "publication must require the release-stage gate");
    assert.equal(mutations(sb), "", "no GitHub release mutation is allowed");
  });
});

describe("publish-github-release.sh: checkout binding", () => {
  it("refuses publication when checkout differs from the resolved tag commit", () => {
    const sb = sandbox({ runs: GREEN_RUNS });
    fs.writeFileSync(path.join(sb.dir, "ref-tag.json"), JSON.stringify({ object: { sha: COMMIT, type: "commit" } }));
    const result = runScript(sb, "myr-v1.6.0", { extraEnv: { CHECKOUT_SHA: TAG_OBJECT } });
    assert.notEqual(result.code, 0, result.out);
    assert.match(result.out, /checkout.*does not match.*tag commit/i);
    assert.equal(mutations(sb), "");
  });

  it("preserves a conflicting release and requires a newly verified target after manual resolution", () => {
    const tag = "myr-v1.6.0";
    const existing = { [tag]: { name: "Existing", body: "do not overwrite" } };
    const sb = sandbox({ runs: GREEN_RUNS, releases: existing });
    fs.writeFileSync(path.join(sb.dir, "ref-after.json"), JSON.stringify({ object: { sha: TAG_OBJECT, type: "commit" } }));
    const moved = runScript(sb, tag);
    assert.notEqual(moved.code, 0, moved.out);
    assert.deepEqual(JSON.parse(read(path.join(sb.dir, "releases.json"))), existing);
    assert.equal(mutations(sb), "");

    // A stable but conflicting release is not permission to overwrite it.
    fs.rmSync(path.join(sb.dir, "ref-after.json"));
    const conflict = runScript(sb, tag);
    assert.notEqual(conflict.code, 0, conflict.out);
    assert.deepEqual(JSON.parse(read(path.join(sb.dir, "releases.json"))), existing);
    assert.equal(mutations(sb), "");

    // Only manual conflict resolution and a new checkout/verdict permit retry.
    fs.writeFileSync(path.join(sb.dir, "releases.json"), "{}");
    fs.writeFileSync(path.join(sb.dir, "ref-tag.json"), JSON.stringify({ object: { sha: TAG_OBJECT, type: "commit" } }));
    const stale = runScript(sb, tag);
    assert.notEqual(stale.code, 0, stale.out);
    assert.equal(mutations(sb), "");
    const verdict = { verdict: "confirmed", deployedVersion: TAG_OBJECT, checkedAt: "2026-11-13T16:00:00Z", issueId: "5f38f2aa-381b-476c-97a8-d8ba190c099b", reason: "all members present" };
    fs.writeFileSync(path.join(sb.dir, "verification.json"), JSON.stringify({ ...verdict, signature: signVerdict(verdict) }));
    const retry = runScript(sb, tag, { extraEnv: { CHECKOUT_SHA: TAG_OBJECT } });
    assert.equal(retry.code, 0, retry.out);
    assert.match(mutations(sb), /create tag=myr-v1\.6\.0/);
  });

  it("refuses all writes when the tag moves after initial resolution", () => {
    const sb = sandbox({ runs: GREEN_RUNS });
    fs.writeFileSync(path.join(sb.dir, "ref-after.json"), JSON.stringify({ object: { sha: TAG_OBJECT, type: "commit" } }));
    const result = runScript(sb, "myr-v1.6.0");
    assert.notEqual(result.code, 0, result.out);
    assert.match(result.out, /tag.*changed/i);
    assert.equal(mutations(sb), "");
  });
});

describe("publish-github-release.sh: the CI gate", () => {
  it("refuses to publish when Myrmidon CI (tag) failed for the tag commit", () => {
    const sb = sandbox({ runs: [
      run(COMMIT, ".github/workflows/myrmidon-ci-tag.yml", "failure"),
      run(COMMIT, ".github/workflows/myrmidon-image.yml", "success"),
    ] });
    const { code, out } = runScript(sb, "myr-v1.6.0");
    assert.notEqual(code, 0, out);
    assert.match(out, /Myrmidon CI \(tag\) did not succeed/);
    assert.match(out, /NOT publishing/);
    assert.equal(mutations(sb), "", "no release mutation happened");
  });

  it("refuses to publish when the board image workflow failed", () => {
    const sb = sandbox({ runs: [
      run(COMMIT, ".github/workflows/myrmidon-ci-tag.yml", "success"),
      run(COMMIT, ".github/workflows/myrmidon-image.yml", "failure"),
    ] });
    const { code, out } = runScript(sb, "myr-v1.6.0");
    assert.notEqual(code, 0, out);
    assert.match(out, /Myrmidon image \(board\) did not succeed/);
    assert.equal(mutations(sb), "", "no release mutation happened");
  });

  it("refuses to publish when a required run is missing entirely", () => {
    const sb = sandbox({ runs: [
      run(COMMIT, ".github/workflows/myrmidon-image.yml", "success"),
    ] });
    const { code, out } = runScript(sb, "myr-v1.6.0");
    assert.notEqual(code, 0, out);
    assert.match(out, /no run of Myrmidon CI \(tag\) found/);
    assert.equal(mutations(sb), "");
  });

  it("publishes when dockergate/fleetd have no run (paths-filtered), but not when they failed", () => {
    // absent: fine
    const sbOk = sandbox({ runs: [
      run(COMMIT, ".github/workflows/myrmidon-ci-tag.yml", "success"),
      run(COMMIT, ".github/workflows/myrmidon-image.yml", "success"),
    ] });
    const ok = runScript(sbOk, "myr-v1.6.0");
    assert.equal(ok.code, 0, ok.out);
    assert.match(ok.out, /no run of Myrmidon dockergate image for .+\(paths-filtered\) — accepted/);
    assert.match(ok.out, /no run of Myrmidon fleetd image for .+\(paths-filtered\) — accepted/);
    assert.match(mutations(sbOk), /create tag=myr-v1\.6\.0/);

    // failed: refuse
    const sbBad = sandbox({ runs: [
      run(COMMIT, ".github/workflows/myrmidon-ci-tag.yml", "success"),
      run(COMMIT, ".github/workflows/myrmidon-image.yml", "success"),
      run(COMMIT, ".github/workflows/myrmidon-fleetd.yml", "failure"),
    ] });
    const bad = runScript(sbBad, "myr-v1.6.0");
    assert.notEqual(bad.code, 0, bad.out);
    assert.match(bad.out, /Myrmidon fleetd image failed/);
    assert.equal(mutations(sbBad), "");
  });

  it("treats a mixed conclusion (a failed attempt among re-runs) as failure", () => {
    const sb = sandbox({ runs: [
      run(COMMIT, ".github/workflows/myrmidon-ci-tag.yml", "success"),
      run(COMMIT, ".github/workflows/myrmidon-ci-tag.yml", "failure"),
      run(COMMIT, ".github/workflows/myrmidon-image.yml", "success"),
    ] });
    const { code, out } = runScript(sb, "myr-v1.6.0");
    assert.notEqual(code, 0, out);
    assert.match(out, /Myrmidon CI \(tag\) did not succeed.*mixed/);
    assert.equal(mutations(sb), "");
  });

  // RELEASE-GATE-POLL-BUDGET: the gate's wait budget must cover a
  // tag CI run delayed far beyond the old 120-poll default by the
  // hosted-runner queue. rc.13: 9 workflows started at the tag push, the tag
  // CI completed after ~50 min (> 120 x 20 s = 40 min) and the publish died
  // at the timeout with an empty verdict 11 min before the green run landed.
  // The scenario «the run completes only after more than the old 120 polls»
  // must now publish (POLL_SECONDS is overridden to 0 in the tests, so the
  // poll count is the budget, not the wall clock).
  it("publishes when the tag CI run completes only after more than the old 120 polls (the rc.13 queue delay)", () => {
    const before = [
      run(COMMIT, ".github/workflows/myrmidon-ci-tag.yml", null, "in_progress"),
      run(COMMIT, ".github/workflows/myrmidon-image.yml", "success"),
    ];
    const after = [
      run(COMMIT, ".github/workflows/myrmidon-ci-tag.yml", "success"),
      before[1],
    ];
    const sb = sandbox({ runs: before });
    fs.writeFileSync(path.join(sb.dir, "runs-after.json"),
      JSON.stringify({ total_count: after.length, workflow_runs: after }));
    // Reads per gate poll: one for the cancelled-run pre-check, then two per
    // poll (verdict + status) while the verdict is "missing". The old default
    // budget (120) times out on poll 120, i.e. after read 1 + 2*120 + 2 = 243
    // reads. Switching after 300 reads (~poll 149) therefore lands strictly
    // between the old (120) and the new (240) budget: the same scenario must
    // time out with the old budget and publish with the raised one.
    const switchAfter = "300";
    const old = runScript(sb, "myr-v1.6.0", { extraEnv: {
      MYRMIDON_RELEASE_POLL_MAX: "120",
      GH_RUNS_SWITCH_AFTER: switchAfter,
    } });
    assert.notEqual(old.code, 0, old.out);
    assert.match(old.out, /timed out waiting for Myrmidon CI \(tag\) runs on .* after 120 polls/);
    assert.equal(mutations(sb), "");
    fs.rmSync(path.join(sb.dir, "runs-reads.count"), { force: true });
    const { code, out } = runScript(sb, "myr-v1.6.0", { extraEnv: {
      MYRMIDON_RELEASE_POLL_MAX: "240",
      GH_RUNS_SWITCH_AFTER: switchAfter,
    } });
    assert.equal(code, 0, out);
    assert.match(out, /gate: Myrmidon CI \(tag\) success/);
    assert.match(mutations(sb), /create tag=myr-v1\.6\.0/);
  });

  it("still refuses on a tag CI run that never completes, just after more polls (240, not 120)", () => {
    // The raised budget must not turn the gate into an infinite wait: with
    // the run never completing the publish refuses — after POLL_MAX polls.
    const sb = sandbox({ runs: [
      run(COMMIT, ".github/workflows/myrmidon-ci-tag.yml", null, "in_progress"),
      run(COMMIT, ".github/workflows/myrmidon-image.yml", "success"),
    ] });
    const { code, out } = runScript(sb, "myr-v1.6.0", { extraEnv: {
      MYRMIDON_RELEASE_POLL_MAX: "6",
    } });
    assert.notEqual(code, 0, out);
    assert.match(out, /timed out waiting for Myrmidon CI \(tag\) runs on .* after 6 polls/);
    assert.equal(mutations(sb), "");
  });

  // ---- RELEASE-PUBLISH-WAIT: the gate must wait for the TAG's runs, not the commit's ----

  it("waits for the board image run of the tag while it is still building, then publishes (the 1.6.1 incident)", () => {
    // The exact shape of 2026-10-04 04:40: the release commit was on main
    // (its CI + image runs completed green by 04:31, but those are
    // head_branch=main runs that build the `main`/`sha-` tags), the tag push
    // at 04:40 started the tag's own image run (head_branch=myr-v1.6.1),
    // which was still in progress. The old gate matched by head_sha only,
    // saw the green main run, skipped the wait and the digest probe failed.
    const before = [
      run(COMMIT, ".github/workflows/myrmidon-ci-tag.yml", "success"),
      run(COMMIT, ".github/workflows/myrmidon-image.yml", null, "in_progress"),
    ];
    const after = [
      before[0],
      run(COMMIT, ".github/workflows/myrmidon-image.yml", "success"),
    ];
    const sb = sandbox({ runs: before });
    fs.writeFileSync(path.join(sb.dir, "runs-after.json"),
      JSON.stringify({ total_count: after.length, workflow_runs: after }));
    const { code, out } = runScript(sb, "myr-v1.6.0", { extraEnv: { GH_RUNS_SWITCH_AFTER: "2" } });
    assert.equal(code, 0, out);
    // the wait actually happened: the gate polled before the switch
    assert.match(out, /gate: Myrmidon image \(board\) success/);
    assert.match(mutations(sb), /create tag=myr-v1\.6\.0/);
  });

  it("refuses with the tag's failure when the main-branch run of the same commit is green", () => {
    // Same layout, but the TAG's image run completed with a failure: the
    // refusal must name the tag run, not be masked by the green main run.
    const sb = sandbox({ runs: [
      run(COMMIT, ".github/workflows/myrmidon-ci-tag.yml", "success"),
      run(COMMIT, ".github/workflows/myrmidon-image.yml", "success", "completed", "main"),
      run(COMMIT, ".github/workflows/myrmidon-image.yml", "failure"),
    ] });
    const { code, out } = runScript(sb, "myr-v1.6.0");
    assert.notEqual(code, 0, out);
    assert.match(out, /Myrmidon image \(board\) did not succeed for commit/);
    assert.match(out, /NOT publishing/);
    assert.equal(mutations(sb), "");
  });

  // ---- TAG-CI (the 1.6.4 incident): the tag's own run is the ONLY source of green ----

  it("does not publish before the tag verdict, even with green CI on the same commit", () => {
    for (const branch of ["rel/1.6.6-fixes", "main"]) {
      const sb = sandbox({ runs: [
        run(COMMIT, ".github/workflows/myrmidon-ci.yml", "success", "completed", branch),
        run(COMMIT, ".github/workflows/myrmidon-image.yml", "success"),
      ] });
      const { code, out } = runScript(sb, "myr-v1.6.0");
      assert.notEqual(code, 0, out);
      assert.match(out, /no run of Myrmidon CI \(tag\) found/);
      assert.equal(mutations(sb), "");
    }
  });

  it("does not let a green branch build override a failed tag verdict", () => {
    const sb = sandbox({ runs: [
      run(COMMIT, ".github/workflows/myrmidon-ci.yml", "success", "completed", "main"),
      run(COMMIT, ".github/workflows/myrmidon-ci-tag.yml", "failure"),
      run(COMMIT, ".github/workflows/myrmidon-image.yml", "success"),
    ] });
    const { code, out } = runScript(sb, "myr-v1.6.0");
    assert.notEqual(code, 0, out);
    assert.match(out, /Myrmidon CI \(tag\) did not succeed/);
    assert.equal(mutations(sb), "");
  });

  it("a red or pull_request run of myrmidon-ci.yml does not satisfy the gate (the tag run is still required)", () => {
    for (const ci of [
      run(COMMIT, ".github/workflows/myrmidon-ci.yml", "failure", "completed", "rel/1.6.6-fixes"),
      run(COMMIT, ".github/workflows/myrmidon-ci.yml", "success", "completed", "bot/x", "pull_request"),
    ]) {
      const sb = sandbox({ runs: [ci, run(COMMIT, ".github/workflows/myrmidon-image.yml", "success")] });
      const { code, out } = runScript(sb, "myr-v1.6.0");
      assert.notEqual(code, 0, out);
      assert.match(out, /no run of Myrmidon CI \(tag\) found|timed out waiting for Myrmidon CI \(tag\)/);
      assert.equal(mutations(sb), "");
    }
  });

  it("publishes when the tag's own CI run is green even with no main-branch run at all", () => {
    // The inverse of the old main-fallback test: a green tag run is
    // sufficient by itself — the gate never looks at main.
    const sb = sandbox({ runs: GREEN_RUNS });
    const { code, out } = runScript(sb, "myr-v1.6.0");
    assert.equal(code, 0, out);
    assert.match(out, /gate: Myrmidon CI \(tag\) success/);
    assert.match(mutations(sb), /create tag=myr-v1\.6\.0/);
  });

  it("refuses to publish when the tag CI run was cancelled (the 1.6.4 shape)", () => {
    // The exact incident: main's concurrency-cancel cancelled the CI run of
    // the tag's commit; the publish must refuse LOUDLY (naming the cancelled
    // run and the workflow_dispatch recovery), not time out waiting.
    const sb = sandbox({ runs: [
      run(COMMIT, ".github/workflows/myrmidon-ci-tag.yml", "cancelled"),
      run(COMMIT, ".github/workflows/myrmidon-image.yml", "success"),
    ] });
    const { code, out } = runScript(sb, "myr-v1.6.0");
    assert.notEqual(code, 0, out);
    assert.match(out, /Myrmidon CI \(tag\) has a CANCELLED run/);
    assert.match(out, /NOT publishing/);
    assert.match(out, /workflow_dispatch/);
    assert.equal(mutations(sb), "");
  });

  it("accepts an -rc.N tag through the same tag-scoped gate", () => {
    // RC releases (myr-v1.6.5-rc.1) take the same tag-scoped gate: the CI
    // runs are matched by head_branch == the RC tag. (The body builder is
    // X.Y.Z-scoped today; the RC publish path belongs to the RC task — this
    // test pins the GATE side only.)
    const rcTag = "myr-v1.6.0-rc.1";
    const sb = sandbox({ runs: [
      run(COMMIT, ".github/workflows/myrmidon-ci-tag.yml", "success", "completed", rcTag),
      run(COMMIT, ".github/workflows/myrmidon-image.yml", "success", "completed", rcTag),
    ] });
    const { code, out } = runScript(sb, rcTag);
    assert.match(out, /gate: Myrmidon CI \(tag\) success/);
    assert.match(out, /gate: Myrmidon image \(board\) success/);
  });

  // ---- TAG-CI-RETRY (the 1.6.5 rc.13 incident): a transient gh api failure must not kill the gate ----

  it("survives a transient gh api failure while waiting for the tag CI run (the rc.13 incident)", () => {
    // The exact shape of 2026-10-08: the tag's CI run was still running when
    // one gh api read failed transiently (5xx / secondary rate limit). The
    // old gate read an EMPTY verdict, treated "" != "missing" as a completed
    // run and died with "(conclusion: )" while the CI finished success 11
    // minutes later. The gate must retry the read and keep waiting.
    const sb = sandbox({ runs: GREEN_RUNS });
    // 2 leading failed reads (fewer than MYRMIDON_RELEASE_GH_RETRIES=3):
    // the gate retries and then reads the real green runs.
    fs.writeFileSync(path.join(sb.dir, "runs-fault.json"), "2");
    const { code, out } = runScript(sb, "myr-v1.6.0", { extraEnv: {
      MYRMIDON_RELEASE_GH_RETRIES: "3",
      MYRMIDON_RELEASE_GH_RETRY_SLEEP: "0",
    } });
    assert.equal(code, 0, out);
    assert.match(out, /gate: gh api runs read failed/);
    assert.match(out, /gate: Myrmidon CI \(tag\) success/);
    assert.match(mutations(sb), /create tag=myr-v1\.6\.0/);
  });

  it("keeps waiting (missing) when the gh api failure persists beyond the retries", () => {
    // All 3 reads fail: runs_of answers "[]" -> verdict "missing" -> the
    // gate keeps WAITING instead of dying with an empty conclusion, and
    // eventually times out with the poll budget exhausted.
    const sb = sandbox({ runs: GREEN_RUNS });
    fs.writeFileSync(path.join(sb.dir, "runs-fault.json"), "99");
    const { code, out } = runScript(sb, "myr-v1.6.0", { extraEnv: {
      MYRMIDON_RELEASE_GH_RETRIES: "3",
      MYRMIDON_RELEASE_GH_RETRY_SLEEP: "0",
      MYRMIDON_RELEASE_POLL_MAX: "2",
    } });
    assert.notEqual(code, 0, out);
    assert.match(out, /gate: gh api runs read failed/);
    assert.match(out, /no run of Myrmidon CI \(tag\) found|timed out waiting for Myrmidon CI \(tag\)/);
    assert.equal(mutations(sb), "");
  });

  it("still refuses a tag that does not look like myr-vX.Y.Z[-rc.N]", () => {
    const sb = sandbox({ runs: GREEN_RUNS });
    const { code, out } = runScript(sb, "main");
    assert.notEqual(code, 0, out);
    assert.match(out, /tag must look like myr-vX\.Y\.Z/);
    assert.equal(mutations(sb), "");
  });

  it("refuses to publish when a later-queued ordinary run started while the release run is still queued", () => {
    // OPE-13002 behavioral gate: the publish refuses on a PROVEN priority
    // inversion — the tag's own CI run still has no started_at while an
    // ordinary run that queued AFTER it has factually been dispatched.
    const sb = sandbox({ runs: GREEN_RUNS });
    fs.writeFileSync(path.join(sb.dir, "queue-runs.json"), JSON.stringify({
      total_count: 2,
      workflow_runs: [
        {
          id: 101,
          name: "Myrmidon CI (tag)",
          head_branch: "myr-v1.6.0",
          status: "queued",
          created_at: "2026-11-13T10:00:00Z",
          started_at: null,
        },
        {
          id: 102,
          name: "Myrmidon CI",
          head_branch: "feature-x",
          status: "in_progress",
          created_at: "2026-11-13T10:05:00Z",
          started_at: "2026-11-13T10:06:00Z",
        },
      ],
    }));
    const { code, out } = runScript(sb, "myr-v1.6.0");
    assert.notEqual(code, 0, out);
    assert.match(out, /queue priority/);
    assert.equal(mutations(sb), "");
  });

  it("publishes with a queue response over 128 KiB and no competing runs", () => {
    const sb = sandbox({ runs: GREEN_RUNS });
    const workflow_runs = Array.from({ length: 100 }, (_, id) => ({
      id, status: "completed", name: "Myrmidon CI", display_title: "x".repeat(2048),
    }));
    const response = JSON.stringify({ total_count: workflow_runs.length, workflow_runs });
    assert.ok(Buffer.byteLength(response) > 128 * 1024);
    fs.writeFileSync(path.join(sb.dir, "queue-runs.json"), response);

    const { code, out } = runScript(sb, "myr-v1.6.0");
    assert.equal(code, 0, out);
    assert.match(out, /queue priority holds/);
    assert.match(mutations(sb), /create tag=myr-v1\.6\.0/);
  });

  it("refuses to publish when the queue-priority runs API is unreadable (fail-closed)", () => {
    // An empty body from the runs listing must NOT be a silent pass: the
    // gate cannot distinguish "no competing runs" from "API failure", so an
    // unparseable/empty answer refuses the publish (retryable, never silent).
    const sb = sandbox({ runs: GREEN_RUNS });
    fs.writeFileSync(path.join(sb.dir, "queue-runs.json"), "");
    const { code, out } = runScript(sb, "myr-v1.6.0");
    assert.notEqual(code, 0, out);
    assert.match(out, /queue priority/);
    assert.equal(mutations(sb), "");
  });

  it("publishes when the release run holds the observed dispatch order", () => {
    // The release run factually started before the later-queued ordinary run
    // started — no inversion observable; publish proceeds.
    const sb = sandbox({ runs: GREEN_RUNS });
    fs.writeFileSync(path.join(sb.dir, "queue-runs.json"), JSON.stringify({
      total_count: 2,
      workflow_runs: [
        {
          id: 101,
          name: "Myrmidon CI (tag)",
          head_branch: "myr-v1.6.0",
          status: "completed",
          conclusion: "success",
          created_at: "2026-11-13T10:00:00Z",
          started_at: "2026-11-13T10:01:00Z",
        },
        {
          id: 102,
          name: "Myrmidon CI",
          head_branch: "feature-x",
          status: "in_progress",
          created_at: "2026-11-13T10:05:00Z",
          started_at: "2026-11-13T10:07:00Z",
        },
      ],
    }));
    const { code, out } = runScript(sb, "myr-v1.6.0");
    assert.equal(code, 0, out);
    assert.match(out, /queue priority holds/);
    assert.match(mutations(sb), /create tag=myr-v1\.6\.0/);
  });
});

describe("publish-github-release.sh: the DB audit gate", () => {
  it("refuses a final tag without its versioned audit report before waiting for CI", () => {
    const sb = sandbox({ runs: GREEN_RUNS, auditReport: null });
    const { code, out } = runScript(sb, "myr-v1.6.0");
    assert.notEqual(code, 0, out);
    assert.match(out, /docs\/myrmidon\/releases\/1\.6\.0-db-audit\.md is missing/);
    assert.match(out, /OPE-401 decision registry/);
    assert.equal(mutations(sb), "");
    assert.doesNotMatch(out, /gate: Myrmidon CI/);
  });

  it("does not require an audit report for an rc tag", () => {
    const rcTag = "myr-v1.6.0-rc.1";
    const sb = sandbox({ runs: [
      run(COMMIT, ".github/workflows/myrmidon-ci-tag.yml", "success", "completed", rcTag),
      run(COMMIT, ".github/workflows/myrmidon-image.yml", "success", "completed", rcTag),
    ], auditReport: null });
    const { out } = runScript(sb, rcTag);
    assert.match(out, /gate: rc tag/);
    assert.doesNotMatch(out, /audit report .* is missing/);
  });
});

describe("publish-github-release.sh: the release body and mutations", () => {
  it("fails loudly when the CHANGELOG section is missing", () => {
    const sb = sandbox({ runs: GREEN_RUNS, changelog: "# Myrmidon changelog\n\n## 1.5.0\n\n- Old thing.\n" });
    const { code, out } = runScript(sb, "myr-v1.6.0");
    assert.notEqual(code, 0, out);
    assert.match(out, /no "## 1\.6\.0" section/i);
    assert.equal(mutations(sb), "");
  });

  it("creates the release with the CHANGELOG section and marks the previous superseded", () => {
    const sb = sandbox({
      runs: GREEN_RUNS,
      releases: { "myr-v1.5.0": { name: "Myrmidon 1.5.0", body: "old body" } },
    });
    const { code, out } = runScript(sb, "myr-v1.6.0");
    assert.equal(code, 0, out);
    const mut = mutations(sb);
    assert.match(mut, /create tag=myr-v1\.6\.0 title=Myrmidon 1\.6\.0 prerelease=0 latest=0 notes=.*New thing A\./s);
    assert.match(mut, /edit target=myr-v1\.5\.0 title=Myrmidon 1\.5\.0 \(superseded\)/);
    assert.match(mut, /check-release-support\.sh --from-tag 1\.6\.0/);
  });

  // RC-VERSIONS: a publish NEVER moves the `latest` marker — not for a final
  // tag, not for an rc. The marker moves only via promote-latest.sh.
  it("never publishes with --latest (the marker is the promote step's, not the publish's)", () => {
    const sb = sandbox({ runs: GREEN_RUNS });
    const { code, out } = runScript(sb, "myr-v1.6.0");
    assert.equal(code, 0, out);
    const mut = mutations(sb);
    assert.match(mut, /create tag=myr-v1\.6\.0 .* latest=0/);
    assert.doesNotMatch(mut, /latest=1/);
    assert.match(out, /never --latest/);
  });

  it("refuses an existing conflicting release without editing either release", () => {
    const sb = sandbox({
      runs: GREEN_RUNS,
      releases: {
        "myr-v1.6.0": { name: "Myrmidon 1.6.0", body: "stale body" },
        "myr-v1.5.0": { name: "Myrmidon 1.5.0 (superseded)", body: "old" },
      },
    });
    const { code, out } = runScript(sb, "myr-v1.6.0");
    assert.notEqual(code, 0, out);
    assert.match(out, /already exists.*NOT overwriting/);
    assert.equal(mutations(sb), "");
    assert.equal(JSON.parse(read(path.join(sb.dir, "releases.json")))["myr-v1.6.0"].body, "stale body");
  });
});

// RC-VERSIONS (owner requirement, 05.10): the release-candidate publish.
describe("publish-github-release.sh: release candidates (RC-VERSIONS)", () => {
  it("publishes an rc as a PRE-RELEASE with the rc title, the base version's notes and the rc's digests — and supersedes nothing", () => {
    const rcRuns = [
      run(COMMIT, ".github/workflows/myrmidon-ci-tag.yml", "success", "completed", "myr-v1.6.0-rc.1"),
      run(COMMIT, ".github/workflows/myrmidon-image.yml", "success", "completed", "myr-v1.6.0-rc.1"),
    ];
    const sb = sandbox({
      runs: rcRuns,
      releases: { "myr-v1.5.0": { name: "Myrmidon 1.5.0", body: "old body" } },
    });
    const { code, out } = runScript(sb, "myr-v1.6.0-rc.1");
    assert.equal(code, 0, out);
    const mut = mutations(sb);
    // pre-release, never latest, the (RC 1) title
    assert.match(mut, /create tag=myr-v1\.6\.0-rc\.1 title=Myrmidon 1\.6\.0-rc\.1 \(RC 1\) prerelease=1 latest=0/s);
    // the notes are the BASE version's changelog section
    assert.match(mut, /notes=.*New thing A\./s);
    // the digest table and manifest probe the RC's image tags
    assert.match(mut, /check-release-support\.sh --from-tag 1\.6\.0-rc\.1/);
    const upload = /upload tag=myr-v1\.6\.0-rc\.1 manifest=(.*)/.exec(mut);
    assert.ok(upload, "the manifest asset was uploaded");
    const manifest = JSON.parse(upload[1]);
    assert.equal(manifest.version, "1.6.0-rc.1");
    assert.equal(manifest.tag, "myr-v1.6.0-rc.1");
    // an rc supersedes nothing
    assert.doesNotMatch(mut, /superseded/);
    assert.match(out, /no supersede/);
  });

  it("the rc body carries the trial-run header pointing at the final tag and promote-latest.sh", () => {
    const sb = sandbox({ runs: [
      run(COMMIT, ".github/workflows/myrmidon-ci-tag.yml", "success", "completed", "myr-v1.6.0-rc.1"),
      run(COMMIT, ".github/workflows/myrmidon-image.yml", "success", "completed", "myr-v1.6.0-rc.1"),
    ] });
    const { code, out } = runScript(sb, "myr-v1.6.0-rc.1");
    assert.equal(code, 0, out);
    const mut = mutations(sb);
    assert.match(mut, /Release candidate 1 of 1\.6\.0/);
    assert.match(mut, /promote-latest\.sh/);
  });

  it("a final publish does not supersede the rc of its own version line", () => {
    const sb = sandbox({
      runs: GREEN_RUNS,
      releases: {
        "myr-v1.5.0": { name: "Myrmidon 1.5.0 (superseded)", body: "old" },
        "myr-v1.5.0-rc.1": { name: "Myrmidon 1.5.0-rc.1 (RC 1)", body: "rc body" },
      },
    });
    const { code, out } = runScript(sb, "myr-v1.6.0");
    assert.equal(code, 0, out);
    const mut = mutations(sb);
    // 1.5.0 is already superseded; the rc title must stay untouched
    assert.doesNotMatch(mut, /edit target=myr-v1\.5\.0/);
    assert.doesNotMatch(mut, /edit target=myr-v1\.5\.0-rc\.1/);
  });

  it("a final publish supersedes the previous final, not its rc", () => {
    const sb = sandbox({
      runs: GREEN_RUNS,
      releases: {
        "myr-v1.5.0": { name: "Myrmidon 1.5.0", body: "old" },
        "myr-v1.5.0-rc.2": { name: "Myrmidon 1.5.0-rc.2 (RC 2)", body: "rc body" },
      },
    });
    const { code, out } = runScript(sb, "myr-v1.6.0");
    assert.equal(code, 0, out);
    const mut = mutations(sb);
    assert.match(mut, /edit target=myr-v1\.5\.0 title=Myrmidon 1\.5\.0 \(superseded\)/);
    assert.doesNotMatch(mut, /edit target=myr-v1\.5\.0-rc\.2/);
  });

  it("refuses a tag that is neither a final nor an rc tag", () => {
    const sb = sandbox({ runs: GREEN_RUNS });
    const { code, out } = runScript(sb, "myr-v1.6.0-rc1");
    assert.notEqual(code, 0, out);
    assert.match(out, /tag must look like myr-vX\.Y\.Z or myr-vX\.Y\.Z-rc\.N/);
    assert.equal(mutations(sb), "");
  });
});

// RC-VERSIONS: promote-latest.sh — the ONLY step that moves the `latest`
// marker, and only with proof the board runs exactly this version.
describe("promote-latest.sh: latest only after the board runs it (RC-VERSIONS)", () => {
  const PROMOTE = path.join(HERE, "promote-latest.sh");

  // The fake gh here needs the API endpoints promote-latest.sh reads; the
  // publish fake answers only /git/ref|/git/tags + release — good enough:
  // promote-latest.sh also reads /compare, so extend the fake inline.
  const FAKE_GH_PROMOTE = `#!/usr/bin/env bash
echo "gh $*" >> "$SANDBOX/calls.log"
set -euo pipefail
sub="$1"; shift
case "$sub" in
  api)
    url=""; jq_filter=""
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --jq) shift; jq_filter="$1" ;;
        -*) ;;
        *) if [ -z "$url" ]; then url="$1"; fi ;;
      esac
      shift
    done
    case "$url" in
      *"/git/ref/tags/"*)
        if [ -f "$SANDBOX/ref-tag.json" ]; then body="$(cat "$SANDBOX/ref-tag.json")"; else echo "not found" >&2; exit 1; fi ;;
      *"/git/tags/"*) body="$(cat "$SANDBOX/tag-object.json")" ;;
      *"/compare/"*) body="$(cat "$SANDBOX/compare.json")" ;;
      *) body="{}" ;;
    esac
    if [ -n "$jq_filter" ]; then jq -r "$jq_filter" <<<"$body"; else printf '%s\\n' "$body"; fi ;;
  release)
    verb="$1"; shift
    tag=""; jq_filter=""; latest=0
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --latest) latest=1 ;;
        --json) shift ;;
        --jq) shift; jq_filter="$1" ;;
        --repo) shift ;;
        myr-v*) tag="$1" ;;
      esac
      shift
    done
    case "$verb" in
      view)
        if jq -e --arg t "$tag" 'has($t)' "$SANDBOX/releases.json" >/dev/null; then
          if [ -n "$jq_filter" ]; then
            jq -r --arg t "$tag" '.[$t] | '"$jq_filter" "$SANDBOX/releases.json"
          else
            jq --arg t "$tag" '{name: .[$t].name, isPrerelease: (.[$t].isPrerelease // false), isLatest: (.[$t].isLatest // false)}' "$SANDBOX/releases.json"
          fi
        else
          echo "release not found: $tag" >&2; exit 1
        fi ;;
      edit)
        printf 'edit target=%s latest=%s\\n' "$tag" "$latest" >> "$SANDBOX/mutations.log"
        if [ "$latest" = "1" ]; then
          jq --arg t "$tag" '.[$t].isLatest = true' "$SANDBOX/releases.json" > "$SANDBOX/releases.json.tmp"
          mv "$SANDBOX/releases.json.tmp" "$SANDBOX/releases.json"
        fi ;;
    esac ;;
  *) echo "unexpected gh subcommand: $sub" >&2; exit 1 ;;
esac`;

  const FAKE_CURL = `#!/usr/bin/env bash
# fake curl: answers the board health URL from $SANDBOX/health.json
echo "curl $*" >> "$SANDBOX/calls.log"
cat "$SANDBOX/health.json"`;

  function promoteSandbox({ releases = {}, compare = { status: "identical", ahead_by: 0 }, health = { status: "ok", version: "1.6.0", commit: COMMIT }, verifyReport } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "myrmidon-promote-"));
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "gh"), FAKE_GH_PROMOTE, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, "curl"), FAKE_CURL, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, "releases.json"), JSON.stringify(releases));
    fs.writeFileSync(path.join(dir, "compare.json"), JSON.stringify(compare));
    fs.writeFileSync(path.join(dir, "health.json"), JSON.stringify(health));
    fs.writeFileSync(path.join(dir, "ref-tag.json"), JSON.stringify({ object: { sha: TAG_OBJECT, type: "tag" } }));
    fs.writeFileSync(path.join(dir, "tag-object.json"), JSON.stringify({ object: { sha: COMMIT, type: "commit" } }));
    fs.writeFileSync(path.join(dir, "calls.log"), "");
    fs.writeFileSync(path.join(dir, "mutations.log"), "");
    if (verifyReport !== undefined) {
      fs.writeFileSync(path.join(dir, "verify-on-prod.json"), JSON.stringify(verifyReport));
    } else {
      // The default sandbox carries a passing report for myr-v1.6.0 so the
      // pre-existing cases keep exercising the health/tag gates.
      fs.writeFileSync(path.join(dir, "verify-on-prod.json"), JSON.stringify({
        version: "1.6.0",
        label: "1.6",
        verified: true,
        checks: [{ name: "production-version", verified: true }, { name: "release-tasks", verified: true }],
        tasks: [{ identifier: "OPE-1", title: "task", status: "done", verified: true }],
      }));
    }
    return { dir, bin };
  }

  function runPromote(sb, args) {
    const result = spawnSync("bash", [PROMOTE, ...args], {
      cwd: sb.dir,
      env: {
        ...process.env,
        BASH_ENV: "",
        PATH: `${sb.bin}:${process.env.PATH}`,
        SANDBOX: sb.dir,
        GITHUB_REPOSITORY: REPO,
      },
      encoding: "utf8",
    });
    if (result.error) throw new Error(`promote-latest.sh did not run: ${result.error.message}`);
    return { code: result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  }

  const FINAL_RELEASE = { "myr-v1.6.0": { name: "Myrmidon 1.6.0", isPrerelease: false, isLatest: false } };

  const REPORT = (sb) => path.join(sb.dir, "verify-on-prod.json");

  it("marks the release Latest when the board runs exactly this version and every release task verified", () => {
    const sb = promoteSandbox({ releases: FINAL_RELEASE });
    const { code, out } = runPromote(sb, ["--tag", "myr-v1.6.0", "--health-url", "http://board/api/health", "--verify-on-prod-report", REPORT(sb)]);
    assert.equal(code, 0, out);
    assert.match(mutations(sb), /edit target=myr-v1\.6\.0 latest=1/);
    assert.match(out, /now the Latest release/);
  });

  it("refuses without the VERIFY-ON-PROD report (health alone is not task proof)", () => {
    const sb = promoteSandbox({ releases: FINAL_RELEASE });
    const { code, out } = runPromote(sb, ["--tag", "myr-v1.6.0", "--health-url", "http://board/api/health"]);
    assert.notEqual(code, 0, out);
    assert.match(out, /--verify-on-prod-report is required/);
    assert.equal(mutations(sb), "", "the marker must not move");
  });

  it("refuses a report whose release tasks are not all verified", () => {
    const sb = promoteSandbox({
      releases: FINAL_RELEASE,
      verifyReport: {
        version: "1.6.0",
        label: "1.6",
        verified: false,
        checks: [{ name: "production-version", verified: true }, { name: "release-tasks", verified: false }],
        tasks: [{ identifier: "OPE-1", title: "task", status: "done", verified: true }, { identifier: "OPE-2", title: "task two", status: "in_progress", verified: false }],
      },
    });
    const { code, out } = runPromote(sb, ["--tag", "myr-v1.6.0", "--health-url", "http://board/api/health", "--verify-on-prod-report", REPORT(sb)]);
    assert.notEqual(code, 0, out);
    assert.match(out, /not a passing report/);
    assert.equal(mutations(sb), "", "the marker must not move");
  });

  it("refuses a report for another version", () => {
    const sb = promoteSandbox({
      releases: FINAL_RELEASE,
      verifyReport: {
        version: "1.5.0",
        label: "1.5",
        verified: true,
        checks: [{ name: "production-version", verified: true }, { name: "release-tasks", verified: true }],
        tasks: [{ identifier: "OPE-1", title: "task", status: "done", verified: true }],
      },
    });
    const { code, out } = runPromote(sb, ["--tag", "myr-v1.6.0", "--health-url", "http://board/api/health", "--verify-on-prod-report", REPORT(sb)]);
    assert.notEqual(code, 0, out);
    assert.match(out, /not a passing report/);
    assert.equal(mutations(sb), "");
  });

  it("refuses when the production board runs another version", () => {
    const sb = promoteSandbox({ releases: FINAL_RELEASE, health: { status: "ok", version: "1.5.0", commit: COMMIT } });
    const { code, out } = runPromote(sb, ["--tag", "myr-v1.6.0", "--health-url", "http://board/api/health", "--verify-on-prod-report", REPORT(sb)]);
    assert.notEqual(code, 0, out);
    assert.match(out, /board runs version 1\.5\.0, not 1\.6\.0/);
    assert.equal(mutations(sb), "", "the marker must not move");
  });

  it("refuses a release candidate tag (an rc is the trial run, never Latest)", () => {
    const sb = promoteSandbox({ releases: { "myr-v1.6.0-rc.1": { name: "Myrmidon 1.6.0-rc.1 (RC 1)", isPrerelease: true } } });
    const { code, out } = runPromote(sb, ["--tag", "myr-v1.6.0-rc.1", "--health-url", "http://board/api/health", "--verify-on-prod-report", REPORT(sb)]);
    assert.notEqual(code, 0, out);
    assert.match(out, /only a final release tag/);
    assert.equal(mutations(sb), "");
  });

  it("refuses a pre-release release object", () => {
    const sb = promoteSandbox({ releases: { "myr-v1.6.0": { name: "Myrmidon 1.6.0", isPrerelease: true } } });
    const { code, out } = runPromote(sb, ["--tag", "myr-v1.6.0", "--health-url", "http://board/api/health", "--verify-on-prod-report", REPORT(sb)]);
    assert.notEqual(code, 0, out);
    assert.match(out, /is a pre-release/);
    assert.equal(mutations(sb), "");
  });

  it("refuses when the release commit is not on main", () => {
    const sb = promoteSandbox({ releases: FINAL_RELEASE, compare: { status: "ahead", ahead_by: 2 } });
    const { code, out } = runPromote(sb, ["--tag", "myr-v1.6.0", "--health-url", "http://board/api/health", "--verify-on-prod-report", REPORT(sb)]);
    assert.notEqual(code, 0, out);
    assert.match(out, /not on main/);
    assert.equal(mutations(sb), "");
  });

  it("is idempotent: a release that is already Latest is left alone", () => {
    const sb = promoteSandbox({ releases: { "myr-v1.6.0": { name: "Myrmidon 1.6.0", isPrerelease: false, isLatest: true } } });
    const { code, out } = runPromote(sb, ["--tag", "myr-v1.6.0", "--health-url", "http://board/api/health", "--verify-on-prod-report", REPORT(sb)]);
    assert.equal(code, 0, out);
    assert.match(out, /already Latest/);
    assert.equal(mutations(sb), "");
  });

  it("refuses without a board health URL (no proof, no promotion)", () => {
    const sb = promoteSandbox({ releases: FINAL_RELEASE });
    const env = { ...process.env };
    delete env.MYRMIDON_PROD_HEALTH_URL; delete env.HEALTH_URL; delete env.MYRMIDON_PROD_HEALTH_TOKEN_FILE; delete env.HEALTH_TOKEN_FILE;
    const result = spawnSync("bash", [PROMOTE, "--tag", "myr-v1.6.0", "--verify-on-prod-report", REPORT(sb)], {
      cwd: sb.dir,
      env: { ...env, BASH_ENV: "", PATH: `${sb.bin}:${process.env.PATH}`, SANDBOX: sb.dir, GITHUB_REPOSITORY: REPO },
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    assert.match(`${result.stdout}${result.stderr}`, /no production board health URL/);
    assert.equal(mutations(sb), "");
  });

  it("sends the board API key as ONE Authorization: Bearer header (token trimmed), and none without a token file", () => {
    const sb = promoteSandbox({ releases: FINAL_RELEASE });
    const tokenFile = path.join(sb.dir, "token");
    fs.writeFileSync(tokenFile, "  abc123\n");
    const withToken = runPromote(sb, ["--tag", "myr-v1.6.0", "--health-url", "http://board/api/health", "--health-token-file", tokenFile, "--verify-on-prod-report", REPORT(sb)]);
    assert.equal(withToken.code, 0, withToken.out);
    assert.match(read(path.join(sb.dir, "calls.log")), /^curl -fsS --max-time 30 -H Authorization: Bearer abc123 http:\/\/board\/api\/health$/m);

    const sb2 = promoteSandbox({ releases: FINAL_RELEASE });
    const noToken = runPromote(sb2, ["--tag", "myr-v1.6.0", "--health-url", "http://board/api/health", "--verify-on-prod-report", REPORT(sb2)]);
    assert.equal(noToken.code, 0, noToken.out);
    assert.doesNotMatch(read(path.join(sb2.dir, "calls.log")), /Authorization/);

    const sb3 = promoteSandbox({ releases: FINAL_RELEASE });
    const empty = path.join(sb3.dir, "empty");
    fs.writeFileSync(empty, "\n");
    const bad = runPromote(sb3, ["--tag", "myr-v1.6.0", "--health-url", "http://board/api/health", "--health-token-file", empty, "--verify-on-prod-report", REPORT(sb3)]);
    assert.notEqual(bad.code, 0);
    assert.match(bad.out, /token file is empty/);
    assert.equal(mutations(sb3), "");
  });

  it("--skip-health-check moves the marker with a loud warning (rehearsed promotions only; the task report is still required)", () => {
    const sb = promoteSandbox({ releases: FINAL_RELEASE, health: { status: "ok", version: "9.9.9", commit: COMMIT } });
    const { code, out } = runPromote(sb, ["--tag", "myr-v1.6.0", "--skip-health-check", "--verify-on-prod-report", REPORT(sb)]);
    assert.equal(code, 0, out);
    assert.match(out, /WARNING: --skip-health-check/);
    assert.match(mutations(sb), /edit target=myr-v1\.6\.0 latest=1/);
  });
});

// RELEASE-PUBLISH-WAIT: the workflow must prefer the typed tag input over ref_name. A
// workflow_dispatch from a branch sets github.ref_name to that branch
// (e.g. "main"); with "ref_name || inputs.tag" the typed tag was overridden
// and the publish died with "tag must look like myr-vX.Y.Z (got: main)".
describe("myrmidon-release.yml: the tag input wins over ref_name", () => {
  const HERE = path.dirname(fileURLToPath(import.meta.url));
  const WORKFLOW = path.join(HERE, "..", "..", "..", ".github", "workflows", "myrmidon-release.yml");
  const workflow = fs.readFileSync(WORKFLOW, "utf8");

  it("every tag reference resolves the workflow_dispatch input first", () => {
    const tagRefs = [...workflow.matchAll(/\$\{\{ ([^}]+) \}\}/g)]
      .map((m) => m[1])
      .filter((expr) => expr.includes("inputs.tag") || expr.includes("github.ref_name"));
    assert.ok(tagRefs.length >= 3, "checkout ref, TAG env and the concurrency group all use the tag");
    for (const expr of tagRefs) {
      assert.equal(
        expr, "inputs.tag || github.ref_name",
        `the tag expression must be "inputs.tag || github.ref_name" (got: "${expr}") — a workflow_dispatch from a branch must not override the typed tag`,
      );
    }
    assert.doesNotMatch(workflow, /github\.ref_name \|\| inputs\.tag/);
  });

  it("declares the tag input as required", () => {
    assert.match(workflow, /tag:\s*\n\s+description:[^\n]+\n\s+required: true/);
  });

  it("isolates RC artifact preparation from verdict fetch, publication and freeze writes", () => {
    const prepare = workflow.split("\n  prepare-rc:\n")[1]?.split("\n  publish:\n")[0];
    assert.ok(prepare);
    assert.match(prepare, /github\.event_name == 'workflow_dispatch' && inputs\.prepare_rc/);
    assert.match(prepare, /\.head_sha == \$sha and \.head_branch == \$tag/);
    assert.match(prepare, /\.conclusion == "success"/);
    assert.match(prepare, /release-manifest\.sh .*--expect-tag .*--expect-commit[\s\S]*upload-artifact@/);
    assert.doesNotMatch(prepare, /:\s*write|secrets\.|fetch-release-verdict|publish-github-release\.sh/);
    assert.match(workflow, /\n  publish:\n[\s\S]*?if: [^\n]+!inputs\.prepare_rc/);
    assert.match(workflow, /\n  freeze:\n[\s\S]*?if: [^\n]+!inputs\.prepare_rc/);
  });

  // RELEASE-GATE-POLL-BUDGET: the publish job raises the gate's
  // poll budget so a tag CI run delayed by the tag-push runner queue
  // (rc.13: ~50 min against the 40-min default) is waited out instead of
  // timing out with an empty verdict.
  it("raises the gate wait budget for the tag CI queue delay (MYRMIDON_RELEASE_POLL_MAX)", () => {
    assert.match(workflow, /MYRMIDON_RELEASE_POLL_MAX: "240"/);
    // The budget (20 s x 240 = 80 min) must stay inside the job's own timeout.
    assert.match(workflow, /timeout-minutes: 90/);
  });

  // VERIFY-ON-PROD (OPE-13017 review): the publish script refuses without the
  // shared HMAC secret, so the workflow MUST wire it from the repo secrets.
  it("wires the verification signature secret into the publish step", () => {
    assert.match(workflow, /MYRMIDON_RELEASE_VERIFICATION_KEY: \$\{\{ secrets\.MYRMIDON_RELEASE_VERIFICATION_KEY \}\}/);
  });

  // OPE-13017: the workflow must PRODUCE the signed verdict file, not only
  // verify it: a step runs the fetch CLI against the production board and
  // hands the file to the publish step via MYRMIDON_RELEASE_VERIFICATION_RESULT.
  it("fetches the signed verdict from the board before publishing", () => {
    assert.match(
      workflow,
      /node scripts\/myrmidon\/release\/fetch-release-verdict\.mjs/,
      "the workflow must call the fetch CLI to obtain the signed verdict",
    );
    assert.match(
      workflow,
      /MYRMIDON_RELEASE_VERIFICATION_RESULT=\$RUNNER_TEMP\/release-verification\.json/,
      "the fetched verdict file must be handed to the publish step via MYRMIDON_RELEASE_VERIFICATION_RESULT",
    );
    assert.match(
      workflow,
      /PAPERCLIP_API_KEY: \$\{\{ secrets\.PAPERCLIP_API_KEY \}\}/,
      "the fetch step must be authenticated against the production board",
    );
    // The fetch step must run before the publish step.
    const fetchIdx = workflow.indexOf("fetch-release-verdict.mjs");
    const publishIdx = workflow.indexOf("Publish the GitHub Release");
    assert.ok(fetchIdx !== -1 && publishIdx !== -1 && fetchIdx < publishIdx,
      "fetch step must precede the publish step");
  });
});

// TAG-CI (the 1.6.4 incident): the tag has its own un-cancellable CI run
// and the publish gate takes its green from it alone.
describe("myrmidon-ci-tag.yml: the tag CI is a separate un-cancellable run", () => {
  const TAG_WORKFLOW = path.join(HERE, "..", "..", "..", ".github", "workflows", "myrmidon-ci-tag.yml");
  const workflow = fs.readFileSync(TAG_WORKFLOW, "utf8");

  it("triggers on release tags (including -rc.N) and workflow_dispatch", () => {
    assert.match(workflow, /on:\s*\n\s+push:\s*\n\s+tags:\s*\n\s+- "myr-v\*\.\*\.\*"/);
    assert.match(workflow, /workflow_dispatch:/);
  });

  it("has its own concurrency group keyed by the tag with cancel-in-progress: false", () => {
    assert.match(workflow, /group: myrmidon-ci-tag-\$\{\{ inputs\.tag \|\| github\.ref_name \}\}/);
    assert.match(workflow, /cancel-in-progress: false/);
    // A main push must never share the group: the group expression carries
    // no pull_request number / branch ref from the main CI.
    assert.doesNotMatch(workflow, /group: myrmidon-ci-\$\{\{ github\.event/);
  });

  it("keeps the full-tier lanes of myrmidon-ci.yml (typecheck, build, tests, checks, dockergate, fleetd)", () => {
    for (const lane of ["typecheck:", "build:", "tests:", "tests-other:", "tests-runner:", "checks:", "fleetd:", "dockergate:", "ci-result:"]) {
      assert.match(workflow, new RegExp(`^  ${lane}`, "m"), `lane ${lane} missing`);
    }
    // every lane is mandatory for the result: nothing may skip
    assert.match(workflow, /all\(to_entries\[\]; \.value\.result == "success"\)/);
  });

  it("reuses the green branch CI run of the same commit: first job decides, lanes are gated, CI result honours the mode (CI-TAG-REUSE-BRANCH-RUN)", () => {
    assert.match(workflow, /\njobs:\n  reuse-check:/);
    assert.match(workflow, /tag-ci-reuse\.mjs/);
    for (const lane of ["typecheck", "build", "tests", "tests-other", "tests-runner", "checks", "fleetd", "dockergate"]) {
      const m = workflow.match(new RegExp(`\\n  ${lane}:\\n(?:    #[^\\n]*\\n)*    name: [^\\n]*\\n    needs: \\[reuse-check\\]\\n    if: \\$\\{\\{ needs\\.reuse-check\\.outputs\\.mode == 'full' \\}\\}`));
      assert.ok(m, `lane ${lane} must need reuse-check and run only in full mode`);
    }
    assert.match(workflow, /needs: \[reuse-check, typecheck,/);
    assert.match(workflow, /\.\["reuse-check"\]\.result == "success"/);
    assert.match(workflow, /\.\["reuse-check"\]\.outputs\.mode == "reuse"/);
  });

  it("workflow_dispatch checks out the typed tag (the 1.6.4 manual re-run path)", () => {
    const checkouts = [...workflow.matchAll(/ref: \$\{\{ ([^}]+) \}\}/g)].map((m) => m[1]);
    assert.ok(checkouts.length >= 3, "every lane's checkout resolves the tag");
    for (const expr of new Set(checkouts)) {
      assert.equal(expr, "inputs.tag || ''");
    }
  });

  it("OPE-13002: the CI result latency gate derives the job set from the workflow via release-jobs.mjs, not hardcoded names", () => {
    // The latency check must import the build job set from release-jobs.mjs
    // (single source of truth) instead of listing job names inline.
    assert.match(workflow, /release-jobs\.mjs/);
    assert.doesNotMatch(workflow, /name == "typecheck" or\s*\n\s*\.name == "build" or/);
  });

  it("OPE-13002: the latency gate reads the executing workflow SHA, not the checkout target", () => {
    assert.match(workflow, /WORKFLOW_SHA: \$\{\{ github\.workflow_sha \}\}/);
    assert.match(workflow, /contents\/\.github\/workflows\/myrmidon-ci-tag\.yml\?ref=\$WORKFLOW_SHA/);
    const gate = workflow.split("  ci-result:")[1];
    assert.doesNotMatch(gate, /actions\/checkout@/);
  });

  it("OPE-13002: the CI result job cross-checks the observed jobs against the expected build set (fail closed)", () => {
    // gateState() must run inside the gate: a lane the workflow declares but
    // the run does not contain means the workflow file is not the one this
    // build started from — the gate must fail closed, not silently degrade.
    assert.match(workflow, /gateState\(build, observed\)/);
    assert.match(workflow, /build jobs missing from this run/);
  });

  it("OPE-13002: the CI result job monitors release build queue priority by observed dispatch order", () => {
    // The queue-priority step must judge priority from FACTUAL dispatch
    // order (started_at recorded by the dispatcher), not from an assumed
    // created_at sort of the API array (the API documents no ordering). It
    // feeds every pending run of the two release CI workflows into
    // observedPriorityViolations and fails closed on a proven inversion — a
    // later-queued ordinary run already started while the release run has
    // not. It must not judge unrelated workflows.
    assert.match(workflow, /Verify release build queue priority/);
    assert.match(workflow, /observedPriorityViolations/);
    assert.doesNotMatch(workflow, /created_at\.localeCompare/);
    assert.doesNotMatch(workflow, /priorityViolations\(/);
    assert.doesNotMatch(workflow, /queueViolations\(queued\)/);
  });

  it("OPE-13002: the changelog gate enforces only for a real release-tag ref, so a verification dispatch on a commit SHA can go green", () => {
    // A workflow_dispatch pointed at a commit SHA runs this full tag CI on
    // that exact head (every lane, including the matrix/other/runner test
    // tiers the PR workflow skips). Such a run is not a release and has no
    // folded "## X.Y.Z" section, so the release changelog gate must skip it
    // instead of failing it. A real release-tag ref still fails without its
    // section: the gate keeps enforcing via the myr-v*.*.* case, and the
    // publish gate independently refuses any myr-v tag without one.
    assert.match(workflow, /case "\$TAG" in\s*\n\s*myr-v\*\.\*\.\*\) ;;/);
    assert.match(workflow, /Not a release-tag ref/);
    // The release-tag ref must still be judged by the release changelog gate.
    assert.match(workflow, /version="\$\{TAG#myr-v\}"/);
    assert.match(workflow, /collect-fragments\.mjs --version "\$version" --check/);
    // The dispatch input documents the SHA verification path.
    assert.match(workflow, /commit SHA to verify this tag CI on an exact head/);
  });
});

describe("myrmidon-ci.yml: release runs hold queue priority via the priority runner pool", () => {
  const MAIN_WORKFLOW = path.join(HERE, "..", "..", "..", ".github", "workflows", "myrmidon-ci.yml");
  const mainWorkflow = fs.readFileSync(MAIN_WORKFLOW, "utf8");

  it("the plan job routes release runs to the priority runner pool ahead of queued ordinary runs", () => {
    // OPE-13002: the release-build queue priority is ENFORCED by runner
    // labels — the plan job (the entry job every other lane waits on) starts
    // on vars.CI_RUNNER_PRIORITY whenever the run is a release run (the same
    // predicate as the concurrency group's release- prefix and the plan
    // step's is_release). Ordinary runs never receive this label.
    assert.match(mainWorkflow, /plan:/);
    assert.match(
      mainWorkflow,
      /CI_RUNNER_PRIORITY && \(github\.ref == 'refs\/heads\/main'/
    );
    // The heavy lanes already follow plan.outputs.is_release to the priority
    // pool; without the plan job itself starting there the priority is moot.
    assert.match(mainWorkflow, /needs\.plan\.outputs\.is_release == 'true'\)\s*&&\s*fromJSON\(vars\.CI_RUNNER_PRIORITY/);
  });
});

describe("publish-github-release.sh: the gate takes its green from the tag CI workflow", () => {
  it("waits on myrmidon-ci-tag.yml, not myrmidon-ci.yml", () => {
    assert.match(SCRIPT_TEXT, /wait_for "\.github\/workflows\/myrmidon-ci-tag\.yml" must "Myrmidon CI \(tag\)"/);
    assert.doesNotMatch(SCRIPT_TEXT, /wait_for "\.github\/workflows\/myrmidon-ci\.yml"/);
  });

  it("refuses a cancelled tag CI run before waiting", () => {
    assert.match(SCRIPT_TEXT, /refuse_if_cancelled "\.github\/workflows\/myrmidon-ci-tag\.yml"/);
    assert.match(SCRIPT_TEXT, /CANCELLED run/);
  });

  it("never matches main-branch runs (no main fallback in the run selectors)", () => {
    assert.doesNotMatch(SCRIPT_TEXT, /branch_match_expr "\$tag" main/);
  });

  it("accepts -rc.N tags", () => {
    assert.match(SCRIPT_TEXT, /\^myr-v\(\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+\)\(-rc\\\.\(\[0-9\]\+\)\)\?\$/);
  });
});

describe("release-body.mjs: body construction", () => {

  it("extracts the X.Y.Z section and stops at the next heading", () => {
    const section = extractChangelogSection(CHANGELOG, "1.5.0");
    assert.equal(section, "- Old thing.");
    const section6 = extractChangelogSection(CHANGELOG, "1.6.0");
    assert.match(section6, /New thing A\./);
    assert.doesNotMatch(section6, /Old thing/);
  });

  it("returns null for a missing section and for an empty one", () => {
    assert.equal(extractChangelogSection(CHANGELOG, "9.9.9"), null);
    assert.equal(extractChangelogSection("## 1.6.0\n\n## 1.5.0\n", "1.6.0"), null);
  });

  it("derives the superseded version (patch, minor, floor)", () => {
    assert.equal(previousMinorPatch("1.5.2"), "1.5.1");
    assert.equal(previousMinorPatch("1.5.0"), "1.4.0");
    assert.equal(previousMinorPatch("1.6.0"), "1.5.0");
    assert.equal(previousMinorPatch("2.0.0"), null);
  });

  it("builds the body: deploy line with the upgrade anchor, notes, digest table", () => {
    const a64 = "a".repeat(64);
    const b64 = "b".repeat(64);
    const body = buildBody({
      version: "1.6.0",
      previous: "1.5.0",
      section: "- New thing A.",
      digestRows: [
        `| board | \`ghcr.io/itkadr-git/myrmidon@sha256:${a64}\` |`,
        `| bot | \`ghcr.io/itkadr-git/myrmidon-hermes@sha256:${b64}\` |`,
      ],
    });
    assert.match(body, /Myrmidon 1\.6\.0 replaces 1\.5\.0\./);
    assert.match(body, /Deploy the board, the release component images \(dockergate, fleetd\) and the bot images from this tag together/);
    assert.match(body, /"Upgrading from 1\.5\.0 to 1\.6\.0"/);
    assert.match(body, /docs\/myrmidon\/deploy\.md/);
    assert.match(body, /- New thing A\./);
    assert.match(body, /## Component images \(digests\)/);
    assert.match(body, /board \| `ghcr\.io\/itkadr-git\/myrmidon@sha256:a{64}`/);
    assert.match(body, /check-release-support\.sh --from-tag 1\.6\.0/);
    // no private addresses, no token-shaped strings
    assert.doesNotMatch(body, /(?<!\d)(?:10|192|172)\.\d+\.\d+\.\d+(?!\d)/);
  });

  it("condenses a notes section over GitHub's limit to its entry headings (the 1.6.6-rc.1 publish)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-body-condense-"));
    fs.mkdirSync(path.join(dir, "docs/myrmidon/changes"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "docs/myrmidon/changes/huge.md"),
      `## changelog-en\n\n### Huge entry\n\n- ${"x".repeat(130000)}\n`,
    );
    const registryState = {
      myrmidon: `sha256:${"a".repeat(64)}`, "myrmidon-dockergate": `sha256:${"b".repeat(64)}`,
      "myrmidon-fleetd": `sha256:${"c".repeat(64)}`, "myrmidon-hermes": `sha256:${"d".repeat(64)}`,
    };
    fs.writeFileSync(path.join(dir, "registry-state.json"), JSON.stringify(registryState));
    fs.writeFileSync(path.join(dir, "docs/myrmidon/CHANGELOG.md"), "# Changelog\n");
    const r = spawnSync("node", [BUILDER, "--registry-state", path.join(dir, "registry-state.json"), "1.6.5-rc.6"], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.length <= 125000);
    assert.match(r.stdout, /^- Huge entry$/m);
    assert.match(r.stdout, /docs\/myrmidon\/CHANGELOG\.md/);
    assert.doesNotMatch(r.stdout, /x{1000}/);
    assert.match(r.stderr, /publishing the entry headings/);
  });

  it("refuses a body over GitHub's 125000-character limit before publish (the 1.6.5-rc.6 422)", () => {
    // An rc body collects every pending change fragment; a long release
    // window overruns GitHub's release-body limit and `gh release create`
    // dies with HTTP 422 after all gates passed. The builder must refuse
    // first, naming the limit and the byte count.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-body-limit-"));
    fs.mkdirSync(path.join(dir, "docs/myrmidon/changes"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "docs/myrmidon/changes/huge.md"),
      `## changelog-en\n\n### ${"Huge heading ".repeat(11000)}\n\n- entry\n`,
    );
    const registryState = {
      myrmidon: `sha256:${"a".repeat(64)}`, "myrmidon-dockergate": `sha256:${"b".repeat(64)}`,
      "myrmidon-fleetd": `sha256:${"c".repeat(64)}`, "myrmidon-hermes": `sha256:${"d".repeat(64)}`,
    };
    fs.writeFileSync(path.join(dir, "registry-state.json"), JSON.stringify(registryState));
    fs.writeFileSync(path.join(dir, "docs/myrmidon/CHANGELOG.md"), "# Changelog\n");
    const r = spawnSync("node", [BUILDER, "--registry-state", path.join(dir, "registry-state.json"), "1.6.5-rc.6"], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.equal(r.status, 1, `expected a refusal, got: ${r.stdout.slice(0, 200)}`);
    assert.match(r.stderr, /125000/);
    assert.match(r.stderr, /body is too long|characters/);
  });
});

describe("release-body.mjs: digest resolution (injected fetch)", () => {

  const registryFetch = (digests) => async (url, init) => {
    if (url.startsWith("https://ghcr.io/token")) {
      return { ok: true, json: async () => ({ token: "anonymous" }) };
    }
    const repo = /\/v2\/itkadr-git\/([^/]+)\//.exec(url)[1];
    const digest = digests[repo];
    if (!digest) return { ok: false };
    return {
      ok: true,
      headers: { get: (name) => (name.toLowerCase() === "docker-content-digest" ? digest : null) },
    };
  };

  it("resolves every component digest, one anonymous token per repository", () => {
    const tokenUrls = [];
    const fetchImpl = async (url, init) => {
      if (url.startsWith("https://ghcr.io/token")) {
        tokenUrls.push(url);
        return { ok: true, json: async () => ({ token: "anonymous" }) };
      }
      const repo = /\/v2\/itkadr-git\/([^/]+)\//.exec(url)[1];
      return {
        ok: true,
        headers: { get: () => `sha256:${repo.length.toString(16).padStart(64, "c")}` },
      };
    };
    return componentDigests("1.6.0", { fetchImpl }).then(({ rows, missing }) => {
      assert.deepEqual(missing, []);
      // 4 required components plus the 2 optional bot variants (hermes-dev, hermes-node)
      assert.equal(rows.length, 6);
      assert.match(rows[0], /board/);
      assert.match(rows.join("\n"), /hermes-dev/);
      // one token request per repository (6 scopes)
      assert.equal(tokenUrls.length, 6);
    });
  });

  it("reports the missing components instead of publishing partial digests", () => {
    const fetchImpl = registryFetch({ myrmidon: `sha256:${"a".repeat(64)}`, "myrmidon-hermes": `sha256:${"b".repeat(64)}` });
    return componentDigests("1.6.0", { fetchImpl }).then(({ rows, missing }) => {
      assert.deepEqual(missing, ["dockergate", "fleetd"]);
      assert.equal(rows.length, 2);
    });
  });

  it("a registry error resolves to null (fail-closed), not a crash", () => {
    const fetchImpl = async () => { throw new Error("network down"); };
    return componentDigest("myrmidon", "1.6.0", { fetchImpl }).then((d) => {
      assert.equal(d, null);
    });
  });
});

describe("release manifest (release-components.json)", () => {
  it("prepares an RC without notes or a Release; installer checks identity, completeness and provenance before the publish gate", () => {
    const sb = sandbox();
    const version = "99.0.0-rc.23";
    const tag = `myr-v${version}`;
    const file = path.join(sb.dir, MANIFEST_NAME);
    const statePath = path.join(sb.dir, "registry-state.json");
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    const prep = () => spawnSync(process.execPath, [BUILDER, "--prepare-rc", version,
      "--commit", COMMIT, "--manifest-out", file, "--registry-state", statePath],
    { cwd: sb.dir, encoding: "utf8" });
    const prepared = prep();
    assert.equal(prepared.status, 0, prepared.stderr);
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(path.join(sb.bin, "docker"), `#!/usr/bin/env node
const fs = require('node:fs');
const [buildx, imagetools, inspect, ref, format, template] = process.argv.slice(2);
if (buildx !== 'buildx' || imagetools !== 'imagetools' || inspect !== 'inspect' || format !== '--format') process.exit(1);
const state = JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}));
const m = /^ghcr\\.io\\/itkadr-git\\/([^:@]+)(?::${version.replaceAll(".", "\\.")}|@(.+))$/.exec(ref);
if (!m || !state[m[1]] || (m[2] && m[2] !== state[m[1]])) process.exit(1);
if (!m[2] && template === '{{json .Manifest.Digest}}') console.log(JSON.stringify(state[m[1]]));
else if (m[2] && template === '{{json .Image}}') console.log(JSON.stringify({ config: { Labels: {
  'org.opencontainers.image.revision': process.env.TEST_REVISION || ${JSON.stringify(COMMIT)},
  'org.opencontainers.image.source': process.env.TEST_SOURCE || 'https://github.com/itkadr-git/myrmidon'
} } }));
else process.exit(1);
`, { mode: 0o755 });
    const reader = path.join(HERE, "../deploy/release-manifest.sh");
    const read = ({ expectedTag = tag, commit = COMMIT, env = {} } = {}) =>
      spawnSync("bash", [reader, "--from-file", file, "--expect-tag", expectedTag, "--expect-commit", commit], {
        cwd: sb.dir, encoding: "utf8", env: { ...process.env, PATH: `${sb.bin}:${process.env.PATH}`, ...env },
      });
    const accepted = read();
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.deepEqual(accepted.stdout.trim().split("\n"), COMPONENTS.map(({ label, repository }) =>
      `${label === "bot" ? "hermes" : label}=${state[repository]}`));
    for (const [options, reason] of [
      [{ expectedTag: "myr-v99.0.0-rc.24" }, /tag or commit/],
      [{ commit: TAG_OBJECT }, /tag or commit/],
      [{ env: { TEST_REVISION: TAG_OBJECT } }, /provenance/],
      [{ env: { TEST_SOURCE: "https://github.com/untrusted/repo" } }, /provenance/],
    ]) {
      const refused = read(options);
      assert.notEqual(refused.status, 0);
      assert.match(refused.stderr, reason);
      assert.equal(refused.stdout, "");
    }
    const publish = runScript(sb, tag, { extraEnv: {
      MYRMIDON_RELEASE_VERIFICATION_RESULT: "", MYRMIDON_RELEASE_VERIFICATION_KEY: "",
      MYRMIDON_RELEASE_SKIP_VERIFICATION: "",
    } });
    assert.notEqual(publish.code, 0);
    assert.match(publish.out, /no release verification result.*NOT publishing/s);
    assert.equal(mutations(sb), "");

    const changed = structuredClone(manifest);
    changed.components.board.digest = `sha256:${"f".repeat(64)}`;
    fs.writeFileSync(file, JSON.stringify(changed));
    const mismatchedDigest = read();
    assert.notEqual(mismatchedDigest.status, 0);
    assert.match(mismatchedDigest.stderr, /tag digest does not match/);
    assert.equal(mismatchedDigest.stdout, "");

    const { hermes, ...incomplete } = manifest.components;
    fs.writeFileSync(file, JSON.stringify({ ...manifest, components: incomplete }));
    const incompleteRead = read();
    assert.notEqual(incompleteRead.status, 0);
    assert.match(incompleteRead.stderr, /missing.*hermes/);
    assert.equal(incompleteRead.stdout, "");
    fs.rmSync(file);
    delete state["myrmidon-hermes"];
    fs.writeFileSync(statePath, JSON.stringify(state));
    const incompletePrep = prep();
    assert.notEqual(incompletePrep.status, 0);
    assert.match(incompletePrep.stderr, /missing.*bot/);
    assert.equal(fs.existsSync(file), false);
  });

  it("buildManifest names every component by repository and digest, the bot image as hermes", () => {
    const digests = {
      board: { repository: "ghcr.io/itkadr-git/myrmidon", digest: `sha256:${"1".repeat(64)}` },
      bot: { repository: "ghcr.io/itkadr-git/myrmidon-hermes", digest: `sha256:${"2".repeat(64)}` },
      "hermes-dev": { repository: "ghcr.io/itkadr-git/myrmidon-hermes-dev", digest: `sha256:${"3".repeat(64)}` },
    };
    const manifest = buildManifest({ version: "1.6.2", digests });
    assert.equal(manifest.schema, 1);
    assert.equal(manifest.tag, "myr-v1.6.2");
    assert.deepEqual(Object.keys(manifest.components).sort(), ["board", "hermes", "hermes-dev"]);
    assert.equal(manifest.components.hermes.digest, `sha256:${"2".repeat(64)}`);
    assert.equal(MANIFEST_NAME, "release-components.json");
  });

  it("an optional bot variant missing from the registry does not refuse the release", () => {
    const state = {
      myrmidon: `sha256:${"a".repeat(64)}`, "myrmidon-dockergate": `sha256:${"b".repeat(64)}`, "myrmidon-fleetd": `sha256:${"c".repeat(64)}`, "myrmidon-hermes": `sha256:${"d".repeat(64)}`,
    };
    return componentDigests("1.6.2", { registryState: state }).then(({ missing, digests }) => {
      assert.deepEqual(missing, []);
      assert.deepEqual(Object.keys(digests).sort(), ["board", "bot", "dockergate", "fleetd"]);
    });
  });

  it("publish uploads the manifest asset next to the release body", () => {
    const sb = sandbox({ runs: GREEN_RUNS });
    const { code, out } = runScript(sb, "myr-v1.6.0");
    assert.equal(code, 0, out);
    const log = mutations(sb);
    assert.match(log, /create tag=myr-v1\.6\.0/);
    const upload = /upload tag=myr-v1\.6\.0 manifest=(.*)/.exec(log);
    assert.ok(upload, "the manifest asset was uploaded");
    const manifest = JSON.parse(upload[1]);
    assert.equal(manifest.version, "1.6.0");
    assert.deepEqual(Object.keys(manifest.components).sort(), ["board", "dockergate", "fleetd", "hermes"]);
    assert.match(manifest.components.dockergate.digest, /^sha256:/);
  });
});

// VERIFY-ON-PROD (OPE-13017): the publish gate binds the release to the
// immutable verified candidate.  The verification JSON is the SIGNED
// response of POST /issues/:id/release-verify (OPE-13014): the verdict file
// carries an HMAC-SHA256 signature over verdict|deployedVersion|checkedAt|
// issueId, keyed with the shared secret MYRMIDON_RELEASE_VERIFICATION_KEY.
// An unsigned or wrongly-signed confirmed JSON is FORGED and refuses the
// publish (OPE-13017 review).
describe("publish-github-release.sh: the release verification gate (OPE-13017)", () => {
  const verificationFile = (sb, { verdict = "confirmed", deployedVersion = COMMIT, checkedAt = "2026-11-13T16:00:00Z", issueId = "5f38f2aa-381b-476c-97a8-d8ba190c099b", reason = "all members present", sign = true, key = VERIFICATION_KEY } = {}) => {
    const file = path.join(sb.dir, "verification.json");
    const body = { verdict, deployedVersion, checkedAt, issueId, reason };
    if (sign) {
      // Sign exactly as the release-verify step does: HMAC-SHA256 over
      // verdict|deployedVersion|checkedAt|issueId with the given key.
      body.signature = signVerdict({ verdict, deployedVersion, checkedAt, issueId, key });
    }
    fs.writeFileSync(file, JSON.stringify(body));
    return file;
  };

  it("publishes with the verification signature when the gate passes (confirmed, matching SHA)", () => {
    const sb = sandbox({ runs: GREEN_RUNS });
    const vf = verificationFile(sb);
    const { code, out } = runScript(sb, "myr-v1.6.0", {
      extraEnv: {
        MYRMIDON_RELEASE_VERIFICATION_RESULT: vf,
      },
    });
    assert.equal(code, 0, out);
    assert.match(out, /gate: release verification confirmed/);
    assert.match(out, /signature verified/);
    const mut = mutations(sb);
    assert.match(mut, /create tag=myr-v1\.6\.0/);
    assert.match(mut, /## Release verification/);
    assert.match(mut, /Commit: `c78a6c9fde4992a98e5e76d3fd556e33bb87935a`/);
    assert.match(mut, /Verdict: confirmed/);
    assert.match(mut, /Checked at: 2026-11-13T16:00:00Z/);
  });

  it("refuses a forged confirmed JSON — a verdict without a signature is unproven", () => {
    // The OPE-13017 review gap: a caller could fabricate {verdict: confirmed,
    // deployedVersion: <sha>} locally and the publisher accepted it.  The
    // file MUST carry the HMAC signature of the release-verify step.
    const sb = sandbox({ runs: GREEN_RUNS });
    const vf = verificationFile(sb, { sign: false });
    const { code, out } = runScript(sb, "myr-v1.6.0", {
      extraEnv: { MYRMIDON_RELEASE_VERIFICATION_RESULT: vf },
    });
    assert.notEqual(code, 0, out);
    assert.match(out, /carries NO signature.*NOT publishing/s);
    assert.equal(mutations(sb), "");
  });

  it("refuses a forged confirmed JSON — a signature made with the WRONG key does not verify", () => {
    const sb = sandbox({ runs: GREEN_RUNS });
    const vf = verificationFile(sb, { key: "attacker-key" });
    const { code, out } = runScript(sb, "myr-v1.6.0", {
      extraEnv: { MYRMIDON_RELEASE_VERIFICATION_RESULT: vf },
    });
    assert.notEqual(code, 0, out);
    assert.match(out, /signature is INVALID.*NOT publishing/s);
    assert.equal(mutations(sb), "");
  });

  it("refuses to publish when the shared verification key is not configured (fail closed)", () => {
    // No MYRMIDON_RELEASE_VERIFICATION_KEY: the signature cannot be checked,
    // so the proof is absent — the publish must not proceed.
    const sb = sandbox({ runs: GREEN_RUNS });
    const vf = verificationFile(sb);
    const { code, out } = runScript(sb, "myr-v1.6.0", {
      extraEnv: {
        MYRMIDON_RELEASE_VERIFICATION_RESULT: vf,
        MYRMIDON_RELEASE_VERIFICATION_KEY: "",
      },
    });
    assert.notEqual(code, 0, out);
    assert.match(out, /MYRMIDON_RELEASE_VERIFICATION_KEY is not set.*NOT publishing/s);
    assert.equal(mutations(sb), "");
  });

  it("a signature over a TAMPERED verdict (edited field, original signature) does not verify", () => {
    // The signer produced a confirmed verdict for COMMIT at T; an attacker
    // edits a non-binding field (checkedAt) but keeps the ORIGINAL
    // signature, hoping the file still looks signed.  The publish recomputes
    // the HMAC over the file's own fields, so the signature no longer
    // matches and the publish refuses.
    const sb = sandbox({ runs: GREEN_RUNS });
    const genuine = { verdict: "confirmed", deployedVersion: COMMIT, checkedAt: "2026-11-13T16:00:00Z", issueId: "5f38f2aa-381b-476c-97a8-d8ba190c099b", reason: "all members present" };
    const file = path.join(sb.dir, "verification.json");
    const signature = signVerdict(genuine);
    fs.writeFileSync(file, JSON.stringify({ ...genuine, checkedAt: "2026-11-13T17:00:00Z", signature }));
    const { code, out } = runScript(sb, "myr-v1.6.0", {
      extraEnv: { MYRMIDON_RELEASE_VERIFICATION_RESULT: file },
    });
    assert.notEqual(code, 0, out);
    assert.match(out, /signature is INVALID.*NOT publishing/s);
    assert.equal(mutations(sb), "");
  });

  it("refuses to publish without any verification source (the default tag-push invocation)", () => {
    // The gate is MANDATORY (OPE-13017 acceptance): an ordinary invocation —
    // no --verification-result, no env, no rehearsal escape — must NOT
    // publish, even with green tag CI.
    const sb = sandbox({ runs: GREEN_RUNS });
    const { code, out } = runScript(sb, "myr-v1.6.0", { extraEnv: {
      MYRMIDON_RELEASE_VERIFICATION_RESULT: "",
      MYRMIDON_RELEASE_SKIP_VERIFICATION: "",
    } });
    assert.notEqual(code, 0, out);
    assert.match(out, /no release verification result.*NOT publishing/s);
    assert.equal(mutations(sb), "");
  });

  it("the deprecated --require-verification flag alone does not satisfy the gate", () => {
    // Backward compat: the flag from the opt-in era is accepted but the gate
    // still demands a verdict file.
    const sb = sandbox({ runs: GREEN_RUNS });
    const { code, out } = runScript(sb, "myr-v1.6.0", { extraEnv: {
      MYRMIDON_RELEASE_VERIFICATION_RESULT: "",
      MYRMIDON_RELEASE_SKIP_VERIFICATION: "",
    }, args: ["--require-verification"] });
    assert.notEqual(code, 0, out);
    assert.match(out, /--require-verification is deprecated/);
    assert.match(out, /no release verification result.*NOT publishing/s);
    assert.equal(mutations(sb), "");
  });

  it("refuses to publish when the verification file does not exist", () => {
    const sb = sandbox({ runs: GREEN_RUNS });
    const missing = path.join(sb.dir, "no-such-file.json");
    const { code, out } = runScript(sb, "myr-v1.6.0", { args: ["--verification-result", missing] });
    assert.notEqual(code, 0, out);
    assert.match(out, /does not exist.*NOT publishing/);
    assert.equal(mutations(sb), "");
  });

  it("refuses to publish when the verification verdict is not 'confirmed'", () => {
    const sb = sandbox({ runs: GREEN_RUNS });
    const vf = verificationFile(sb, { verdict: "failed", reason: "member_missing_from_release" });
    const { code, out } = runScript(sb, "myr-v1.6.0", { args: ["--verification-result", vf] });
    assert.notEqual(code, 0, out);
    assert.match(out, /verdict is 'failed'.*NOT publishing/);
    assert.match(out, /member_missing_from_release/);
    assert.equal(mutations(sb), "");
  });

  it("refuses to publish when the verification deployedVersion does not match the tag commit (different SHA)", () => {
    const sb = sandbox({ runs: GREEN_RUNS });
    const otherSha = "deadbeefcafebabe0123456789abcdef01234567";
    const vf = verificationFile(sb, { deployedVersion: otherSha });
    const { code, out } = runScript(sb, "myr-v1.6.0", { args: ["--verification-result", vf] });
    assert.notEqual(code, 0, out);
    assert.match(out, /deployedVersion 'deadbeefcafebabe0123456789abcdef01234567' does not match the tag commit 'c78a6c9fde4992a98e5e76d3fd556e33bb87935a'/);
    assert.match(out, /NOT publishing/);
    assert.equal(mutations(sb), "");
  });

  it("a --verification-result file is always enforced — a wrong-SHA verdict refuses the publish", () => {
    // The old backward-compat path (a file accepted but not enforced) is
    // gone: any present file goes through the full gate.
    const sb = sandbox({ runs: GREEN_RUNS });
    const otherSha = "deadbeefcafebabe0123456789abcdef01234567";
    const vf = verificationFile(sb, { deployedVersion: otherSha });
    const { code, out } = runScript(sb, "myr-v1.6.0", { args: ["--verification-result", vf] });
    assert.notEqual(code, 0, out);
    assert.match(out, /does not match the tag commit/);
    assert.match(out, /NOT publishing/);
    assert.equal(mutations(sb), "");
  });

  it("publishes via the MYRMIDON_RELEASE_VERIFICATION_RESULT env var (the pipeline wiring seam)", () => {
    // The release pipeline passes the verdict file through the env so the
    // workflow needs no flag changes; the gate runs exactly as with
    // --verification-result.
    const sb = sandbox({ runs: GREEN_RUNS });
    const vf = verificationFile(sb);
    const { code, out } = runScript(sb, "myr-v1.6.0", { extraEnv: {
      MYRMIDON_RELEASE_VERIFICATION_RESULT: vf,
    } });
    assert.equal(code, 0, out);
    assert.match(out, /gate: release verification confirmed/);
    const mut = mutations(sb);
    assert.match(mut, /create tag=myr-v1\.6\.0/);
    assert.match(mut, /## Release verification/);
  });

  it("the rehearsal escape is a dry run — it validates the pipeline but creates no GitHub Release", () => {
    // MYRMIDON_RELEASE_SKIP_VERIFICATION=1 (dry runs only): the full
    // pipeline runs (CI gate, body build) but the script stops before any
    // mutating gh call — an unverified release must never reach GitHub,
    // whatever marker its body would carry (OPE-13017 review: the rehearsal
    // escape must not be able to create or update a GitHub Release).
    const sb = sandbox({ runs: GREEN_RUNS });
    const { code, out } = runScript(sb, "myr-v1.6.0", { extraEnv: {
      MYRMIDON_RELEASE_VERIFICATION_RESULT: "",
      MYRMIDON_RELEASE_SKIP_VERIFICATION: "1",
    } });
    assert.equal(code, 0, out);
    assert.match(out, /WARNING: MYRMIDON_RELEASE_SKIP_VERIFICATION=1/);
    assert.match(out, /REHEARSAL — NOT PUBLISHING/);
    assert.match(out, /NO GitHub Release was created or updated/);
    // the dry-run body is printed for inspection
    assert.match(out, /rehearsal dry run: the body that would have been published/);
    // and, critically, NO mutation of GitHub: no release create/edit/upload
    assert.equal(mutations(sb), "");
  });

  it("the verification section carries the immutable SHA bind in the release body", () => {
    const sb = sandbox({ runs: GREEN_RUNS });
    const vf = verificationFile(sb);
    const { code, out } = runScript(sb, "myr-v1.6.0", { args: ["--require-verification", "--verification-result", vf] });
    assert.equal(code, 0, out);
    const mut = mutations(sb);
    // the body contains the exact commit SHA as the verification anchor
    assert.match(mut, /Commit: `c78a6c9fde4992a98e5e76d3fd556e33bb87935a`/);
    // and a board issue reference for traceability
    assert.match(mut, /Board issue: 5f38f2aa-381b-476c-97a8-d8ba190c099b/);
  });
});

// VENDOR-SHARE-METRIC (1.6.5): the publisher appends the vendor-derived share
// and its delta to the previous release to the notes. The current share comes
// from MYRMIDON_RELEASE_VENDOR_SHARE_STATE (the offline seam next to
// MYRMIDON_RELEASE_REGISTRY_STATE) and the previous numbers from
// MYRMIDON_RELEASE_PREVIOUS_BODY (the previous release's own notes). A metric
// failure must never break a publish: the section then reads «не посчитано»
// and the release still goes out (OPE-4152 acceptance).
describe("publish-github-release.sh: the vendor-derived share in the notes", () => {
  const writeShareState = (sb, { inherited, totalFiles }) => {
    const file = path.join(sb.dir, "vendor-share-state.json");
    fs.writeFileSync(file, JSON.stringify({
      summary: { inherited, totalFiles, share: inherited / totalFiles },
    }));
    return file;
  };

  it("appends the share and the delta to the previous release", () => {
    const sb = sandbox({ runs: GREEN_RUNS });
    const previousBody = path.join(sb.dir, "previous-body.md");
    fs.writeFileSync(previousBody, "Vendor-derived files: 6116 of 6812 (89.78%)\n");
    const { code, out } = runScript(sb, "myr-v1.6.0", { extraEnv: {
      MYRMIDON_RELEASE_VENDOR_SHARE_STATE: writeShareState(sb, { inherited: 6123, totalFiles: 6812 }),
      MYRMIDON_RELEASE_PREVIOUS_BODY: previousBody,
    } });
    assert.equal(code, 0, out);
    assert.match(out, /vendor-share section: Vendor-derived files: 6123 of 6812 \(89\.89%\)/);
    const log = mutations(sb);
    assert.match(log, /create tag=myr-v1\.6\.0/);
    assert.match(log, /## Vendor-derived files/);
    assert.match(log, /Vendor-derived files: 6123 of 6812 \(89\.89%\), Δ to myr-v1\.5\.0: \+0\.10 pp \(\+7 files\)/);
    // the metric is additive: the CHANGELOG section is still in the body
    assert.match(log, /New thing A\./);
  });

  it("says 'нет данных' when the previous release carries no share line", () => {
    const sb = sandbox({ runs: GREEN_RUNS });
    const previousBody = path.join(sb.dir, "previous-body.md");
    fs.writeFileSync(previousBody, "## What's changed\n\n- nothing about vendor files\n");
    const { code, out } = runScript(sb, "myr-v1.6.0", { extraEnv: {
      MYRMIDON_RELEASE_VENDOR_SHARE_STATE: writeShareState(sb, { inherited: 6123, totalFiles: 6812 }),
      MYRMIDON_RELEASE_PREVIOUS_BODY: previousBody,
    } });
    assert.equal(code, 0, out);
    assert.match(mutations(sb), /Δ to myr-v1\.5\.0: нет данных \(no vendor-share line in that release\)/);
  });

  it("publishes «не посчитано» instead of failing when the share cannot be computed", () => {
    const sb = sandbox({ runs: GREEN_RUNS });
    const { code, out } = runScript(sb, "myr-v1.6.0", { extraEnv: {
      MYRMIDON_RELEASE_VENDOR_SHARE_STATE: path.join(sb.dir, "absent.json"),
    } });
    assert.equal(code, 0, "a metric failure never breaks the publish");
    assert.match(out, /vendor-share metric not computed/);
    const log = mutations(sb);
    assert.match(log, /create tag=myr-v1\.6\.0/);
    assert.match(log, /## Vendor-derived files\s*\n\s*не посчитано/);
  });
});
