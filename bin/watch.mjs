#!/usr/bin/env node
//
// watch.mjs —— 需求平台监测 + 评判台账 + 自动入队 + 报告回写 + 值守运维。
//
// 它本身不写代码：它只负责把「平台上指派给我的需求」变成一份结构化任务
// （需求原文 + 提示词），交给 agent 按 pipeline 的阶段执行；执行完再把
// 08-自检报告.md 回写平台评论区，让其他开发者看到改动说明。
//
// 核心纪律：扫描过 ≠ 评判过。poll 只更新快照（runs/.ledger/snapshots.json），
// 只有显式 judge / pause / resume 才写评判账本（runs/.ledger/judged.json）。
//
// 子命令：
//   doctor                         逐平台探活（错误信息脱敏）
//   list        [--json]           列出所有指派给我的需求
//   poll        [--once] [--force] [--dry-run]  拉取变化入队，并列出待评判/已暂停
//   serve       [--interval N]     常驻轮询：poll → publishReady → 心跳/通知
//   judge <task> [--verdict v] [--category c] [--note t] [--pause]  记录评判结论
//   pause <task> [--reason r]      人工暂停
//   resume <task>                  恢复（非 auto 的结论会重新进入待评判）
//   ledger      [--json]           查看评判台账
//   approve <task> --by <审批人> [--note t]  人工审批 brownfield 改动
//   report <task> [--json] | --all 读取报告
//   publish [<task>] [--dry-run]   回写报告（严格校验、回读确认、同内容不重发、变更发修订）
//   due         [--within 3d] [--json]  到期视图（四桶）
//   notify      [--dry-run] [--webhook url]  手动发送一次心跳通知
//   init-config [--kind k] [--name n] [--out f] [--force]  从示例生成配置
//
// task 参数写作 <tracker>/<slug>，如 github-order/fake-1001。

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { ROOT, loadConfig, resolveValue } from "../trackers/config.mjs";
import { createTracker, loadAdapter } from "../trackers/registry.mjs";
import { slugOf, capabilitiesOf, validateIssue } from "../trackers/lib/contract.mjs";
import { httpJson } from "../trackers/lib/http.mjs";
import { fingerprint, loadLedger, saveLedger, classify } from "./lib/ledger.mjs";
import { parseReport, reportHash, revisionBanner } from "./lib/report.mjs";

// 队列、台账、心跳默认落在项目里；测试用环境变量指到临时目录，避免污染工作区。
const QUEUE = path.resolve(process.env.BP_QUEUE_DIR ?? path.join(ROOT, "queue"));
const LEDGER_DIR = process.env.BP_LEDGER_DIR
  ? path.resolve(process.env.BP_LEDGER_DIR)
  : path.join(ROOT, "runs", ".ledger");
const LEGACY_STATE_FILE = process.env.BP_TRACKER_STATE
  ? path.resolve(process.env.BP_TRACKER_STATE)
  : path.join(ROOT, "runs", ".tracker-state.json");
const HEARTBEAT_FILE = process.env.BP_HEARTBEAT_FILE
  ? path.resolve(process.env.BP_HEARTBEAT_FILE)
  : path.join(ROOT, "runs", ".watch-last-run.json");
const PIPELINE_FILE = path.join(ROOT, "pipeline.json");

let LOADED_CFG = null;

// ---------- 小工具 ----------

function log(msg) {
  process.stdout.write(msg + "\n");
}

function fail(msg, code) {
  process.stderr.write("错误：" + msg + "\n");
  process.exit(code ?? 1);
}

function codedError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function parseArgs(argv) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > -1) {
        opt[a.slice(2, eq)] = a.slice(eq + 1);
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        opt[a.slice(2)] = argv[++i];
      } else {
        opt[a.slice(2)] = true;
      }
    } else {
      pos.push(a);
    }
  }
  // --dry-run 这类带连字符的开关，同时提供 camelCase 别名，免得调用处写错。
  for (const k of Object.keys(opt)) {
    const camel = k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (!(camel in opt)) opt[camel] = opt[k];
  }
  return { pos, opt };
}

function slugifyName(s) {
  return String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "tracker";
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

function loadLedgerNow() {
  return loadLedger(LEDGER_DIR, { legacyFile: LEGACY_STATE_FILE });
}

function taskDir(trackerSlug, issueSlug) {
  return path.join(QUEUE, trackerSlug, issueSlug);
}

function runSlugOf(trackerSlug, issueSlug) {
  return trackerSlug + "-" + issueSlug;
}

// ---------- 脱敏 ----------

function collectSecrets(cfg) {
  const out = new Set();
  const walk = (node, keyPath) => {
    if (typeof node === "string") {
      if (/token|password|passwd|secret|api_?key|authorization|cookie/i.test(keyPath) && node.length >= 4 && !node.startsWith("env:")) out.add(node);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((v, i) => walk(v, keyPath + "[" + i + "]"));
    } else if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) walk(v, keyPath + "." + k);
    }
  };
  walk(cfg, "");
  return [...out].sort((a, b) => b.length - a.length);
}

/** 打印错误前脱敏：配置里的密钥值、URL 查询串、常见的 key=value 凭证一律打码。 */
function redact(msg, cfg) {
  let s = String(msg ?? "");
  if (cfg) for (const sec of collectSecrets(cfg)) s = s.split(sec).join("***");
  s = s.replace(/((?:access_?token|token|password|passwd|secret|api[_-]?key|authorization|cookie)=)([^&\s"']+)/gi, "$1***");
  s = s.replace(/(https?:\/\/[^\s?#"']+)\?[^\s#"']*/gi, "$1?***");
  return s;
}

// ---------- 配置 ----------

function pickConfigs(cfg, names) {
  const all = cfg.trackers ?? [];
  if (!names || !names.length) return all;
  // 名字和 kind 都能匹配；多个名字取并集，按配置顺序输出。
  const wanted = new Set(names);
  const picked = all.filter((t) => wanted.has(t.name) || wanted.has(t.kind));
  if (!picked.length) fail("没有匹配的 tracker：" + names.join(", ") + "。已配置：" + all.map((t) => t.name).join(", "));
  return picked;
}

function trackerNamesOpt(opt) {
  const raw = opt.tracker ?? opt.t;
  if (!raw) return [];
  return String(raw).split(",").map((s) => s.trim()).filter(Boolean);
}

function ownerOf(cfg, tcfg) {
  return tcfg.owner ?? tcfg.username ?? cfg.defaults?.owner ?? null;
}

function ownerMatches(assignee, owner) {
  if (!owner) return true;
  const list = String(assignee ?? "").split(/[;,，；]/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  return list.includes(String(owner).trim().toLowerCase());
}

/** 根据 automation.repos 映射找到该需求对应的存量仓库配置。 */
function matchRepo(cfg, trackerCfg, meta) {
  const repos = Array.isArray(cfg.automation?.repos) ? cfg.automation.repos : [];
  const ws = meta?.workspaceId ?? meta?.source?.workspaceId ?? null;
  for (const r of repos) {
    if (!r || !r.repo) continue;
    const tr = r.tracker ?? "";
    const trackerOk = !tr || tr === trackerCfg.name || tr === trackerCfg.kind || slugifyName(tr) === slugifyName(trackerCfg.name);
    if (!trackerOk) continue;
    if (r.workspaceId != null && String(r.workspaceId) !== String(ws ?? "")) continue;
    return r;
  }
  return null;
}

// ---------- 提示词 ----------

function loadStages() {
  const p = readJson(PIPELINE_FILE, null);
  if (!p || !Array.isArray(p.stages)) fail("读不到 pipeline.json 的 stages：" + PIPELINE_FILE);
  return p;
}

function stageLines() {
  const p = loadStages();
  return p.stages.filter((s) => s.owner === "agent").map((s) => {
    const outs = (s.outputs ?? []).join("、");
    const reads = (s.reads ?? []).join("/") || "无";
    return "- 阶段 " + s.id + " " + s.name + "：读 " + reads + "，产出 " + outs + "，闸门 " + s.gate;
  });
}

function buildPrompt(item, cfg) {
  const stack = item.stack ?? "spring-boot";
  const lines = [
    "# 自动开发任务：" + item.key + " · " + item.title,
    "",
    "- 平台：" + item.trackerName + "（" + item.kind + "）",
    "- 平台链接：" + item.url,
    "- 需求原文：requirement.md（同目录，必须逐字照录，禁止润色）",
    "- 目标栈：" + stack + "，规范见 stacks/" + stack + ".md",
    "- 开发模式：" + item.mode + "（" + (item.mode === "brownfield" ? "在存量仓库上修改" : "新建独立工程") + "）",
    "- 需求指纹：" + item.fp,
    "",
    "你在 backend-pipeline 目录下工作。请严格按 pipeline.json 的阶段顺序执行，",
    "从 00 原文照录、00a 需求分诊开始；每完成一个阶段就调用 bin/pipeline.mjs check 过闸门，闸门不过不许进下一阶段。",
    "",
    "## 阶段清单",
    "",
    ...stageLines(),
    "",
    "## 分诊与暂停（先做）",
    "",
    "- 先执行 00a 需求分诊：产出 runs/" + item.runSlug + "/00a-分诊.md 与 triage.json，并运行",
    "  node bin/watch.mjs judge " + item.trackerSlug + "/" + item.issueSlug + " --verdict <判定> --category <类别>",
    "  记录评判结论（不带 --verdict 时 judge 会读取 triage.json）。",
    "- 判定 needs-info：把待确认清单写到 queue/" + item.trackerSlug + "/" + item.issueSlug + "/pending-questions.md，再执行",
    "  node bin/watch.mjs judge " + item.trackerSlug + "/" + item.issueSlug + " --verdict needs-info",
    "  watch 会把清单回写到平台评论区并暂停本任务。然后停止，不要进入 01。",
    "- 判定 blocked / not-mine：用对应 --verdict 执行 judge 后停止，不要进入 01。",
    "- 判定 auto：judge 后继续 01。只有 auto 才能进入编码阶段。",
    "- 暂停中的任务不会再次入队，也不会发布报告；平台需求出现新变化后会自动重新进入待评判。",
    "",
    "## 硬约束",
    "",
    "- 00-需求原文.md 必须与 requirement.md 逐字一致，不得改写、不得补写。",
    "- 任何「已完成」的声明都要带证据：文件路径:行号、测试名、或命令 + 退出码。",
    "- 没有证据不得写「已确认」；阻塞性假设不得标成非阻塞来让 auto 通过。",
    "- 交付代码里禁止残留 TODO / FIXME / XXX / 待实现。",
    "- 07 阶段必须真实执行构建与测试，退出码如实记录，禁止伪造；可运行 node bin/pipeline.mjs verify " + item.runSlug + " 让流水线复跑并落盘退出码。",
    "- 全部产物写在 runs/" + item.runSlug + "/ 下。",
    "",
  ];
  if (item.mode === "brownfield") {
    lines.push("## 存量仓库改动（brownfield）", "");
    if (item.repo) {
      lines.push("- 目标仓库：" + item.repo.repo + (item.repo.branch ? "（分支 " + item.repo.branch + "）" : ""));
      if (Array.isArray(item.repo.paths) && item.repo.paths.length) lines.push("- 优先改动范围：" + item.repo.paths.join("、"));
    } else {
      lines.push("- 当前配置为 brownfield，但这条需求没有命中任何仓库映射（automation.repos）。分诊应判 not-mine 并说明未映射到仓库，不要凭空新建工程。");
    }
    lines.push(
      "- 先读仓库现有代码与规范，沿用现有分层/命名/错误处理/测试写法，不做无关重构、不升级依赖。",
      "- 不得 git commit / push / 切分支 / 改远端；只改工作区文件。",
      "- 06 阶段在 06-代码/ 下输出改动说明（改动文件清单、每处改动点、影响范围、未做项）与 diff 摘要（如 git diff > 06-代码/changes.diff 或等价 patch）。",
      "- 07 阶段在真实仓库执行测试，命令与退出码如实记录。",
      "- 08 报告必须写明改动文件、影响范围、未完成项。",
      "- 回写报告前需要人工审批：node bin/watch.mjs approve " + item.trackerSlug + "/" + item.issueSlug + " --by <审批人>。未审批不会回写；审批通过且结论为「通过」时，下一次 publish 才会按配置回写为完成。",
      "",
    );
  } else {
    lines.push("## 新建工程（greenfield）", "", "- 在 runs/" + item.runSlug + "/06-代码/ 下新建独立工程，不改动本仓库源码。", "");
  }
  lines.push(
    "## 完成后",
    "",
    "把 runs/" + item.runSlug + "/08-自检报告.md 复制为 queue/" + item.trackerSlug + "/" + item.issueSlug + "/report.md，",
    "再执行 node bin/watch.mjs publish " + item.trackerSlug + "/" + item.issueSlug + " 把报告贴回平台。",
    "publish 会校验报告章节（完成范围 / 未完成项 / 验收对照表 / 闸门结果 / 已知限制 / 最终结论）并回读确认；",
    "失败会写 publish-failed.json，修复后重新 publish 即可（同一份报告不会重复回写，内容变更会作为修订版发布）。",
    "",
  );
  return lines.join("\n");
}

// ---------- 任务落盘 ----------

async function enqueue(trackerCfg, issue, ledger, opts, cfg) {
  const trackerSlug = slugifyName(trackerCfg.name);
  const issueSlug = slugOf(issue);
  const runSlug = runSlugOf(trackerSlug, issueSlug);
  const dir = taskDir(trackerSlug, issueSlug);
  const key = trackerSlug + ":" + issue.id;
  const prev = ledger.snapshots[key];
  const fp = fingerprint(issue);

  // 指纹没变且不是强制刷新：平台侧无变化，不重新入队。
  if (prev && prev.fp === fp && !opts.force) return { changed: false, key, dir, fp };

  // dry-run 只报告「会有什么变化」，不能碰磁盘，否则等于半次入队。
  if (opts.dryRun) return { changed: true, key, dir, isNew: !prev, dryRun: true, fp };

  const inst = await createTracker(trackerCfg, log);
  const req = await inst.fetchRequirement(issue);
  const errs = validateIssue({ ...issue, ...(req.meta ?? {}) });
  if (errs.length) throw new Error("tracker " + trackerCfg.name + " 返回的需求不合法：" + errs.join("；"));

  const now = new Date().toISOString();
  const automation = cfg.automation ?? {};
  const repoHit = matchRepo(cfg, trackerCfg, req.meta ?? {});
  const mode = automation.mode === "brownfield" || automation.mode === "greenfield"
    ? automation.mode
    : (repoHit ? "brownfield" : "greenfield");
  const repo = repoHit ? { repo: repoHit.repo, branch: repoHit.branch ?? null, paths: repoHit.paths ?? [], stack: repoHit.stack ?? null } : null;
  const stack = repo?.stack ?? automation.stack ?? "spring-boot";

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "requirement.md"), req.text);
  writeJson(path.join(dir, "meta.json"), {
    tracker: trackerCfg.name,
    kind: trackerCfg.kind,
    issue: {
      id: issue.id, key: issue.key, title: issue.title, url: issue.url, status: issue.status,
      updatedAt: issue.updatedAt, assignee: issue.assignee ?? null,
      vStatus: issue.vStatus ?? null, dueDate: issue.dueDate ?? null, priority: issue.priority ?? null,
    },
    runSlug,
    trackerSlug,
    issueSlug,
    fp,
    mode,
    repo,
    stack,
    enqueuedAt: now,
    previousUpdatedAt: prev?.updatedAt ?? null,
    source: req.meta ?? {},
  });
  fs.writeFileSync(path.join(dir, "prompt.md"), buildPrompt(
    { ...issue, trackerName: trackerCfg.name, kind: trackerCfg.kind, runSlug, trackerSlug, issueSlug, fp, mode, repo, stack },
    cfg,
  ));

  ledger.snapshots[key] = {
    fp,
    updatedAt: issue.updatedAt,
    status: issue.status,
    statusCategory: issue.statusCategory,
    vStatus: issue.vStatus ?? null,
    commentCount: issue.commentCount ?? null,
    dueDate: issue.dueDate ?? null,
    priority: issue.priority ?? null,
    slug: issueSlug,
    tracker: trackerSlug,
    title: issue.title,
    assignee: issue.assignee ?? null,
    firstSeenAt: prev?.firstSeenAt ?? now,
    lastSeenAt: now,
  };
  // 注意：这里不写 ledger.judged。评判只能由 judge / pause / resume 显式推进。
  return { changed: true, key, dir, isNew: !prev, fp };
}

// ---------- 报告与回写 ----------

function findTask(taskArg) {
  const parts = String(taskArg).split("/");
  const trackerSlug = slugifyName(parts[0]);
  const issueSlug = slugOf({ key: parts[1] ?? "" });
  const dir = taskDir(trackerSlug, issueSlug);
  if (!fs.existsSync(dir)) fail("找不到任务目录：" + path.relative(ROOT, dir) + "（先跑 poll）");
  return { trackerSlug, issueSlug, dir };
}

function reportFile(dir) {
  const candidates = [path.join(dir, "report.md"), path.join(dir, "result.json")];
  for (const f of candidates) if (fs.existsSync(f)) return f;
  return null;
}

function runReportPath(meta) {
  return path.join(ROOT, "runs", meta.runSlug, "08-自检报告.md");
}

/** 列出所有已有报告的任务，按 tracker/slug 排序。 */
function tasksWithReport() {
  const out = [];
  if (!fs.existsSync(QUEUE)) return out;
  for (const trackerSlug of fs.readdirSync(QUEUE).sort()) {
    const tdir = path.join(QUEUE, trackerSlug);
    if (!fs.statSync(tdir).isDirectory()) continue;
    for (const issueSlug of fs.readdirSync(tdir).sort()) {
      const dir = path.join(tdir, issueSlug);
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
      const file = reportFile(dir);
      if (!file) continue;
      out.push({ trackerSlug, issueSlug, dir, file });
    }
  }
  return out;
}

function recordFailure(dir, info) {
  const file = path.join(dir, "publish-failed.json");
  const prev = readJson(file, null);
  writeJson(file, { ...info, attempts: (prev?.attempts ?? 0) + 1 });
}

async function cmdReport(cfg, opt) {
  const taskArg = opt.pos?.[0] ?? "";
  if (opt.all) {
    const tasks = tasksWithReport();
    if (!tasks.length) fail("队列里还没有任何报告（先跑完 08 阶段）");
    for (const t of tasks) {
      const text = fs.readFileSync(t.file, "utf8");
      log("## " + t.trackerSlug + "/" + t.issueSlug + "（" + path.relative(ROOT, t.file) + "）");
      log("");
      log(text.trimEnd());
      log("");
    }
    log("共 " + tasks.length + " 份报告。");
    return;
  }
  if (!taskArg) fail("用法：node bin/watch.mjs report <tracker>/<slug> | report --all");
  const { dir } = findTask(taskArg);
  const meta = readJson(path.join(dir, "meta.json"), null);
  let file = reportFile(dir);
  let text = file && file.endsWith(".md") ? fs.readFileSync(file, "utf8") : "";
  if (!text && meta) {
    const rf = runReportPath(meta);
    if (fs.existsSync(rf)) {
      text = fs.readFileSync(rf, "utf8");
      file = rf;
    }
  }
  if (!text) fail("任务还没有报告：" + path.relative(ROOT, dir) + "（等 08 阶段产出 08-自检报告.md）");
  if (opt.json) {
    log(JSON.stringify({ task: taskArg, file: path.relative(ROOT, file), report: text }, null, 2));
  } else {
    log(text);
  }
}

/**
 * 回写一份报告。规则：
 *  - 只有评判为 auto 的任务才能回写（待评判/暂停/needs-info 等一律拒绝）；
 *  - 报告必须能通过 parseReport（完成范围/未完成项/验收证据/已知限制/最终结论）；
 *  - brownfield 默认需要 approval.json；
 *  - 同一 reportHash 不重发；内容变更时 revision+1 并在评论顶部标注修订；
 *  - 平台必须返回可核验的评论 id（或 appendBlocks 的追加数量），否则不算成功；
 *  - 任何失败写 publish-failed.json，由 serve 下一轮重试；
 *  - 自动流转默认关闭，且只有结论为「通过」才可能流转。
 */
async function publishTask(cfg, taskArg, opt = {}) {
  const { trackerSlug, issueSlug, dir } = findTask(taskArg);
  const meta = readJson(path.join(dir, "meta.json"), null);
  if (!meta) throw codedError("NO_META", "任务缺少 meta.json：" + path.relative(ROOT, dir));
  const tcfg = (cfg.trackers ?? []).find((t) => slugifyName(t.name) === trackerSlug);
  if (!tcfg) throw codedError("NO_TRACKER", "配置里找不到 tracker：" + trackerSlug);

  const ledger = loadLedgerNow();
  const key = trackerSlug + ":" + meta.issue.id;
  const snap = ledger.snapshots[key];
  const judged = ledger.judged[key];
  const state = classify(snap, judged);
  if (state === "paused") {
    throw codedError("PAUSED", "任务处于暂停状态（" + (judged?.pauseReason ?? "paused") + "），处理后再 publish，或先执行 watch resume " + trackerSlug + "/" + issueSlug);
  }
  if (state !== "judged") {
    throw codedError("NOT_JUDGED", "任务尚未评判为 auto（当前状态：" + (state === "pending" ? "待评判" : state) + "），先执行 watch judge " + trackerSlug + "/" + issueSlug + " --verdict auto --category <类别>");
  }

  let text = "";
  let sourceFile = null;
  const rf = path.join(dir, "report.md");
  if (fs.existsSync(rf)) {
    text = fs.readFileSync(rf, "utf8");
    sourceFile = rf;
  } else {
    const runFile = runReportPath(meta);
    if (fs.existsSync(runFile)) {
      text = fs.readFileSync(runFile, "utf8");
      sourceFile = runFile;
    }
  }
  if (!text.trim()) throw codedError("NO_REPORT", "没有可发布的报告，先跑完 08 阶段");

  const hash = reportHash(text);
  const parsed = parseReport(text);
  if (!parsed.ok) {
    if (!opt.dryRun) recordFailure(dir, {
      at: new Date().toISOString(), error: "报告结构不符合发布要求", errors: parsed.errors,
      reportHash: hash, source: path.relative(ROOT, sourceFile),
    });
    throw codedError("BAD_REPORT", "报告未通过发布校验（" + path.relative(ROOT, sourceFile) + "）：" + parsed.errors.join("；"));
  }

  const needApproval = meta.mode === "brownfield" && cfg.automation?.requireApproval !== false;
  const approval = readJson(path.join(dir, "approval.json"), null);
  if (needApproval && !approval) {
    throw codedError("APPROVAL_REQUIRED", "brownfield 任务需要人工审批后才能回写：先执行 node bin/watch.mjs approve " + trackerSlug + "/" + issueSlug + " --by <审批人>");
  }

  const prevPub = readJson(path.join(dir, "published.json"), null);
  if (prevPub && prevPub.reportHash === hash) {
    if (!opt.dryRun) log("报告未变化，跳过回写：" + meta.issue.key + "（v" + (prevPub.revision ?? 1) + "）");
    return { ok: true, skipped: true, revision: prevPub.revision ?? 1 };
  }

  const revision = prevPub ? (prevPub.reportHash ? (prevPub.revision ?? 1) + 1 : 2) : 1;
  if (opt.dryRun) {
    log("dry-run：将发布 " + text.length + " 字符到 " + meta.issue.url + "（结论：" + parsed.verdict + (revision > 1 ? "，修订 v" + revision : "") + "）");
    return { ok: true, dryRun: true, verdict: parsed.verdict };
  }

  const issue = { id: meta.issue.id, key: meta.issue.key, url: meta.issue.url, title: meta.issue.title };
  const inst = await createTracker(tcfg, log);
  const caps = capabilitiesOf({ capabilities: (await loadAdapter(tcfg.kind)).capabilities });
  const body = revision > 1 ? revisionBanner(revision) + text : text;

  let res;
  try {
    if (caps.postComment) res = await inst.postComment(issue, body);
    else if (caps.appendBlocks) res = await inst.appendReport(issue, body);
    else throw codedError("NO_WRITEBACK", "tracker " + tcfg.name + " 既不支持评论也不支持追加 block，无法回写");
  } catch (e) {
    recordFailure(dir, {
      at: new Date().toISOString(), error: "回写调用失败：" + (e?.message ?? e), reportHash: hash,
      verdict: parsed.verdict, revision,
    });
    throw e;
  }

  const idOk = Boolean(res && String(res.id ?? "").trim().length > 0);
  const blocksOk = Boolean(caps.appendBlocks && res && Number(res.count) > 0);
  const verified = Boolean(res && res.ok === true && (idOk || blocksOk));
  if (!verified) {
    recordFailure(dir, {
      at: new Date().toISOString(), error: "回写未确认：平台未返回可核验的评论 id 或追加块数量",
      res: res ?? null, reportHash: hash, verdict: parsed.verdict, revision,
    });
    throw codedError("UNVERIFIED", "回写未确认：" + meta.issue.key + "（平台未返回可核验的评论 id / 追加块数量）");
  }

  const now = new Date().toISOString();
  const published = {
    at: now,
    publishedAt: now,
    res,
    chars: text.length,
    reportHash: hash,
    verdict: parsed.verdict,
    revision,
    commentId: res.id ?? (blocksOk ? "blocks:" + res.count : null),
    issueUpdatedAt: meta.issue.updatedAt,
    approvedBy: approval?.by ?? null,
  };

  // 自动流转：默认关闭；只有「通过」+ 显式配置 + 平台支持 + 审批满足才执行。
  // 「不通过」「有条件通过」只发评论，绝不自动改状态。
  const doneStatus = cfg.automation?.doneStatus;
  if (parsed.verdict === "通过" && cfg.automation?.transitionAfterDone === true && doneStatus && caps.transitions && typeof inst.transition === "function") {
    try {
      const tr = await inst.transition(issue, doneStatus);
      published.transition = { to: doneStatus, at: new Date().toISOString(), res: tr ?? null };
      log("已自动流转 " + meta.issue.key + " → " + doneStatus);
    } catch (e) {
      published.transition = { to: doneStatus, at: new Date().toISOString(), error: e?.message ?? String(e) };
      log("自动流转失败 " + meta.issue.key + "：" + (e?.message ?? e));
    }
  }

  writeJson(path.join(dir, "published.json"), published);
  fs.rmSync(path.join(dir, "publish-failed.json"), { force: true });
  log("已回写 " + meta.issue.key + "：" + (res?.url ?? meta.issue.url) + "（v" + revision + "，" + parsed.verdict + "）");
  return { ok: true, ...published };
}

async function cmdPublish(cfg, opt) {
  const taskArg = opt.pos?.[0] ?? "";
  // 不带参数 = 把所有「已评判 auto、有报告且未回写/已变更」的任务一次性发出去，给自动化用。
  if (!taskArg) {
    const n = await publishReady(cfg, opt);
    log("已回写 " + n + " 个任务。");
    return;
  }
  await publishTask(cfg, taskArg, opt);
}

async function publishReady(cfg, opt = {}) {
  if (!fs.existsSync(QUEUE)) return 0;
  let n = 0;
  for (const trackerSlug of fs.readdirSync(QUEUE).sort()) {
    const tdir = path.join(QUEUE, trackerSlug);
    if (!fs.statSync(tdir).isDirectory()) continue;
    for (const issueSlug of fs.readdirSync(tdir).sort()) {
      const dir = path.join(tdir, issueSlug);
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
      const meta = readJson(path.join(dir, "meta.json"), null);
      const hasReport = fs.existsSync(path.join(dir, "report.md")) || Boolean(meta && fs.existsSync(runReportPath(meta)));
      if (!hasReport) continue;
      const taskArg = trackerSlug + "/" + issueSlug;
      try {
        const r = await publishTask(cfg, taskArg, opt);
        if (r && !r.skipped && !r.dryRun) n++;
      } catch (e) {
        if (e?.code === "PAUSED" || e?.code === "NOT_JUDGED") continue;
        if (e?.code === "APPROVAL_REQUIRED") { log("等待人工审批 " + taskArg); continue; }
        log("回写失败 " + taskArg + "：" + (e?.message ?? e));
      }
    }
  }
  return n;
}

// ---------- 评判台账：judge / pause / resume / ledger ----------

function taskContext(taskArg) {
  const { trackerSlug, issueSlug, dir } = findTask(taskArg);
  const meta = readJson(path.join(dir, "meta.json"), null);
  if (!meta) fail("任务缺少 meta.json：" + path.relative(ROOT, dir));
  const ledger = loadLedgerNow();
  const key = trackerSlug + ":" + meta.issue.id;
  const snap = ledger.snapshots[key];
  if (!snap) fail("评判台账里没有该任务的快照：" + key + "（先跑 poll）");
  return { trackerSlug, issueSlug, dir, meta, ledger, key, snap, judged: ledger.judged[key] };
}

function readTriage(meta, opt) {
  const file = opt.triage && opt.triage !== true ? path.resolve(String(opt.triage)) : path.join(ROOT, "runs", meta.runSlug, "triage.json");
  if (!fs.existsSync(file)) return { file, data: null };
  const data = readJson(file, null);
  if (!data || typeof data !== "object") fail("triage.json 不是合法 JSON 对象：" + file);
  return { file, data };
}

async function cmdJudge(cfg, opt) {
  const taskArg = opt.pos?.[0] ?? "";
  if (!taskArg) fail("用法：node bin/watch.mjs judge <tracker>/<slug> [--verdict auto|needs-info|blocked|not-mine] [--category independent|needs-backend|uncertain] [--note 文本]");
  const ctx = taskContext(taskArg);
  const { trackerSlug, issueSlug, dir, meta, ledger, key, snap } = ctx;
  const { data: triage } = readTriage(meta, opt);
  const verdict = String(opt.verdict && opt.verdict !== true ? opt.verdict : triage?.verdict ?? "");
  const category = String(opt.category && opt.category !== true ? opt.category : triage?.category ?? "uncertain");
  const VERDICTS = ["auto", "needs-info", "blocked", "not-mine"];
  const CATEGORIES = ["independent", "needs-backend", "uncertain"];
  if (!VERDICTS.includes(verdict)) fail("judge 需要合法判定（auto | needs-info | blocked | not-mine）：--verdict 未给且 triage.json 里也没有（" + ctx.meta.runSlug + "）");
  if (!CATEGORIES.includes(category)) fail("category 不合法：" + category + "（应为 independent | needs-backend | uncertain）");
  if (triage && triage.verdict && opt.verdict && triage.verdict !== verdict) log("提示：命令行 --verdict=" + verdict + " 覆盖了 triage.json 里的 " + triage.verdict);
  if (verdict === "auto") {
    const blocking = (Array.isArray(triage?.gaps) ? triage.gaps : []).filter((g) => g && g.blocking === true);
    if (blocking.length) fail("triage.json 里仍有 " + blocking.length + " 项阻塞性缺口（" + blocking.map((g) => g.id ?? "?").join("、") + "），不能判 auto；请改为 needs-info 或 blocked");
  }
  const note = opt.note && opt.note !== true ? String(opt.note) : (triage?.reason ?? "");
  const now = new Date().toISOString();
  const prev = ctx.judged && ctx.judged.fp === snap.fp ? ctx.judged : {};

  if (verdict === "needs-info") {
    const qfile = path.join(dir, "pending-questions.md");
    const questions = fs.existsSync(qfile) ? fs.readFileSync(qfile, "utf8").trim() : "";
    if (!questions) fail("判定 needs-info 前必须先写待确认清单：" + path.relative(ROOT, qfile));
    const qpubFile = path.join(dir, "questions-published.json");
    const prevQ = readJson(qpubFile, null);
    if (prevQ && prevQ.fp === snap.fp && prevQ.commentId) {
      ledger.judged[key] = { ...prev, fp: snap.fp, judgedAt: prev.judgedAt ?? now, verdict, category, paused: true, pauseReason: "needs-info", note, questionsCommentId: prevQ.commentId };
      saveLedger(LEDGER_DIR, ledger);
      log("已评判 " + key + "：needs-info（已暂停）。待确认清单此前已回写（评论 " + prevQ.commentId + "），不重复发送。");
      return;
    }
    const tcfg = (cfg.trackers ?? []).find((t) => slugifyName(t.name) === trackerSlug);
    if (!tcfg) fail("配置里找不到 tracker：" + trackerSlug);
    const inst = await createTracker(tcfg, log);
    const caps = capabilitiesOf({ capabilities: (await loadAdapter(tcfg.kind)).capabilities });
    const issue = { id: meta.issue.id, key: meta.issue.key, url: meta.issue.url, title: meta.issue.title };
    const body = "## 需求待确认清单\n\n" + questions + "\n";
    let res;
    try {
      if (caps.postComment) res = await inst.postComment(issue, body);
      else if (caps.appendBlocks) res = await inst.appendReport(issue, body);
      else throw new Error("tracker " + tcfg.name + " 既不支持评论也不支持追加 block，无法回写待确认清单");
    } catch (e) {
      writeJson(path.join(dir, "questions-failed.json"), { at: now, fp: snap.fp, error: e?.message ?? String(e) });
      fail("待确认清单回写失败（任务未被标记为已评判，仍是待评判）：" + (e?.message ?? e));
    }
    const idOk = Boolean(res && String(res.id ?? "").trim().length > 0);
    const blocksOk = Boolean(caps.appendBlocks && res && Number(res.count) > 0);
    if (!(res && res.ok === true && (idOk || blocksOk))) {
      writeJson(path.join(dir, "questions-failed.json"), { at: now, fp: snap.fp, error: "回写未确认：平台未返回可核验的评论 id / 追加块数量", res: res ?? null });
      fail("待确认清单回写未确认（任务未被标记为已评判，仍是待评判）：" + meta.issue.key);
    }
    const commentId = String(res.id ?? "blocks:" + res.count);
    writeJson(qpubFile, { at: now, fp: snap.fp, res, commentId, chars: body.length });
    ledger.judged[key] = { ...prev, fp: snap.fp, judgedAt: now, verdict, category, paused: true, pauseReason: "needs-info", note, questionsCommentId: commentId };
    saveLedger(LEDGER_DIR, ledger);
    log("已评判 " + key + "：needs-info（已暂停）。待确认清单已回写：" + (res.url ?? meta.issue.url) + "（评论 " + commentId + "）");
    return;
  }

  const paused = verdict !== "auto" || Boolean(opt.pause);
  ledger.judged[key] = {
    ...prev,
    fp: snap.fp,
    judgedAt: now,
    verdict,
    category,
    paused,
    pauseReason: paused ? (verdict === "auto" ? "manual" : verdict) : null,
    note,
  };
  saveLedger(LEDGER_DIR, ledger);
  if (verdict === "auto") log("已评判 " + key + "：auto（" + category + "）" + (paused ? "，人工暂停" : "，可继续自动开发"));
  else log("已评判 " + key + "：" + verdict + "（已暂停，不会入队也不会回写）");
}

function cmdPause(cfg, opt) {
  const taskArg = opt.pos?.[0] ?? "";
  if (!taskArg) fail("用法：node bin/watch.mjs pause <tracker>/<slug> [--reason 文本]");
  const ctx = taskContext(taskArg);
  const reason = opt.reason && opt.reason !== true ? String(opt.reason) : "manual";
  const prev = ctx.judged && ctx.judged.fp === ctx.snap.fp ? ctx.judged : { fp: ctx.snap.fp, judgedAt: null, verdict: null, category: null, note: "" };
  ctx.ledger.judged[ctx.key] = { ...prev, paused: true, pauseReason: reason, pausedAt: new Date().toISOString() };
  saveLedger(LEDGER_DIR, ctx.ledger);
  log("已暂停 " + ctx.key + "（" + reason + "）。");
}

function cmdResume(cfg, opt) {
  const taskArg = opt.pos?.[0] ?? "";
  if (!taskArg) fail("用法：node bin/watch.mjs resume <tracker>/<slug>");
  const ctx = taskContext(taskArg);
  const j = ctx.judged;
  if (!j) { log("任务尚未评判，无需恢复：" + ctx.key); return; }
  j.paused = false;
  j.pauseReason = null;
  j.resumedAt = new Date().toISOString();
  let reTriage = false;
  if (j.verdict && j.verdict !== "auto") {
    // needs-info / blocked / not-mine 被人工恢复：清掉旧结论，重新进入待评判，不能当作已放行。
    j.previousVerdict = j.verdict;
    j.verdict = null;
    reTriage = true;
  }
  saveLedger(LEDGER_DIR, ctx.ledger);
  if (reTriage) log("已恢复 " + ctx.key + "：重新进入待评判（需要再次 judge）。");
  else log("已恢复 " + ctx.key + "。");
}

function cmdLedger(cfg, opt) {
  const ledger = loadLedgerNow();
  const rows = Object.entries(ledger.snapshots).map(([key, snap]) => {
    const j = ledger.judged[key] ?? null;
    const st = classify(snap, j);
    return {
      task: snap.tracker + "/" + snap.slug,
      key,
      state: st === "judged" ? "auto" : st,
      verdict: j && j.fp === snap.fp ? j.verdict : null,
      category: j && j.fp === snap.fp ? j.category : null,
      paused: Boolean(j && j.fp === snap.fp && j.paused),
      pauseReason: j && j.fp === snap.fp ? j.pauseReason ?? null : null,
      judgedAt: j ? j.judgedAt ?? null : null,
      fp: snap.fp,
      updatedAt: snap.updatedAt,
      status: snap.status,
      title: snap.title,
    };
  });
  if (opt.json) {
    log(JSON.stringify(rows, null, 2));
    return;
  }
  if (!rows.length) {
    log("评判台账为空。");
    return;
  }
  log("状态".padEnd(10) + "任务".padEnd(40) + "结论".padEnd(12) + "原因".padEnd(16) + "指纹".padEnd(18) + "标题");
  for (const r of rows) {
    log(String(r.state).padEnd(10) + String(r.task).padEnd(40) + String(r.verdict ?? "-").padEnd(12) + String(r.pauseReason ?? "-").padEnd(16) + String(r.fp).padEnd(18) + String(r.title ?? ""));
  }
  const count = (st) => rows.filter((r) => r.state === st).length;
  log("共 " + rows.length + " 条：待评判 " + count("pending") + "，已暂停 " + count("paused") + "，可继续(auto) " + count("auto") + "。");
}

// ---------- 轮询与离开视野复查 ----------

function markLeft(ledger, key, snap, fresh, reason, now) {
  const fp = fingerprint(fresh);
  const prevJudged = ledger.judged[key] ?? {};
  ledger.snapshots[key] = {
    ...snap,
    fp,
    updatedAt: fresh.updatedAt ?? snap.updatedAt,
    status: fresh.status ?? snap.status,
    statusCategory: fresh.statusCategory ?? snap.statusCategory,
    vStatus: fresh.vStatus ?? snap.vStatus ?? null,
    commentCount: fresh.commentCount ?? snap.commentCount ?? null,
    dueDate: fresh.dueDate ?? snap.dueDate ?? null,
    priority: fresh.priority ?? snap.priority ?? null,
    assignee: fresh.assignee ?? snap.assignee ?? null,
    title: fresh.title ?? snap.title,
    lastSeenAt: now,
  };
  ledger.judged[key] = {
    ...prevJudged,
    fp,
    paused: true,
    pauseReason: reason,
    closedUpstream: reason === "closed_upstream",
    ownerDropped: reason === "owner_dropped",
    leftAt: now,
    leftFromFp: snap.fp,
    verdict: prevJudged.verdict ?? null,
    judgedAt: prevJudged.judgedAt ?? null,
    category: prevJudged.category ?? null,
    note: prevJudged.note ?? "",
  };
}

async function pollOnce(cfg, opt) {
  const list = pickConfigs(cfg, trackerNamesOpt(opt));
  const ledger = loadLedgerNow();
  const created = [];
  const updated = [];
  const pending = [];
  const paused = [];
  const left = [];
  const failed = [];
  const now = new Date().toISOString();

  for (const t of list) {
    let inst;
    let items;
    try {
      inst = await createTracker(t, log);
      items = await inst.listAssigned({ limit: Number(cfg.poll?.limit ?? 50) });
    } catch (e) {
      log("FAIL " + t.name + " — " + redact(e?.message ?? String(e), cfg));
      failed.push(t.name);
      continue;
    }
    const trackerSlug = slugifyName(t.name);
    const allowed = cfg.poll?.onlyStatus ?? ["todo", "in_progress"];
    const byId = new Map();
    for (const it of items) byId.set(String(it.id), it);

    for (const it of items) {
      if (allowed?.length && !allowed.includes(it.statusCategory)) continue;
      const key = trackerSlug + ":" + it.id;
      let r;
      try {
        r = await enqueue(t, it, ledger, { force: Boolean(opt.force), dryRun: Boolean(opt.dryRun) }, cfg);
      } catch (e) {
        log("入队失败 " + key + "：" + redact(e?.message ?? String(e), cfg));
        failed.push(key);
        continue;
      }
      if (r.changed) {
        (r.isNew ? created : updated).push(r.key);
        if (!opt.dryRun) log((r.isNew ? "新增 " : "更新 ") + r.key + " -> " + path.relative(ROOT, r.dir));
      }
      if (opt.dryRun) continue;
      const j = ledger.judged[key];
      const st = classify(ledger.snapshots[key], j);
      if (st === "pending") pending.push(key);
      else if (st === "paused") paused.push(key);
    }

    if (opt.dryRun) continue;

    // 离开视野复查：先取旧快照再更新，绝不用「本轮列表里没有」直接判定关闭。
    for (const [key, snap] of Object.entries(ledger.snapshots)) {
      if (snap.tracker !== trackerSlug) continue;
      const j = ledger.judged[key];
      if (j && j.fp === snap.fp && j.paused && (j.pauseReason === "closed_upstream" || j.pauseReason === "owner_dropped")) {
        // 已暂停的离开视野任务不再复查，但每轮摘要仍要列出，避免「已暂停 0 个」的误导。
        if (!paused.includes(key)) paused.push(key);
        continue;
      }
      const remoteId = key.slice(trackerSlug.length + 1);
      const cur = byId.get(remoteId);
      if (cur) {
        if (cur.statusCategory === "done") {
          markLeft(ledger, key, snap, cur, "closed_upstream", now);
          left.push({ key, reason: "closed_upstream" });
          paused.push(key);
        }
        continue;
      }
      if (typeof inst.fetchIssue !== "function") continue;
      let fresh = null;
      try {
        fresh = await inst.fetchIssue(remoteId);
      } catch (e) {
        log("复查失败 " + key + "：" + redact(e?.message ?? String(e), cfg));
        continue;
      }
      if (!fresh) continue;
      if (fresh.statusCategory === "done") {
        markLeft(ledger, key, snap, fresh, "closed_upstream", now);
        left.push({ key, reason: "closed_upstream" });
        paused.push(key);
        continue;
      }
      const owner = ownerOf(cfg, t);
      if (owner && fresh.assignee && !ownerMatches(fresh.assignee, owner)) {
        markLeft(ledger, key, snap, fresh, "owner_dropped", now);
        left.push({ key, reason: "owner_dropped" });
        paused.push(key);
      }
    }
  }

  if (!opt.dryRun) saveLedger(LEDGER_DIR, ledger);
  log("新增 " + created.length + " 个，更新 " + updated.length + " 个" + (opt.dryRun ? "（dry-run，未落盘）" : "") + "。");
  if (!opt.dryRun) {
    log("待评判 " + pending.length + " 个，已暂停 " + paused.length + " 个。");
    for (const k of pending) log("  待评判 " + k);
    for (const k of paused) {
      const j = ledger.judged[k];
      log("  已暂停 " + k + "（" + (j?.pauseReason ?? "paused") + "）");
    }
    for (const x of left) log("本轮离开视野：" + x.reason + " " + x.key);
  }
  return { created, updated, pending, paused, left, failed };
}

// ---------- 心跳与通知 ----------

function webhooksOf(cfg, opt = {}) {
  const out = [];
  const push = (v) => {
    if (!v) return;
    const raw = Array.isArray(v) ? v : String(v).split(",").map((s) => s.trim()).filter(Boolean);
    for (const x of raw) {
      const u = typeof x === "string" ? x : x?.url;
      if (!u) continue;
      try {
        const resolved = resolveValue(String(u).trim());
        if (/^https?:\/\//i.test(resolved)) out.push(resolved);
        else log("通知地址无效（已跳过）：" + String(u));
      } catch (e) {
        log("通知配置错误：" + (e?.message ?? e));
      }
    }
  };
  push(cfg.automation?.notify?.webhooks);
  if (process.env.BP_NOTIFY_WEBHOOKS) push(process.env.BP_NOTIFY_WEBHOOKS);
  if (opt.webhook && opt.webhook !== true) push(opt.webhook);
  return [...new Set(out)];
}

function buildNotice(r, extra = {}) {
  const at = new Date().toISOString();
  const lines = [
    "[backend-pipeline] " + (extra.event ?? "心跳") + " " + at,
    "新增 " + r.created.length + "，更新 " + r.updated.length + "，待评判 " + r.pending.length + "，已暂停 " + r.paused.length + "，回写 " + (extra.published ?? 0) + "，失败 " + r.failed.length,
  ];
  if (r.created.length) lines.push("新增：" + r.created.join(", "));
  if (r.updated.length) lines.push("更新：" + r.updated.join(", "));
  if (r.pending.length) lines.push("待评判：" + r.pending.join(", "));
  if (r.paused.length) lines.push("已暂停：" + r.paused.join(", "));
  if (r.left?.length) lines.push("离开视野：" + r.left.map((x) => x.reason + " " + x.key).join(", "));
  if (extra.error) lines.push("错误：" + extra.error);
  return {
    event: extra.event ?? "heartbeat",
    at,
    ok: extra.ok !== false,
    summary: {
      created: r.created.length, updated: r.updated.length, pending: r.pending.length,
      paused: r.paused.length, published: extra.published ?? 0, failed: r.failed.length,
    },
    created: r.created, updated: r.updated, pending: r.pending, paused: r.paused, left: r.left ?? [], failed: r.failed,
    text: lines.join("\n"),
  };
}

async function notifyAll(cfg, opt, payload) {
  const urls = webhooksOf(cfg, opt);
  if (!urls.length) return { sent: 0, failed: 0 };
  let sent = 0;
  let failed = 0;
  for (const url of urls) {
    try {
      await httpJson(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: payload,
        timeoutMs: Number(cfg.automation?.notify?.timeoutMs ?? 10000),
      });
      sent++;
    } catch (e) {
      failed++;
      log("通知失败（已忽略，不影响主循环）：" + redact(e?.message ?? String(e), cfg));
    }
  }
  log("通知已发送：成功 " + sent + "，失败 " + failed + "。");
  return { sent, failed };
}

/** 每轮（包括零变化）都写心跳文件；配置了 webhook 时同时推送心跳。 */
async function finishCycle(cfg, opt, r, extra = {}) {
  if (opt.dryRun) return;
  const hb = {
    at: new Date().toISOString(),
    ok: extra.ok !== false,
    mode: extra.mode ?? "poll",
    pid: process.pid,
    durationMs: extra.durationMs ?? null,
    summary: {
      created: r.created.length, updated: r.updated.length, pending: r.pending.length,
      paused: r.paused.length, published: extra.published ?? 0, failed: r.failed.length,
    },
    created: r.created, updated: r.updated, pending: r.pending, paused: r.paused, left: r.left ?? [], failed: r.failed,
    published: extra.published ?? 0,
    error: extra.error ?? null,
  };
  writeJson(HEARTBEAT_FILE, hb);
  if (webhooksOf(cfg, opt).length) await notifyAll(cfg, opt, buildNotice(r, { event: "heartbeat", published: extra.published ?? 0, ok: extra.ok !== false, error: extra.error }));
}

async function cmdPoll(cfg, opt) {
  const started = Date.now();
  const r = await pollOnce(cfg, opt);
  await finishCycle(cfg, opt, r, { mode: "poll", durationMs: Date.now() - started });
}

async function cmdServe(cfg, opt) {
  const interval = Number(opt.interval ?? cfg.poll?.intervalMs ?? 300000);
  log("常驻轮询，间隔 " + interval + "ms，Ctrl+C 退出。");
  for (;;) {
    const started = Date.now();
    let r = null;
    let published = 0;
    let error = null;
    try {
      r = await pollOnce(cfg, { ...opt, force: false });
      if (cfg.automation?.publishComment !== false) published = await publishReady(cfg, opt);
    } catch (e) {
      error = redact(e?.message ?? String(e), cfg);
      log("轮询出错：" + error);
    }
    try {
      await finishCycle(cfg, opt, r ?? { created: [], updated: [], pending: [], paused: [], left: [], failed: [] }, {
        mode: "serve", durationMs: Date.now() - started, published, ok: !error, error,
      });
    } catch (e) {
      log("心跳/通知失败：" + (e?.message ?? e));
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

async function cmdNotify(cfg, opt) {
  const ledger = loadLedgerNow();
  const pending = [];
  const paused = [];
  for (const [key, snap] of Object.entries(ledger.snapshots)) {
    const st = classify(snap, ledger.judged[key]);
    if (st === "pending") pending.push(key);
    else if (st === "paused") paused.push(key);
  }
  const r = { created: [], updated: [], pending, paused, left: [], failed: [] };
  const payload = buildNotice(r, { event: "heartbeat", published: 0 });
  const urls = webhooksOf(cfg, opt);
  if (!urls.length) fail("没有配置通知通道：在 automation.notify.webhooks 写 webhook 地址（建议 env:NAME），或设置环境变量 BP_NOTIFY_WEBHOOKS / 传 --webhook");
  if (opt.dryRun) {
    log("dry-run：将通知 " + urls.length + " 个通道：");
    log(payload.text);
    return;
  }
  const res = await notifyAll(cfg, opt, payload);
  if (res.sent === 0) fail("全部通知通道发送失败", 3);
}

// ---------- 到期视图 ----------

function parseDuration(s) {
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w|天|小时|分钟)?$/i.exec(String(s ?? "").trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = (m[2] ?? "d").toLowerCase();
  const table = { ms: 1, s: 1000, m: 60000, 分钟: 60000, h: 3600000, 小时: 3600000, d: 86400000, 天: 86400000, w: 604800000 };
  return n * (table[unit] ?? 86400000);
}

function parseDue(s) {
  if (s == null) return null;
  const str = String(s).trim();
  if (!str) return null;
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
  if (d) {
    // 只有日期：按当地当天 23:59:59 计，避免「今天到期」一早就被算成逾期
    const dt = new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3]), 23, 59, 59, 999);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  const t = Date.parse(str.replace(" ", "T"));
  return Number.isNaN(t) ? null : new Date(t);
}

function isAcceptanceStatus(status) {
  return /(待验收|验收中|测试中|测试完成|待测试|提测|研发完成|开发完成|待发布|待上线|acceptance|testing|ready.for.review)/i.test(String(status ?? ""));
}

async function cmdDue(cfg, opt) {
  const list = pickConfigs(cfg, trackerNamesOpt(opt));
  const withinRaw = opt.within && opt.within !== true ? String(opt.within) : String(cfg.automation?.dueWithin ?? "3d");
  const withinMs = parseDuration(withinRaw);
  if (withinMs == null) fail("--within 不合法：" + withinRaw + "（示例：3d、24h、7天）");
  const now = new Date();
  const buckets = { overdueOpen: [], overdueAcceptance: [], upcoming: [], noDue: [] };
  const failed = [];
  for (const t of list) {
    let items;
    try {
      const inst = await createTracker(t, () => {});
      items = await inst.listAssigned({ limit: Number(opt.limit ?? cfg.poll?.limit ?? 50), state: "all" });
    } catch (e) {
      log("FAIL " + t.name + " — " + redact(e?.message ?? String(e), cfg));
      failed.push(t.name);
      continue;
    }
    for (const it of items) {
      if (it.statusCategory === "done") continue;
      const row = {
        tracker: t.name, key: it.key, title: it.title, status: it.status, statusCategory: it.statusCategory,
        dueDate: it.dueDate ?? null, assignee: it.assignee ?? null, url: it.url, updatedAt: it.updatedAt,
      };
      const due = parseDue(it.dueDate);
      if (!due) { buckets.noDue.push(row); continue; }
      if (due.getTime() < now.getTime()) {
        if (isAcceptanceStatus(it.status)) buckets.overdueAcceptance.push(row);
        else buckets.overdueOpen.push(row);
      } else if (due.getTime() <= now.getTime() + withinMs) {
        buckets.upcoming.push(row);
      }
    }
  }
  const labels = {
    overdueOpen: "已逾期未完成", overdueAcceptance: "已逾期待验收", upcoming: "临期（" + withinRaw + " 内）", noDue: "无截止（未完成）",
  };
  if (opt.json) {
    log(JSON.stringify({ now: now.toISOString(), within: withinRaw, withinMs, buckets, failed }, null, 2));
    return;
  }
  for (const k of Object.keys(buckets)) {
    const rows = buckets[k].slice().sort((a, b) => String(a.dueDate ?? "9999").localeCompare(String(b.dueDate ?? "9999")));
    log("## " + labels[k] + "（" + rows.length + "）");
    for (const r of rows) {
      log("  - " + r.key + " · " + r.title + " · 截止 " + (r.dueDate ?? "-") + " · 状态 " + r.status + (r.url ? " · " + r.url : ""));
    }
  }
  log("合计 " + Object.values(buckets).reduce((n, arr) => n + arr.length, 0) + " 条未完成需求（已逾期待验收不计入已逾期未完成）。");
  if (failed.length) fail("部分 tracker 拉取失败：" + failed.join(", "), 2);
}

// ---------- 人工审批 ----------

function cmdApprove(cfg, opt) {
  const taskArg = opt.pos?.[0] ?? "";
  if (!taskArg) fail("用法：node bin/watch.mjs approve <tracker>/<slug> --by <审批人> [--note 说明]");
  const by = opt.by && opt.by !== true ? String(opt.by).trim() : "";
  if (!by) fail("approve 必须写 --by <审批人>，记录是谁批准的");
  const { trackerSlug, issueSlug, dir } = findTask(taskArg);
  const meta = readJson(path.join(dir, "meta.json"), null);
  if (!meta) fail("任务缺少 meta.json：" + path.relative(ROOT, dir));
  const approval = { by, at: new Date().toISOString(), note: opt.note && opt.note !== true ? String(opt.note) : "", mode: meta.mode ?? "greenfield", fp: meta.fp ?? null };
  writeJson(path.join(dir, "approval.json"), approval);
  log("已记录人工审批：" + meta.issue.key + " by " + by + (approval.note ? "（" + approval.note + "）" : ""));
}

// ---------- 配置向导 ----------

function cmdInitConfig(opt) {
  const exampleFile = path.join(ROOT, "trackers.config.example.json");
  const example = JSON.parse(fs.readFileSync(exampleFile, "utf8"));
  const out = path.resolve(opt.out && opt.out !== true ? String(opt.out) : path.join(ROOT, "trackers.config.json"));
  if (fs.existsSync(out) && !opt.force) fail("配置文件已存在：" + out + "（加 --force 覆盖）");
  let picks = example.trackers ?? [];
  if (opt.kind && opt.kind !== true) picks = picks.filter((t) => t.kind === opt.kind || t.name === opt.kind);
  if (opt.name && opt.name !== true) picks = picks.filter((t) => t.name === opt.name);
  if (!picks.length) fail("示例配置里没有匹配的 tracker：" + (opt.kind ?? opt.name) + "。可用：" + (example.trackers ?? []).map((t) => t.kind + "/" + t.name).join(", "));
  const outDir = path.dirname(out);
  picks = picks.map((t) => {
    const c = { ...t };
    if (c.kind === "fake") {
      for (const k of ["file", "commentsFile"]) {
        if (c[k] && !path.isAbsolute(c[k])) c[k] = path.relative(outDir, path.resolve(ROOT, c[k])).split(path.sep).join("/");
      }
    }
    return c;
  });
  const doc = {
    _comment: "由 watch init-config 从 trackers.config.example.json 生成。所有密钥写 env:NAME，不要写明文；填好后先跑 node bin/watch.mjs doctor。",
    trackers: picks,
    poll: example.poll,
    automation: {
      stack: example.automation?.stack ?? "spring-boot",
      publishComment: true,
      transitionAfterDone: false,
      doneStatus: "",
      requireApproval: true,
      mode: "auto",
      repos: [],
      notify: { webhooks: [] },
    },
  };
  writeJson(out, doc);
  log("已写入配置：" + out);
  log("包含 tracker：" + picks.map((t) => t.name + " (" + t.kind + ")").join(", "));
  log("下一步：按平台设置所需环境变量 → node bin/watch.mjs doctor → node bin/watch.mjs poll --once");
}

// ---------- 其他子命令 ----------

async function cmdDoctor(cfg, opt) {
  const list = pickConfigs(cfg, trackerNamesOpt(opt));
  let bad = 0;
  for (const t of list) {
    const label = t.name + " (" + t.kind + ")";
    try {
      await loadAdapter(t.kind);
      const inst = await createTracker(t, () => {});
      const items = await inst.listAssigned({ limit: 1 });
      const caps = capabilitiesOf({ capabilities: (await loadAdapter(t.kind)).capabilities });
      log("OK   " + label + " 拉到 " + items.length + " 条；评论=" + (caps.postComment ? "支持" : caps.appendBlocks ? "追加块" : "不支持"));
    } catch (err) {
      bad++;
      log("FAIL " + label + " — " + redact(err?.message ?? err, cfg));
    }
  }
  if (bad) fail(bad + "/" + list.length + " 个 tracker 不可用", 2);
  log("全部 " + list.length + " 个 tracker 可用。");
}

async function cmdList(cfg, opt) {
  const list = pickConfigs(cfg, trackerNamesOpt(opt));
  const rows = [];
  for (const t of list) {
    try {
      const inst = await createTracker(t, () => {});
      const items = await inst.listAssigned({ limit: Number(cfg.poll?.limit ?? 50) });
      for (const it of items) rows.push({ tracker: t.name, kind: t.kind, ...it });
    } catch (err) {
      if (opt.json) rows.push({ tracker: t.name, error: redact(err?.message ?? String(err), cfg) });
      else log("FAIL " + t.name + " — " + redact(err?.message ?? err, cfg));
    }
  }
  if (opt.json) {
    log(JSON.stringify(rows, null, 2));
    return;
  }
  if (!rows.length) {
    log("没有待办需求。");
    return;
  }
  log("tracker".padEnd(18) + "key".padEnd(16) + "status".padEnd(14) + "title");
  for (const r of rows) {
    log(String(r.tracker).padEnd(18) + String(r.key).padEnd(16) + String(r.status).padEnd(14) + r.title);
  }
  log("共 " + rows.length + " 条。");
}

// ---------- 入口 ----------

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0] ?? "doctor";
  const { pos, opt } = parseArgs(argv.slice(1));
  opt.pos = pos;

  if (cmd === "help" || cmd === "-h" || cmd === "--help") {
    log(fs.readFileSync(path.join(ROOT, "bin", "watch.mjs"), "utf8").split("\n").slice(1, 34).join("\n"));
    return;
  }
  if (cmd === "init-config") return cmdInitConfig(opt);

  const cfg = loadConfig(opt.config);
  LOADED_CFG = cfg;
  if (cmd === "doctor") return cmdDoctor(cfg, opt);
  if (cmd === "list") return cmdList(cfg, opt);
  if (cmd === "poll") return cmdPoll(cfg, opt);
  if (cmd === "serve") return cmdServe(cfg, opt);
  if (cmd === "judge") return cmdJudge(cfg, opt);
  if (cmd === "pause") return cmdPause(cfg, opt);
  if (cmd === "resume") return cmdResume(cfg, opt);
  if (cmd === "ledger") return cmdLedger(cfg, opt);
  if (cmd === "approve") return cmdApprove(cfg, opt);
  if (cmd === "report") return cmdReport(cfg, opt);
  if (cmd === "publish") return cmdPublish(cfg, opt);
  if (cmd === "due") return cmdDue(cfg, opt);
  if (cmd === "notify") return cmdNotify(cfg, opt);
  fail("未知子命令：" + cmd + "（可用：doctor/list/poll/serve/judge/pause/resume/ledger/approve/report/publish/due/notify/init-config）", 2);
}

main().catch((err) => {
  process.stderr.write("错误：" + redact(err?.stack ?? err, LOADED_CFG) + "\n");
  process.exit(1);
});
