# trackers —— 需求平台接入层

这一层只做四件事：列出指派给我的需求、取需求原文、把报告贴回评论区、按需流转状态。
它**不写代码**。写代码仍然由 `bin/pipeline.mjs` 的 8 个阶段和对应闸门负责。

```
平台（Jira/GitHub/…） --listAssigned--> 标准化 Issue --poll--> queue/<tracker>/<slug>/
                                                        └─ requirement.md + prompt.md
                                                      agent 按 pipeline 执行 01→08
                                                        └─ report.md --publish--> 平台评论区
```

## 快速开始（3 分钟，用 fake 平台离线跑通）

```bash
cd backend-pipeline
cp trackers.config.example.json trackers.config.json   # 然后把不需要的平台删掉
# fake 平台不需要任何凭证，配置里已有 fake-local 一项，直接用：
node bin/watch.mjs doctor                              # 逐平台探活
node bin/watch.mjs list                                # 列出指派给我的需求
node bin/watch.mjs poll --once                         # 入队：生成 requirement.md + prompt.md
ls queue/fake-local/fake-1001/                         # 看入队产物
# 把 prompt.md 整段交给 agent 执行 01→08，产出的 08-自检报告.md 复制为 report.md 后：
node bin/watch.mjs report fake-local/fake-1001          # 确认报告可读
node bin/watch.mjs publish fake-local/fake-1001 --dry-run
node bin/watch.mjs publish fake-local/fake-1001         # 贴回评论区
```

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

Notion 那行是刻意的：官方 API 没有「创建评论」接口，所以适配器声明 `postComment: false`、`appendBlocks: true`，`publish` 会把报告作为 block 追加到需求页面正文末尾。这仍然是「其他开发者能看到」的，只是形式不是评论。

## 配置 `trackers.config.json`

配置文件不进仓库（在 .gitignore 里），只提交 `trackers.config.example.json`。凭证一律写 `env:NAME`，运行时由 `resolveValue` 解析，缺失直接报错而不是静默用空值。

```json
{
  "trackers": [
    { "name": "github-order", "kind": "github", "token": "env:GITHUB_TOKEN",
      "repo": "acme/order-service", "labels": ["backend"] }
  ],
  "poll": { "intervalMs": 300000, "limit": 50, "onlyStatus": ["todo", "in_progress"] },
  "automation": { "stack": "spring-boot", "publishComment": true }
}
```

- `name` 必须唯一；它决定队列目录名（slug 化后）和水位线的 key。同一个仓库要拆成两个 tracker 时，`name` 必须不同。
- `poll.onlyStatus` 只入队这两类状态，避免已完成的需求被反复重开。
- `automation.stack` 决定入队提示词里引用的栈规范（`stacks/<stack>.md`）。
- `file` / `commentsFile`（fake 适配器用）里的相对路径**按配置文件所在目录解析**，不是按当前工作目录，所以从任何 cwd 调用 `watch.mjs` 结果都一致；绝对路径原样保留。
- 环境变量覆盖（测试/隔离用）：`BP_TRACKER_CONFIG`（配置路径）、`BP_QUEUE_DIR`（队列目录）、`BP_TRACKER_STATE`（水位线文件）。

## CLI

| 命令 | 作用 |
| --- | --- |
| `doctor` | 逐平台探活：加载配置、实例化适配器、拉一条需求。全绿才算配置可用 |
| `list [--json] [--tracker a,b]` | 列出所有指派给我的需求 |
| `poll [--once] [--force] [--dry-run]` | 拉取变化并入队；`--once` 跑一轮就退 |
| `serve [--interval N]` | 常驻轮询，每轮 poll 后自动回写已完成的报告 |
| `report <tracker>/<slug> [--json]` | 读取任务报告（优先 `queue/.../report.md`，其次 `runs/<run>/08-自检报告.md`） |
| `report --all` | 一次打印队列里所有报告，作为交付摘要 |
| `publish <tracker>/<slug> [--dry-run]` | 把报告贴回平台评论区 |
| `publish [--dry-run]` | 不带任务参数 = 把所有「有报告且未回写」的任务一次性发出去 |

## 水位线与幂等

水位线存在 `runs/.tracker-state.json`，key 是 `<trackerSlug>:<issueId>`，value 里的 `updatedAt` 就是上次入队时平台上的更新时间。`poll` 时 `updatedAt` 没变就跳过，所以重复跑不会重复建任务。需求在平台上被更新过，才会重新入队（`meta.json` 里记 `previousUpdatedAt` 便于回溯）。`--force` 强制重拉。

## 队列里有什么

```
queue/github-order/order-42/
├── requirement.md     # 平台原文 + 来源/链接/状态/指派人/更新时间（逐字照录，不许润色）
├── meta.json          # 平台、issue、runSlug、入队时间、上一次 updatedAt
├── prompt.md          # 给 agent 的完整任务说明（阶段清单 + 硬约束 + 栈规范路径）
├── report.md          # agent 跑完 08 后放进来
└── published.json     # 回写成功后的凭证（时间、返回 id/url、字符数）
```

对应的 run 目录是 `runs/<trackerSlug>-<issueSlug>/`，和手工 `pipeline.mjs init` 出来的结构完全一样，所以 06 的代码、07 的验证记录、08 的自检报告都能用 `pipeline.mjs check` 逐道过闸门。

## 接一个新平台

三步：

1. 在 `trackers/adapters/` 下新建 `<kind>.mjs`，导出 `{ kind, capabilities, create(cfg, log) }`；
2. `create()` 返回的实例实现 `listAssigned()` 和 `fetchRequirement()`，按需实现 `postComment/appendReport`、`listTransitions/transition`；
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
  "labels": ["backend"]
}
```

## 为什么是轮询而不是 webhook

主流平台建 webhook 都要仓库/项目管理员权限，而这条流水线的使用者通常是普通开发者。轮询 + 水位线的代价是「最坏延迟 = 轮询间隔」，换来的是零权限、零配置、随时能停。要更低延迟，把 `poll.intervalMs` 调小即可；要事件驱动，可以在现有 `poll` 外面套一层接收 webhook 的转发器，它只需要调用 `poll --once`。

## 已知限制

- 增量同步依赖平台返回的 `updatedAt`。个别平台（如 TAPD 的部分列表接口）时间精度只到秒，同一秒内两次修改会被当成没变，需要 `--force`。
- `serve` 单进程串行轮询，tracker 多时延迟叠加；当前规模下够用，要并发得自己拆进程。
- 评论长度上限由平台决定（Jira 约 32k 字符）。`publish` 不做截断，超长时平台会报错并保留本地 `report.md`，可以手动精简后再发。
- 没有做「自动把平台状态改成开发中/已完成」的默认行为。`transitionAfterDone` 目前只是配置项，实际流转需要显式调用适配器（避免 agent 自动把需求关掉）。
