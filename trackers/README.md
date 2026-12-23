# trackers —— 需求平台接入层与值守闭环

这一层只做四件事：列出指派给我的需求、取需求原文、把报告贴回评论区、按需流转状态。
它**不写代码**；写代码仍由 `bin/pipeline.mjs` 的 10 个阶段（00 → 00a → 01…08）和对应闸门负责。watch 的职责是把「平台需求」变成流水线输入，并在合适的时机（分诊通过、人工审批、报告合格之后）把结果送回去。

```
平台（Jira/GitHub/…） --listAssigned--> 标准化 Issue --poll--> queue/<tracker>/<slug>/
                                                        └─ requirement.md + meta.json + prompt.md
                                         agent 按 prompt：先 00a 分诊 → watch judge 记账
                                           ├─ auto       → 01…08 → 08 报告复制为 report.md
                                           ├─ needs-info → 待确认清单回写平台并暂停
                                           ├─ blocked    → 暂停
                                           └─ not-mine   → 停止
                                         report.md --publish（brownfield 需先 approve）--> 平台
```

## 核心纪律：扫描过 ≠ 评判过

- `poll` 只做「看见变化并入队」，把内容指纹写进**快照账本** `runs/.ledger/snapshots.json`；它不会因为看到一条需求就认为它可做、也不会自动改平台状态。
- 只有显式 `judge / pause / resume` 才写**评判账本** `runs/.ledger/judged.json`；只有 `publish` 才回写报告。
- 报告回写前要过三道关：任务不是暂停态且结论为 `auto`；报告是六节结构化报告（`bin/lib/report.mjs`）；brownfield 且 `requireApproval !== false` 时已有人工审批 `approval.json`。

## 快速开始（3 分钟，用 fake 平台离线跑通）

```bash
cd backend-pipeline
node bin/watch.mjs init-config --kind fake --name fake-local   # 生成只含 fake-local 的 trackers.config.json（fake 无需凭证）
node bin/watch.mjs doctor                              # 逐平台探活
node bin/watch.mjs list                                # 列出指派给我的需求
node bin/watch.mjs poll --once                         # 入队：生成 requirement.md + meta.json + prompt.md
ls queue/fake-local/fake-1001/                         # 看入队产物

# 把 prompt.md 整段交给 agent：先做 00a 分诊，写出 runs/<runSlug>/triage.json 后执行 judge
node bin/watch.mjs judge fake-local/fake-1001          # 不带 --verdict 时读取 triage.json
node bin/watch.mjs ledger                              # 查看评判结果

# auto 时 agent 继续 01→08，把 runs/<runSlug>/08-自检报告.md 复制为 queue/fake-local/fake-1001/report.md
node bin/watch.mjs report fake-local/fake-1001         # 确认报告可读且六节齐全
node bin/watch.mjs publish fake-local/fake-1001 --dry-run
node bin/watch.mjs publish fake-local/fake-1001        # 校验 → 回写 → 回读确认 → 写 published.json
```

`<runSlug>` 由 tracker 名与 issue 编号 slug 化后拼成（如 `fake-local-fake-1001`），写在 `queue/<tracker>/<slug>/meta.json` 的 `runSlug` 字段里；`judge` 默认从 `runs/<runSlug>/triage.json` 读取结论。

## 支持的 `kind`

| kind | 平台 | 认证 | 取需求 | 回写方式 | 流转状态 |
| --- | --- | --- | --- | --- | --- |
| `github` | GitHub Issues | PAT / `token` | `/issues?assignee=<me>` | issue 评论 | open/closed |
| `gitlab` | GitLab Issues | PAT / `token` | `scope=assigned_to_me` | issue note | open/close/reopen |
| `jira` | Jira Cloud / Server | email+apiToken 或 PAT | JQL `assignee = currentUser()` | ADF 评论（Cloud）/ 纯文本（Server） | transitions |
| `linear` | Linear | API key | GraphQL `assignee.isMe` | `commentCreate` | team states |
| `tapd` | TAPD | username + password | `/stories?assigned=` | `/comments` | story[status] |
| `zentao` | 禅道 | 账号密码换 token | `/stories?assignedTo=` | `/comments` | story status |
| `feishu-project` | 飞书项目 | pluginToken + userKey | 工作项 search | 工作项评论 | 状态更新 |
| `notion` | Notion 数据库 | integration token | 数据库 query | **无评论 API，改为把报告追加为页面 block** | 页面 status 属性 |
| `fake` | 本地 JSON | 无 | 读文件 | 写 commentsFile | 改文件里的 status |

Notion 那行是刻意的：官方 API 没有「创建评论」接口，所以适配器声明 `postComment: false`、`appendBlocks: true`，`publish` 会把报告作为 block 追加到需求页面正文末尾；`needs-info` 的待确认清单走同一能力回写。这仍然是「其他开发者能看到」的，只是形式不是评论。

## 配置 `trackers.config.json`

配置文件不进仓库（在 .gitignore 里），只提交 `trackers.config.example.json`。凭证一律写 `env:NAME`，运行时由 `resolveValue` 解析，缺失直接报错而不是静默用空值。可以让 `watch init-config` 从示例生成干净配置：

```bash
node bin/watch.mjs init-config --kind fake --name fake-local   # 只保留 fake 平台，automation 填默认值
node bin/watch.mjs init-config --out my.config.json --force    # 自定义路径，覆盖已存在文件
```

```json
{
  "trackers": [
    { "name": "github-order", "kind": "github", "token": "env:GITHUB_TOKEN",
      "repo": "acme/order-service", "labels": ["backend"] }
  ],
  "poll": { "intervalMs": 300000, "limit": 50, "onlyStatus": ["todo", "in_progress"] },
  "automation": {
    "stack": "spring-boot",
    "mode": "auto",
    "publishComment": true,
    "transitionAfterDone": false,
    "doneStatus": "",
    "requireApproval": true,
    "dueWithin": "3d",
    "repos": [],
    "notify": { "webhooks": [], "timeoutMs": 10000 }
  }
}
```

- `name` 必须唯一；它决定队列目录名（slug 化后）与账本 key 的 tracker 部分。同一个仓库要拆成两个 tracker 时，`name` 必须不同。
- `poll.onlyStatus` 只入队这些状态类别的需求（适配器把平台原始状态归一为 `todo / in_progress / done`），避免已完成的需求被反复重开。
- `automation.stack` 决定入队提示词里引用的栈规范（`stacks/<stack>.md`）。
- `automation.mode`：`auto`（默认）、`greenfield`、`brownfield`。`auto` 时命中 `repos` 即 brownfield，否则 greenfield；显式 `brownfield` 但没命中映射时，提示词要求分诊判 `not-mine` 并说明未映射仓库，不凭空新建工程。
- `automation.repos[]`：`{ tracker?, workspaceId?, repo, branch?, paths?, stack? }`。按顺序取第一条匹配项：`tracker` 为空或等于 tracker 名/kind/slug；`workspaceId` 若写了则要与 issue 元数据里的工作空间一致（TAPD 等多工作空间平台用）。命中后 `repo/branch/paths/stack` 写进 meta 与提示词，`stack` 覆盖全局值。
- `automation.publishComment`：是否允许回写。`requireApproval`：brownfield 回写前是否必须 `approve`（默认 true）。`transitionAfterDone` + `doneStatus`：仅当报告结论为「通过」、开关为 `true`、`doneStatus` 非空且适配器声明支持流转时，`publish` 成功后才调用 `transition`。
- `automation.dueWithin`：`due` 命令默认的临期窗口（如 `3d`、`24h`）。`automation.notify.webhooks`：数组或逗号分隔字符串，建议 `env:NAME`；留空表示不推送。`timeoutMs` 默认 10000。
- `file` / `commentsFile`（fake 适配器用）里的相对路径**按配置文件所在目录解析**，不是按当前工作目录；绝对路径原样保留。

## CLI

| 命令 | 作用 |
| --- | --- |
| `init-config [--kind k] [--name n] [--out f] [--force]` | 从示例生成干净配置，填充 `automation` 默认值；已存在需 `--force` |
| `doctor` | 逐平台探活：加载配置、实例化适配器、拉一条需求。全绿才算配置可用 |
| `list [--json] [--tracker a,b]` | 列出所有指派给我的需求 |
| `poll [--once] [--force] [--dry-run]` | 拉取变化并入队；只写快照账本；`--once` 跑一轮就退，`--force` 强制重拉 |
| `serve [--interval N]` | 常驻轮询，每轮 poll 后自动回写已完成的报告 |
| `judge <task> [--verdict v] [--category c] [--note t] [--pause] [--triage file]` | 显式记录分诊结论；`needs-info` 会回写待确认清单并暂停 |
| `pause <task> [--reason r]` | 手工暂停任务（默认原因 `manual`） |
| `resume <task>` | 恢复任务；此前结论非 auto 时清掉 verdict 重新待评判 |
| `ledger [--json]` | 查看评判账本（状态/任务/结论/原因/指纹/标题） |
| `approve <task> --by <审批人> [--note t]` | 写入人工审批文件，brownfield 回写前必须 |
| `report <task> [--json]` / `report --all` | 读取任务报告（优先 `queue/.../report.md`，其次 `runs/<run>/08-自检报告.md`），并校验六节结构 |
| `publish <task> [--dry-run]` / `publish [--dry-run]` | 把报告贴回平台；不带任务 = 批量回写所有可回写任务 |
| `due [--within 3d] [--json] [--tracker a,b]` | 按截止日期分桶：逾期未完成 / 已逾期待验收 / 临期 / 无截止 |
| `notify [--dry-run] [--webhook url]` | 手动发送一次心跳；未配置任何通道时报错退出 |

`<task>` 写作 `<tracker>/<slug>`，如 `fake-local/fake-1001`。

## 分诊评判 `judge`

`judge` 是「扫描过 ≠ 评判过」的落点。结论与类别取值：

| verdict | 含义 | judge 行为 |
| --- | --- | --- |
| `auto` | 信息足够、无阻塞性缺口 | 记为可继续；若 `triage.gaps` 仍有 `blocking: true` 直接拒绝（提示改为 `needs-info` 或 `blocked`） |
| `needs-info` | 缺需求方信息 | 必须有 `queue/<tracker>/<slug>/pending-questions.md`；回写平台并暂停 |
| `blocked` | 依赖外部条件 | 暂停，等条件解除后 `resume` |
| `not-mine` | 不归本后端/本仓库 | 记为不处理；不回写 |

`category`：`independent`（本仓库可独立完成）/ `needs-backend`（需其他后端配合）/ `uncertain`（不确定）。

- 不带 `--verdict/--category` 时读取 `runs/<runSlug>/triage.json`（`--triage` 可指定文件）；命令行给了与 triage.json 不同的 `--verdict` 会提示覆盖；`--note` 缺省取 `triage.reason`。
- `needs-info` 回写：把「`## 需求待确认清单` + 空行 + 清单正文」通过 `postComment`（或 Notion 的 `appendBlocks`）发到平台；返回必须带 `ok` 且有 `id`（或 `appendBlocks` 的 `count`）才算确认。抛错或未确认会写 `questions-failed.json`，并且**不把任务记为已评判**；成功写 `questions-published.json`（含指纹 `fp`、评论 id、字符数），同一指纹已有成功记录时不重发。
- 非 `auto` 或带 `--pause` 的任务进入暂停，暂停原因记 `verdict` 或 `manual`。暂停中的任务不会再次入队，也不会被发布；平台需求出现新变化（指纹变化）后会重新进入待评判。
- `resume` 清除暂停标记；如果此前 verdict 不是 `auto`，会保存 `previousVerdict` 并清空 verdict，使任务重新进入待评判（需要再次 `judge`）。

## 账本、幂等与离开视野复查

`runs/.ledger/` 下两份文件：

| 文件 | 写入者 | 内容 |
| --- | --- | --- |
| `snapshots.json` | `poll` | 每个 `<trackerSlug>:<issueId>` 的上次入队快照：内容指纹 `fp`、`updatedAt`、标题、状态、队列目录等 |
| `judged.json` | `judge` / `pause` / `resume` / 自动回写 | 评判记录：`fp`、`verdict`、`category`、`paused`、`pauseReason`、`previousVerdict`、`questionsCommentId`、`published` 等 |

- **指纹判重**：指纹（16 位 sha256）由 issue 的状态、状态原文、更新时间、评论数、正文摘要计算；指纹没变且不是 `--force` 就不重新入队，重复 `poll` 不会重复建任务。需求在平台上被更新过（指纹变化）才重新入队，`meta.json` 记 `previousUpdatedAt` 便于回溯；此前暂停的任务在指纹变化后重新进入待评判。
- **离开视野复查**：`poll` 拉取指派给我的需求后，对本轮已 `done` 的旧任务以 `closed_upstream` 暂停；对不再出现在列表里的旧任务（适配器实现了 `fetchIssue` 时）逐个复查——若平台侧已完成则 `closed_upstream`，若 assignee 已不含当前 owner 则 `owner_dropped`；复查抛错或查不到时保持原状，不会误暂停。已因这两类原因暂停的任务不再复查，但每轮摘要仍会列出，直到需求更新重新入队。
- 旧版 v1.0.x 的 `runs/.tracker-state.json`（按 `updatedAt` 的水位线）会在首次运行时迁移为快照账本：旧条目记为 `fp: "legacy"`，不写评判账本，因此旧任务会重新进入「待评判」再走一次分诊；也可用 `BP_TRACKER_STATE` 指向旧文件。

## 报告校验、审批与回写 `publish`

`publish` 不是把文件一贴了事，顺序是：任务状态检查 → 报告六节校验 → 审批检查 → 去重/修订判定 → 回写 → 回读确认。

1. **状态**：暂停中的任务拒绝（`PAUSED`）；未评判或结论不是 `auto` 拒绝（`NOT_JUDGED`）。
2. **报告结构**：`bin/lib/report.mjs` 校验六个二级章节齐全且非空——完成范围、未完成项、验收对照表（或验证证据）、闸门结果、已知限制、最终结论；最终结论正文必须含「通过 / 有条件通过 / 不通过」之一。不合格写 `BAD_REPORT`。
3. **人工审批**：brownfield 且 `automation.requireApproval !== false` 时，必须已有 `approve <task> --by <审批人>` 生成的 `queue/<tracker>/<slug>/approval.json`，否则 `APPROVAL_REQUIRED`。审批文件记录 `by/at/note/mode/fp`。
4. **去重与修订**：计算报告哈希 `reportHash`；与 `published.json` 相同则跳过，不重复评论；内容变化则作为修订版 `vN` 发布（正文前加「> 修订 vN：报告已更新，以下为最新版本。」）。
5. **回读确认**：回写结果必须 `ok` 且有评论 id（或 `appendBlocks` 计数）才算成功；写 `published.json`（`reportHash/verdict/revision/commentId/approvedBy` 等）并删除旧的 `publish-failed.json`；失败写 `publish-failed.json` 供排查。
6. **可选流转**：仅当结论为「通过」、`automation.transitionAfterDone === true`、配置了 `doneStatus` 且适配器能力声明支持流转时，才在回写成功后调用 `transition`。默认不自动流转，避免 agent 把需求关掉。

## 到期与心跳通知

- `due [--within 3d] [--json] [--tracker a,b]`：读取指派给我的需求（含已完成），按 `dueDate` 分桶输出：`overdueOpen` 已逾期未完成、`overdueAcceptance` 已逾期待验收（状态匹配 待验收/验收中/测试中/测试完成/待测试/提测/研发完成/开发完成/待发布/待上线/acceptance/testing/ready.for.review 等）、`upcoming` 临期（`within` 窗口内）、`noDue` 无截止。已完成跳过；仅日期的截止按当地 23:59:59 计；`--within` 缺省取 `automation.dueWithin ?? '3d'`；部分平台读取失败退出码 2。
- **心跳**：`poll` / `serve` 每轮结束（包括零变化；`--dry-run` 除外）写 `runs/.watch-last-run.json`：`{at, ok, mode, pid, durationMs, summary, created, updated, pending, paused, left, failed, published, error}`；配置了 webhook 时同时 POST 心跳 JSON：`{event, at, ok, summary{created,updated,pending,paused,published,failed}, created, updated, pending, paused, left, failed, text}`。通道来自 `automation.notify.webhooks`、`BP_NOTIFY_WEBHOOKS` 或 `--webhook`；单个通道发送失败只记日志、不中断轮询，也不改变心跳的 `ok`（`ok` 反映本轮轮询本身是否出错）。`notify` 手动发送时若全部通道失败则退出码 3。
- `notify [--dry-run] [--webhook url]` 手动发送一次当前心跳；没有任何通道时报错退出。

## brownfield（存量仓库）的边界

`repos` 映射只是把目标仓库、分支、优先改动路径写进任务元数据与提示词；**watch 不会自动 clone、checkout、commit 或 push**。使用前请自己准备好目标仓库的工作副本，并让执行 agent 能读到它。提示词要求 agent：先读现有代码并沿用现有分层/命名/错误处理/测试写法，不做无关重构、不升级依赖；不 commit/push/切分支；06 在 `runs/<runSlug>/06-代码/` 下输出改动说明（改动文件、改动点、影响范围、未做项）与 `changes.diff` 摘要；07 在真实仓库执行测试（`pipeline verify <runSlug> --cwd <仓库路径>`）；08 报告写明改动文件与影响范围。回写前必须人工 `approve`。

## 队列里有什么

```
queue/github-order/order-42/
├── requirement.md           # 平台原文 + 来源/链接/状态/指派人/更新时间（逐字照录，不许润色）
├── meta.json                # 平台、issue、runSlug、入队时间、上一次 updatedAt、内容指纹、mode、repo 映射、stack、来源
├── prompt.md                # 给 agent 的完整任务说明（阶段清单 + 分诊与暂停 + 硬约束 + 栈规范路径 + greenfield/brownfield 要求）
├── pending-questions.md     # verdict=needs-info 时由 agent 写入的待确认清单
├── questions-published.json # 待确认清单回写成功凭证 {at, fp, res, commentId, chars}
├── questions-failed.json    # 待确认清单回写失败记录
├── approval.json            # 人工审批记录 {by, at, note, mode, fp}
├── report.md                # agent 跑完 08 后复制进来的交付报告
├── published.json           # 回写成功凭证（reportHash/verdict/revision/commentId/approvedBy…）
└── publish-failed.json      # 最近一次回写失败的原因（成功后删除）
```

对应的 run 目录是 `runs/<runSlug>/`，和手工 `pipeline.mjs init` 出来的结构完全一样，所以 00a 分诊、06 的代码、07 的机器验证记录、08 的自检报告都能用 `pipeline.mjs check` 逐道过闸门。

## 接一个新平台

三步：

1. 在 `trackers/adapters/` 下新建 `<kind>.mjs`，导出 `{ kind, capabilities, create(cfg, log) }`；
2. `create()` 返回的实例实现 `listAssigned()` 和 `fetchRequirement()`，按需实现 `postComment/appendReport`、`appendBlocks`、`listTransitions/transition`；
3. 在 `trackers.config.example.json` 里加一条样例，`trackers/lib/contract.mjs` 的 `validateInstance` 会在加载时替你检查有没有缺方法。

能力声明要诚实：声明了 `postComment: true` 就必须实现 `postComment`，否则 `doctor` 直接 FAIL —— 这是故意的，宁可加载时炸，也不要发布时静默丢报告。

## 适配器返回的 Issue 形状

所有适配器产出同一个形状，`watch.mjs` 只认这个：

```json
{
  "id": "1001",                    // 平台内部稳定 id
  "key": "ORD-42",                 // 人类可读编号，用于 slug 和展示
  "title": "订单导出接口",
  "url": "https://...",            // 浏览器可打开的链接
  "status": "Open",                // 原始状态名
  "statusCategory": "todo",        // todo | in_progress | done
  "assignee": "dev01",
  "updatedAt": "2026-12-20T02:10:00.000Z",
  "labels": ["backend"],
  "dueDate": "2026-12-31",         // 可选；目前 fake 与 TAPD 适配器提供，其余适配器未返回时 due 归入 noDue
  "priority": "P1"                 // 可选；目前 fake 与 TAPD 适配器提供
}
```

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `BP_TRACKER_CONFIG` | 配置路径（默认 `trackers.config.json`） |
| `BP_QUEUE_DIR` | 队列目录（默认 `queue/`） |
| `BP_LEDGER_DIR` | 账本目录（默认 `runs/.ledger/`） |
| `BP_TRACKER_STATE` | 旧版水位线文件（仅迁移用） |
| `BP_HEARTBEAT_FILE` | 心跳文件（默认 `runs/.watch-last-run.json`） |
| `BP_NOTIFY_WEBHOOKS` | 心跳 webhook 通道 |
| `BP_MAVEN` | 覆盖 `spring-boot` 验证命令里的 `mvn`（测试/特殊环境用，见 `bin/lib/verify.mjs`） |

## 为什么是轮询而不是 webhook

主流平台建 webhook 都要仓库/项目管理员权限，而这条流水线的使用者通常是普通开发者。轮询 + 指纹账本的代价是「最坏延迟 = 轮询间隔」，换来的是零权限、零配置、随时能停。要更低延迟，把 `poll.intervalMs` 调小即可；要事件驱动，可以在现有 `poll` 外面套一层接收 webhook 的转发器，它只需要调用 `poll --once`。

## 已知限制

- 增量判重依赖平台返回的需求内容；个别平台（如 TAPD 的部分列表接口）时间精度只到秒，若内容字段也未变化，同一秒内的纯时间修改可能被当成没变，需要 `--force`。
- `serve` 单进程串行轮询，tracker 多时延迟叠加；当前规模下够用，要并发得自己拆进程。
- 评论长度上限由平台决定（Jira 约 32k 字符）。`publish` 不做截断，超长时平台会报错并保留本地 `report.md`，可以手动精简后再发。
- `watch` 不自动 clone/checkout 目标仓库（brownfield 映射只是元数据与提示词），也不自动执行 01–08 的编码；编码由持有 `prompt.md` 的 agent 完成。
- `judge` 的 `needs-info` 回写需要平台适配器支持 `postComment` 或 `appendBlocks`；两者都没有的平台（如仅支持状态更新的场景）需要人工把 `pending-questions.md` 发给需求方。
- `transitionAfterDone` 默认关闭且只对声明了流转能力的适配器生效；`doneStatus` 必须写平台能接受的目标状态名。
