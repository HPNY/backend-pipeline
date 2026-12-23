# INSTALL —— 安装、自检与接手

适用于 **backend-pipeline 1.1.0**。这份文档给两种读者：第一次拿到分发包的工程师，以及要把这条流水线接过去用的另一个 agent。完整原理与逐阶段说明见 [README.md](README.md)（English，主版）或 [README.zh-CN.md](README.zh-CN.md)（简体中文），agent 执行手册见 [skill/SKILL.md](skill/SKILL.md)，平台接入见 [trackers/README.md](trackers/README.md)。

## 1. 拿到的是什么

`dist/` 下有四个文件：

| 文件 | 说明 |
| --- | --- |
| `backend-pipeline-1.1.0.zip` | 完整分发包（Windows 可直接解压） |
| `backend-pipeline-1.1.0.tar.gz` | 同一份内容的 tar.gz |
| `SHA256SUMS` | 上面两个压缩包的 sha256，`<哈希>  <文件名>` 格式 |
| `../MANIFEST.json`（包内也有） | 包内**每个文件**的 sha256 与字节数，供 `verify-package` 逐文件核对 |

分发包**不含**本地运行态：`runs/`（每次执行的产物与账本）、`queue/`（入队任务）、`trackers.config.json`（你的平台配置与凭据引用）都被排除；解压后是干净的代码、模板、提示词、测试与文档。

## 2. 环境要求

| 依赖 | 是否必需 | 用途与版本 |
| --- | --- | --- |
| **Node.js ≥ 20** | 必需 | 跑 `bin/*.mjs` 与 `node --test`。**运行时零第三方依赖**，不需要 `npm install` |
| Java 17 + Maven ≥ 3.9 | 可选 | 只有用 `spring-boot` 栈、需要 `pipeline verify` 真编译真跑测试时才要 |
| Node + npm | 可选 | 只有用 `nest-ts` 栈、需要 `pipeline verify` 时才要（会执行 `npm install`，需能访问 npm registry） |
| git | 可选 | 只在你想提交/推送或让 brownfield 仓库参与时用；流水线本身不调用 git |

支持 Windows / Linux / macOS。先确认：

```bash
node -v        # v20 或更高
java -version  # 可选：17+
mvn -v         # 可选：3.9+
```

如果 Maven 不在 `PATH` 或想指定某个 `mvn`/`mvn.cmd`，设置环境变量 `BP_MAVEN` 为可执行文件绝对路径，`pipeline verify` 会用它替代命令里的 `mvn`。

## 3. 三步自检（约 1 分钟）

先解压，再进入包目录：

```bash
# Windows PowerShell：Expand-Archive dist\backend-pipeline-1.1.0.zip -DestinationPath .
# Linux / macOS：tar -xzf dist/backend-pipeline-1.1.0.tar.gz
cd backend-pipeline-1.1.0
```

```bash
# ① 逐文件完整性：期望末尾打印「校验 N / N 个文件一致」与「完整性校验通过。」
node bin/verify-package.mjs

# ② 166 个用例自检：期望 # pass 166 / # fail 0（约 10–30 秒，零依赖、不联网）
node --test tests/

# ③ 冒烟一次 init：在 runs/ 下建一个本地 run 并查看进度（不影响包完整性，runs/ 不在 MANIFEST 内）
node bin/pipeline.mjs init install-check --req examples/requirements/order-center.md --stack spring-boot
node bin/pipeline.mjs status install-check
```

三步都成功说明包完整、运行时可用。之后可删掉冒烟产物：`rm -rf runs/install-check`（PowerShell：`Remove-Item -Recurse -Force runs\install-check`）。

压缩包本身的校验（可选）：`SHA256SUMS` 在 `dist/` 内，记录了 zip 与 tgz 的哈希；Windows 可用 `Get-FileHash <文件> -Algorithm SHA256`，Linux/macOS 可用 `sha256sum -c SHA256SUMS` 或 `shasum -a 256 -c SHA256SUMS`（需在 `dist/` 目录执行）。

## 4. 第一次跑通

### 4.1 手工驱动一条 greenfield 需求

```bash
node bin/pipeline.mjs init order-center --req examples/requirements/order-center.md --stack spring-boot
node bin/pipeline.mjs run order-center 00a     # 打印给 agent 的分诊提示词（并存档到 runs/order-center/.prompts/）
# 把提示词交给 agent，由它写出 runs/order-center/00a-分诊.md、triage.json 及 evidence/ 下的取证文件
node bin/pipeline.mjs check order-center 00a   # 必须 OK；verdict=auto 才能继续
node bin/pipeline.mjs run order-center 01      # 01→08 每阶段都是：run 拿提示词 → agent 写产物 → check 过闸门
node bin/pipeline.mjs verify order-center      # 06 写完后真实执行构建与测试，落盘 07-验证记录.exec.json
node bin/pipeline.mjs check order-center       # 全量闸门
```

`run` 只渲染提示词，不调用任何模型；写产物的是你接入的 agent。逐阶段产物、闸门阈值与失败原因见 [README.md](README.md)。

### 4.2 不接平台，用 fake 平台跑通值守闭环

```bash
node bin/watch.mjs init-config --kind fake --name fake-local   # 生成只含 fake-local 的 trackers.config.json，无需任何凭证
node bin/watch.mjs doctor                                      # 期望「全部 1 个 tracker 可用。」
node bin/watch.mjs list                                        # 列出 fake 需求
node bin/watch.mjs poll --once                                 # 入队到 queue/fake-local/<slug>/（含 prompt.md）
node bin/watch.mjs judge fake-local/fake-1001                  # 读 runs/<runSlug>/triage.json 记账（需先完成 00a 分诊）
node bin/watch.mjs ledger                                      # 待评判 / 已暂停 / 可继续(auto)
node bin/watch.mjs report fake-local/fake-1001                 # 校验六节报告（需先把 08-自检报告.md 复制为 queue/.../report.md）
node bin/watch.mjs publish fake-local/fake-1001 --dry-run      # 只校验不回写
node bin/watch.mjs publish fake-local/fake-1001                # 回写 → 回读确认 → 写 published.json
```

`poll` 只记快照不算评判；`judge` 才会推进账本；`publish` 只发结构化报告，默认不流转状态。

### 4.3 接真实需求平台

```bash
node bin/watch.mjs init-config --kind github --name github-order   # kind 可用：github/gitlab/jira/linear/tapd/zentao/feishu-project/notion/fake
# 按 trackers/README.md 设置环境变量（配置里只写 env:NAME，不落明文），按需编辑 automation.repos / notify
node bin/watch.mjs doctor        # 逐平台探活；失败信息已脱敏
node bin/watch.mjs poll --once
node bin/watch.mjs serve --interval 300   # 常驻轮询；每轮写心跳 runs/.watch-last-run.json，可配 webhook
```

八个真实平台的字段、权限、能力差异见 [trackers/README.md](trackers/README.md)。当前版本的平台适配器只用本地夹具/模拟服务验证过，接真实租户前先 `doctor` 并 `poll --once` 核对字段；brownfield 回写前必须人工 `approve`。

## 5. 把包交给另一个 agent

1. 解压，读 [skill/SKILL.md](skill/SKILL.md)——它是执行手册（分诊、各阶段、verify、六节报告、值守额外步骤、硬约束、排错）。
2. 手工任务：`node bin/pipeline.mjs run <slug> <stage>` 的输出整段就是该阶段任务书，按它写产物，再 `check`。
3. 值守任务：读 `queue/<tracker>/<slug>/prompt.md` 与 `meta.json`，按提示词执行；分诊后 `watch judge`，完成后把 08 报告复制为 `report.md` 再 `watch publish`。
4. 让 agent 记住三条：闸门读的是产物与机器记录，不是自我汇报；测试以 `pipeline verify` 落盘的退出码为准；非 auto 就停，不写代码。

## 6. 配置与凭据卫生

- `trackers.config.json` 已在 `.gitignore` 中，只提交 `trackers.config.example.json`。
- 所有密钥写 `env:NAME`，运行时从环境变量解析；缺失直接报错，不会静默用空值。
- `notify.webhooks` 同样建议 `env:NAME`；留空数组 `[]` 表示不推送。
- `watch init-config` 生成的配置会清空 `automation.repos` 与 `notify.webhooks`，只保留你选的平台；要重新生成已存在的文件需加 `--force`。

## 7. 从 v1.0.x 升级到 1.1.0

用新包覆盖代码与文档文件即可；保留本地的 `runs/`、`queue/`、`trackers.config.json`。注意：

- 旧 run 是 v1.0.x 产物，需补 `00a-分诊.md` + `triage.json`（`verdict: auto`）、01 假设表的「级别」列、`pipeline verify` 生成的 `07-验证记录.exec.json`、08 的六节结构（含完成范围/未完成项），补齐后重新 `check`。
- 旧 `runs/.tracker-state.json` 首次运行时迁移为快照（`fp: "legacy"`），不写评判账本；旧任务重新进入待评判，需要显式 `judge`。
- 升级后重新跑 `node bin/verify-package.mjs` 与 `node --test tests/`。

## 8. 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| `node` 不是内部或外部命令 / 版本过低 | 安装 Node.js 20+ 并重开终端；`node -v` 确认 |
| `verify-package` 报「不匹配」或「缺失」 | 文件被改动或解压不完整；重新解压，必要时先核对 `SHA256SUMS`。自己改了源码还想重打包，用第 9 节重新生成 MANIFEST |
| `pipeline verify` 报找不到 `mvn` | 装 Maven 3.9+ 并加入 PATH，或设 `BP_MAVEN` 指向 `mvn.cmd` 绝对路径 |
| `verify` 报找不到工程或有多个候选 | spring-boot 需 `pom.xml`，nest-ts 需 `package.json`；用 `--cwd <工程目录>` 指定；默认只找 `runs/<slug>/06-代码/` 下最浅的工程 |
| `verify` 失败退出码 1 | 看 `runs/<slug>/07-验证记录.exec.json` 的 `commands[].exitCode` 与 `outputTail`，修代码后重跑；不要手改 exec.json |
| nest-ts 的 `npm install` 失败 | 需要可访问 npm registry 的网络；离线环境先在目标工程预装依赖或改用已有 `node_modules` 的 `--cwd` |
| `watch doctor` 报 FAIL 提到某个 env 变量 | 该平台适配器要的 `env:NAME` 没设；fake-local 不需要任何变量。若只测 fake，用 `init-config --kind fake --name fake-local` 生成只含 fake 的配置 |
| `watch publish` 报 `APPROVAL_REQUIRED` | brownfield 需先 `node bin/watch.mjs approve <task> --by <审批人>` |
| `watch publish` 报 `PAUSED` / `NOT_JUDGED` / `BAD_REPORT` | 任务被暂停、未 judge 或报告不是六节结构；按提示处理后重试 |
| `pipeline run <slug> 01` 报分诊未通过 / 不是 auto | 先完成 00a 并 `check` 过闸门；非 auto 结论停在 00a，按 verdict 处理 |

## 9. 从源码重建分发包

改完代码、文档、测试后，在仓库根目录执行：

```bash
node --test tests/              # 先确认全绿
node bin/build-package.mjs      # 重新生成 MANIFEST.json 与 dist/（zip、tar.gz、SHA256SUMS）
node bin/verify-package.mjs     # 再校验一遍
```

`build-package.mjs` 会排除 `.git/`、`dist/`、`runs/`、`queue/`、`node_modules/`、`trackers.config.json`、`*.log` 与 `MANIFEST.json` 自身，其余文件按路径排序写入 `MANIFEST.json`（含 sha256 与字节数），再把同一份文件集打成带顶层目录 `backend-pipeline-<version>/` 的 zip 与 tar.gz，并写 `dist/SHA256SUMS`。需要系统有 `tar`（Windows 10+ 自带 bsdtar）。

## 10. 清理

删除整个目录即可，流水线不写注册表、不装全局包、不改系统配置。`runs/` 与 `queue/` 是本地状态，可单独删除；删除 `runs/.ledger/` 会让账本回到初始状态（旧任务重新入队/待评判）。
