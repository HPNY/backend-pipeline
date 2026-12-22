# backend-pipeline —— 后端需求 → 可运行后端工程

一条把「后端收到的需求」变成「能编译、能跑测试的后端工程」的 agent 流水线。

> 仓库：<https://github.com/HPNY/backend-pipeline> · 发布包：[Releases](https://github.com/HPNY/backend-pipeline/releases)

它不生成一次就完事，而是把交付过程切成 8 个阶段，**每个阶段一个产物 + 一道校验闸门**。闸门不过，流水线就停在那里，不允许带着半成品往下游走。

```
00 需求原文 → 01 需求澄清 → 02 领域建模 → 03 接口契约 → 04 数据模型
           → 05 实现计划 → 06 代码实现 → 07 测试验证 → 08 自检交付
```

## 为什么需要它

直接把一句需求丢给模型写代码，常见问题不是「写不出来」，而是：

- 需求里的歧义没人问，模型自己脑补，写完才发现理解错了；
- 接口、表结构、代码三者各写各的，字段名对不上；
- 代码看着完整，但没有一行测试真正跑过。

这条流水线把上面三件事变成硬约束：

| 问题 | 流水线里的对应机制 |
| --- | --- |
| 需求歧义被脑补 | 01 强制列出「假设 + 影响 + 如何证伪」和「不做什么」 |
| 契约对不上 | 03 接口契约 / 04 数据模型 / 05 文件清单三份产物互相引用，闸门逐条比对 |
| 代码没跑过 | 07 要求真实执行构建测试并记录退出码，08 逐条验收标准给证据 |

## 快速开始

```bash
cd backend-pipeline

# 1. 准备需求原文（一个 markdown 文件）
cat examples/requirements/order-center.md

# 2. 创建 run
node bin/pipeline.mjs init order-center \
  --req examples/requirements/order-center.md \
  --stack spring-boot

# 3. 逐阶段执行：先看这个阶段要做什么
node bin/pipeline.mjs run order-center 01

# 4. 写完产物后校验
node bin/pipeline.mjs check order-center 01

# 5. 看整体进度
node bin/pipeline.mjs status order-center
```

`run` 打印的是**给 agent 的提示词**，里面包含：本阶段目标、必须遵守的约束、反模式、上游产物全文、产物结构模板路径、栈规范。把它整段喂给执行该阶段的 agent 即可。

## 目录结构

```
backend-pipeline/
├── pipeline.json              # 阶段 + 闸门声明（唯一事实来源）
├── bin/
│   ├── pipeline.mjs           # 流水线 CLI
│   ├── watch.mjs              # 需求平台监测 / 入队 / 报告回写 CLI
│   ├── verify-package.mjs     # 按 MANIFEST 校验分发包完整性（sha256）
│   └── lib/
│       ├── md.mjs             # markdown 解析工具（章节/表格/编号/围栏）
│       └── validate.mjs       # 九道闸门的实现
├── prompts/0N-*.md            # 每个阶段给 agent 的提示词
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
├── tests/                     # 流水线 + trackers 单元测试，零依赖
├── package.json               # 版本 1.0.1、bin 入口、license: MIT
├── LICENSE                    # MIT 许可证
├── MANIFEST.json              # 分发包文件清单 + 逐文件 sha256
├── queue/<tracker>/<slug>/    # 平台需求入队后的任务目录
└── runs/<slug>/               # 每次执行的产物（源码之外，可整体删除）
```

## 阶段与闸门

| 阶段 | 产物 | 闸门 | 闸门要求 |
| --- | --- | --- | --- |
| 00 需求原文 | `00-需求原文.md` | `g00-requirement` | 原文照录 ≥10 字，无占位符 |
| 01 需求澄清 | `01-需求澄清.md` | `g01-clarify` | ≥3 条 Given-When-Then 验收标准；有假设章节；有「不做什么」章节 |
| 02 领域建模 | `02-领域模型.md` | `g02-domain` | ≥2 个实体；状态机 ≥3 个状态；≥2 条领域不变量 |
| 03 接口契约 | `03-接口契约.md` | `g03-api` | ≥3 个端点；有错误码表；有分页/幂等/鉴权/统一响应约定 |
| 04 数据模型 | `04-数据模型.md` | `g04-data` | ≥2 张代码围栏内的 `CREATE TABLE`（正文里的 `SHOW CREATE TABLE` 示例不算）；每张表都有主键；有审计字段；有索引 |
| 05 实现计划 | `05-实现计划.md` | `g05-plan` | 有文件清单表（含「路径」列）；每个端点都能映射到文件；有任务拓扑 |
| 06 代码实现 | `06-代码/` | `g06-code` | 清单与代码双向对齐：清单里的都存在，代码里的都登记（`target/` 等构建产物除外）；无 TODO/FIXME；无空壳文件 |
| 07 测试验证 | `07-测试/` + `07-验证记录.md` | `g07-test` | ≥3 个测试用例；有验证记录；以**最后一轮**证据为准（退出码 0 / BUILD SUCCESS / Tests run 全绿），历史失败轮次如实记录不算失败 |
| 08 自检交付 | `08-自检报告.md` | `g08-selfcheck` | 有验收对照表（含「验收」列）；结论是「通过/有条件通过/不通过」之一 |

闸门的实现全部在 `bin/lib/validate.mjs`，参数在 `pipeline.json` 的 `gates` 段。改阈值只改 `pipeline.json`，不用动代码。

## 设计约定

这几条是流水线的行为准则，写进了 `pipeline.json` 的 `conventions`，也写进了每个阶段的提示词：

1. **原文照录**。`00-需求原文.md` 逐字复制用户输入，禁止润色、禁止补写。后续所有澄清都基于原文，不允许「顺手改一下需求」。
2. **证据优先**。任何「已完成」的声明都要带证据：`文件路径:行号`、测试名、或 `命令 + 退出码`。
3. **无占位符**。交付代码里禁止 `TODO / FIXME / XXX / 待实现`。想留坑就写进 08 的「已知限制」，不能留在代码里。
4. **闸门只认产物**。闸门读的是 run 目录里的文件，不读 agent 的自我汇报。说「我写好了」不算数。

## 扩展

### 加一个栈

复制 `stacks/spring-boot.md` 改成你的栈，保持**章节标题逐字一致**（版本基线 / 目录结构 / 分层依赖规则 / 命名约定 / 统一响应 / 统一异常 / 统一分页 / 数据访问 / 校验 / 测试 / 构建与验证命令 / 代码风格红线），然后在 `pipeline.json` 之外不需要任何改动 —— 栈 profile 是 `init --stack` 的参数，CLI 通过 `stacks` 子命令自动发现。

章节标题保持一致的原因：提示词里用标题锚点引用栈规范的某一段，标题改了引用就失效。

### 改闸门阈值

直接改 `pipeline.json` 的 `gates`：

```json
"g03-api": { "minEndpoints": 5 }
```

### 加一个阶段

四步，缺一不可：

1. `pipeline.json` 的 `stages` 里加一项，写清 `reads`（上游阶段 id）、`outputs`、`gate`、`must`；
2. `templates/` 加对应模板；
3. `prompts/` 加对应提示词；
4. `bin/lib/validate.mjs` 实现这个 gate，并在 `pipeline.json` 的 `gates` 里配参数。

### 换一种产物形态

阶段 06 的产物是目录（`06-代码/`），阶段 07 同时有目录和文件（`07-测试/` + `07-验证记录.md`）。`outputs` 以 `/` 结尾即视为目录，闸门会遍历目录内容而不是读单个文件。

## 需求平台接入

流水线本身不管需求从哪来。`trackers/` + `bin/watch.mjs` 负责把「平台上指派给我的需求」变成流水线的输入，再把结果贴回平台：

| 你的诉求 | 对应机制 |
| --- | --- |
| 接入主流需求平台 | `trackers/adapters/` 下 9 个适配器：GitHub / GitLab / Jira / Linear / TAPD / 禅道 / 飞书项目 / Notion / fake |
| 自动监测需求变化 | `watch.mjs serve` 轮询 + `runs/.tracker-state.json` 水位线（按 `updatedAt` 增量） |
| 只处理指派给我的 | 每个适配器都按「当前用户」过滤（`assignee=me`、`assignee = currentUser()`、`isMe` 等） |
| 自动进入开发 | `poll` 入队 → `queue/<tracker>/<slug>/prompt.md` 是可直接投喂的执行说明 |
| 报告交给我 | `report <tracker>/<slug>` 读 `report.md`；`serve` 模式自动收集 |
| 改动回写评论区 | `publish` 按平台能力发评论（Notion 无评论 API，改为追加页面 block） |

```bash
cd backend-pipeline
cp trackers.config.example.json trackers.config.json   # 填凭证，全部写 env:NAME
node bin/watch.mjs doctor                              # 先探活，全绿再往下
node bin/watch.mjs poll --once                         # 入队
# 把 queue/<tracker>/<slug>/prompt.md 交给 agent 执行 01→08
node bin/watch.mjs publish <tracker>/<slug>            # 把 08 报告贴回评论区
```

没有平台账号也能先跑通：示例配置里的 `fake-local` 读本地 JSON，行为与真实平台一致。详见 [trackers/README.md](trackers/README.md)。

## 测试

```bash
cd backend-pipeline
node --test tests/
# 57 tests / 57 pass / 0 fail
```

测试分四层：markdown 解析工具（`md.mjs`）、端点提取（三种写法 + 去重）、九道闸门各自的正反例、trackers 接入层（契约 / 配置 / 注册表 / fake 往返 / watch CLI 端到端）。fixtures 在 `tests/fixtures/`。

## CLI 参考

```
init     <slug> --req <file|-> [--stack <profile>] [--title <t>]   创建 run
run      <slug> <stageId>                                          渲染该阶段 Agent 提示词
check    <slug> [stageId] [--json]                                 执行闸门校验
status   <slug>                                                    阶段进度
list                                                                   列出所有 run
stacks                                                                列出栈 profile
endpoints <slug> [stageId]                                         列出接口契约里的端点
```

`--req -` 表示从标准输入读需求原文。

平台接入相关命令在 `bin/watch.mjs`：

```
doctor                         逐平台探活
list      [--json] [--tracker a,b]                     列出指派给我的需求
poll      [--once] [--force] [--dry-run]               拉取变化并入队
serve     [--interval N]                               常驻轮询 + 自动回写
report    <tracker>/<slug> [--json] | --all          读取任务报告 / 一次打印全部报告
publish   <tracker>/<slug> [--dry-run]                 报告贴回平台评论区
publish   [--dry-run]                                  不带参数 = 批量回写所有未回写任务
```

## 一次 run 里有什么

```
runs/order-center/
├── .meta.json              # slug、栈、创建时间、需求来源
├── .prompts/               # run 时渲染过的提示词存档
├── .templates/             # 模板副本，仅作结构参考，不算产物
├── 00-需求原文.md
├── 01-需求澄清.md
├── ...
├── 06-代码/                # 真正能编译的工程
├── 07-测试/                # 测试代码
└── 07-验证记录.md          # 命令 + 退出码 + 关键输出
```

`.templates/` 单独存放是刻意的：模板只是「长什么样」的参考，不是产物。早期版本把模板直接写成产物，结果 01–05 的闸门在 agent 什么都没做的情况下全部通过 —— 闸门就失去了意义。

## 分发给其他 agent

整包拷走即可，对方 agent 只需三条命令：

```bash
node bin/verify-package.mjs     # 校验包完整（sha256 比对）
node --test tests/              # 57 个用例自检
node bin/pipeline.mjs init <run> --req <需求文件>
```

`INSTALL.md` 是写给接手方的说明，含环境要求、上手三步、平台接入，以及一段可直接粘贴给其他 agent 的标准指令。

## 许可证

[MIT](LICENSE) © 2026 HPNY

可以商用、修改、分发、私有使用，只需保留版权声明与许可声明。代码按「原样」提供，不含任何担保。

依赖说明：运行时零第三方依赖（只用 Node 20 内置模块）；`stacks/spring-boot.md` 描述的技术栈（Spring Boot、MyBatis-Plus、Lombok 等）由生成的工程自行引入，各自遵循其原始许可证。
