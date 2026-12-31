---
name: backend-requirement-to-code
description: "把后端需求（一段文字、一份文档、几行接口描述、平台工单）全自动转成可编译可测试的后端工程。先做 00a 可执行性分诊（auto / needs-info / blocked / not-mine），再逐阶段走 01–08，每阶段一个产物过一道闸门，测试由 pipeline verify 真实复跑（mvn test / npm test）。当用户说「把这个需求实现成后端代码」「从需求到代码」「按这个接口文档写个服务」「需求评审完帮我落实现」「帮我处理这个平台需求」，或给出需求/PRD/接口清单要求落成后端服务时使用。"
---

# 后端需求 → 可运行后端工程（全自动流水线）

## 这份技能是什么

一条**可以直接跑完**的流水线：你（agent）按下面的循环推进，每个阶段写一个产物、过一道闸门，闸门不过就修产物重试，直到 08 自检报告通过。流水线的确定性部分（提示词渲染、闸门校验、真实复跑）由 `backend-pipeline` 的命令行负责，**它不会替你写代码**——写产物的是你。

终点不是一个 Markdown 文档，而是：`06-代码/` 下有一个能通过 `mvn -q test` 的真实工程，`07-验证记录.exec.json` 里有机器写的退出码 0，`08-自检报告.md` 六节齐全。

## 0. 定位仓库（每次先做）

```bash
# 在下面几个位置找 pipeline.json，找到哪个就用哪个
ls pipeline.json 2>/dev/null || ls backend-pipeline/pipeline.json 2>/dev/null
echo $BP_PIPELINE_HOME   # 也可以用环境变量显式指定
```

找到后把它记作 `<REPO>`，后续所有命令都在 `<REPO>` 下执行。仓库根目录有：`pipeline.json`（阶段与闸门声明）、`bin/pipeline.mjs`（流水线 CLI）、`prompts/`、`templates/`、`stacks/`。

## 1. 前置检查（缺一就先解决，别硬跑）

| 项 | 要求 | 缺了怎么办 |
| --- | --- | --- |
| Node.js | ≥ 20 | 必须先解决，流水线本身跑不起来 |
| Java + Maven | `spring-boot` 栈需要 JDK 17+ 与 Maven 3.9+ | Maven 不在 `PATH` 时用 `BP_MAVEN` 指向 `mvn`/`mvn.cmd` 的绝对路径 |
| Node + npm | `nest-ts` 栈需要 | 需要能访问 npm registry |
| 依赖离线可用 | 首次构建会下载依赖 | 选 `.m2` / `node_modules` 里已有的版本；不确定就先跑一次 `pipeline verify` 看失败原因 |

判断该用哪个栈：需求里写了技术栈就按它；没写就看 `pipeline stacks`，默认 `spring-boot`。

## 2. 建 run

```bash
node bin/pipeline.mjs init <slug> --req <需求文件> --stack spring-boot --title "<人读的标题>"
```

- `slug` 用需求主题的小写连字符（`order-center`、`todo-service`）。
- `--req -` 从 stdin 读；需求原文逐字进 `00-需求原文.md`，**禁止润色、禁止补写**。
- 没有现成需求文件就把用户给的文字原样存成文件再传进去。

## 3. 全自动循环（核心）

```
for stage in 00a, 01, 02, 03, 04, 05, 06, 07, 08:
    prompt = node bin/pipeline.mjs run <slug> <stage>      # 渲染该阶段提示词
    artifacts = 按 prompt + templates/<阶段>.md 写产物
    while not (node bin/pipeline.mjs check <slug> <stage>): # 闸门不过
        读错误行 → 只改对应产物 → 重新 check（不要跳到下一阶段）
    阶段通过才继续
node bin/pipeline.mjs status <slug>                        # 期望 10/10
```

纪律：

- **一个阶段一次只干一件事**。`check` 报错就修，修完立刻再 `check`，不要攒着。
- **提示词不必整段背下来**：`pipeline run` 输出的提示词是给「第一次做」用的；熟悉之后直接读 `templates/<阶段>.md` + 闸门错误行，效率更高。
- **不要跳过闸门**：`pipeline.json` 里声明了什么就校验什么，绕过它等于把风险留到交付。
- `00a` 之前先想清楚：**这条需求该不该做**。判 `needs-info` 比硬写有价值得多。

## 4. 阶段速查表

| 阶段 | 产物 | 闸门 | 一句话要求 |
| --- | --- | --- | --- |
| 00 | `00-需求原文.md` | g00-requirement | 原文逐字，≥10 字符，无 TODO/待补充 |
| 00a | `00a-分诊.md` + `triage.json` | g00a-triage | 四选一 verdict、三选一 category、缺口带 `blocking` 布尔、证据文件必须真实存在 |
| 01 | `01-需求澄清.md` | g01-clarify | ≥3 条复选框验收标准（假设/当/则）、「假设」表含**级别**列、「不做」章节 |
| 02 | `02-领域模型.md` | g02-domain | 实体表（表头含「实体」）≥2 行、状态机表 ≥3 个状态、「不变量/业务规则」≥2 条 |
| 03 | `03-接口契约.md` | g03-api | ≥3 个 `METHOD /path`、错误码表、四项约定（统一响应/分页/幂等/鉴权） |
| 04 | `04-数据模型.md` | g04-data | ≥2 张 `CREATE TABLE`、每张有主键、含 `created_at`、有索引、索引给理由 |
| 05 | `05-实现计划.md` | g05-plan | 文件清单表（列：路径 + 职责）≥3 行、03 的每个端点都要出现、给批次与风险 |
| 06 | `06-代码/` | g06-code | 清单里每个文件都存在、目录下每个源文件都登记、单文件 ≥5 行、无占位词 |
| 07 | `07-测试/` + `07-验证记录.md` | g07-test | ≥3 个测试用例、**必须**先跑 `pipeline verify`、退出码 0 |
| 08 | `08-自检报告.md` | g08-selfcheck | 六节齐全、验收对照表每行有可核查证据、结论三态 |

## 5. 00a 分诊：先判断该不该做

`triage.json` 形状：

```json
{
  "verdict": "auto | needs-info | blocked | not-mine",
  "category": "independent | needs-backend | uncertain",
  "reason": "一句话说明为什么是这个判定",
  "gaps": [{ "id": "G-01", "item": "...", "evidence": ["01-需求原文.md"], "whoCanAnswer": "产品经理", "impact": "...", "blocking": true }],
  "evidence": ["00-需求原文.md"]
}
```

- `auto`：无 `blocking: true` 缺口，且 00a 的 md 里四个章节（分诊结论 / 缺口清单 / 取证记录 / 下一步）齐全。
- `needs-info`：至少一条 `blocking: true`，并写 `pending-questions.md`；平台任务再 `watch judge <task> --verdict needs-info` 回写并暂停。
- `evidence` 里的路径必须真实存在于 run 目录内，**没取证就写 `[]`**。
- 判完立刻 `check <slug> 00a`，别等到 01 才发现 triage.json 格式不对。

## 6. 01–05：写文档的硬要求

这几道闸门只查结构，不查文采，所以**结构必须逐条对齐**：

- **01**：验收标准用 `- [ ]` 复选框，每条同时出现「假设/给定」「当/When」「则/那么/结果」中的至少两项；「假设」章节必须是表格且有**级别**列，值只能是 `阻塞` / `非阻塞`；必须有「不做什么 / 范围边界」章节。
- **02**：实体表表头写「实体」「字段」；状态机用表格列状态与流转，状态名要短（≤20 字符才计入）；领域规则用「必须 / 禁止 / 不得」写，≥2 条。
- **03**：端点写成 `POST /api/todos` 这样的行内或表格写法（`### GET /path` 也行）；错误码单独一张表；**四个约定关键词必须出现**：统一响应、分页、幂等、鉴权（本版不做也要写明「本版不做」与后续计划）。
- **04**：DDL 放在 `sql` 围栏里，`CREATE TABLE` 顶格写；每张表 `PRIMARY KEY`；含 `created_at`/`updated_at`；至少一个 `CREATE INDEX` 或 `UNIQUE`；索引理由写成表格。
- **05**：文件清单第一列是路径（相对 `06-代码/`），第二列是职责；03 里出现的每个路径字符串都要在 05 中出现（端点映射表是给这个用的）。

## 7. 06 代码：最容易翻车的阶段

三道硬约束，任何一条不满足都会被判失败：

1. **清单双向一致**：05 里登记的每个文件必须在 `06-代码/` 里存在；反过来 `06-代码/` 下每个 `.java/.ts/.py/.go/.xml/.json/.yml/.properties` 源文件都必须登记在 05 里（`target/`、`node_modules/`、`dist/` 会被跳过）。新增一个文件就回 05 补一行。
2. **单文件 ≥5 行**，空壳文件会被拦。
3. **无占位词**：`TODO`、`FIXME`、`XXX`、`TBD`、`HACK`、`待实现`、`待补充`、`待完善`、`占位`、`略`。注意 `TODO_NOT_FOUND` 这类错误码不会误判（闸门按标识符边界判断），但**注释里写 `TODO:` 会被拦**。

工程本身的要求：

- 用 `stacks/<栈>.md` 的目录与依赖约定；`pom.xml` / `package.json` 的版本尽量选本地缓存里已有的，避免首次构建联网失败。
- 业务代码与测试代码都在工程内（Maven 的 `src/test/java`、npm 的 `test/`），不要在 `06-代码/` 外面另放一份会漂移的副本。
- 写完先自己过一遍：文件数、行数、有没有 `TODO`、清单是否同步。

## 8. 07 测试与验证：只认机器记录

```bash
node bin/pipeline.mjs verify <slug>      # 真实执行栈声明的命令，写 07-验证记录.exec.json
# 本机 Maven 不在 PATH 时：
$env:BP_MAVEN = "C:\path\to\apache-maven-x.y.z\bin\mvn.cmd"   # PowerShell
BP_MAVEN=/path/to/apache-maven/bin/mvn node bin/pipeline.mjs verify <slug>  # bash
```

- `verify` 在 `06-代码/` 里自动找含标记文件（`pom.xml` / `package.json`）的最浅目录；找不到或同级多个候选时用 `--cwd`。
- **禁止手写测试通过**：g07 必须看到 `07-验证记录.exec.json`，且 `ok: true`、每条命令 `exitCode === 0`、未超时。手改这个文件等于伪造证据，不要做。
- `07-测试/` 至少要有一个文件且能被识别出 ≥3 个用例（`@Test`、`it(`、`test(`）。真实测试在 `06-代码` 的测试目录里时，在 `07-测试/测试清单.md` 写清用例清单、对应验收与预期结果，并列出真实的 `@Test` 方法名。
- `07-验证记录.md` 写实际执行的命令、退出码、耗时、测试汇总；允许如实记录历史失败轮次，闸门以**最后一轮**为准。
- 验证失败就先修代码再 `verify`，不要改验证记录。

## 9. 08 自检报告：六节 + 三态

必须是二级标题的这六节（关键词命中即可，编号随意）：

| 章节 | 必须包含 |
| --- | --- |
| 完成范围 | 实际做了什么，指向具体文件 |
| 未完成项 | 没做的与原因 |
| 验收对照表 | 表头含「验收」与「证据」，每行证据必须可核查（`文件:行号`、测试方法名、命令输出） |
| 闸门结果 | 十道闸门逐条结果 |
| 已知限制 | 限制与范围外说明 |
| 最终结论 | 只能是 `通过` / `有条件通过` / `不通过` |

结论为「通过」时，前面五节必须真的支持它：有未完成项就写「有条件通过」或说明为何不影响判定。

## 10. 收尾与平台回写（可选）

```bash
node bin/pipeline.mjs status <slug>       # 期望 10/10 阶段通过
```

如果任务是平台值守进来的（`queue/<tracker>/<slug>/prompt.md`），继续：

```bash
node bin/watch.mjs judge <tracker>/<slug>          # 分诊后记账
cp runs/<slug>/08-自检报告.md queue/<tracker>/<slug>/report.md
node bin/watch.mjs report <tracker>/<slug>         # 校验六节报告
node bin/watch.mjs approve <tracker>/<slug> --by <审批人>   # brownfield 必需
node bin/watch.mjs publish <tracker>/<slug> --dry-run
node bin/watch.mjs publish <tracker>/<slug>        # 回写 + 回读确认
```

`watch` 不 clone、不 checkout、不 push；代码改动需要你自己落盘。

## 11. 常见失败与对策

| 现象 | 原因 | 对策 |
| --- | --- | --- |
| `阶段 0X 产物为空或过短` | 文件没写或写了空壳 | 按模板写完整内容 |
| `假设表缺少「级别」列` | 表头没写级别 | 列名写「级别」，值写 `阻塞`/`非阻塞` |
| `缺少约定说明：分页、幂等…` | 03 没写这四项 | 每项一段，明确「本版做/不做」 |
| `DDL 表数量不足` | 只写了一张表 | 至少两张（主表 + 日志/关联表） |
| `X 个源文件未登记在 05 文件清单中` | 新增文件没回写清单 | 回 05 补行，路径与真实路径一致 |
| `残留占位标记` | 注释里有 TODO / 待实现 | 改成完整实现或删除该注释 |
| `缺少机器执行证据 07-验证记录.exec.json` | 没跑 `verify` | 跑 `verify`，不要手写 |
| `缺少必需章节：## 完成范围` | 08 章节关键词不匹配 | 按第 9 节的六节标题写 |
| `mvn: command not found` | Maven 不在 PATH | `BP_MAVEN` 指向绝对路径，或先装 Maven |
| 依赖下载失败 / 构建超时 | 离线环境 | 选本地缓存已有的依赖版本，或在联网环境重跑 |

## 12. 禁止事项

- 不要手写 `07-验证记录.exec.json` 或把测试结论写成「已通过」而不跑 `verify`。
- 不要为了满足闸门编造证据路径、验收证据或测试输出。
- 不要跳过 00a 直接写代码；判 `needs-info` 时不要「先做一版再说」。
- 不要把闸门没通过的状态说成完成。
- 不要改 `pipeline.json` 的闸门定义来让产物过关——要改就先说明理由并取得同意。

## 13. 质量自检（交付前过一遍）

- [ ] `pipeline status` 显示 10/10 阶段通过
- [ ] `07-验证记录.exec.json` 的 `ok` 为 `true`，命令退出码 0
- [ ] `08-自检报告.md` 六节齐全，结论为三态之一，证据可核查
- [ ] 05 的文件清单与 06 的实际文件完全一致
- [ ] 代码里没有占位词，`06-代码/` 下没有空壳文件
- [ ] 已知限制写的是真问题（内存实现、未接库、无鉴权、未做压测……），不是客套话
