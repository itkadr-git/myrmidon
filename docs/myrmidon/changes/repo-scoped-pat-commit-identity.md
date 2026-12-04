## settings-en-replace

| `commitEmailDomain` | `null` (`agents.myrmidon.invalid`) | Domain of the default agent commit email `<agent-slug>@<domain>`. |

## settings-en-append

<!-- after-line: | `pats[].allowedRepos` | `[]` | Literal owner and repository pattern allowlist. PAT identity is selected only when both the agent and repository match. | -->

| `pats[].commitIdentityOverrides` | `[]` | Optional Git name and email for an exact `agentId` and `owner/repo` pair already authorized by this PAT grant. A board operator with `tools:manage_connections` can change it. When the broker selects this grant for that pair, the managed launcher uses the override for author and committer on new commits. Without a matching override, managed PAT commits use the agent identity. The override does not grant GitHub access. |

After a managed operation, check the identity supplied by the broker at
`GET /api/myrmidon/companies/:companyId/github-shared-identity/runs/:runId/commit-identity`.
Check what Git actually stored with `git log -1 --format='%H | %an <%ae> | %cn <%ce>'`.
See the [PAT commit identity guide](../../doc/github-pat-commit-identity.md)
for setup and how `git commit --amend` handles existing authorship.

## settings-ru-replace

| `commitEmailDomain` | `null` (`agents.myrmidon.invalid`) | Домен адреса `<slug-агента>@<домен>`, который по умолчанию используется в коммитах агента. |

## settings-ru-append

<!-- after-line: | `pats[].allowedRepos` | `[]` | Allowlist шаблонов owner/repository. PAT выбирается только при совпадении агента и репозитория. | -->

| `pats[].commitIdentityOverrides` | `[]` | Необязательные имя и адрес Git для точной пары `agentId` и `owner/repo`, уже разрешённой этим PAT-грантом. Настройку меняет оператор доски с правом `tools:manage_connections`. Когда брокер выбирает этот грант для указанной пары, управляемый лаунчер использует заданные имя и адрес для автора и коммиттера новых коммитов. Если подходящей записи нет, сохраняется идентичность агента. Настройка не даёт доступа к GitHub. |

После управляемой операции проверьте, какие имя и адрес передал брокер:
`GET /api/myrmidon/companies/:companyId/github-shared-identity/runs/:runId/commit-identity`.
Фактические поля в коммите покажет `git log -1 --format='%H | %an <%ae> | %cn <%ce>'`.
См. [руководство по авторству коммитов при работе через PAT](../../doc/github-pat-commit-identity.md):
в нём описаны настройка и правила сохранения автора при `git commit --amend`.
