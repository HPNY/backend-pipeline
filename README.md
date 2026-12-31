**English** | [简体中文](README.zh-CN.md)

# backend-pipeline — From backend requirements to a working backend project

An automated agent pipeline that turns "requirements received by a backend team" into "a backend project that compiles and passes its tests". Current version: **1.1.1**.

> Repository: <https://github.com/HPNY/backend-pipeline> · Packages: [Releases](https://github.com/HPNY/backend-pipeline/releases)

It does not stop at one-shot generation. It splits delivery into **10 stages and 10 verification gates**: first decide whether a requirement *can be done and is ours to do*, then produce documents and code stage by stage — **one artifact and one gate per stage**. When a gate fails the pipeline stops there and refuses to pass half-finished work downstream; test results are judged by the exit codes the pipeline itself re-ran and recorded on disk.

```
00 Raw requirement → 00a Triage ─┬─ auto ──────→ 01 Clarification → 02 Domain modeling → 03 API contract
                                │                 → 04 Data model → 05 Implementation plan → 06 Code
                                │                 → 07 Tests & verification (real `verify` run) → 08 Self-check & delivery
                                ├─ needs-info → generate an open-questions list, post it back and pause
                                ├─ blocked    → record the blocker and pause
                                └─ not-mine   → not this backend's job; stop
```

## Why it exists

If you hand a one-line requirement to a model and ask for code, the usual failure is not "it cannot write code". It is:

- the requirement is not actionable or lacks information, yet the model charges ahead and fills the gaps — the wrong direction is discovered only after coding;
- API, schema and code are written independently, and field names do not match;
- the code looks complete while the test record is hand-written and nothing was ever executed;
- in watch mode, the agent treats "I read the requirement" as "done", or edits the wrong repository and closes tickets on its own.

The pipeline turns these problems into hard constraints:

| Problem | Mechanism in the pipeline |
| --- | --- |
| A non-actionable requirement gets forced through | 00a triages first: exactly one of `auto / needs-info / blocked / not-mine`; any blocking gap forbids `auto`; evidence must be files that really exist in the run directory (e.g. Swagger probe output) |
| Ambiguity gets invented | 01 requires an "assumption + level + impact + how to falsify" table and a "what we will not do" section; a blocking assumption may not be labelled non-blocking |
| Contract mismatch | 03 API contract / 04 data model / 05 file list cross-reference each other; gates compare them item by item |
| Code never ran | 07 must be produced by `pipeline verify` actually executing build and tests, with exit codes persisted in a machine record; a hand-written "tests pass" fails g07 |
| An inflated delivery report | 08 must be a six-section structured report (completed scope / not completed / acceptance matrix / gate results / known limitations / final verdict), each acceptance row carrying checkable evidence; `report.mjs` validates it before anything is posted back |
| Reckless edits or ticket closing in watch mode | Polling only records snapshots, not judgments; `judge/pause/resume` account explicitly; brownfield changes need a human `approve` before posting; status transitions are off by default |

## Quick start (greenfield, manually driven)

Requirements: Node.js ≥ 20 (zero third-party runtime dependencies). To actually compile and run the generated project you also need the toolchain of the target stack (e.g. Java 17 + Maven, or Node + npm).

```bash
cd backend-pipeline

# 1. Prepare the raw requirement and create a run (00-需求原文.md is written verbatim by init)
cat examples/requirements/order-center.md
node bin/pipeline.mjs init order-center \
  --req examples/requirements/order-center.md \
  --stack spring-boot

# 2. 00a triage: run renders the prompt; the agent produces 00a-分诊.md + triage.json (+ evidence files)
node bin/pipeline.mjs run order-center 00a
node bin/pipeline.mjs check order-center 00a

# 3. Only a verdict of auto may continue; advance stage by stage: render prompt -> agent writes artifacts -> pass the gate
node bin/pipeline.mjs run order-center 01
node bin/pipeline.mjs check order-center 01
# ... 02 -> 03 -> 04 -> 05 -> 06 in the same way ...

# 4. After 06 is written, let the pipeline really run the build and tests (not a hand-written record)
node bin/pipeline.mjs verify order-center

# 5. 07 adds tests and the verification record, 08 writes the structured self-check report; each must pass its gate
node bin/pipeline.mjs run order-center 07
node bin/pipeline.mjs check order-center 07
node bin/pipeline.mjs run order-center 08
node bin/pipeline.mjs check order-center 08

# 6. Overall progress
node bin/pipeline.mjs status order-center
node bin/pipeline.mjs check order-center
```

`run` only prints **the prompt for the agent** (and archives it under `.prompts/`). The prompt contains the stage goal, mandatory constraints, anti-patterns, the full text of upstream artifacts, the path to the artifact template, and the stack rules. Feed the whole thing to the agent that executes the stage; the agent writes the artifacts.

`run <slug> 01` and later stages have two preconditions: the g00a triage gate must pass, and `verdict` in `triage.json` must be `auto`. Otherwise the command exits with an error and no prompt is rendered.

## Stages and gates

| Stage | Artifacts | Gate | Gate requirements |
| --- | --- | --- | --- |
| 00 Raw requirement intake | `00-需求原文.md` | `g00-requirement` | Verbatim copy of ≥10 characters, no placeholders |
| 00a Requirement triage and actionability | `00a-分诊.md` + `triage.json` (plus `pending-questions.md` when needs-info) | `g00a-triage` | All four sections present; triage.json fields valid; blocking gaps consistent with the verdict; evidence files really exist; blocking counts and IDs in the gap table match the JSON |
| 01 Clarification and acceptance criteria | `01-需求澄清.md` | `g01-clarify` | ≥3 Given-When-Then acceptance criteria; an assumptions section where every assumption has a 「级别」 (level) column; a 「不做什么」 (what we will not do) section |
| 02 Domain modeling | `02-领域模型.md` | `g02-domain` | ≥2 entities; state machine with ≥3 states; ≥2 domain invariants |
| 03 API contract | `03-接口契约.md` | `g03-api` | ≥3 endpoints; an error-code table; pagination / idempotency / authentication / unified-response conventions |
| 04 Data model and DDL | `04-数据模型.md` | `g04-data` | ≥2 `CREATE TABLE` statements inside code fences (a `SHOW CREATE TABLE` example in prose does not count); every table has a primary key; audit columns; indexes |
| 05 Implementation plan and file list | `05-实现计划.md` | `g05-plan` | A file-list table with a 「路径」 (path) column; every endpoint maps to a file; a task topology |
| 06 Code implementation | `06-代码/` | `g06-code` | File list and code match in both directions (build output directories excluded); no TODO/FIXME; no empty shell files |
| 07 Tests and verification | `07-测试/` + `07-验证记录.md` | `g07-test` | ≥3 test cases; a verification record; the last round of evidence is a pass; **must contain `07-验证记录.exec.json` written by `verify`, with every command exit code 0** |
| 08 Self-check and delivery | `08-自检报告.md` | `g08-selfcheck` | The acceptance matrix has an 「验收」 (acceptance) column and an 「证据/验证/测试」 (evidence/verification/test) column, with checkable evidence in every row; the six-section structured report is complete and non-empty; the verdict is one of three values |

All gate implementations live in `bin/lib/validate.mjs` (report structure validation lives in `bin/lib/report.mjs`), and their parameters live in the `gates` section of `pipeline.json`. To change a threshold, edit `pipeline.json` only — no code changes.

## 00a Requirement triage: first decide whether it is worth doing and can be done

Triage reads the raw requirement 00 and outputs two machine-checkable artifacts: `00a-分诊.md` (human-readable, with four sections: 「分诊结论」 conclusion, 「缺口清单」 gap list, 「取证记录」 evidence log, 「下一步」 next step) and `triage.json` (machine-readable).

| verdict | Meaning | Pipeline behaviour |
| --- | --- | --- |
| `auto` | Enough information, no blocking gaps, ready to develop | Allowed into 01–08 |
| `needs-info` | Blocking gaps that only the requester can answer | Produces `pending-questions.md`; `watch judge` posts it back to the platform and pauses the task; re-judge after the requirement is updated |
| `blocked` | Depends on external conditions or upstream systems that are not ready; cannot proceed now | Pause; `resume` once the condition is cleared |
| `not-mine` | Not the responsibility of this backend repository / pipeline (e.g. pure frontend, pure data, unmapped repository) | Stop; no report is posted back |

`category` is one of three values: `independent` (can be completed in this repository alone), `needs-backend` (needs backend coordination or another backend module), `uncertain` (not sure).

Shape of `triage.json`:

```json
{
  "verdict": "needs-info",
  "category": "needs-backend",
  "reason": "The definition of the refund amount and the ownership of reconciliation are unclear; stored fields and API response cannot be decided.",
  "gaps": [
    {
      "id": "G-01",
      "item": "Does the refund amount include shipping fees?",
      "evidence": "The raw requirement only says to refund the amount actually paid; shipping is not mentioned.",
      "whoCanAnswer": "Product manager / order business owner",
      "impact": "Affects the semantics of the refund_amount field and the reconciliation SQL",
      "blocking": true
    }
  ],
  "evidence": ["runs/order-center/evidence/swagger-orders.md"]
}
```

Key rules of the `g00a-triage` gate:

- `gaps` is `[]` when there is no gap; each `id` looks like `G-01` and is unique; `item/evidence/whoCanAnswer/impact` are each ≥2 characters; `blocking` must be a boolean;
- `verdict: auto` forbids any `blocking: true`; `needs-info` / `blocked` require at least one `blocking: true`; for a blocking gap, `whoCanAnswer` must not be 「无需确认/无/待定位」 (no confirmation needed / none / to be located);
- `evidence` is an array of strings; each item is a relative path inside `runs/<slug>/` and the file must **really exist** (use `[]` when nothing was gathered) — merely saying "I checked the API docs" does not count;
- `00a-分诊.md` must contain the verdict and category words; the number of rows marked `是/true/blocking/阻塞` in the 「是否阻塞」 (blocking?) column of the gap table must equal the number of `blocking: true` entries in the JSON, and every gap ID must appear in the markdown;
- `verdict: needs-info` also requires `runs/<slug>/pending-questions.md` (≥10 characters).

## Evidence gathering: Swagger / OpenAPI probe

Conclusions such as "I checked the API" or "the docs do not define this field" need evidence. `bin/probe.mjs` downloads Swagger 2.0 / OpenAPI 3.x (JSON only), filters precisely by keyword, path segment or schema name, and prints a readable report or pure JSON for the agent to store under `runs/<slug>/evidence/`.

```bash
mkdir -p runs/order-center/evidence

# 1. Fetch and cache the raw spec while filtering by keyword into a readable report (hints go to stderr, so redirection stays clean)
node bin/probe.mjs swagger --url https://order.example.com/v3/api-docs \
  --cache runs/order-center/evidence/swagger-cache.json \
  --kw refund,cancel > runs/order-center/evidence/swagger-refund.md

# 2. Whole-segment path matching intersected (AND) with keyword matching; multiple --path values must all match
node bin/probe.mjs swagger --url https://order.example.com/v3/api-docs --path orders --kw refund

# 3. Inspect the field list of an entity; --json prints pure JSON for scripts
node bin/probe.mjs swagger --url https://order.example.com/v3/api-docs --def Refund --json

# 4. Local files work the same way (http(s) / file:/// / local path)
node bin/probe.mjs swagger --url ./specs/order.json --kw refund
```

Options and behaviour:

| Option | Description |
| --- | --- |
| `--url <URL|file>` | Required. Remote http(s), `file:///` or a local path; JSON only, YAML is not parsed |
| `--cache <file>` | On success writes the raw spec to this file; if every live fetch fails and the cache exists, falls back to the cache (exit code 0, `fromCache: true`, notice "live fetch failed, using cache"). A missing or invalid local path does not fall back |
| `--kw <word[,word…]>` | Keyword filter; repeatable or comma-separated, OR semantics, case-insensitive; matches path, method, summary, description, operationId, tags, parameter names and descriptions, request/response field names and descriptions, title, enum, and referenced schema names |
| `--path <segment>` | Whole-segment equality filter on path segments; repeatable, multiple values must all match; `--path orders` matches `/orders` and `/orders/{id}` but not `/reorder` |
| `--def <entityName>` | Prints the field list of the named schema (can be combined with `--kw/--path`) |
| `--json` | stdout carries JSON only; hints go to stderr |
| `--retries <n>` | HTTP GET attempts (default 3, including the first), exponential backoff |
| `--retry-delay <ms>` | Base delay between retries (default 3000 ms) |
| `--timeout <ms>` | Per-request timeout (default 15000 ms) |
| `--depth <n>` | Schema expansion depth (default 3; 0 disables expansion) |
| `-h / --help` | Usage |

When both `--kw` and `--path` are given, the results are intersected. Without filters the tool prints an overview. If filtering yields no match, human output starts with 「未找到匹配」 (no match found) and exits 0; `--json` returns `ok: true, matches: []`. Exit codes: 0 success (including cache fallback and no match), 1 runtime failure, 2 usage error.

JSON fields: `ok, mode(overview|query|def), source, fetchedFrom(network|local|cache), fromCache, warning, stale, attempts, failures, cachePath, cacheWritten, notices, title, version, specVersion, format(swagger2|openapi3), stats{paths,endpoints,schemas}, query{kw,path,def}, endpoints, schemas, matches, fieldMatches, schemaMatches`.

Limits: only local `$ref` is resolved; read-only, GET only, writes only the file named by `--cache`, does not follow 3xx; cyclic or too-deep references are shown as truncated placeholders; `oneOf/anyOf` are shown as `variants`.
## Real verification: `pipeline verify`

g07 no longer trusts hand-written records: stage 07 requires running

```bash
node bin/pipeline.mjs verify <runSlug> [--cwd <projectDir>]
```

It reads the stack from `.meta.json` and really executes, one by one, the commands declared under `verify.<stack>` in `pipeline.json`:

| Stack | Marker file | Commands (in order, stop on first failure) |
| --- | --- | --- |
| `spring-boot` | `pom.xml` | `mvn -q test` (timeout 600 s) |
| `nest-ts` | `package.json` | `npm install --no-audit --no-fund` → `npm run build --if-present` → `npm test` |

- By default it discovers, under `runs/<slug>/06-代码/`, the shallowest project directory that contains the marker file (skipping `node_modules/target/.git/dist/build/.idea/.gradle/coverage`, at most 4 levels deep); if none is found or several candidates sit at the same level, pass `--cwd`;
- For every command it records `exitCode`, `ok`, `timedOut`, `durationMs`, `outputTail` (last 4000 characters) and more, written to `runs/<slug>/07-验证记录.exec.json` (schema 1, including `verifiedAt`, `projectDir`, etc.);
- Any non-zero exit, timeout or launch failure stops the run; later commands are not executed. The CLI prints 「验证未通过：请修复后重新执行 verify，不要手改机器记录。」 (Verification failed: fix the code and run verify again; do not hand-edit the machine record.) and exits 1; if everything passes it prints 「验证通过」 (verification passed) and exits 0;
- If the stack has no verification commands declared in `pipeline.json`, the command fails with an error instead of silently skipping.

How g07 decides: `exec.json` exists, `commands` is non-empty, `ok === true`, and every command has `exitCode === 0` without timing out; in addition, the last round of evidence in `07-验证记录.md` must be a pass. Re-running `verify` after fixing the code overwrites the machine record; an old run without this record never passes.

## Design conventions

These are the behavioural rules of the pipeline. They are written into the `conventions` section of `pipeline.json` and into every stage prompt:

1. **Verbatim source.** `00-需求原文.md` copies the user input word for word; no polishing, no additions. All later clarification is grounded in the original — no "while we are at it, let us tweak the requirement".
2. **Triage before action.** If 00a does not pass, or its verdict is not `auto`, no development stage starts; a blocking gap may not be downgraded to non-blocking.
3. **Evidence first.** Every claim of "done" carries evidence: `file path:line`, a test name, or `command + exit code`. Triage evidence must be files that really exist in the run directory; tests are judged by machine-recorded exit codes.
4. **No placeholders.** Delivered code must not contain `TODO / FIXME / XXX / 待实现`. If you want to leave a gap, write it in the "known limitations" section of 08 — never in the code.
5. **Gates trust artifacts only.** Gates read files and machine records in the run directory, not the agent's self-report. Saying "I wrote it" does not count.

## Watch loop: requirement platform → triage → develop → post back

`trackers/` + `bin/watch.mjs` turn "requirements assigned to me on the platform" into pipeline input, and post validated reports back to the platform. **watch itself writes no code**; it only does four things: list requirements assigned to me, fetch the requirement text, post a report to the comment area, and transition status when configured.

Core discipline: **scanned ≠ judged**. `poll` only updates the snapshot ledger `runs/.ledger/snapshots.json` (deduplicated by content fingerprint); only an explicit `judge / pause / resume` writes the judgment ledger `runs/.ledger/judged.json`.

```
poll ──→ queue/<tracker>/<slug>/{requirement.md,meta.json,prompt.md}
            │  agent reads prompt.md: do 00a triage first, write runs/<runSlug>/triage.json
            ▼
       watch judge <task>  ── reads triage.json and records the judgment
            ├─ auto       → continue 01…08; copy the 08 report to queue/.../report.md → publish
            ├─ needs-info → post the open-questions list back and pause; resume and re-judge after the requester answers / updates the requirement
            ├─ blocked    → pause; resume once the external condition is cleared
            └─ not-mine   → stop; nothing is posted back
```

```bash
cd backend-pipeline
node bin/watch.mjs init-config --kind fake --name fake-local   # creates trackers.config.json with only fake-local; for a real platform use --kind <platform> and fill env:NAME as needed
node bin/watch.mjs doctor                              # probe first; only continue when everything is green
node bin/watch.mjs poll --once                         # fetch changes and enqueue them (generates prompt.md)
# Hand queue/<tracker>/<slug>/prompt.md to the agent: 00a first, then judge
node bin/watch.mjs judge fake-local/fake-1001          # without --verdict it reads runs/<runSlug>/triage.json
node bin/watch.mjs ledger                              # view the judgment ledger: awaiting judgment / paused / ready to continue (auto)
# ... the agent executes 01→08 and copies 08-自检报告.md to queue/.../report.md ...
node bin/watch.mjs report fake-local/fake-1001         # read and validate the six-section report
node bin/watch.mjs approve <task> --by alice           # brownfield with requireApproval!==false needs human approval before posting
node bin/watch.mjs publish fake-local/fake-1001 --dry-run
node bin/watch.mjs publish fake-local/fake-1001        # validate report → post to platform → read back to confirm → write published.json
```

You can try the whole loop without a platform account: `fake-local` in the example config reads local JSON and behaves like a real platform. For the adapter list, config fields and how to add a platform see [trackers/README.md](trackers/README.md) (Chinese).

### `automation` configuration

```json
"automation": {
  "stack": "spring-boot",
  "mode": "auto",
  "publishComment": true,
  "transitionAfterDone": false,
  "doneStatus": "",
  "requireApproval": true,
  "dueWithin": "3d",
  "repos": [
    { "tracker": "github-order", "repo": "acme/order-service", "branch": "main",
      "paths": ["src/main/java", "src/test/java"], "stack": "spring-boot" }
  ],
  "notify": { "webhooks": [], "timeoutMs": 10000 }
}
```

| Field | Description |
| --- | --- |
| `stack` | Stack profile used when no repository mapping matches |
| `mode` | `auto` (default: a `repos` hit means brownfield, otherwise greenfield), `greenfield`, or `brownfield`. When forced to `brownfield` but no mapping matches, the prompt requires the triage verdict `not-mine` instead of inventing a new project |
| `repos[]` | Repository mapping: `tracker` (empty, or equal to tracker name / kind / slug) and `workspaceId` (optional, compared with the workspace in issue metadata); the first match supplies `repo/branch/paths/stack` |
| `publishComment` | Whether posting back to the platform is allowed |
| `requireApproval` | Whether brownfield posting needs `approve` first (default true) |
| `transitionAfterDone` + `doneStatus` | Only when the report verdict is 「通过」 (pass), `transitionAfterDone === true`, `doneStatus` is configured, and the adapter declares transition support, does `publish` transition status automatically after success |
| `dueWithin` | Default "due soon" window for the `due` command, default `3d` |
| `notify.webhooks` | Heartbeat notification URLs: an array or a comma-separated string; `env:NAME` is recommended; an empty array disables notifications |

### Ledger, pause and resume

- `poll` records a content fingerprint for every requirement assigned to me; unchanged fingerprints are not enqueued again. After the platform requirement is updated (fingerprint changes), a task that was paused re-enters awaiting judgment. Out-of-sight recheck: completed this round (done) → paused as `closed_upstream`; no longer assigned to me → paused as `owner_dropped`; if the task later reappears in the list it is checked again.
- `judge <task> [--verdict auto|needs-info|blocked|not-mine] [--category independent|needs-backend|uncertain] [--note <reason>] [--pause] [--triage <file>]`: explicitly records the judgment. By default it reads `runs/<runSlug>/triage.json`; if the command-line `--verdict` disagrees with triage.json it warns that it is overriding. `auto` with remaining blocking gaps is rejected; `needs-info` requires `queue/<tracker>/<slug>/pending-questions.md`, which judge posts to the platform under the heading 「## 需求待确认清单」 (open questions) via `postComment` or `appendBlocks`; on success it writes `questions-published.json` (same fingerprint is not re-posted), on failure it writes `questions-failed.json` and does not record the task as judged. Tasks that are not `auto`, or that carry `--pause`, become paused.
- `pause <task> [--reason <reason>]`: manual pause (default reason `manual`).
- `resume <task>`: resumes the task; if the previous verdict was not `auto`, the verdict is cleared and the task re-enters awaiting judgment (it must be judged again).
- `ledger [--json]`: view the judgment ledger (state / task / verdict / reason / fingerprint / title).
- `approve <task> --by <approver> [--note <note>]`: writes `queue/<tracker>/<slug>/approval.json`. For brownfield with `requireApproval !== false`, `publish` refuses with `APPROVAL_REQUIRED` when no approval file exists.

### Due dates and notifications

- `due [--within 3d] [--json] [--tracker a,b]`: buckets by `dueDate` — overdue and still open `overdueOpen`, overdue and awaiting acceptance `overdueAcceptance`, due soon `upcoming`, no due date `noDue`; completed tasks are skipped; date-only deadlines count as 23:59:59 local time; if some platforms fail to load, exit code 2.
- `notify [--dry-run] [--webhook <url>]`: manually send one heartbeat. `serve` / `poll` write the heartbeat file `runs/.watch-last-run.json` at the end of every cycle (including zero changes, excluding `--dry-run`), and when webhooks are configured also POST a heartbeat JSON (`event, at, ok, summary{created,updated,pending,paused,published,failed}, text`, etc.), default timeout 10 s.
- `init-config [--kind <kind>] [--name <name>] [--out <file>] [--force]`: generate a clean `trackers.config.json` from the example (optionally filtered by platform), with `automation` defaults filled in; an existing file needs `--force`.

### Brownfield boundaries

A `repos` mapping only writes the target repository, branch and preferred paths into the task metadata and prompt; **watch never clones, checks out or pushes anything**. Prepare a working copy of the target repository yourself. The prompt requires the agent to: read the existing code first and follow its style; make no unrelated refactoring or dependency upgrades; not commit, push or switch branches; in 06 output a change description and a `changes.diff` summary under `06-代码/`; in 07 run tests in the real repository (`verify --cwd <repoPath>`); in 08 state the changed files and impact scope. A human `approve` is mandatory before posting back to the platform.

## Extending

### Add a stack

Copy `stacks/spring-boot.md` and adapt it to your stack, keeping **section headings verbatim identical** (version baseline / directory layout / layer dependency rules / naming conventions / unified response / unified exceptions / unified pagination / data access / validation / tests / build and verification commands / code style red lines). Then declare the stack's marker file and verification commands under `verify` in `pipeline.json`. Stack profiles are selected with `init --stack`, and the `stacks` subcommand discovers them automatically.

Heading titles must stay identical because prompts reference stack sections by heading anchors; renaming a heading breaks those references.

### Change gate thresholds

Edit `gates` in `pipeline.json` directly, for example `"g03-api": { "minEndpoints": 5 }`.

### Add a stage

Four steps, none optional:

1. Add an entry to `stages` in `pipeline.json`, declaring `reads` (upstream stage ids), `outputs`, `gate`, and `must`;
2. Add the matching template under `templates/`;
3. Add the matching prompt under `prompts/`;
4. Implement the gate in `bin/lib/validate.mjs` and configure its parameters under `gates` in `pipeline.json`.

### Change the artifact shape

Stage 06 produces a directory (`06-代码/`), while stage 07 has both a directory and files (`07-测试/` + `07-验证记录.md`). An `outputs` entry ending in `/` is treated as a directory; the gate walks its contents instead of reading a single file.

## Tests

```bash
cd backend-pipeline
node --test tests/
# 169 tests / 169 pass / 0 fail (zero third-party dependencies, about 10 s)
```

Coverage: markdown parsing and endpoint extraction; positive and negative cases for all ten gates g00–g08; the `triage` gate and `watch judge` accounting; the `probe` (Swagger 2 / OpenAPI 3, filters, cache fallback, timeout retries, CLI); real `verify` execution (success / stop on failure / timeout / output truncation / project discovery / CLI triage hard gate); `report` six-section parsing and revisions; the full `watch` platform loop (ledger, pause/resume, post-back validation, approval, due dates, notifications, config initialisation); the trackers layer (contract / config / registry / fake round-trip). Fixtures live in `tests/fixtures/`.

## CLI reference

### `bin/pipeline.mjs`

```
init      <slug> --req <file|-> [--stack <profile>] [--title <t>]   create a run (writes 00-需求原文.md)
run       <slug> <stageId>                                          render the agent prompt for a stage
check     <slug> [stageId] [--json]                                 run gate validation (exit code 1 on any FAIL)
status    <slug>                                                    stage progress
list                                                                list all runs
stacks                                                              list stack profiles
endpoints <slug> [stageId]                                          list endpoints from the API contract
verify    <slug> [--cwd <dir>]                                      really run build and tests and write the machine record
```

`--req -` reads the raw requirement from standard input.

### `bin/probe.mjs`

```
swagger --url <URL|file> [--cache <file>] [--kw <word[,word…]>] [--path <segment>] [--def <entity>]
        [--json] [--retries <n>] [--retry-delay <ms>] [--timeout <ms>] [--depth <n>]
```

See "Evidence gathering: Swagger / OpenAPI probe" above.

### `bin/watch.mjs`

```
init-config [--kind k] [--name n] [--out f] [--force]   generate a config from the example
doctor                                                  probe every platform
list        [--json] [--tracker a,b]                    list requirements assigned to me
poll        [--once] [--force] [--dry-run]              fetch changes and enqueue (writes snapshots only)
serve       [--interval N]                              long-running polling + automatic posting
judge       <task> [--verdict v] [--category c] [--note t] [--pause] [--triage file]
pause       <task> [--reason r]                         pause a task
resume      <task>                                      resume a task (non-auto verdict re-enters awaiting judgment)
ledger      [--json]                                    view the judgment ledger
approve     <task> --by <approver> [--note t]           human approval (before brownfield posting)
report      <task> [--json] | --all                     read a report (and validate the six-section structure)
publish     [<task>] [--dry-run]                        post back to the platform (no task = batch)
due         [--within 3d] [--json] [--tracker a,b]      due / due-soon buckets
notify      [--dry-run] [--webhook url]                 manually send one heartbeat
```

`<task>` is written as `<tracker>/<slug>`, e.g. `fake-local/fake-1001`. A failed `publish` writes `publish-failed.json` (reason may be `PAUSED` / `NOT_JUDGED` / `BAD_REPORT` / `APPROVAL_REQUIRED` etc.); an unchanged report is not posted again, and changed content is published as revision `vN`.

### Environment variables

| Variable | Purpose |
| --- | --- |
| `BP_TRACKER_CONFIG` | Config file path (default `trackers.config.json`) |
| `BP_QUEUE_DIR` | Queue directory (default `queue/`) |
| `BP_LEDGER_DIR` | Ledger directory (default `runs/.ledger/`, containing `snapshots.json` and `judged.json`) |
| `BP_TRACKER_STATE` | Legacy watermark file path, only used for migrating from v1.0.x to the fingerprint ledger |
| `BP_HEARTBEAT_FILE` | Heartbeat file (default `runs/.watch-last-run.json`) |
| `BP_NOTIFY_WEBHOOKS` | Append to / override heartbeat notification webhooks |
| `BP_MAVEN` | Override the `mvn` executable in the `spring-boot` verification command (for tests or special environments) |

## What is in a run

```
runs/order-center/
├── .meta.json                  # slug, stack, creation time, requirement source
├── .prompts/                   # archive of prompts rendered by run
├── .templates/                 # template copies, for structure reference only; not artifacts
├── 00-需求原文.md
├── 00a-分诊.md
├── triage.json                 # triage verdict (machine-readable)
├── evidence/                   # evidence files (probe output, cached spec, etc.)
├── pending-questions.md        # open-questions list when verdict=needs-info
├── 01-需求澄清.md
├── 02-领域模型.md
├── 03-接口契约.md
├── 04-数据模型.md
├── 05-实现计划.md
├── 06-代码/                    # the project that really compiles
├── 07-测试/                    # test code
├── 07-验证记录.md              # commands + exit codes + key output (human-readable)
├── 07-验证记录.exec.json       # machine evidence written by pipeline verify
└── 08-自检报告.md              # six-section structured delivery report
```

Keeping `.templates/` separate is deliberate: templates only show "what it should look like" and are not artifacts. Early versions wrote templates straight into the artifact paths, so gates 01–05 all passed while the agent had done nothing — the gates lost their meaning.

`runs/`, `queue/` and `trackers.config.json` are not committed; they are local artifacts and can be deleted as a whole. The old sample `runs/order-center` in the repository is a v1.0.1-era artifact and is not part of any v1.1.x release; validating it with v1.1.x will report missing 00a triage, the missing 「级别」 column in the 01 assumptions table, and the missing 07 machine record. Fill them in using the new templates and run `verify` again.

## Upgrading from v1.0.x to 1.1.0

- New 00a triage stage and `g00a-triage` gate: old runs need `00a-分诊.md`, `triage.json` (plus evidence files), and `verdict` must be `auto` before later stages can proceed;
- `g01-clarify` requires the 「级别」 column (blocking / non-blocking) in the assumptions table;
- `g07-test` requires `07-验证记录.exec.json` generated by `pipeline verify`;
- `g08-selfcheck` requires the six-section structured report (completed scope / not completed / acceptance matrix / gate results / known limitations / final verdict);
- `watch` incremental deduplication moved from an `updatedAt` watermark to a content-fingerprint ledger; new subcommands `judge/pause/resume/ledger/approve/due/notify/init-config` and `brownfield` human approval; the old `runs/.tracker-state.json` is migrated on first run to snapshots (`fp: "legacy"`), no judgment is written, and old tasks re-enter awaiting judgment;
- New `bin/probe.mjs` (`backend-probe`) and `pipeline verify` (`backend-verify` remains the integrity check);
- Item-by-item status of the optimisations: [docs/optimization-from-tapd-workflow.md](docs/optimization-from-tapd-workflow.md) (Chinese).

## What changed in 1.1.1

- Fixed a `g06-code` false positive: source code containing an error code such as `TODO_NOT_FOUND` was reported as a placeholder. The placeholder check now respects identifier boundaries, so `TODO_NOT_FOUND` passes while a `TODO:` comment still fails.
- Fixed `g07-test` acceptance-id coverage: it scanned only file names under `07-测试/`, so every `AC-xx` written in a test inventory was reported as uncovered. It now scans test file contents.
- Rewrote `skill/SKILL.md` into a runnable, fully automated runbook: repository discovery, toolchain prerequisites (`BP_MAVEN`), the stage-by-stage loop with a gate-retry discipline, the exact hard requirements of every gate, common failures, and forbidden shortcuts. Copy `skill/` to `$DSH_HOME/skills/backend-requirement-to-code/` to install it as a DSH skill.
- Added `examples/requirements/todo-service.md`, the minimal requirement used to prove the whole pipeline end to end: 10/10 gates pass, `mvn -q test` exits 0 with 9 tests.
- Test suite: 169 cases, all passing.

## Repository layout

```
backend-pipeline/
├── pipeline.json              # stage + gate + verification command declarations (single source of truth)
├── bin/
│   ├── pipeline.mjs           # pipeline CLI
│   ├── probe.mjs              # Swagger/OpenAPI evidence probe
│   ├── watch.mjs              # requirement-platform watch / judgment ledger / approval / posting / due / notify CLI
│   ├── verify-package.mjs     # verify package integrity against MANIFEST (sha256)
│   ├── build-package.mjs      # regenerate MANIFEST.json and dist/ (zip / tar.gz / SHA256SUMS)
│   └── lib/
│       ├── md.mjs             # markdown parsing helpers (sections/tables/ids/fences)
│       ├── validate.mjs       # implementation of the ten gates
│       ├── verify.mjs         # really run build and tests and write the machine record
│       ├── report.mjs         # six-section delivery report parsing and hashing
│       └── ledger.mjs         # snapshot ledger and judgment ledger
├── prompts/0N-*.md            # prompt for the agent at each stage (including 00 triage)
├── templates/0N-*.md          # artifact structure template for each stage
├── stacks/
│   ├── spring-boot.md         # Spring Boot 3 + Java 17 + MyBatis-Plus
│   └── nest-ts.md             # NestJS + TypeScript + Prisma
├── trackers/                  # requirement-platform access layer (see trackers/README.md)
│   ├── adapters/              # one adapter per platform
│   ├── lib/                   # contract + HTTP helpers
│   └── README.md              # integration guide
├── trackers.config.example.json  # platform config sample (credentials use env:NAME)
├── examples/requirements/     # sample raw requirements
├── examples/tracker/          # fake platform data and config
├── docs/                      # optimisation analysis documents
├── skill/SKILL.md             # skill instructions for other agents
├── tests/                     # zero-dependency unit/integration tests
├── dist/                      # packages (zip / tgz / SHA256SUMS)
├── README.md                  # this document (English, primary)
├── README.zh-CN.md            # Chinese version
├── INSTALL.md                 # installation and usage guide for recipients
├── MANIFEST.json              # per-file sha256 manifest
├── package.json               # version 1.1.1, bin entries, license: MIT
├── LICENSE                    # MIT license
├── queue/<tracker>/<slug>/    # task directory after a platform requirement is enqueued (local)
└── runs/<slug>/               # artifacts of each execution (local, safe to delete as a whole)
```

## Distributing to other agents

Copy the whole package (`dist/` contains a zip and a tgz). The receiving agent should read [INSTALL.md](INSTALL.md) (currently in Chinese) first; three commands complete the self-check:

```bash
node bin/verify-package.mjs     # verify package integrity (sha256 comparison)
node --test tests/              # self-check with 169 test cases
node bin/pipeline.mjs init <run> --req <requirement-file>
```

`skill/SKILL.md` (currently in Chinese) is the runbook written for other agents: environment requirements, stage-by-stage operations, gate semantics and troubleshooting. Installation, self-check and upgrade steps are in [INSTALL.md](INSTALL.md).

After changing any file in the package, run `node bin/build-package.mjs` to regenerate `MANIFEST.json` and `dist/`, then run `node bin/verify-package.mjs` to confirm every file matches.

## License

[MIT](LICENSE) © 2026 HPNY

Commercial use, modification, distribution and private use are permitted as long as the copyright notice and license notice are retained. The code is provided "as is", without warranty of any kind.

Note on dependencies: there are zero third-party runtime dependencies (only Node 20 built-in modules). The technologies described in `stacks/spring-boot.md` (Spring Boot, MyBatis-Plus, Lombok, etc.) are pulled in by the generated project itself and remain under their own licenses.