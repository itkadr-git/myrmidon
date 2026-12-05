# Authorize GitHub once for the whole server with our own GitHub App (GITHUB-SHARED-IDENTITY)

> Russian version: [github-shared-identity.ru.md](github-shared-identity.ru.md)

Development agents push code through the run-scoped GitHub broker
(`POST /runtime-tools/github/credentials`, see CONTAINER-GITHUB-WRITE in
[SETTINGS.md](../SETTINGS.md)). Until now the broker knew only OAuth
identities connected per person or per agent, and those went through the
vendor's cloud connector and the vendor's GitHub App — a third party with
write access to the repositories. This feature replaces that with **our own,
self-hosted GitHub Apps**: register an App once per account or organization,
and every agent the operator allows can push through it. No vendor service
is involved: the board signs the App's JWT and mints the tokens itself.

Several Apps can live side by side — for example the repositories of one
product under its owner's account and the repositories of another product
under a separate bot account. The broker picks the App by the **target
repository of each operation**, so the two never mix.

## How it works

For `gh repo view OWNER/REPO` and `gh repo clone OWNER/REPO`, the broker
uses the positional repository rather than the working directory's origin.
An explicit `-R`/`--repo` or `GH_REPO` takes precedence; `gh api
repos/OWNER/REPO` also selects the endpoint repository. Other commands do not
treat branch names such as `origin/main` as repositories. When no target is
specified, the broker falls back to origin. These rules apply to the container
wrapper and the staged local/SSH launcher.

- **Registration.** The one-click path: in Company settings → **Shared GitHub
  authorization** click **Create GitHub App**, confirm the dialog (owner —
  your personal account or an organization, the App name `Myrmidon —
  <instance>`, the description), and confirm the pre-filled form GitHub
  opens. You land back on the board and the new App appears in the list by
  itself; the board has already stored the App's private key as a company
  secret and it is never shown. The manifest flow registers the App with
  exactly the permissions the agents need: **Contents: Read and write, Pull
  requests: Read and write, Metadata: Read**, webhooks off. The manual path
  (GitHub → Settings → Developer settings → GitHub Apps → New GitHub App,
  then paste the App id and the key secret into the panel) keeps working as
  an alternative — see "The manual path" below. A manifest-created App can
  be widened later on GitHub (for example **Workflows: Read and write**, when agents
  should edit `.github/workflows/*`): a permission GitHub refuses to grant
  an App means every token minted with it fails — so widen the App first,
  then the entry.
- **Installation.** A manifest-created App carries an **Install on
  repositories** button in its entry: it opens the App's install page on
  GitHub, where you pick the repositories of this product and confirm. Back
  on the board no installation id is needed — the board finds it per
  repository with `GET /repos/{owner}/{repo}/installation`.
- **Storage.** The private key goes into a company secret (Settings → Secrets).
  Company settings → **Shared GitHub authorization** lists the Apps: name,
  App id, the key secret (secret picker), the installation id (optional —
  found per repository with `GET /repos/{owner}/{repo}/installation` when
  empty), the agents (roles and/or individual agents), the allowed
  repositories (`owner/repo` or `owner/<pattern with *>`; the owner is always
  literal) and the **permission list** — per key (`actions`, `checks`,
  `contents`, `deployments`, `environments`, `issues`, `pull_requests`,
  `workflows`) one of `none` / `read` / `write`; default: contents and pull
  requests `write`, everything else `none` — exactly the historical fixed
  set. API: `GET`/`PUT /api/myrmidon/companies/:companyId/github-shared-identity`.
  Stored in `instance_settings.general.myrmidonGithubSharedIdentity`; read on
  every broker request — no restart.
- **Issuance.** For an operation on `owner/repo` the broker takes the App
  entries that list the agent and whose patterns match:
  - none → no App identity (`absent`, as before);
  - one → the board signs a 9-minute JWT with the App key and calls
    `POST /app/installations/{id}/access_tokens` with
    `repositories: [repo]` and `permissions` set to exactly the entry's
    list (every key not `none`, plus `metadata: read`, which GitHub grants
    to every installation token anyway). The token works for that one
    repository and nothing beyond its permission list, whatever the App
    registration allows, and expires within an hour (reused from memory
    until five minutes before expiry; the permission list is part of the
    cache key, so widening an entry re-mints instead of reusing the
    narrower token);
  - two or more → an error (`More than one GitHub App identity matches
    repository …`), no key read, no token. Narrow the patterns so each
    repository belongs to one App.
- **Precedence.** A dedicated (per-agent) OAuth grant, and the run's own
  personal grant, win over an App.
- **Default attribution.** Only the authentication is shared. Author and committer
  are the agent: its name and `<agent-slug>@<domain>`, the domain being the
  "Commit email domain" (empty: the reserved placeholder
  `agents.myrmidon.invalid`).
- **Audit.** Every issuance writes the secret store's access event for the
  key read (consumer `workspace-git-credential`, the agent, the run, the
  issue, config path `github_app:<owner/repo>`) and an activity entry
  `myrmidon.github_app.issued` (repository, entry, App id, installation,
  token expiry). Failures: `myrmidon.github_app.denied`. The key, the JWT and
  the token are never logged or persisted; GitHub errors are reduced to the
  HTTP status.

## Optional scoped commit attribution

Only the board service operator can configure `MYRMIDON_GIT_COMMIT_PROFILES`.
It is a JSON array with `companyId` and `agentId` UUIDs, a literal GitHub
`repository` in `owner/repo` form, and `name` and `email` fields. The same
name and email apply to the author and committer. Do not put this variable in
agent settings or runtime environments. Unset it (or set it to `[]`) and
restart the board service to disable all profiles without changing access rules.
Invalid configuration or duplicate matching entries fall back to default attribution.

The profile applies only to the server's isolated `commit-tree` launcher in a
service-owned checkout, not to the agent's Git CLI or runtime credential API.
The operator route requires an instance-admin session and a server-provisioned
checkout under `MYRMIDON_SCOPED_GIT_CHECKOUT_ROOT`. The request cannot choose the
agent, repository, or checkout; these come from the trusted run manifest.
The launcher verifies the checkout binding and calls the existing broker before
selecting a profile. Only an authorized shared PAT or App for that repository
can qualify; overlapping rules still fail closed. The profile neither grants
access nor changes credential selection. Its four fields are passed directly
to the target Git process, not persisted in credential caches or Git config.
The resulting commit itself records the attribution. The operation returns its
object ID and does not update refs, fetch, or push.

Verify with the synthetic integration cases in
`server/src/__tests__/github-shared-identity.myrmidon.test.ts`: invoke the operator
route with a synthetic manifest and inspect the four
attribution fields of a commit object for each allowed PAT/App case. A different
authorized repository or an unset profile must retain default attribution;
denied or overlapping scopes must not create commits. The runtime response test
must keep the profile out even when the caller claims Git purpose. The isolated
launcher suite separately checks neighboring process and hook/signer isolation.
Do not print environments, broker responses, or tokens in verification evidence.

This server-only profile is separate from `pats[].commitIdentityOverrides`:
that setting belongs to an existing PAT grant and supplies attribution to managed
commits when that grant is selected. The server profile also supports an
App, but only for isolated `commit-tree`. Neither setting grants access. A
release tag or this guide does not deploy or enable either feature.

### QA checklist for scoped attribution

1. Use only the temporary repositories and synthetic PAT/App fixtures in CI.
   The allow case needs an instance-admin session, a service-owned checkout
   bound to the run, one matching shared ACL entry, and an exact server-side
   profile for the company, agent, and repository. Do not fetch or push.
2. In `scoped-git-launcher.myrmidon.test.ts`, verify the spawn-boundary probes
   `git var GIT_AUTHOR_IDENT` and `git var GIT_COMMITTER_IDENT` separately.
   After removing the timestamp and timezone, expect `Synthetic Author
   <author@example.invalid>` and `Synthetic Committer <committer@example.invalid>`.
   The probes are test-only: the operator route permits `commit-tree`, not
   arbitrary Git commands. The broker-to-route fixture verifies the recorded
   author and committer are both `Synthetic Committer <commit@example.invalid>`.
3. Check that the concurrent request for another authorized agent and the next
   request for another authorized repository retain their exact defaults. Verify
   the regular credential invocation with both `git var` checks in
   `git-credentials.test.ts`. With no profile, the original pair must also use
   its default. A denied ACL must return 403; a request-supplied profile must
   return 422 and must not change attribution on the next valid request.
4. Stop if either identity differs, a negative control receives scoped
   attribution, a denied request creates a commit, or any secret reaches a
   child process, response, or log outside its authorized boundary. Report the
   SHA, CI run, failing check, and status only; do not attach raw output that
   may contain tokens or environment values. A skipped integration case is not
   evidence of a pass.
5. To roll back the profile in a disposable test instance, unset
   `MYRMIDON_GIT_COMMIT_PROFILES` (or set it to `[]`) and restart that instance.
   Leave ACLs unchanged. Repeat both identity checks without a profile and
   confirm the ACL denial still works. Existing commit objects are not rewritten;
   discard the temporary repositories after the check.

## The vendor cloud connector is off

`MYRMIDON_GITHUB_VENDOR_CONNECTOR` (default unset = **off**): while off, new
managed GitHub connections through the vendor's cloud connector and their
OAuth start are refused, and existing vendor-connector GitHub connections are
ignored by the credential resolver. Set `1` only on an instance that
deliberately uses the vendor service. The settings screen shows the state.

## Operator steps

1. **Create the App in one click.** In Company settings → **Shared GitHub
   authorization** click **Create GitHub App**. In the dialog pick the owner
   (**My personal account** or **An organization** — then enter its login),
   keep or edit the App name (`Myrmidon — <instance>`; GitHub requires the
   name to be unique — if it is taken, the board says so and you change the
   name and retry) and the description, then press **Create on GitHub**.

   ![The Create GitHub App dialog on the board](assets/github-app-manifest/01-create-dialog.png)

   GitHub opens in the same tab with the registration form already filled —
   check it and confirm.

   ![The pre-filled confirmation page on GitHub](assets/github-app-manifest/02-github-confirm.png)

   You land back on the board and the new App is already in the list: the
   board exchanged GitHub's one-time code and stored the App's private key
   as a company secret — the key never appears on the screen.

   ![The created App back in the board list](assets/github-app-manifest/03-back-on-board.png)

   An App created this way is private and carries exactly Contents and Pull
   requests `write` plus Metadata `read`, with webhooks off.
2. **Install the App on the repositories.** In the new App's entry click
   **Install on repositories**: the App's install page opens on GitHub —
   pick the repositories of this product and confirm.

   ![Choosing repositories on the App's GitHub install page](assets/github-app-manifest/04-github-install.png)

   Then, in the entry, set the allowed repositories (`owner-a/*`), the
   roles (`engineer`) and/or individual agents, and the token permissions
   (default: Contents and Pull requests `write`). Enable and save. Repeat
   for the next product's App.

### The manual path (alternative)

Registering the App by hand keeps working and is the way to go when the App
must exist before the board is configured:

1. **Register the App on GitHub** under the account or organization that
   owns the repositories (Settings → Developer settings → GitHub Apps →
   New GitHub App) with the permissions above (Workflows only if this
   product's agents should edit CI), install it on that product's
   repositories only, and generate a private key (PEM).
2. **Store the key** as a company secret (paste the PEM).
3. **Add the App** in Company settings → Shared GitHub authorization: name,
   App id, key secret, optionally the installation id, the repositories
   (`owner-a/*`), the roles (`engineer`) and/or individual agents, and the
   token permissions (default: Contents and Pull requests `write`). Enable
   and save.
4. **To let agents edit CI** (`.github/workflows/*`): first widen the App
   itself — on GitHub: the App's settings → "Repository permissions" →
   **Workflows: Read and write** → save; on an existing installation accept
   the updated permissions (GitHub prompts the installing account to review
   and approve the change). Then, per App entry in Shared GitHub
   authorization, set **Workflows** to `write` and save — the next operation
   requests it, no restart. Keep the entry narrower than the App when only
   some products should edit CI.
5. **Check** in an agent's run: `git ls-remote https://github.com/<owner>/<repo>`
   and a push to a scratch branch. The run identity record
   (`run_identity_contexts.github`) shows `available / app / <App name> /
   <owner/repo>`; the activity log shows `myrmidon.github_app.issued`. A
   repository of the other product goes through the other App; a repository
   listed for neither stays `absent`.
6. **Remove the vendor App** from the GitHub account's installed apps if it
   was installed earlier.

## Where the token goes in a bot container

Patch 09 of the bot runtime keeps stripping raw tokens (`GH_TOKEN`,
`GITHUB_TOKEN`, …) from the terminal environment whenever the run carries a
broker capability. The only path to a credential is the image's
`git-credential-paperclip` helper and `gh` wrapper:

- `/etc/gitconfig` sets `useHttpPath = true` for github.com, so git hands the
  helper the repository path; the helper sends `{"repository": "owner/repo"}`
  to the broker and answers git with the issued token for that one
  invocation;
- the `gh` wrapper sends the repository from `-R/--repo`, `GH_REPO`, or the
  `origin` remote of the current directory, and runs the real `gh` with the
  token in that child's environment only.

## Where the token goes outside a bot container

A run with a local or SSH execution target — the dev agents on the build
machine, and any bot whose container is started by `fleetd` on a second
machine — has no image of its own, so it gets the same path staged instead:
`prepareGitHubOperationLaunchers` writes `git`, `gh` and
`git-credential-paperclip` into the run's launcher directory, prepends that
directory to the run's `PATH`, and the launcher hands Git the same
configuration the image puts in `/etc/gitconfig` (the leading empty
`credential.helper`, ours URL-scoped to github.com, `useHttpPath = true`).
Everything else is identical to the container:

- git hands the staged `git-credential-paperclip` the repository path of the
  operation, and the helper sends `{"repository": "owner/repo"}` to the broker
  for exactly that repository;
- the staged `gh` wrapper sends the repository from `-R/--repo`, `GH_REPO`, or
  the `origin` remote of the current directory, and runs the real `gh` with the
  token in that child's environment only;
- a `git` invocation that carries no repository of its own (`push origin`,
  `fetch`, `status`) names the `origin` remote of its working directory, and a
  remote written into the arguments (`git clone https://github.com/…`,
  `git fetch git@github.com:…`) names that repository. A ref such as
  `origin/main` is never read as a repository;
- an operation that names no usable repository, or one that no App serves,
  stays without managed credentials and Git/`gh` behave exactly as they did
  before the launcher existed.

The launcher's Git configuration is its own: only the token, the terminal
prompt switch and the commit identity are taken from the broker's answer, so a
broker-supplied credential helper can never replace the staged one that names
the repository.

## Reading pull requests and issues (external-object resolver)

The server-side resolver that reads GitHub pull-request and issue state (done
gate, work-product sync, link cards) uses the same Apps to read private
repositories. For each repository it takes, in order: a company secret named
`GITHUB_TOKEN` / `GH_TOKEN` / `PAPERCLIP_GITHUB_TOKEN`; otherwise the single
App whose `allowedRepos` matches the repository (agent scope is not
consulted — the reader is the board itself), with a read-only installation
token (`contents: read`, `pull_requests: read`, metadata) for that one
repository; otherwise an anonymous request. Two Apps matching one repository
is an error and no token is issued. The key is read as the system consumer
`github-external-object-resolver`. When a PR still cannot be read, the done
gate says that the board has no access to the repository and asks to configure
a GitHub App or PAT, instead of saying the PR is not merged yet.

## Repository-scoped PAT commit identity

This applies only after an operator deploys a version that includes the feature; a release candidate tag alone does not mean it is deployed. A board operator with `tools:manage_connections` can set `pats[].commitIdentityOverrides` on an existing PAT grant for an exact authorized `agentId` and `owner/repo`. Each entry has `agentId`, `repository`, `name` and `email`. It changes author and committer for new managed commits when that grant is selected; it does not grant GitHub access. An inferred task repository alone is insufficient. Remove the entry to restore agent attribution without changing the secret. Normal `git commit --amend` retains the author; use `--reset-author` only when intentionally replacing it. The [setup guide](https://github.com/itkadr-git/myrmidon/blob/main/doc/github-pat-commit-identity.md) explains the settings API and how to compare the broker's recorded identity with the identity stored by Git.

## Review CI evidence and diagnostics

Review admission reads the PR head and its CI from GitHub fresh on every call; it does not admit a stored verdict. If the reviewed head is known and has moved, admission returns `head_moved` before reading CI. Monitor, wake and sweep reads can use the process cache or matching stored evidence.

A non-admission reader may reuse a fresh server-fetched authoritative terminal `CI result` for the same company, repository, PR and exact known head. The head and snapshot must be fresh; check events invalidate cached evidence. A stale snapshot, a pending check, a changed or missing head, ambiguous reruns, or an untrusted comment is not proof of green CI. When the gate cannot establish the result, it does not admit the review on that evidence. A completed failure remains a failure, not a pass. See [PR #4547](https://github.com/itkadr-git/myrmidon/pull/4547).

For an unreadable result, distinguish a GitHub budget denial (for example `token_provider:budget_exhausted` or `skipped_rate_limited`) from `network_error`; both can appear in the same diagnostic. Check the rate-limit reset and connectivity or credentials as appropriate. Do not publish credentials or secret values.

## CI and pull-request events from the App (webhook)

The review gate waits for CI on the events GitHub sends. The vendor cloud
connector is off and never sent check events, so the App itself delivers
them: GitHub calls the board, the board verifies the call and hands it to the
same event service that handled connector events (CI state on the pull
request's work product, the task back to its executor on a failed head, the
merge-conflict return, the merged-PR close).

- **Receiver.** `POST /api/myrmidon/github-app/webhook` — public, no board
  credentials: the credential is GitHub's `X-Hub-Signature-256` (HMAC-SHA256
  over the exact request body), checked in constant time against the webhook
  secret of the App entry whose App id is in
  `X-GitHub-Hook-Installation-Target-ID`. The secret is a company secret
  referenced by the entry's `webhookSecretId`; it is never shown. Answers:
  `204` — that App id has no webhook secret here (nothing recorded); `401` —
  missing or wrong signature (nothing recorded); `400` — a verified delivery
  without an event name, a delivery id or a JSON body; `503` — the server is
  still starting (redeliver from GitHub); `202` — accepted, with
  `{ companies, processed, duplicate, ignored }`. In a private deployment the
  board's public hostname must be allowed (`npx myrmidon allowed-hostname
  <host>`), as for chat webhooks.
- **Which company.** Every company whose rules are enabled and whose entry
  has this App id and an `allowedRepos` pattern matching the repository of the
  delivery (case-insensitive, the broker's patterns). A delivery without a
  repository (`ping`, `installation`), or one that no company serves, is
  ignored and nothing is recorded. One delivery id is processed once per
  company; a redelivery answers `duplicate`.
- **Set it up.** (1) On the App's GitHub page, under **Permissions & events**,
  grant the read permissions the events need (Checks, Actions, Pull requests,
  Commit statuses) and subscribe to **Check run**, **Check suite**, **Workflow
  run**, **Pull request** and **Status**. (2) Point the App at the board:
  `POST /api/myrmidon/companies/:companyId/github-shared-identity/apps/:entryId/webhook-sync`
  with `{ "webhookUrl": "https://<board>/api/myrmidon/github-app/webhook" }`
  (board, `tools:manage_connections`). The first call creates the webhook
  secret (32 random bytes, hex) and saves it on the entry, then sets the
  App's webhook (URL, JSON, TLS verification on, the secret) with the App's
  JWT and reads it back; the answer is `{ url, contentType }` as GitHub
  reports them, never the secret. A repeat call reuses the secret. (3) On the
  App's page tick **Active** under **Webhook** — GitHub offers no API for that
  switch — and check **Advanced → Recent deliveries**: the `ping` answers
  `202`.
- **Disabled-webhook alert (`github_app_webhook_disabled`).** If GitHub
  answers `HTTP 404` on the hook-config `PATCH` during `webhook-sync` (the
  endpoint returns `502` with code `github_webhook_sync_failed`), the App's
  **Webhook → Active** toggle is off on GitHub and the board receives no GitHub
  events at all. The server raises a `critical` attention card
  (`github_app_webhook_disabled`, dedup key per company + App entry) telling
  the App owner to open **Settings → Developer settings → GitHub Apps →
  Webhook → Active** on GitHub and re-run `webhook-sync`. Once `webhook-sync`
  succeeds (`200` on `PATCH` + read-back), the latch is cleared and the card
  disappears automatically.
  - *Visibility & boundaries:* the signal carries only `companyId`, `entryId`,
    `appId`, `webhookHost` (host only, no path/query) and timestamps
    (`firstSeenAt`, `lastSeenAt`) — never tokens, keys or webhook secrets.
    Because the latch is **process-local** in server memory (like
    `auth_401_burst`, not persisted to DB), a server restart clears it until
    the next `webhook-sync` hits `404`, and in a split deployment only the
    process that served `webhook-sync` holds the signal. Dismissing the card
    hides it until the next `webhook-sync` receives `404`.
- **A board save keeps it.** A save of the shared-identity rules that omits
  `webhookSecretId` (the board panel does) keeps the stored one; an explicit
  `null` clears it.
- **Limit.** A wake-up is sent by the process that receives the delivery. In a
  split board the `api` process records the event but sends no wake-up; point
  the webhook at the `all` or `worker` process.

## Limits

- The App's own MCP tools are not wired: App tokens serve shell git/gh
  through the broker and the server-side workspace git of a run.
