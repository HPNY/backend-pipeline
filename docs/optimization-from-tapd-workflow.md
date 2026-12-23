# tapd-workflow 归档分析：它能怎么优化 backend-pipeline

> 分析对象：`C:\Users\huangmingyu\Desktop\tapd-workflow-2026-11-23.tar.gz`（29 KB，2026-11-24）。
> 对照基线：`backend-pipeline` v1.0.1（commit `263ab63`）。本文只做分析与方案建议，**未改动任何代码**。
> 归档已解包到 `_tapd-workflow-src/tapd-workflow/` 供查阅，其中的脚本没有被执行。

## 0. 一句话结论

这个归档不是另一个「需求→代码」生成器，而是一套**围绕 TAPD 的需求值守 SOP**：它解决的是「谁该现在动手、哪些还不能动手、做完怎么如实回写」这三个问题。我们的 backend-pipeline 强在「拿到需求之后怎么把它变成可编译、可测试的代码」，弱在「拿到需求之前和交付之后的闭环」。

最值得吸收的不是它的任何一段代码，而是四个机制：

1. **评判账本与扫描快照分离**——修掉我们「一 poll 就推进水位线」的丢需求风险；
2. **可执行性三色分诊（✅/⚠️/⛔）**——不是每条需求都该自动开发，缺信息的要先产出「待确认清单」而不是硬猜；
3. **取证式需求澄清**——用 swagger/代码交叉验证替代模型臆测，一次 grep 为 0 不算结论；
4. **如实回写 + 人工审批门**——只回写实际完成的范围，回读验证，提交前必须人点头。

它的脚本本身质量一般（有分页漏单、硬编码个人路径等至少 9 处缺陷，见 §4），**只适合借思路，不适合直接搬代码**。

## 1. 归档里有什么

| 文件 | 行数 | 作用 |
|---|---|---|
| `SOP.md` | 124 | 核心：状态分桶、三色可执行性、清单结构、执行与回写纪律 |
| `PROMPT-FOR-AI.md` | 142 | 给任意 AI 的接入说明（怎么用这套脚本） |
| `references/requirement-clarification.md` | 97 | 需求缺口四类取证法 + 「待确认清单」写法 |
| `references/project-mapping.example.md` | 38 | TAPD 项目 ↔ 代码仓库/端/分支 的映射表样例 |
| `scripts/scan_pending.py` | 432 | 增量扫描待办，维护 `state.json`（快照）与 `judged.json`（评判账本） |
| `scripts/due_view.py` | 231 | 全量实测到期视图（逾期/临期/无截止） |
| `scripts/swagger_probe.py` | 138 | 只读探针：抓 swagger 并按关键字/实体查字段 |
| `scripts/tapd_client.py` / `tapd_write.py` | 166 / 103 | TAPD 读写（Bearer 个人令牌） |
| `scripts/notify.py` | 237 | 多通道推送（企微/钉钉/Server酱/Bark/PushPlus） |
| `setup.sh` / `config.example.json` | 137 / 11 | 配置向导，生成 0600 权限的 token 文件 |

从规则里出现的「血透、信创、医院、HIS、CA、layout、java 菜单挂载」等词判断，它服务的是一个医疗 HIS/移动端团队的日常待办治理，**不少规则是客户端/医院场景特有的**（见 §5）。

## 2. 逐项对照：归档做法 → 我方现状 → 差距 → 具体改法

### P0-① 评判账本：扫描 ≠ 评判，评判完才推进水位线

**归档做法**（`SOP.md` 规则 2、3）：`state.json` 只是扫描快照，仅用于报告；真正决定「跳过与否」的是 `judged.json[id] = { fp: 'status|modified|comment_count', judged_at, paused }`。只有指纹一致才跳过；agent 评判完必须显式调用 `scan_pending.py judge <id...>` 登记，失败或中断不登记。这样「扫到了但还没看」的单下一轮还会出现。

**我方现状**：`bin/watch.mjs:178-218` 的 `enqueue()` 在写完 `requirement.md/meta.json/prompt.md` 后**立刻**执行 `state[key] = { updatedAt: issue.updatedAt, ... }`（第 216 行），下一轮第 186 行 `if (prev && prev.updatedAt === issue.updatedAt && !opts.force) return { changed: false }` 直接跳过。

**差距 / 风险**：从 poll 成功到 agent 真正读完需求之间有一段窗口。只要 poll 后 agent 崩溃、超时或没被拉起，平台上的这次更新就再也不会入队——**需求被静默吞掉**。这正是归档反复强调的「扫描过 ≠ 评判过」。此外我们只比对 `updatedAt`，同一分钟内被批量改动的单会互相覆盖。

**改法**（`bin/watch.mjs` + 新 `bin/lib/ledger.mjs`）：
- 把 `runs/.tracker-state.json` 拆成两个文件：`snapshots.json`（扫描快照，报告用）与 `judged.json`（`{ fp, judgedAt, paused, verdict }`）。
- `enqueue()` 不再写 `judged`；新增子命令 `watch judge <task> [--verdict auto|needs-info|blocked] [--pause]`，由 agent 完成分诊后调用，才是推进水位的唯一入口。
- 判重指纹从 `updatedAt` 换成 `fp = status + '|' + vStatus + '|' + modified + '|' + commentCount + '|' + sha1(description).slice(0,8)`，只有 `judged[key].fp === fp` 才跳过。
- 每轮 poll 输出分三类：新变化 / 待评判（入队未 judge）/ 已暂停。

**工作量**：约 0.5–1 天（含测试）。**收益最高、改动最集中**。

### P0-② 可执行性分诊：不是每条需求都自动开工

**归档做法**（`SOP.md` 规则 4）：三分类（独立可做 / 需后端配合 / 存疑待确认）+ 正交的可执行性标记 ✅（信息齐全可全套自动）/ ⚠️（缺的信息问得到，只是还没问→先出「待确认清单」）/ ⛔（信息只在外部，只登记等人工）。原话是「我能自己写完 ≠ 可以自动执行」，只要有一处要人点头就是 ⚠️。

**我方现状**：`watch poll` 把所有 `statusCategory ∈ {todo, in_progress}` 的单一律入队生成 `prompt.md`，`buildPrompt()`（`bin/watch.mjs` 约 150–176 行）直接让 agent 走 01→08。闸门 `g01-clarify`（`bin/lib/validate.mjs:79-110`）只要求「有假设章节」——**写一句『假设字段名为 xxx』就能过闸**，并没有要求假设被确认或可验证。

**差距 / 风险**：信息不全的需求会被模型用「合理猜测」补齐，产出一份看起来完整、闸门全绿、实际字段名/口径都不对的代码，最后还把「已完成」写回平台。这比不生成更糟。

**改法**：
- 在 01 之前加一个轻量阶段 `01a 分诊`（或在 `prompt.md` 顶部要求 agent 先输出 `triage.json`）：`{ verdict: 'auto'|'needs-info'|'blocked'|'not-mine', category: 'independent'|'needs-backend'|'uncertain', gaps: [{item, evidence, whoCanAnswer, blocking:true}] }`。
- `watch judge <task> --verdict needs-info` 时，只把「待确认清单」作为评论回写平台并 `paused:true`，**不进入 01**；平台出现新评论/描述变更 → 指纹变化 → 重新评判。
- 把「假设分级」写进 `pipeline.json` 的 conventions 与 `prompts/01-*.md`：涉及**外部字段名、单位/精度、业务口径、状态枚举、权限归属**的假设一律是 blocking，必须标 `[待确认]` 并给出取证结果；`g01` 可加一条硬校验——存在 blocking 假设时闸门不通过（除非分诊 verdict=auto 且每条都有证据来源）。
- 清单文档直接复用归档的十一段结构（总览分桶 → 可直接开工 → 需后端配合 → 存疑待确认 → 待验收 → 执行记录 → 未决事项），并规定「事实必须带证据（文件:行号/接口路径/单号），判断必须标『建议/待确认』」。

**工作量**：1–1.5 天。

### P0-③ 取证式澄清：swagger 探针 + 代码交叉验证

**归档做法**（`references/requirement-clarification.md` + `swagger_probe.py`）：四类缺口各有取证路径——接口/字段缺口查 swagger api-docs 再与代码交叉验证；规则/参数缺口只能要人工文档；范围口径只能问产品、**不许从代码反推**；模块存不存在要「业务词+英文+别称」多词 grep，一次命中 0 不算数，还要区分「没写」与「被注释掉」。探针细节：重试 3 次×3s、成功结果本地缓存、兼容 swagger2 `definitions` 与 openapi3 `components.schemas`、`$ref` 穿透两层（统一入参包装类 → args → 实体 properties）、depth>3 截断、按 path 段 + summary 双匹配避免噪声。附件取不到（403）就明确写「看不到，请人补图」，不绕会话 cookie。

**我方现状**：01 澄清与 03 契约完全靠模型读需求原文生成，没有任何外部取证工具；`g03`（`validate.mjs:180-213`）只数端点个数、错误码表和约定关键词。

**差距 / 风险**：在已有代码库上做增量需求（brownfield）时，模型不知道真实字段名，只能编。

**改法**：
- 新增 `bin/probe.mjs`（Node 零依赖移植 `swagger_probe.py` 的能力）：`probe swagger --url <api-docs> --cache runs/<slug>/.cache/swagger.json`、`--kw <词>`、`--path <路径>`、`--def <实体>`。只读、带重试与缓存。
- 在 `pipeline.json` 增加可选输入 `evidence/` 目录约定：探针输出、关键 grep 结果放 `runs/<slug>/evidence/*.md`，01 的 prompt 要求引用这些文件作为字段依据；`g01` 新增规则：`sources` 段落里每条 blocking 项必须带 `evidence/` 文件名或「人工待确认」标记。
- 03 契约的每个请求/响应字段若来自 swagger，要求标注 `来源: <path> / <def>.<field>`，便于 08 自检复核。

**工作量**：1–1.5 天（探针约 200 行 + 测试夹具）。

### P0-④ 修 TAPD 适配器：它现在大概率连不对真实租户

`trackers/adapters/tapd.mjs` 是八个适配器里唯一能和归档的**实测调用**逐字段对照的。对照后发现多处与真实 API 行为不符（均标注为「待真租户验证」，但归档脚本是跑过真实数据的，可信度更高）：

| # | 我方写法（位置） | 归档实测写法 | 后果 |
|---|---|---|---|
| a | 列表 `GET /stories?workspace_id&assigned=username&status=all&pagesize`（第 54-61 行） | `owner=<user>&with_v_status=1&limit=200`，服务端按 owner 过滤后再按 `;` 拆分精确匹配 | 参数名 `assigned` 与分页参数 `pagesize` 可能不被识别；`status=all` 可能不是合法枚举，导致漏单或报错 |
| b | `statusCategory: normalizeCategory(s.status)`（第 68 行） | 必须 `with_v_status=1` 取中文 `v_status` 分桶 | `normalizeCategory`（`trackers/lib/contract.mjs:23-28`）不认识 `developing`→落到 todo；「已实现/已拒绝/搁置/已取消」→落到 todo，**已结束的单会被当成待办反复入队**；「测试中」→todo；「研发完成」→done 被当已完成 |
| c | `postComment` 发 `object_type:'story', object_id`（第 88-99 行） | `entry_type:'stories', entry_id, description, author` | 字段名不一致，评论很可能写不进去 |
| d | `postComment` 忽略响应体恒 `return { ok:true }`（第 99 行） | 校验 `status/info` 并回读确认 comment id | **回写失败也会写 `published.json`**，之后 `publishReady` 永久跳过该任务 |
| e | 只支持 Basic（username+password）（第 45 行） | `Authorization: Bearer <个人访问令牌>` | 不能用最小权限令牌，必须存账号密码 |
| f | `listTransitions` 返回静态 `Done/Rejected/Pause`（第 102-108 行） | 状态值是项目自定义的 `planning/status_2/...` | 状态流转不可用（目前未接线，所以还没爆） |
| g | `fetchRequirement` 只取 `description`（第 76-86 行） | 另取 `v_status/owner/due/priority_label/priority` 等字段，并可拉评论 | 需求上下文不全，优先级/截止时间丢失 |

**改法**：
- 列表：改用 `owner` + `with_v_status=1` + `limit`；按 `v_status` 分桶；`statusCategory` 映射表做成**按 workspace 可配置**（`cfg.statusMap: { '研发完成': 'done', '测试中': 'todo', ... }`），默认值补上中文状态；`normalizeCategory` 增加 `developing|开发中|研发中` 与 `已实现|已拒绝|已关闭|搁置|已取消|已完成`。
- 评论：改 `entry_type:'stories', entry_id, author`；解析响应 `status==1`，并回读（`GET /comments?entry_type=stories&entry_id=...`）确认新评论存在后再返回 `{ ok:true, id }`。
- 鉴权：优先 `Authorization: Bearer <token>`（`cfg.token` / `env:TAPD_TOKEN`），Basic 作为向后兼容。
- 分页：循环拉取直到返回数量 < limit，**不要**按过滤后的长度判停（归档自己在这里有 bug，我们别照抄）。
- 测试：用归档里的真实字段形状（`{data:[{Story:{id,v_status,status,owner,modified,...}}]}`）做夹具，覆盖 `研发完成`/`测试中`/`已实现`/`developing` 的映射与评论回读失败路径。

**工作量**：0.5–1 天。

### P0-⑤ 回写真实性：写「实际完成范围」，回读验证，幂等

**归档做法**（`SOP.md` 规则 7）：回写前逐条比对「提交范围 vs 需求描述」，只覆盖一部分就明写哪部分没做；状态自带回读，评论确认返回 id；状态一旦改了很难退，不随意改已完成/已实现，先问人；AI 辅助编程可带自定义字段标记。

**我方现状**：`bin/watch.mjs:419` 写 `published.json` 的内容只有 `{ at, res, chars }`，`res` 来自 `postComment` 的恒真返回；`publishReady`（第 443-444 行）以「存在 report.md 且无 published.json」为准，没有回读；评论没有长度控制、没有幂等键；`08-自检报告` 的结论可能是有条件通过/不通过，但照样会被当报告发布。

**改法**：
- `publishTask` 拿到结果后做一次回读校验（评论 id 能查到 / Notion block 数增加），校验失败不写 `published.json`，而是写 `publish-failed.json` 并让 `serve` 下轮重试。
- `published.json` 记录 `{ commentId, issueUpdatedAt, reportHash, verdict }`，同一 `reportHash` 不重复发；报告变更才发新评论并在正文顶部注明「修订 v2」。
- 报告头部由 `buildPrompt` 强制模板：`完成范围 / 未完成项（逐条对应验收编号）/ 验证证据 / 已知限制 / 最终结论`；结论为「不通过」时只发评论不改状态。
- 自动状态流转（`transitionAfterDone`）默认关闭；要开启必须显式配置目标 `v_status` 值，并在人确认后才调用。

**工作量**：0.5 天。

### P1-⑥ 增量盲区补检测：离开未完成集合 / 离开处理人范围

**归档做法**：只扫未完成集合会漏掉两类单——流转到「已实现/已关闭」的（归档里 `prev_status` 还写成了死字段，我们要修正顺序：**先取旧状态再更新**），以及被摘掉处理人的（重新单查 `/stories?id=` 确认 `owner` 已不含本人，写 `owner_dropped:true` 防重复报）。两者都在报告里单列。

**我方现状**：`pollOnce`（`watch.mjs:285`）只用 `allowed = ['todo','in_progress']` 过滤本轮结果；一个已入队、agent 还没处理完的单被改成「已完成」或被摘掉处理人后，我方**永远不会知道**，队列里留着僵尸任务。

**改法**：`pollOnce` 结束后，对本轮未出现的、但快照里状态为未完成的 key，逐个 `fetchRequirement` 复查；状态进 done → 标 `closed_upstream` 并暂停队列任务；owner 不含本人 → 标 `owner_dropped`。报告单列「本轮离开视野」。

**工作量**：0.5 天。

### P1-⑦ 暂停 / 恢复：人工定「暂不处理」

**归档做法**：`pause/unpause` 写入 `judged.json` 的 `paused` 字段。

**我方现状**：没有暂停概念；要么一直入队，要么改配置整体关掉。

**改法**：`watch pause <task> [--reason]` / `watch resume <task>`，写入 `judged.json.paused`；poll 跳过 paused；平台侧出现新评论/新描述时可配置为自动解除或仅提醒。

**工作量**：0.25 天。

### P1-⑧ 项目 → 仓库映射与 brownfield 模式

**归档做法**（`references/project-mapping.example.md` + `SOP.md` 规则 7）：维护 `TAPD项目 | workspace_id | 代码仓库 | 端 | 备注` 映射，同项目不同医院可能对应不同分支/仓库，**只把确认落在本仓库的需求写进开工范围**；改存量代码「沿用存量写法不重构、尺寸用资源常量、改完先不提交」。

**我方现状**：`pipeline.json` 假设永远从零生成一个新工程（06 阶段把文件写进 `runs/<slug>/06-代码/`），没有「仓库/分支/已有代码」的概念；`stacks/` 只描述 greenfield 目录结构。

**改法**：
- 配置加 `automation.repos: [{ tracker, workspaceId?, repo, branch, paths, stack }]`；`watch` 入队时把命中的 repo 写进 `meta.json`，未命中 → 分诊 verdict=`not-mine`。
- 新增 `mode: 'greenfield' | 'brownfield'`。brownfield 下 06 阶段不新建工程，而是输出 patch/diff 摘要；07 在真实仓库跑构建；08 报告必须含「改了哪些文件/每处改动点/影响范围」以及未做项。
- 审批门：brownfield 下 `publish` 之前增加 `watch approve <task> --by <人>`；未 approve 不 commit、不 push、不回写「已完成」。

**工作量**：2–3 天（是 P1 里最大的一块，建议单独立项）。

### P1-⑨ 闸门真实性：现在 g07 只认日志文本

**归档做法**：编译必须真的 `BUILD SUCCESSFUL`；口头「我已经好了」≠需求全实现，要按提交逐条比对。

**我方现状**：`bin/lib/validate.mjs:47-61` 的 `lastEvidence()` 用正则从 `07-验证记录.md` **文本**里找最后一条「退出码 0 / BUILD SUCCESS / Tests run」；它明示不重跑、不验真伪。也就是说 agent 只要写下 `退出码：0` 四个字就能过 g07。

**改法**（不是照抄归档，而是把它「只认实测」的态度落地）：
- `watch`/`pipeline check --run-tests` 增加可选 `--exec` 模式：由流水线自己在 `runs/<slug>/06-代码` 执行栈文档里声明的验证命令（`mvn -q test` / `npm test`），把 stdout、退出码、耗时写入 `07-验证记录.exec.json`，`g07` 优先采信该文件；纯文本日志降级为 warning「未经流水线复跑」。
- 08 自检的验收对照表每条证据必须是可点击的 `文件:行号` 或真实测试方法名；`g08` 已有该检查，但可再加一条：`不通过` 或 `有条件通过` 时禁止 `publish` 自动回写「已完成」。

**工作量**：0.5–1 天。

### P2-⑩ 到期视图、推送与看门狗

**归档做法**：`due_view.py` 全量实测四张表（A 已逾期未完成 / B 已逾期但研发完成待验收 / C 未来 N 天到期 / D 无截止日未完成），凡回答「清单现在对不对」必须全量实测、不能只信增量；`notify.py` 多通道 fallback + 每日额度 + 用量账本；cron 每次都要发（含「今日无变化」）否则分不清静默失败；看门狗只检查产物在不在。

**我方现状**：无 due/priority 字段消费、无到期视图、无推送；`watch serve` 只有轮询与自动发布。

**改法**：
- `Issue` 形状增加可选 `dueDate/priority`；TAPD 适配器从 `due/priority_label` 取。
- `watch due [--within 3d] [--json]`：全量拉取（不走增量）输出四桶。
- 可选 `watch notify --webhook env:WECOM_WEBHOOK`：每轮结束发一条含「新增/变化/待评判/已发布/无变化」的简报；`--heartbeat-file` 供外部看门狗检查 `last-run.json`。
- 注意：推送目标与令牌只走 `env:` 引用，日志脱敏；沿用我们已有的 `resolveValue` 机制即可。

**工作量**：1 天。

### P2-⑪ 凭据与配置卫生

**归档做法**：令牌放 `config/token.txt`（0600），不进命令行/日志/聊天/文档；setup 向导隐藏输入；`--check` 只打印 webhook host。

**我方现状**：`trackers/config.mjs` 的 `resolveValue` 已支持 `env:NAME`，但 TAPD 需要账号+密码两项；`doctor` 会打印 tracker 名与 kind；没有生成向导。

**改法**：TAPD 支持单令牌后凭据面缩小；`doctor` 输出前对 URL query 与头做脱敏（`safeUrl` 已有，可复用）；可选 `watch init-config` 向导生成 `trackers.config.json` 并把权限收紧。

**工作量**：0.25 天。

## 3. 我们已经有、不要被带偏的优势

- **零依赖 Node ≥20**：归档是 Python3 标准库 + bash + POSIX `chmod`，Windows 上跑不顺；我们的东西跨平台且已打包分发。
- **8 个平台适配器 + 统一契约**：归档只做 TAPD。它的「状态分桶」「两账本」「分诊」应做成 `trackers/lib/` 的通用层，让 Jira/Linear/GitLab 等同样受益，而不是只给 TAPD 打补丁。
- **结构闸门 + 模板 + 双技术栈文档**：归档只有 SOP 文本，没有可执行的阶段与校验。我们缺的是闸门的**真实性**（见 P1-⑨），不是闸门本身。
- **已实测的 e2e 样例、MIT、GitHub 公开仓库、分发包与 MANIFEST 校验**：这些是工程化资产，继续保持。

## 4. 归档自身的问题（照抄会踩的坑）

| # | 归档里的缺陷 | 对我们的含义 |
|---|---|---|
| 1 | `tapd_write.py` 硬编码 `~/.hermes/tapd/token.txt`，不认 `config.json` 的 `token_file` | 我们已有 `resolveValue`/相对配置目录解析，不要退回去 |
| 2 | `fetch_stories` 用「owner 过滤后的 batch 长度」判分页结束，某页命中 <200 就提前停 | **会漏单**。我们的分页必须按原始返回长度判停 |
| 3 | `fetch_comments` 只取前 100 条、无分页 | 我们的评论数指纹/拉评论必须分页 |
| 4 | `prev_status` 在 `state[sid]` 更新之后才取，永远等于当前状态（死字段） | 「离开未完成集合」检测必须先取旧值再写新值 |
| 5 | `due_view` 用 `owner in s.owner` 子串判断处理人 | 我们按 `;` 拆分后精确成员比较 |
| 6 | 默认 owner 回退硬编码真人名「丁里程」 | 我们缺失配置时直接报错（现有 `resolveValue` 已如此） |
| 7 | 依赖 `chmod`/bash/cron/`~/.hermes` 个人路径 | 保持跨平台 Node 实现与 `env:` 配置 |
| 8 | 附件/内嵌图个人令牌 403，取不到只能请人转发 | 这是权限硬边界；我们的探针也要在拿不到时明确降级为「待确认」，不绕会话 |
| 9 | 状态映射是写死在 SOP 里的中文词表 | 我们做成每 tracker 可配置的 `statusMap`，默认值只是兜底 |

## 5. 哪些内容不适用 / 只可参考

- **医院/HIS/CA/信创/客户端页面布局**相关规则：血透、医院内部规则、CA 协议、`layout`/菜单挂载 grep、`@SerializedName` 兜底、`custom_field_five=是`（AI辅助编程）——与我们通用后端流水线无关，**不要写进通用层**。
- **「改完先不要提交，停下等人确认」**：这是很好的默认安全姿势，但只适用于 brownfield 改存量仓库；greenfield 新工程在 `runs/` 里本就不涉及提交。
- **多通道推送的每日额度、Server酱 5 条限制**：纯运维细节，接推送时再考虑。
- **清单文档十一段结构**：适合「人看的每日待办报告」，我们的 `08-自检报告` 是「验收证据报告」，两者可共存但不要合并成一份。

## 6. 建议落地顺序（如果决定实施）

| 顺序 | 事项 | 改动面 | 预估 | 直接收益 |
|---|---|---|---|---|
| 1 | P0-① 评判账本 + 内容指纹 | `bin/watch.mjs`、新 `bin/lib/ledger.mjs`、测试 | 0.5–1 天 | 不再丢需求、不被同分钟噪声触发 |
| 2 | P0-④ TAPD 适配器按实测字段修正 + Bearer | `trackers/adapters/tapd.mjs`、`contract.mjs`、夹具测试 | 0.5–1 天 | 从「大概率不对」到「可按真实响应验证」 |
| 3 | P0-⑤ 回写回读校验 + 幂等 + 报告范围 | `bin/watch.mjs` `publishTask` | 0.5 天 | 发布失败不再被当成成功 |
| 4 | P0-② 分诊 + 待确认清单 + 假设分级 | `pipeline.json`、`prompts/01-*`、`validate.mjs` g01、新模板 | 1–1.5 天 | 不再对信息不全的需求硬猜 |
| 5 | P0-③ swagger 探针与 evidence 目录 | 新 `bin/probe.mjs`、01/03 prompts、g01 | 1–1.5 天 | 字段有据可查 |
| 6 | P1-⑥⑦ 离开视野补检测 + pause/resume | `bin/watch.mjs` | 0.5–0.75 天 | 队列无僵尸任务 |
| 7 | P1-⑨ 闸门真实性（可选 `--exec` 复跑） | `bin/pipeline.mjs`、`validate.mjs` | 0.5–1 天 | g07 不再只认文本 |
| 8 | P1-⑧ 项目→仓库映射 + brownfield + 审批门 | 配置、`pipeline.json`、`prompts/06-08`、`watch` | 2–3 天 | 能接存量后端仓库（单独立项） |
| 9 | P2-⑩⑪ due 视图、推送、凭据向导 | 新子命令 | 1–1.25 天 | 运维闭环 |

**最小可行组合**：先做 1、2、3（约 1.5–2.5 天），就能把「自动监测→自动开发→自动回写」这条链路里最要命的三个真实性问题（吞需求、接口不对、假发布）补上；4、5 决定它是否适合无人值守；6 之后是体验与覆盖面的提升。

## 7. 一句话给决策者

归档的价值在 SOP 的**纪律**而非脚本：**「扫到 ≠ 评判过」「能写完 ≠ 可自动执行」「改了 ≠ 全做了」「发出去了 ≠ 对方收到了」**。把这四条变成 backend-pipeline 里的账本、分诊闸门、报告模板与回读校验，比移植它任何一行 Python 都更有用。

## 8. 落地状态（v1.1.0）

> 2026-12-23 回填。以上第 2–6 节是动手前的分析与建议，保留原文；本节记录最终落地结果，**以本节为准**。

第 2 节列出的 11 项全部落地，版本升至 **1.1.0**；`node --test tests/` 共 **166** 个用例全绿。仍为运行时零第三方依赖、Node ≥ 20。

| 编号 | 事项 | 状态 | 落点与关键事实 |
| --- | --- | --- | --- |
| P0-① | 评判账本与内容指纹 | ✅ 已落地 | 新增 `bin/lib/ledger.mjs`。`poll` 只写快照 `runs/.ledger/snapshots.json`；`judge / pause / resume` 才写 `runs/.ledger/judged.json`。指纹取 status、vStatus、updatedAt、commentCount 与正文 sha1 前 8 位算 16 位 sha256（不含 title）；同指纹不重复入队，指纹变化即使任务处于暂停也重新进入待评判。旧 `.tracker-state.json` 仅迁移为 `fp:"legacy"` 快照，不伪造评判。 |
| P0-② | 可执行性分诊 | ✅ 已落地 | 新增阶段 `00a`（`prompts/00-分诊.md`、`templates/00-分诊.md`、闸门 `g00a-triage`）。`triage.json` 的 verdict 四选一 `auto / needs-info / blocked / not-mine`，category 三选一；`auto` 不允许存在 `blocking: true` 的缺口，非 auto 至少一条；证据必须是 run 目录内真实文件；`run` 对 01 及之后硬拦截非 auto。01 模板/提示词与 g01 增加「假设级别（阻塞/非阻塞）」列。 |
| P0-③ | 取证式澄清：Swagger 探针 | ✅ 已落地 | 新增 `bin/probe.mjs`（bin 名 `backend-probe`，82KB）：支持 Swagger 2.0 / OpenAPI 3.x **JSON**（不解析 YAML），`--kw / --path / --def / --json / --cache / --retries / --retry-delay / --timeout / --depth`；`$ref` 展开，默认深度 3 截断；默认重试 3 次、间隔 3000ms 起、超时 15000ms；远程失败且缓存存在时降级读缓存并提示，本地文件不存在不降级；无命中退出码 0、运行失败 1、用法错误 2。取证文件约定放 `runs/<slug>/evidence/`，并写入 01/03 提示词与 01 模板；`tests/probe.test.mjs` 31 个用例（本地夹具 + 假服务）全过。 |
| P0-④ | TAPD 适配器修正 | ✅ 已落地（离线夹具验证） | `trackers/adapters/tapd.mjs`：Bearer 令牌优先、Basic 兼容；列表带 owner / with_v_status / limit，按**原始返回页长度**判分页，不按过滤后长度提前停；中文 `v_status` 分桶且支持每 tracker 配置 `statusMap`；评论用 entry_type / entry_id / author 并回读确认 id；响应 status 非成功抛错；列表项补充 vStatus / commentCount / dueDate / priority。`tests/tapd.test.mjs` 29 个用例基于归档实测响应形状与本地 node:http 假 TAPD。**尚未用真实租户凭证验证**，接真环境先 `watch doctor`。 |
| P0-⑤ | 回写真实性与幂等 | ✅ 已落地 | 新增 `bin/lib/report.mjs`：报告必须六节非空（完成范围 / 未完成项 / 验收对照表 / 闸门结果 / 已知限制 / 最终结论），结论三选一。`publish` 先校验任务状态与报告结构，回写后回读确认，成功写 `published.json`（reportHash / commentId / verdict / 修订号），失败写 `publish-failed.json` 供重试；同一报告哈希不重发，内容变化以「修订 vN」横幅重发；仅当结论为「通过」且 `transitionAfterDone === true`、配置了 `doneStatus`、适配器声明支持流转时才流转。`needs-info` 回写待确认清单成功写 `questions-published.json`，失败写 `questions-failed.json` 且不记评判。 |
| P1-⑥ | 离开视野补检测 | ✅ 已落地 | `pollOnce` 对本轮未出现但快照未完成的单，若适配器支持 `fetchIssue` 则复查：已 done → `closed_upstream` 并自动暂停；assignee 不再含本人 → `owner_dropped` 并自动暂停；复查报错或查不到保持原状；已因这两类原因暂停的任务不再每轮复查，只在摘要列出。 |
| P1-⑦ | 暂停 / 恢复 | ✅ 已落地 | 新增 `watch pause <task> [--reason]`、`resume <task>`；`resume` 时若此前结论非 auto 会清掉 verdict 重新进入待评判，必须再次 `judge`；`watch ledger [--json]` 查看账本。needs-info / blocked / not-mine 与 `--pause` 均进入暂停，暂停任务不编码、不发布。 |
| P1-⑧ | 仓库映射、brownfield 与审批门 | ✅ 已落地 | `trackers.config.json` 的 `automation.repos` 按 tracker（名/kind）与可选 workspaceId 匹配，带出 repo / branch / paths / stack；`mode: auto | greenfield | brownfield`，强制 brownfield 但未命中映射时提示词要求分诊 `not-mine`。brownfield 提示词要求沿用现有风格、不做无关重构与依赖升级、不 commit/push/切分支、06 输出改动说明与 `changes.diff` 摘要、07 用 `verify --cwd <真实仓库>`、08 写明改动文件与影响范围。`watch approve <task> --by <审批人>` 写 `approval.json`；brownfield 且 `requireApproval !== false` 未审批时 `publish` 以 `APPROVAL_REQUIRED` 拒绝。**watch 本身不 clone / checkout / push**，工作副本需自备。 |
| P1-⑨ | 闸门真实性：真实复跑 | ✅ 已落地 | 新增 `bin/lib/verify.mjs` 与 `pipeline verify <slug> [--cwd <dir>]`：自动发现 06-代码 下最浅的工程目录（或显式 --cwd），按 `.meta.json` 栈执行 `pipeline.json` 的 `verify.<stack>` 命令（spring-boot：`mvn -q test`，可用 `BP_MAVEN` 覆盖 mvn；nest-ts：`npm install --no-audit --no-fund` → `npm run build --if-present` → `npm test`），失败即停，退出码、耗时与输出末尾 4000 字符落盘到 `runs/<slug>/07-验证记录.exec.json`。g07 要求该文件存在、`ok: true`、每条命令 `exitCode === 0` 且未超时；不再仅凭日志文本判过。`tests/verify.test.mjs` 10 个用例（含真实 CLI 执行）。 |
| P2-⑩ | 到期视图、推送与看门狗 | ✅ 已落地 | `watch due [--within 3d] [--json] [--tracker]` 分四桶：已逾期未完成 / 已逾期待验收 / 临期 / 无截止，已完成跳过；部分平台失败退出码 2。当前只有 fake 与 TAPD 适配器返回 `dueDate / priority`，其余平台的需求归入「无截止」。`watch notify [--dry-run] [--webhook]` 与每轮 `poll/serve` 心跳（含零变化）写 `runs/.watch-last-run.json`，配置了 webhook 时 POST 心跳 JSON；单通道失败只记日志不改变轮询心跳 ok，`notify` 手动发送全部失败退出码 3；webhook 建议 `env:NAME`。 |
| P2-⑪ | 凭据与配置卫生 | ✅ 已落地 | 新增 `watch init-config [--kind] [--name] [--out] [--force]`，从示例生成只含所选平台的 `trackers.config.json`，密钥保持 `env:NAME`，清空 `automation.repos` 与 `notify.webhooks`；`doctor` 输出脱敏；配置样例 `trackers.config.example.json` 已更新（webhooks 默认空数组）。`trackers.config.json` 仍在 `.gitignore`。 |

### 8.1 与原始建议的差异

- **P0-① 指纹**：实现为 status、vStatus、updatedAt、commentCount、正文 sha1 前 8 位，共 16 位 sha256；不含 title（标题变化不触发重新评判）。
- **P0-③ 探针**：只支持 JSON 版 Swagger/OpenAPI，不解析 YAML；无命中是正常结果（退出码 0），不要把运行失败（退出码 1/2）当证据。
- **P1-⑨ 复跑**：从建议里的「可选 `--exec`」收紧为**必须**由 `pipeline verify` 落盘 `07-验证记录.exec.json`，g07 不再接受纯手写验证记录；这是有意的破坏性变更，旧 run 需重新 verify。
- **P1-⑧ brownfield**：只做仓库映射、提示词约束与人工审批门，不做自动 clone/checkout/push/开 PR——写入真实仓库的动作仍由人或外层 agent 在审批后完成。
- **P2-⑩ due**：适配器尚未普遍返回截止日期，除 fake 与 TAPD 外多数平台的需求会落到 noDue；要启用需先在对应适配器补齐 dueDate。

### 8.2 验证与已知限制

- 全量测试 `node --test tests/`：**166 pass / 0 fail**（零第三方依赖，约 10–30 秒）；覆盖 markdown 解析、十道闸门正反例、分诊、Swagger 探针、verify 真实执行、六节报告与修订、账本/暂停恢复/审批/到期/通知/init-config、TAPD 夹具与 trackers 契约。
- 8 个真实平台适配器（GitHub / GitLab / Jira / Linear / TAPD / 禅道 / 飞书项目 / Notion）只用本地夹具或模拟服务验证过，**没有真实租户凭证**；接真环境前先 `watch doctor` 与 `watch poll --once` 核对字段。
- `verify` 需要目标栈工具链：spring-boot 需要 Java 17 + Maven；nest-ts 需要可访问 npm registry。流水线自身不安装这些工具链。
- 分发包 `dist/backend-pipeline-1.1.0.zip`、`.tar.gz`、`SHA256SUMS` 与根目录 `MANIFEST.json` 由 `node bin/build-package.mjs` 生成，`node bin/verify-package.mjs` 逐文件校验通过；安装与自检步骤见 `INSTALL.md`。

