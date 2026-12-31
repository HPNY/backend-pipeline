**简体中文** | [English](README.md)

# backend-pipeline —— 从后端需求到可运行后端工程

一条把「后端收到的需求」变成「能编译、能跑测试的后端工程」的 agent 自动化流水线。当前版本 **1.1.1**。

> 仓库：<https://github.com/HPNY/backend-pipeline> · 发布包：[Releases](https://github.com/HPNY/backend-pipeline/releases)

它不生成一次就完事，而是把交付过程切成 **10 个阶段、10 道校验闸门**：先判断需求「能不能做、是不是我的」，再逐阶段产出文档与代码，**每个阶段一个产物 + 一道闸门**。闸门不过，流水线就停在那里，不允许带着半成品往下游走；测试结果以流水线亲自复跑落盘的退出码为准。

```
00 需求原文 → 00a 需求分诊 ─┬─ auto ──────→ 01 需求澄清 → 02 领域建模 → 03 接口契约
                            │                 → 04 数据模型 → 05 实现计划 → 06 代码实现
                            │                 → 07 测试验证(verify 真复跑) → 08 自检交付
                            ├─ needs-info → 生成待确认清单，回写平台并暂停
                            ├─ blocked    → 记录阻塞原因并暂停
                            └─ not-mine   → 判定不归本后端，停止
```

## 为什么需要它

直接把一句需求丢给模型写代码，常见问题不是「写不出来」，而是：

- 需求本身不可执行、信息不够，模型却硬着头皮脑补，写完才发现方向错了；
- 接口、表结构、代码三者各写各的，字段名对不上；
- 代码看着完整，测试记录是手写的，一行都没真正跑过；
- 值守场景下，agent 把需求看了一遍就当成「已处理」，或者擅自改错仓库、擅自关单。

这条流水线把这些问题变成硬约束：

| 问题 | 流水线里的对应机制 |
| --- | --- |
| 需求不可执行却被硬做 | 00a 先分诊：`auto / needs-info / blocked / not-mine` 四选一，有阻塞性缺口就不许判 auto；证据必须是 run 目录里真实存在的文件（如 Swagger 取证） |
| 需求歧义被脑补 | 01 强制列出「假设 + 级别 + 影响 + 如何证伪」和「不做什么」，阻塞性假设不得标成非阻塞 |
| 契约对不上 | 03 接口契约 / 04 数据模型 / 05 文件清单三份产物互相引用，闸门逐条比对 |
| 代码没跑过 | 07 必须由 `pipeline verify` 真实执行构建与测试，退出码落盘到机器记录；手写「测试通过」过不了 g07 |
| 交付报告夸大其词 | 08 必须是六节结构化报告（完成范围/未完成项/验收对照表/闸门结果/已知限制/最终结论），验收表每行给可核查证据；回写前还要过 `report.mjs` |
| 值守时乱改、乱关单 | 轮询只记快照不算评判，`judge/pause/resume` 显式记账；brownfield 改动回写前需人工 `approve`；状态流转默认关闭 |

## 快速开始（greenfield，手工驱动）

环境：Node.js ≥ 20（运行时零第三方依赖）。要真正编译运行生成的工程，还需要目标栈的工具链（如 Java 17 + Maven，或 Node + npm）。

```bash
cd backend-pipeline

# 1. 准备需求原文并创建 run（00-需求原文.md 由 init 逐字写入）
cat examples/requirements/order-center.md
node bin/pipeline.mjs init order-center \
  --req examples/requirements/order-center.md \
  --stack spring-boot

# 2. 00a 分诊：run 渲染提示词，交给 agent 产出 00a-分诊.md + triage.json（+ 取证文件）
node bin/pipeline.mjs run order-center 00a
node bin/pipeline.mjs check order-center 00a

# 3. 分诊为 auto 才能继续；逐阶段推进：渲染提示词 → agent 写产物 → 过闸门
node bin/pipeline.mjs run order-center 01
node bin/pipeline.mjs check order-center 01
# … 02 → 03 → 04 → 05 → 06 同理 …

# 4. 06 写完后，由流水线真实执行构建与测试（不是手写记录）
node bin/pipeline.mjs verify order-center

# 5. 07 补测试与验证记录，08 写结构化自检报告，各自过闸门
node bin/pipeline.mjs run order-center 07
node bin/pipeline.mjs check order-center 07
node bin/pipeline.mjs run order-center 08
node bin/pipeline.mjs check order-center 08

# 6. 看整体进度
node bin/pipeline.mjs status order-center
node bin/pipeline.mjs check order-center
```

`run` 只负责打印**给 agent 的提示词**（并存档到 `.prompts/`），里面包含：本阶段目标、必须遵守的约束、反模式、上游产物全文、产物结构模板路径、栈规范。把它整段喂给执行该阶段的 agent，由 agent 写产物。

`run <slug> 01` 及之后的阶段有两道前置检查：g00a 分诊闸门必须通过；`triage.json` 的 `verdict` 必须是 `auto`。否则直接报错退出，不渲染提示词。

## 阶段与闸门

| 阶段 | 产物 | 闸门 | 闸门要求 |
| --- | --- | --- | --- |
| 00 需求原文录入 | `00-需求原文.md` | `g00-requirement` | 原文照录 ≥10 字，无占位符 |
| 00a 需求分诊与可执行性判定 | `00a-分诊.md` + `triage.json`（needs-info 时另有 `pending-questions.md`） | `g00a-triage` | 四节齐全；triage.json 字段合法；阻塞性缺口与 verdict 一致；证据文件真实存在；缺口表与 JSON 的阻塞数、编号对得上 |
| 01 需求澄清与验收标准 | `01-需求澄清.md` | `g01-clarify` | ≥3 条 Given-When-Then 验收标准；有假设章节且每条假设有「级别」列；有「不做什么」章节 |
| 02 领域建模 | `02-领域模型.md` | `g02-domain` | ≥2 个实体；状态机 ≥3 个状态；≥2 条领域不变量 |
| 03 接口契约 | `03-接口契约.md` | `g03-api` | ≥3 个端点；有错误码表；有分页/幂等/鉴权/统一响应约定 |
| 04 数据模型与 DDL | `04-数据模型.md` | `g04-data` | ≥2 张代码围栏内的 `CREATE TABLE`（正文里的 `SHOW CREATE TABLE` 示例不算）；每张表都有主键；有审计字段；有索引 |
| 05 实现计划与文件清单 | `05-实现计划.md` | `g05-plan` | 有文件清单表（含「路径」列）；每个端点都能映射到文件；有任务拓扑 |
| 06 代码实现 | `06-代码/` | `g06-code` | 清单与代码双向对齐（构建产物目录除外）；无 TODO/FIXME；无空壳文件 |
| 07 测试与验证 | `07-测试/` + `07-验证记录.md` | `g07-test` | ≥3 个测试用例；有验证记录；最后一轮证据为通过；**必须有 `verify` 落盘的 `07-验证记录.exec.json` 且全部命令退出码 0** |
| 08 自检与交付 | `08-自检报告.md` | `g08-selfcheck` | 验收对照表含「验收」列与「证据/验证/测试」列且每行证据可核查；六节结构化报告齐全且非空；结论三选一 |

闸门的实现全部在 `bin/lib/validate.mjs`（报告结构校验在 `bin/lib/report.mjs`），参数在 `pipeline.json` 的 `gates` 段。改阈值只改 `pipeline.json`，不用动代码。

## 00a 需求分诊：先判断值不值得做、能不能做

分诊读取 00 原文，输出两份机器可校验的产物：`00a-分诊.md`（人读，含「分诊结论」「缺口清单」「取证记录」「下一步」四节）与 `triage.json`（机读）。

| verdict | 含义 | 流水线行为 |
| --- | --- | --- |
| `auto` | 信息足够、无阻塞性缺口，可直接开发 | 允许进入 01–08 |
| `needs-info` | 存在必须由需求方回答的阻塞性缺口 | 产出 `pending-questions.md`（待确认清单）；`watch judge` 会把它回写平台并暂停任务，等需求更新后再重新评判 |
| `blocked` | 依赖外部条件/前置系统未就绪，当前无法推进 | 暂停，等待条件解除后 `resume` |
| `not-mine` | 不属于本后端仓库/本流水线职责（如纯前端、纯数据、未映射仓库） | 停止，不回写报告 |

`category` 三选一：`independent`（本仓库可独立完成）、`needs-backend`（需要后端配合/其他后端模块）、`uncertain`（不确定）。

`triage.json` 形状：

```json
{
  "verdict": "needs-info",
  "category": "needs-backend",
  "reason": "退款金额口径与对账归属未明确，无法确定落表字段与接口返回。",
  "gaps": [
    {
      "id": "G-01",
      "item": "退款金额是否含运费",
      "evidence": "01 原文只说按实付金额退款，未提运费",
      "whoCanAnswer": "产品经理 / 订单业务方",
      "impact": "影响 refund_amount 字段口径与对账 SQL",
      "blocking": true
    }
  ],
  "evidence": ["runs/order-center/evidence/swagger-订单.md"]
}
```

闸门 `g00a-triage` 的关键规则：

- `gaps` 无缺口写 `[]`；每项 `id` 形如 `G-01` 且不重复，`item/evidence/whoCanAnswer/impact` 各 ≥2 字，`blocking` 必须是布尔值；
- `verdict: auto` 时不允许任何 `blocking: true`；`needs-info` / `blocked` 时至少要有一项 `blocking: true`；`blocking: true` 的 `whoCanAnswer` 不能写「无需确认/无/待定位」；
- `evidence` 是字符串数组，每项必须是 `runs/<slug>/` 内的相对路径且文件**真实存在**（未取证写 `[]`）——空口说「已查接口文档」不算数；
- `00a-分诊.md` 必须写出 verdict 与 category 词；缺口表「是否阻塞」列标 `是/true/blocking/阻塞` 的行数必须等于 JSON 里 `blocking: true` 的数量，且每个缺口编号都出现在 md 里；
- `verdict: needs-info` 时必须同时产出 `runs/<slug>/pending-questions.md`（≥10 字符）。

## 取证：Swagger / OpenAPI 探针

分诊里的「已核对接口」「文档未定义某字段」这类结论需要证据。`bin/probe.mjs` 把 Swagger 2.0 / OpenAPI 3.x（仅 JSON）拉下来，按关键词、路径段或 Schema 名做精确过滤，输出可读报告或纯 JSON，供 agent 写进 `runs/<slug>/evidence/`。

```bash
mkdir -p runs/order-center/evidence

# 1. 拉取并缓存原始 spec，同时按关键词过滤出人类可读报告（提示走 stderr，重定向干净）
node bin/probe.mjs swagger --url https://order.example.com/v3/api-docs \
  --cache runs/order-center/evidence/swagger-cache.json \
  --kw 退款,取消 > runs/order-center/evidence/swagger-退款.md

# 2. 路径段整段匹配 + 关键词取交集（AND）；多个 --path 需同时满足
node bin/probe.mjs swagger --url https://order.example.com/v3/api-docs --path orders --kw 退款

# 3. 查某个实体的字段清单；--json 输出纯 JSON 供脚本消费
node bin/probe.mjs swagger --url https://order.example.com/v3/api-docs --def Refund --json

# 4. 本地文件同样支持（http(s) / file:/// / 本地路径）
node bin/probe.mjs swagger --url ./specs/order.json --kw 退款
```

选项与行为：

| 选项 | 说明 |
| --- | --- |
| `--url <URL|文件>` | 必填。http(s) 远程、`file:///` 或本地路径；仅 JSON，不解析 YAML |
| `--cache <file>` | 成功后把原始 spec 写入该文件；实时抓取全部失败时若缓存存在则降级读缓存（退出码 0，`fromCache: true`，提示「实时抓取失败，使用缓存」）。本地路径不存在/非法不降级 |
| `--kw <词[,词…]>` | 关键词过滤，可重复或逗号分隔，OR，大小写不敏感；匹配 path、方法、summary、description、operationId、tags、参数名与描述、请求响应字段名与描述、title、enum、被引用 schema 名 |
| `--path <段>` | 路径段整段相等过滤，可重复，多个需同时满足；`--path orders` 命中 `/orders`、`/orders/{id}`，不命中 `/reorder` |
| `--def <实体名>` | 输出指定 Schema 的字段清单（可与 `--kw/--path` 并用） |
| `--json` | stdout 只输出 JSON，提示走 stderr |
| `--retries <n>` | HTTP GET 重试次数（默认 3，含首次），指数退避 |
| `--retry-delay <ms>` | 重试基础间隔（默认 3000ms） |
| `--timeout <ms>` | 单次请求超时（默认 15000ms） |
| `--depth <n>` | Schema 展开深度（默认 3；0 不展开） |
| `-h / --help` | 用法 |

`--kw` 与 `--path` 同时给出时取交集。无过滤条件输出概览。过滤后无命中时人类输出以「未找到匹配」开头、退出码 0；`--json` 下 `ok: true, matches: []`。退出码：0 成功（含缓存降级、无命中），1 运行失败，2 用法错误。

JSON 字段：`ok, mode(overview|query|def), source, fetchedFrom(network|local|cache), fromCache, warning, stale, attempts, failures, cachePath, cacheWritten, notices, title, version, specVersion, format(swagger2|openapi3), stats{paths,endpoints,schemas}, query{kw,path,def}, endpoints, schemas, matches, fieldMatches, schemaMatches`。

限制：仅解析本地 `$ref`；只读、只发 GET、只写 `--cache` 指定的文件，不跟随 3xx；循环或超深度引用以截断占位展示；`oneOf/anyOf` 以 `variants` 展示。

## 真实验证：`pipeline verify`

g07 不再只读手写记录：07 阶段必须运行

```bash
node bin/pipeline.mjs verify <runSlug> [--cwd <工程目录>]
```

它会读取 `.meta.json` 的栈，按 `pipeline.json` 的 `verify.<stack>` 逐条真实执行命令：

| 栈 | 标记文件 | 命令（按顺序，失败即停） |
| --- | --- | --- |
| `spring-boot` | `pom.xml` | `mvn -q test`（超时 600s） |
| `nest-ts` | `package.json` | `npm install --no-audit --no-fund` → `npm run build --if-present` → `npm test` |

- 默认在 `runs/<slug>/06-代码/` 下自动发现含标记文件的最浅工程目录（跳过 `node_modules/target/.git/dist/build/.idea/.gradle/coverage`，最多 4 层）；找不到或同级有多个候选时用 `--cwd` 指定；
- 每条命令记录 `exitCode`、`ok`、`timedOut`、`durationMs`、`outputTail`（末尾 4000 字符）等，写入 `runs/<slug>/07-验证记录.exec.json`（schema 1，含 `verifiedAt`、`projectDir` 等）；
- 任一命令非零退出/超时/无法启动即停止，后续命令不再执行；CLI 打印「验证未通过：请修复后重新执行 verify，不要手改机器记录。」并退出 1；全部通过打印「验证通过」退出 0；
- 栈没有在 `pipeline.json` 声明验证命令时直接报错，不会静默跳过。

g07 的判定：`exec.json` 存在、`commands` 非空、`ok === true` 且每条命令 `exitCode === 0` 且未超时；同时 `07-验证记录.md` 的最后一轮证据必须是通过。修复代码后重新 `verify` 会覆盖机器记录；旧 run 没有这份记录一律不通过。

## 设计约定

这几条是流水线的行为准则，写进了 `pipeline.json` 的 `conventions`，也写进了每个阶段的提示词：

1. **原文照录**。`00-需求原文.md` 逐字复制用户输入，禁止润色、禁止补写。后续所有澄清都基于原文，不允许「顺手改一下需求」。
2. **先分诊再动手**。00a 不通过、或结论不是 `auto`，不进入任何开发阶段；阻塞性缺口不许降级成非阻塞。
3. **证据优先**。任何「已完成」的声明都要带证据：`文件路径:行号`、测试名、或 `命令 + 退出码`；分诊证据必须是 run 目录内真实存在的文件；测试以机器落盘的退出码为准。
4. **无占位符**。交付代码里禁止 `TODO / FIXME / XXX / 待实现`。想留坑就写进 08 的「已知限制」，不能留在代码里。
5. **闸门只认产物**。闸门读的是 run 目录里的文件与机器记录，不读 agent 的自我汇报。说「我写好了」不算数。

## 值守闭环：需求平台 → 分诊 → 开发 → 回写

`trackers/` + `bin/watch.mjs` 负责把「平台上指派给我的需求」变成流水线输入，并把通过校验的报告贴回平台。**watch 本身不写代码**；它只做四件事：列出指派给我的需求、取需求原文、把报告贴回评论区、按需流转状态。

核心纪律：**扫描过 ≠ 评判过**。`poll` 只更新快照账本 `runs/.ledger/snapshots.json`（按内容指纹判重），只有显式 `judge / pause / resume` 才写评判账本 `runs/.ledger/judged.json`。

```
poll ──→ queue/<tracker>/<slug>/{requirement.md,meta.json,prompt.md}
            │  agent 读 prompt.md：先做 00a 分诊，写 runs/<runSlug>/triage.json
            ▼
       watch judge <task>  ── 读 triage.json 记账
            ├─ auto       → 继续 01…08；08 报告复制为 queue/.../report.md → publish
            ├─ needs-info → 回写待确认清单到平台并暂停；需求方答复/需求更新后 resume 重新评判
            ├─ blocked    → 暂停，等外部条件解除后 resume
            └─ not-mine   → 停止，不回写
```

```bash
cd backend-pipeline
node bin/watch.mjs init-config --kind fake --name fake-local   # 生成只含 fake-local 的 trackers.config.json；接真实平台时改用 --kind <平台> 并按需填 env:NAME
node bin/watch.mjs doctor                              # 先探活，全绿再往下
node bin/watch.mjs poll --once                         # 拉取变化并入队（生成 prompt.md）
# 把 queue/<tracker>/<slug>/prompt.md 交给 agent：先 00a，再 judge
node bin/watch.mjs judge fake-local/fake-1001          # 不带 --verdict 时读 runs/<runSlug>/triage.json
node bin/watch.mjs ledger                              # 看评判账本：待评判 / 已暂停 / 可继续(auto)
# … agent 执行 01→08，把 08-自检报告.md 复制为 queue/.../report.md …
node bin/watch.mjs report fake-local/fake-1001         # 读取并校验六节报告
node bin/watch.mjs approve <task> --by 张三            # brownfield 且 requireApproval!==false 时，回写前必须人工审批
node bin/watch.mjs publish fake-local/fake-1001 --dry-run
node bin/watch.mjs publish fake-local/fake-1001        # 校验报告 → 回写平台 → 回读确认 → 写 published.json
```

没有平台账号也能先跑通：示例配置里的 `fake-local` 读本地 JSON，行为与真实平台一致。适配器清单、配置字段、接新平台方法详见 [trackers/README.md](trackers/README.md)。

### 配置 `automation`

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

| 字段 | 说明 |
| --- | --- |
| `stack` | 未命中仓库映射时使用的栈 profile |
| `mode` | `auto`（默认，命中 `repos` 即 brownfield，否则 greenfield）、`greenfield`、`brownfield`。强制 `brownfield` 但未命中映射时，提示词要求分诊判 `not-mine`，不凭空新建工程 |
| `repos[]` | 仓库映射：`tracker`（空或等于 tracker 名/kind/slug）、`workspaceId`（可选，与 issue 元数据的工作空间比较）匹配第一条后取 `repo/branch/paths/stack` |
| `publishComment` | 是否允许回写平台 |
| `requireApproval` | brownfield 回写前是否需要 `approve`（默认 true） |
| `transitionAfterDone` + `doneStatus` | 仅当报告结论为「通过」、`transitionAfterDone === true`、配置了 `doneStatus` 且适配器声明支持流转时，`publish` 成功后才自动流转 |
| `dueWithin` | `due` 命令默认的「临期」窗口，默认 `3d` |
| `notify.webhooks` | 心跳通知地址，数组或逗号分隔字符串，建议 `env:NAME`；留空数组表示不推送 |

### 账本、暂停与恢复

- `poll` 为每个指派给我的需求记录内容指纹；指纹没变不重复入队。平台需求更新（指纹变化）后，即使任务此前处于暂停，也会重新进入待评判。离开视野复查：本轮已完成（done）→ 以 `closed_upstream` 暂停；不再指派给我 → 以 `owner_dropped` 暂停；之后任务重新出现在列表里仍可复查。
- `judge <task> [--verdict auto|needs-info|blocked|not-mine] [--category independent|needs-backend|uncertain] [--note <原因>] [--pause] [--triage <file>]`：显式记录评判结论。缺省读 `runs/<runSlug>/triage.json`；命令行 `--verdict` 与 triage.json 不一致时会提示覆盖。`auto` 且仍有阻塞性缺口会被拒绝；`needs-info` 必须有 `queue/<tracker>/<slug>/pending-questions.md`，judge 会以「## 需求待确认清单」为标题回写平台（`postComment` 或 `appendBlocks`），成功写 `questions-published.json`（同一指纹不重发），失败写 `questions-failed.json` 且不记为已评判。非 `auto` 或带 `--pause` 的任务进入暂停。
- `pause <task> [--reason <原因>]`：手工暂停（默认原因 `manual`）。
- `resume <task>`：恢复任务；若此前结论不是 `auto`，会清掉 verdict 重新进入待评判（需要再次 judge）。
- `ledger [--json]`：查看评判账本（状态/任务/结论/原因/指纹/标题）。
- `approve <task> --by <审批人> [--note <说明>]`：写入 `queue/<tracker>/<slug>/approval.json`。brownfield 且 `requireApproval !== false` 时，没有审批文件 `publish` 会以 `APPROVAL_REQUIRED` 拒绝。

### 到期与通知

- `due [--within 3d] [--json] [--tracker a,b]`：按 `dueDate` 分桶——已逾期未完成 `overdueOpen`、已逾期待验收 `overdueAcceptance`、临期 `upcoming`、无截止 `noDue`；已完成跳过；仅日期的截止按当地 23:59:59 计；部分平台读取失败退出码 2。
- `notify [--dry-run] [--webhook <url>]`：手动发送一次心跳。`serve` / `poll` 每轮结束（含零变化，非 `--dry-run`）都会写心跳文件 `runs/.watch-last-run.json`，配置了 webhook 时同时 POST 心跳 JSON（`event, at, ok, summary{created,updated,pending,paused,published,failed}, text` 等），默认超时 10s。
- `init-config [--kind <kind>] [--name <name>] [--out <file>] [--force]`：从示例生成干净的 `trackers.config.json`（可按平台过滤），自动填充 `automation` 默认值；已存在需 `--force`。

### brownfield 的边界

`repos` 映射只把目标仓库、分支、优先改动路径写进任务元数据与提示词，**watch 不会自动 clone / checkout / push**。使用前请自己准备好目标仓库的工作副本；提示词要求 agent：先读现有代码并沿用现有风格、不做无关重构与依赖升级、不 commit/push/切分支、06 在 `06-代码/` 下输出改动说明与 `changes.diff` 摘要、07 在真实仓库跑测试（`verify --cwd <仓库路径>`）、08 报告写明改动文件与影响范围。回写平台前必须人工 `approve`。

## 扩展

### 加一个栈

复制 `stacks/spring-boot.md` 改成你的栈，保持**章节标题逐字一致**（版本基线 / 目录结构 / 分层依赖规则 / 命名约定 / 统一响应 / 统一异常 / 统一分页 / 数据访问 / 校验 / 测试 / 构建与验证命令 / 代码风格红线），然后在 `pipeline.json` 的 `verify` 里声明该栈的标记文件与验证命令即可。栈 profile 通过 `init --stack` 选择，`stacks` 子命令自动发现。

章节标题保持一致的原因：提示词里用标题锚点引用栈规范的某一段，标题改了引用就失效。

### 改闸门阈值

直接改 `pipeline.json` 的 `gates`，例如 `"g03-api": { "minEndpoints": 5 }`。

### 加一个阶段

四步，缺一不可：

1. `pipeline.json` 的 `stages` 里加一项，写清 `reads`（上游阶段 id）、`outputs`、`gate`、`must`；
2. `templates/` 加对应模板；
3. `prompts/` 加对应提示词；
4. `bin/lib/validate.mjs` 实现这个 gate，并在 `pipeline.json` 的 `gates` 里配参数。

### 换一种产物形态

阶段 06 的产物是目录（`06-代码/`），阶段 07 同时有目录和文件（`07-测试/` + `07-验证记录.md`）。`outputs` 以 `/` 结尾即视为目录，闸门会遍历目录内容而不是读单个文件。

## 测试

```bash
cd backend-pipeline
node --test tests/
# 169 tests / 169 pass / 0 fail（零第三方依赖，约 30s）
```

测试覆盖：markdown 解析与端点提取；g00–g08 十道闸门的正反例；`triage` 分诊闸门与 `watch judge` 记账；`probe` 探针（Swagger 2 / OpenAPI 3、过滤、缓存降级、超时重试、CLI）；`verify` 真实验证（成功/失败即停/超时/输出截断/工程发现/CLI 分诊硬闸门）；`report` 六节报告解析与修订；`watch` 平台值守全流程（账本、暂停恢复、回写校验、审批、到期、通知、初始化配置）；trackers 接入层（契约 / 配置 / 注册表 / fake 往返）。fixtures 在 `tests/fixtures/`。

## CLI 参考

### `bin/pipeline.mjs`

```
init      <slug> --req <file|-> [--stack <profile>] [--title <t>]   创建 run（写入 00-需求原文.md）
run       <slug> <stageId>                                          渲染该阶段 Agent 提示词
check     <slug> [stageId] [--json]                                 执行闸门校验（有 FAIL 退出码 1）
status    <slug>                                                    阶段进度
list                                                                列出所有 run
stacks                                                              列出栈 profile
endpoints <slug> [stageId]                                          列出接口契约里的端点
verify    <slug> [--cwd <dir>]                                      真实执行构建与测试并写机器记录
```

`--req -` 表示从标准输入读需求原文。

### `bin/probe.mjs`

```
swagger --url <URL|文件> [--cache <file>] [--kw <词[,词…]>] [--path <段>] [--def <实体>]
        [--json] [--retries <n>] [--retry-delay <ms>] [--timeout <ms>] [--depth <n>]
```

详见上文「取证：Swagger / OpenAPI 探针」。

### `bin/watch.mjs`

```
init-config [--kind k] [--name n] [--out f] [--force]   从示例生成配置
doctor                                                 逐平台探活
list        [--json] [--tracker a,b]                   列出指派给我的需求
poll        [--once] [--force] [--dry-run]             拉取变化并入队（只写快照）
serve       [--interval N]                             常驻轮询 + 自动回写
judge       <task> [--verdict v] [--category c] [--note t] [--pause] [--triage file]
pause       <task> [--reason r]                        暂停任务
resume      <task>                                     恢复任务（非 auto 结论重新待评判）
ledger      [--json]                                   查看评判账本
approve     <task> --by <审批人> [--note t]            人工审批（brownfield 回写前）
report      <task> [--json] | --all                    读取报告（并校验六节结构）
publish     [<task>] [--dry-run]                       回写平台（不带 task = 批量）
due         [--within 3d] [--json] [--tracker a,b]     到期/临期分桶
notify      [--dry-run] [--webhook url]                手动发送一次心跳
```

`<task>` 写作 `<tracker>/<slug>`，如 `fake-local/fake-1001`。`publish` 失败会写 `publish-failed.json`（原因可能是 `PAUSED` / `NOT_JUDGED` / `BAD_REPORT` / `APPROVAL_REQUIRED` 等）；同一份报告内容未变不重复回写，内容变化会以修订版 `vN` 发布。

### 环境变量

| 变量 | 作用 |
| --- | --- |
| `BP_TRACKER_CONFIG` | 配置文件路径（默认 `trackers.config.json`） |
| `BP_QUEUE_DIR` | 队列目录（默认 `queue/`） |
| `BP_LEDGER_DIR` | 账本目录（默认 `runs/.ledger/`，内含 `snapshots.json`、`judged.json`） |
| `BP_TRACKER_STATE` | 旧版水位线文件路径，仅用于从 v1.0.x 迁移到指纹账本 |
| `BP_HEARTBEAT_FILE` | 心跳文件（默认 `runs/.watch-last-run.json`） |
| `BP_NOTIFY_WEBHOOKS` | 追加/覆盖心跳通知 webhook |
| `BP_MAVEN` | 覆盖 `spring-boot` 验证命令里的 `mvn` 可执行文件（测试或特殊环境用） |

## 一次 run 里有什么

```
runs/order-center/
├── .meta.json                  # slug、栈、创建时间、需求来源
├── .prompts/                   # run 时渲染过的提示词存档
├── .templates/                 # 模板副本，仅作结构参考，不算产物
├── 00-需求原文.md
├── 00a-分诊.md
├── triage.json                 # 分诊结论（机读）
├── evidence/                   # 取证文件（probe 输出、缓存的 spec 等）
├── pending-questions.md        # verdict=needs-info 时的待确认清单
├── 01-需求澄清.md
├── 02-领域模型.md
├── 03-接口契约.md
├── 04-数据模型.md
├── 05-实现计划.md
├── 06-代码/                    # 真正能编译的工程
├── 07-测试/                    # 测试代码
├── 07-验证记录.md              # 命令 + 退出码 + 关键输出（人读）
├── 07-验证记录.exec.json       # pipeline verify 落盘的机器证据
└── 08-自检报告.md              # 六节结构化交付报告
```

`.templates/` 单独存放是刻意的：模板只是「长什么样」的参考，不是产物。早期版本把模板直接写成产物，结果 01–05 的闸门在 agent 什么都没做的情况下全部通过 —— 闸门就失去了意义。

`runs/`、`queue/`、`trackers.config.json` 均不入库，属于本地产物，可整体删除。仓库里的旧样例 `runs/order-center` 是 v1.0.1 时代产物，不随 v1.1.x 发布；用 v1.1.x 校验旧 run 会缺 00a 分诊、01 假设「级别」列与 07 机器记录，需要按新模板补齐后重新 `verify`。

## 从 v1.0.x 升级到 1.1.0

- 新增 00a 分诊阶段与闸门 `g00a-triage`：旧 run 需补 `00a-分诊.md`、`triage.json`（及证据文件），且 `verdict` 为 `auto` 才能继续推进后续阶段；
- `g01-clarify` 要求假设表带「级别」列（阻塞 / 非阻塞）；
- `g07-test` 要求 `pipeline verify` 生成的 `07-验证记录.exec.json`；
- `g08-selfcheck` 要求六节结构化报告（完成范围 / 未完成项 / 验收对照表 / 闸门结果 / 已知限制 / 最终结论）；
- `watch` 的增量判重从 `updatedAt` 水位线改为内容指纹账本，新增 `judge/pause/resume/ledger/approve/due/notify/init-config` 子命令与 `brownfield` 人工审批；旧 `runs/.tracker-state.json` 会在首次运行时迁移为快照（`fp: "legacy"`），不写评判账本，旧任务重新进入待评判；
- 新增 `bin/probe.mjs`（`backend-probe`）与 `pipeline verify`（`backend-verify` 仍是完整性校验）；
- 优化项逐条落地情况见 [docs/optimization-from-tapd-workflow.md](docs/optimization-from-tapd-workflow.md)。

## 1.1.1 变更

- 修 `g06-code` 误判：源码里的错误码 `TODO_NOT_FOUND` 曾被当成占位标记 `TODO`。占位检查现在按标识符边界判断（`TODO_NOT_FOUND` 放行，注释里的 `TODO:` 仍然拦截）。
- 修 `g07-test` 验收编号覆盖：原先只扫 `07-测试/` 的文件名，导致测试清单里写的每个 `AC-xx` 都被报「未覆盖」；现在改为扫测试文件正文。
- 重写 `skill/SKILL.md` 为可直接执行的全自动手册：仓库定位、工具链前置（`BP_MAVEN`）、逐阶段循环与「闸门不过就修产物」的纪律、每道闸门的硬要求、常见失败对策、禁止事项。复制 `skill/` 到 `$DSH_HOME/skills/backend-requirement-to-code/` 即可装成 DSH 技能。
- 新增 `examples/requirements/todo-service.md`：用它端到端验证整条流水线 —— 10/10 闸门通过，`mvn -q test` 退出码 0，9 个用例全过。
- 测试：169 个用例全部通过。

## 目录结构

```
backend-pipeline/
├── pipeline.json              # 阶段 + 闸门 + 验证命令声明（唯一事实来源）
├── bin/
│   ├── pipeline.mjs           # 流水线 CLI
│   ├── probe.mjs              # Swagger/OpenAPI 取证探针
│   ├── watch.mjs              # 需求平台值守 / 评判账本 / 审批 / 回写 / 到期 / 通知 CLI
│   ├── verify-package.mjs     # 按 MANIFEST 校验分发包完整性（sha256）
│   ├── build-package.mjs      # 重新生成 MANIFEST.json 与 dist/（zip / tar.gz / SHA256SUMS）
│   └── lib/
│       ├── md.mjs             # markdown 解析工具（章节/表格/编号/围栏）
│       ├── validate.mjs       # 十道闸门的实现
│       ├── verify.mjs         # 真实执行构建测试并落盘机器记录
│       ├── report.mjs         # 六节交付报告解析与哈希
│       └── ledger.mjs         # 快照账本与评判账本
├── prompts/0N-*.md            # 每个阶段给 agent 的提示词（含 00-分诊）
├── templates/0N-*.md          # 每个阶段的产物结构模板
├── stacks/
│   ├── spring-boot.md         # Spring Boot 3 + Java 17 + MyBatis-Plus
│   └── nest-ts.md             # NestJS + TypeScript + Prisma
├── trackers/                  # 需求平台接入层（见 trackers/README.md）
│   ├── adapters/              # 每个平台一个适配器
│   ├── lib/                   # 契约 + HTTP 工具
│   └── README.md              # 接入文档
├── trackers.config.example.json  # 平台配置样例（凭证写 env:NAME）
├── examples/requirements/     # 示例需求原文
├── examples/tracker/          # fake 平台的数据与配置
├── docs/                      # 优化分析文档
├── skill/SKILL.md             # 给其他 agent 的技能说明
├── tests/                     # 零依赖单元/集成测试
├── dist/                      # 分发包（zip / tgz / SHA256SUMS）
├── INSTALL.md                 # 接手方安装与使用说明
├── MANIFEST.json              # 逐文件 sha256 清单
├── package.json               # 版本 1.1.1、bin 入口、license: MIT
├── LICENSE                    # MIT 许可证
├── queue/<tracker>/<slug>/    # 平台需求入队后的任务目录（本地）
└── runs/<slug>/               # 每次执行的产物（本地，可整体删除）
```

## 分发给其他 agent

整包拷走即可（`dist/` 下有 zip 与 tgz）。接手方 agent 先看 [INSTALL.md](INSTALL.md)，三条命令完成自检：

```bash
node bin/verify-package.mjs     # 校验包完整（sha256 比对）
node --test tests/              # 169 个用例自检
node bin/pipeline.mjs init <run> --req <需求文件>
```

`skill/SKILL.md` 是写给其他 agent 的执行手册，含环境要求、分阶段操作、闸门语义与排错。安装、自检与升级步骤见 [INSTALL.md](INSTALL.md)。

改完包内任何文件后，执行 `node bin/build-package.mjs` 重新生成 `MANIFEST.json` 与 `dist/`，再跑 `node bin/verify-package.mjs` 确认逐文件一致。

## 许可证

[MIT](LICENSE) © 2026 HPNY

可以商用、修改、分发、私有使用，只需保留版权声明与许可声明。代码按「原样」提供，不含任何担保。

依赖说明：运行时零第三方依赖（只用 Node 20 内置模块）；`stacks/spring-boot.md` 描述的技术栈（Spring Boot、MyBatis-Plus、Lombok 等）由生成的工程自行引入，各自遵循其原始许可证。
