---
name: backend-requirement-to-code
description: "把后端收到的需求（一段文字、一份文档、几行接口描述、平台工单）转成可编译可测试的后端工程。先做 00a 可执行性分诊（auto / needs-info / blocked / not-mine），再走 01–08 九个开发阶段，每阶段一个产物加一道校验闸门，测试由 pipeline verify 真实复跑。用户说「把这个需求实现成后端代码」「从需求到代码」「按这个接口文档写个服务」「需求评审完帮我落实现」「帮我处理这个平台需求」时使用。"
---

## 目标

把后端需求转成能通过 `pipeline verify`（`mvn test` / `npm test`）的后端工程，每一步留下可核对的证据；对不可执行、信息不足或不属于本后端的「需求」，在动手前就明确说出来，而不是硬写。

## 何时用

用户给出需求原文（文字、markdown、接口列表、PRD 片段、平台工单），要落成后端代码。只要产出物包含「分诊 + 接口契约 + 数据模型 + 可运行代码 + 测试」，就走这条流水线。

不适用于：纯前端页面、一次性脚本、改一行配置。

## 两种进入方式

- **手工驱动**：用户给需求文件 → `pipeline init` → `pipeline run <slug> <stage>` 拿提示词 → 写产物 → `pipeline check <slug> <stage>`。
- **平台值守（watch）**：`watch poll` 已把任务入队到 `queue/<tracker>/<slug>/`，`prompt.md` 就是完整任务说明（含阶段清单、硬约束、greenfield/brownfield 要求）。先读 `prompt.md` 与 `meta.json`，按其执行；分诊后用 `watch judge <task>` 记账，完成后把 08 报告复制为 `report.md` 再 `watch publish <task>`。

根目录是 `backend-pipeline/`（相对工作区）。

## 0 · 建 run

```bash
cd backend-pipeline
node bin/pipeline.mjs init <slug> --req <需求文件路径> --stack spring-boot
```

`slug` 取需求主题的小写连字符形式（如 `order-center`）。`--req -` 从 stdin 读。

需求原文逐字进 `00-需求原文.md`，**禁止润色、禁止补写**。它是后续所有澄清与分诊的锚点。

## 0a · 先分诊（不可跳过）

```bash
node bin/pipeline.mjs run <slug> 00a    # 拿分诊提示词
# …按提示词产出 runs/<slug>/00a-分诊.md、triage.json，以及 evidence/ 下的取证文件…
node bin/pipeline.mjs check <slug> 00a  # g00a-triage 必须通过
```

四选一，写进 `triage.json` 的 `verdict`：

| verdict | 何时判 | 之后做什么 |
| --- | --- | --- |
| `auto` | 信息足够、无阻塞性缺口，可直接开发 | 继续 01–08 |
| `needs-info` | 有必须由需求方回答的阻塞性缺口 | 写 `runs/<slug>/pending-questions.md`（逐条列出问题、为什么阻塞、找谁确认）；平台任务再把同一份清单写到 `queue/<tracker>/<slug>/pending-questions.md`，执行 `watch judge <task> --verdict needs-info` 回写并暂停。**停止，不进入 01** |
| `blocked` | 依赖外部条件未就绪（下游接口、权限、数据、其他团队排期） | `watch judge <task> --verdict blocked`（或 `pause`）；停止 |
| `not-mine` | 纯前端/纯数据/不属于本后端仓库，或 brownfield 强制模式未映射到任何仓库 | `watch judge <task> --verdict not-mine`；停止，不写代码 |

`category` 三选一：`independent`（本仓库可独立完成）/ `needs-backend`（需其他后端模块或团队配合）/ `uncertain`（不确定）。

`gaps` 每项：`{ id: "G-01", item, evidence, whoCanAnswer, impact, blocking: true|false }`。`blocking` 必须是布尔值；阻塞性缺口必须写明谁能回答；`whoCanAnswer` 不能写「无需确认/无/待定位」。`evidence` 是文件路径数组，每项必须真实存在于 `runs/<slug>/` 内（如 `runs/<slug>/evidence/swagger-退款.md`）；没取证就写 `[]`，不要编。

铁律：

- `verdict: auto` 时不允许任何 `blocking: true`；`needs-info` / `blocked` 时至少要有一项 `blocking: true`；
- `00a-分诊.md` 四节齐全（分诊结论 / 缺口清单 / 取证记录 / 下一步），写明 verdict 与 category；缺口表「是否阻塞」列标 `是/true/blocking/阻塞` 的行数必须等于 JSON 里的阻塞数，每个缺口编号都要出现在 md；
- 没有证据不得写「已确认」；阻塞性假设不得为了过闸门标成非阻塞。

### 取证工具：Swagger 探针

需要核对接口是否存在、字段是否定义、枚举有哪些值时，用 `bin/probe.mjs`，不要凭记忆：

```bash
mkdir -p runs/<slug>/evidence
node bin/probe.mjs swagger --url <接口文档地址或本地 JSON 路径> \
  --cache runs/<slug>/evidence/swagger-cache.json \
  --kw <关键词[,关键词]> > runs/<slug>/evidence/swagger-<关键词>.md
node bin/probe.mjs swagger --url <...> --path orders --kw 退款 --json   # 路径段与关键词取交集
node bin/probe.mjs swagger --url <...> --def Refund --json              # 查实体字段
```

- 仅支持 Swagger 2.0 / OpenAPI 3.x 的 JSON（不解析 YAML）；`--path` 是整段相等（`orders` 命中 `/orders/{id}`，不命中 `/reorder`）；`--kw` 与 `--path` 同时给是 AND。
- 远程抓取失败会重试（默认 3 次，指数退避）；全部失败且 `--cache` 文件存在时降级读缓存并提示「实时抓取失败，使用缓存」，退出码 0；本地路径不存在不降级。
- 无命中时人类输出以「未找到匹配」开头、退出码 0——这本身可以作为「文档未定义」的证据，把输出文件写进 `triage.json` 的 `evidence`。
- 退出码 1 是运行失败、2 是用法错误，不要把失败输出当成「未找到」的证据。

## 1–5 · 逐阶段推进（只有 verdict=auto 才能进入）

每个阶段固定三步：

```bash
node bin/pipeline.mjs run <slug> <NN>      # 拿到该阶段的完整提示词
# …按提示词把产物写进 run 目录…
node bin/pipeline.mjs check <slug> <NN>    # 闸门校验，必须 OK 才进下一阶段
```

`run` 对 01 及之后有两道前置检查：g00a 必须通过；`triage.json` 的 `verdict` 必须是 `auto`。不满足会直接报错「00a 分诊闸门尚未通过…」或「分诊判定为 X，不是 auto…」。

| 阶段 | 产物 | 这一阶段真正要解决的问题 |
| --- | --- | --- |
| 01 需求澄清 | `01-需求澄清.md` | 把歧义摊到桌面上：每条假设写清「级别（阻塞/非阻塞）+ 影响 + 如何证伪」，并明确「不做什么」；≥3 条 Given-When-Then 验收标准 |
| 02 领域建模 | `02-领域模型.md` | 实体、状态机（≥3 状态）、领域不变量（≥2 条，用「必须/禁止」） |
| 03 接口契约 | `03-接口契约.md` | 每个端点 METHOD+路径+请求+响应+错误码；分页/幂等/鉴权/统一响应四份约定 |
| 04 数据模型 | `04-数据模型.md` | 完整 DDL、主键、审计字段、索引理由，且与 03 逐字段对齐 |
| 05 实现计划 | `05-实现计划.md` | 文件清单表（路径/职责/对应端点/依赖）+ 任务拓扑 + 风险回滚 |

**03 的端点写法有讲究**：闸门只在「方法 + 空格 + 路径」出现在同一行时识别端点，表格把「方法」「路径」拆成两列会识别不到。用 `### GET /api/v1/orders` 这样的小节标题，或在表格单元格里写 `POST /api/v1/orders`。

**04 的 DDL**：只统计代码围栏里的 `CREATE TABLE`；正文散文里的「CREATE TABLE」不算，但也不要用 `SHOW CREATE TABLE` 示例干扰。

## 6 · 写代码

严格按 05 的文件清单落地。新增文件必须在 08 里说明原因。

栈规范在 `stacks/` 下，`run` 会把对应栈规范整篇塞进提示词：

- `spring-boot`：Spring Boot 3 + Java 17 + MyBatis-Plus，统一 `Result<T>`、全局异常、`PageResult`、`@TableLogic`、`@Version`
- `nest-ts`：NestJS + TypeScript + Prisma，`TransformInterceptor`、`AllExceptionsFilter`、`PageResult`、DTO 校验

分层不得越界：Controller 不直接访问 Repository。统一响应/异常/分页禁止各写各的。代码里禁止 `TODO / FIXME / XXX / 待实现`。

## 7 · 真实跑测试（verify 落盘，不靠手写）

**这一阶段最容易造假，也最容易被识破。**

```bash
node bin/pipeline.mjs verify <slug>             # 默认在 06-代码/ 下自动发现工程
node bin/pipeline.mjs verify <slug> --cwd <目录>  # 多候选或 brownfield 真实仓库时显式指定
```

- 按 `.meta.json` 的栈执行 `pipeline.json` 里 `verify.<stack>` 的命令（spring-boot：`mvn -q test`；nest-ts：`npm install --no-audit --no-fund` → `npm run build --if-present` → `npm test`），失败即停，真实退出码与输出末尾 4000 字符落盘到 `07-验证记录.exec.json`。
- 验证通过（退出码 0）才写 `07-测试/` 的测试用例和 `07-验证记录.md`（命令、关键输出、退出码、测试名）；测试用例数 ≥3，用例名尽量带 01 的验收编号（`AC-01`）。
- `07-验证记录.md` 必须含退出码字样，且**最后一轮**证据是通过；g07 同时要求 `07-验证记录.exec.json` 存在、`ok: true`、每条命令 `exitCode === 0` 且未超时。
- 如果构建真的失败：修代码后重新 `verify`；不要手改 `exec.json`，也不要为了让闸门变绿改数字。栈没有声明验证命令时 verify 会报错，此时按提示手动执行并把真实结果写进验证记录（但 g07 仍要求机器记录，需要先在 `pipeline.json` 声明该栈的 verify 命令）。

## 8 · 自检交付

`08-自检报告.md` 必须是六节结构化报告（二级标题，标题含关键词即可，顺序不限，正文非空）：

1. `## 完成范围`（或 已完成范围 / 完成内容）
2. `## 未完成项`（没有就写「无」）
3. `## 验收对照表`（或 验证证据 / 验收证据 / 验收结果 / 验收情况）：表格需含「验收」列（或「结论」列）与「证据/验证/测试」列，每行证据要能被核查：`文件:行号`、`#L12`、测试名、`BUILD`、`退出码`、`.java`/`.ts` 文件等
4. `## 闸门结果`（或 闸门执行结果）
5. `## 已知限制`（或 限制与范围外 / 已知局限）
6. `## 最终结论`：正文必须写「通过 / 有条件通过 / 不通过」之一（取正文最早出现的判定词，最长优先）

未通过项写原因和后续动作。最后跑一次全量校验：

```bash
node bin/pipeline.mjs check <slug>
```

## 平台值守任务（watch）的额外步骤

1. 读 `queue/<tracker>/<slug>/prompt.md` 与 `meta.json`；确认 `mode`（greenfield / brownfield）、`stack`、`repo` 映射、`runSlug`。
2. 在 `runs/<runSlug>/` 下工作。00a 分诊后执行 `node bin/watch.mjs judge <task>`（或显式 `--verdict`）；`needs-info` 先把清单写到 `queue/<tracker>/<slug>/pending-questions.md` 再 judge，watch 会回写并暂停。**只有 verdict=auto 才继续 01。**
3. 01→08 完成后，把 `runs/<runSlug>/08-自检报告.md` 复制为 `queue/<tracker>/<slug>/report.md`，再 `node bin/watch.mjs publish <task>`。publish 会校验六节结构、确认任务未被暂停且结论为 auto；同一份报告不重复回写，内容变化作为修订版发布。
4. **brownfield**：在存量仓库上修改，先读现有代码与规范，沿用现有分层/命名/错误处理/测试写法，不做无关重构、不升级依赖；不 commit/push/切分支/改远端；06 在 `06-代码/` 下输出改动说明（改动文件、每处改动点、影响范围、未做项）与 `changes.diff` 摘要；07 在真实仓库跑测试（`pipeline verify <runSlug> --cwd <仓库路径>`）；08 写明改动文件与影响范围。回写前必须由人执行 `node bin/watch.mjs approve <task> --by <审批人>`，未审批 `publish` 报 `APPROVAL_REQUIRED`。
5. **greenfield**：在 `runs/<runSlug>/06-代码/` 下新建独立工程，不改动本仓库源码。
6. 被暂停（needs-info / blocked / manual）就停下，不要继续编码；需求方更新需求后由人 `resume`，非 auto 结论会重新进入待评判，需要重新 judge。

## 闸门语义

闸门读的是 run 目录里的**产物文件与机器记录**，不读 agent 的自我汇报。说「我写好了」不算数。

| 闸门 | 硬要求 |
| --- | --- |
| `g00-requirement` | 原文照录 ≥10 字，无占位符 |
| `g00a-triage` | 四节齐全；triage.json 合法；阻塞数与 verdict 一致；证据文件真实存在；缺口编号/阻塞数在 md 中对得上；needs-info 必须有待确认清单 |
| `g01-clarify` | ≥3 条 Given-When-Then 验收标准；有假设章节且带「级别」列；有「不做什么」 |
| `g02-domain` | ≥2 实体；状态机 ≥3 状态；≥2 条不变量 |
| `g03-api` | ≥3 端点；错误码表；四项约定 |
| `g04-data` | ≥2 张围栏内 `CREATE TABLE`；主键；审计字段；索引 |
| `g05-plan` | 文件清单表；每个端点都能映射到文件；任务拓扑 |
| `g06-code` | 清单与代码双向对齐；无 TODO/FIXME；无空壳文件（≥5 行） |
| `g07-test` | ≥3 个测试；验证记录最后一轮通过；必须有 `07-验证记录.exec.json` 且全部命令退出码 0、未超时 |
| `g08-selfcheck` | 验收对照表（含验收列+证据列，每行证据可核查）；六节结构化报告齐全非空；结论三选一 |

阈值都在 `pipeline.json` 的 `gates` 段，改阈值不用动代码。

## 硬约束

1. **原文照录**。`00-需求原文.md` 逐字复制，不许润色。
2. **先分诊再动手**。00a 不通过或 verdict 不是 auto，不进入 01–08。
3. **证据优先**。任何「已完成」都要带 `文件:行号`、测试名或命令+退出码；分诊证据必须是 run 目录内真实文件；测试以 `verify` 落盘的退出码为准。
4. **无占位符**。代码里禁止 `TODO / FIXME / XXX / 待实现`，想留坑就写进 08 的「已知限制」。
5. **闸门不过不前进**。`check` 报 FAIL 就修产物，不要跳阶段。
6. **不伪造测试结果**。退出码是多少就写多少；不手改 `07-验证记录.exec.json`。
7. **不越权**。brownfield 不 commit/push/切分支；不擅自 `resume` 或 `approve` 代替人决策；暂停任务不发布。

## 排错

| 现象 | 原因 |
| --- | --- |
| `init` 后 `check` 全 FAIL | 正常。模板只放在 `.templates/` 作结构参考，不是产物 |
| `run 01` 报「00a 分诊闸门尚未通过」 | 先完成 `run 00a` → 写 `00a-分诊.md` + `triage.json` → `check 00a` |
| `run 01` 报「分诊判定为 X，不是 auto」 | 流水线停在 00a；按 verdict 走 needs-info/blocked/not-mine 流程，或补充取证后重新分诊 |
| `check 00a` 报「仍有 N 项阻塞性缺口却判 auto」 | 存在 `blocking: true` 的缺口；改判 `needs-info` 或 `blocked`，或补齐信息后把该缺口改为 `blocking: false` 并重新取证 |
| `check 00a` 报证据文件不存在 | `triage.json.evidence` 必须写 `runs/<slug>/` 内的相对路径，且文件真实存在 |
| 03 端点数为 0 | 端点没写成「方法+空格+路径」同一行，见上文 |
| 05 报端点未映射 | 文件清单表的「对应端点」列要和 03 的端点逐字一致 |
| 07 报缺 `07-验证记录.exec.json` | 没有真实运行 `pipeline verify <slug>`，手写验证记录不算 |
| 07 报「机器验证记录显示验证未通过」 | 看 `exec.json` 的 `commands[].outputTail` 与退出码，修代码后重新 `verify`，别改记录 |
| `verify` 报找不到工程/多个候选 | 用 `--cwd <工程目录>` 指定；spring-boot 需有 `pom.xml`，nest-ts 需有 `package.json` |
| 08 报「交付报告不合格：缺少必需章节」 | 补齐六节二级标题且正文非空，见上文 |
| `watch judge` 报「待确认清单回写失败/未确认」 | 看 `queue/<tracker>/<slug>/questions-failed.json`；任务仍是待评判，修复平台通道后重新 judge |
| `watch publish` 报 `APPROVAL_REQUIRED` | brownfield 需先 `watch approve <task> --by <审批人>` |
| `watch publish` 报 `PAUSED` / `NOT_JUDGED` | 任务处于暂停或未评判/非 auto；按流程 resume 并重新 judge |
