#!/usr/bin/env node
//
// watch.mjs —— 需求平台监测 + 自动入队 + 报告回写。
//
// 它本身不写代码：它只负责把「平台上指派给我的需求」变成
// 一份结构化任务（需求原文 + 提示词），交给 agent 按 pipeline 的 8 个阶段执行；
// 执行完再把 08-自检报告.md 作为评论贴回平台，让其他开发者能看到改动说明。
//
// 子命令：
//   doctor                     逐平台探活：加载配置、实例化适配器、拉一条需求
//   list        [--json]       列出所有指派给我的需求
//   poll        [--once]       拉取变化，为每个新需求/变更需求建任务队列
//   serve       [--interval N] 常驻轮询（默认用配置里的 poll.intervalMs）
//   report <task> [--json]     读取某个任务的报告（优先 queue 里的 report.md）
//   publish <task> [--dry-run] 把报告贴回平台评论区
//
// task 参数写作 <tracker>/<slug>，如 github-order/fake-1001。
//
// 所有状态都在本地：runs/.tracker-state.json 是水位线，queue/ 是任务队列。

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { ROOT, loadConfig, pickTrackers } from "../trackers/config.mjs";
import { createTracker, loadAdapter } from "../trackers/registry.mjs";
import { slugOf, capabilitiesOf, validateIssue } from "../trackers/lib/contract.mjs";

// 队列与水位线默认落在项目里；测试用环境变量指到临时目录，避免污染工作区。
const QUEUE = path.resolve(process.env.BP_QUEUE_DIR ?? path.join(ROOT, "queue"));
const STATE_FILE = process.env.BP_TRACKER_STATE
  ? path.resolve(process.env.BP_TRACKER_STATE)
  : path.join(ROOT, "runs", ".tracker-state.json");
const PIPELINE_FILE = path.join(ROOT, "pipeline.json");

// ---------- 小工具 ----------

function log(msg) {
  process.stdout.write(msg + "\n");
}

function fail(msg, code) {
  process.stderr.write("错误：" + msg + "\n");
  process.exit(code ?? 1);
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

function readState() {
  const s = readJson(STATE_FILE, {});
  return s && typeof s === "object" ? s : {};
}

function saveState(state) {
  writeJson(STATE_FILE, state);
}

function taskDir(trackerSlug, issueSlug) {
  return path.join(QUEUE, trackerSlug, issueSlug);
}

function runSlugOf(trackerSlug, issueSlug) {
  return trackerSlug + "-" + issueSlug;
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
  const stack = cfg.automation?.stack ?? "spring-boot";
  const lines = [
    "# 自动开发任务： " + item.key + " · " + item.title,
    "",
    "- 平台：" + item.trackerName + "（" + item.kind + "）",
    "- 平台链接：" + item.url,
    "- 需求原文：requirement.md（同目录，必须逐字照录，禁止润色）",
    "- 目标栈：" + stack + "，规范见 stacks/" + stack + ".md",
    "",
    "你在 backend-pipeline 目录下工作。请严格按 pipeline.json 的阶段顺序执行，",
    "每完成一个阶段就调用 bin/pipeline.mjs check 过闸门，闸门不过不许进下一阶段。",
    "",
    "## 阶段清单",
    "",
    ...stageLines(),
    "",
    "## 硬约束",
    "",
    "- 00-需求原文.md 必须与 requirement.md 逐字一致，不得改写、不得补写。",
    "- 任何「已完成」的声明都要带证据：文件路径:行号、测试名、或命令 + 退出码。",
    "- 交付代码里禁止残留 TODO / FIXME / XXX / 待实现。",
    "- 07 阶段必须真实执行构建与测试，退出码如实记录，禁止伪造。",
    "- 全部产物写在 runs/" + item.runSlug + "/ 下。",
    "",
    "## 完成后",
    "",
    "把 runs/" + item.runSlug + "/08-自检报告.md 复制为 queue/" + item.trackerSlug + "/" + item.issueSlug + "/report.md，",
    "再执行 node bin/watch.mjs publish " + item.trackerSlug + "/" + item.issueSlug + " 把报告贴回平台。",
    "",
  ];
  return lines.join("\n");
}

// ---------- 任务落盘 ----------

async function enqueue(trackerCfg, issue, state, opts, cfg) {
  const trackerSlug = slugifyName(trackerCfg.name);
  const issueSlug = slugOf(issue);
  const runSlug = runSlugOf(trackerSlug, issueSlug);
  const dir = taskDir(trackerSlug, issueSlug);
  const key = trackerSlug + ":" + issue.id;
  const prev = state[key];

  if (prev && prev.updatedAt === issue.updatedAt && !opts.force) {
    return { changed: false, key, dir };
  }

  // dry-run 只报告「会有什么变化」，不能碰磁盘，否则等于半次入队。
  if (opts.dryRun) return { changed: true, key, dir, isNew: !prev, dryRun: true };

  const inst = await createTracker(trackerCfg, log);
  const req = await inst.fetchRequirement(issue);
  const errs = validateIssue({ ...issue, ...(req.meta ?? {}) });
  if (errs.length) fail("tracker " + trackerCfg.name + " 返回的需求不合法：" + errs.join("；"));

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "requirement.md"), req.text);
  writeJson(path.join(dir, "meta.json"), {
    tracker: trackerCfg.name,
    kind: trackerCfg.kind,
    issue: { id: issue.id, key: issue.key, title: issue.title, url: issue.url, status: issue.status, updatedAt: issue.updatedAt },
    runSlug,
    trackerSlug,
    issueSlug,
    enqueuedAt: new Date().toISOString(),
    previousUpdatedAt: prev?.updatedAt ?? null,
    source: req.meta ?? {},
  });
  fs.writeFileSync(path.join(dir, "prompt.md"), buildPrompt(
    { ...issue, trackerName: trackerCfg.name, kind: trackerCfg.kind, runSlug, trackerSlug, issueSlug },
    cfg,
  ));

  state[key] = { updatedAt: issue.updatedAt, slug: issueSlug, tracker: trackerSlug, title: issue.title, enqueuedAt: new Date().toISOString() };
  return { changed: true, key, dir, isNew: !prev };
}

// ---------- 子命令 ----------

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
      log("OK   " + label + " 拉到 " + items.length + " 条；评论=" + (caps.postComment ? "支持" : "不支持"));
    } catch (err) {
      bad++;
      log("FAIL " + label + " — " + (err?.message ?? err));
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
      if (opt.json) rows.push({ tracker: t.name, error: err?.message ?? String(err) });
      else log("FAIL " + t.name + " — " + (err?.message ?? err));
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

async function pollOnce(cfg, opt) {
  const names = trackerNamesOpt(opt);
  const list = pickConfigs(cfg, names);
  const state = readState();
  const created = [];
  const updated = [];
  for (const t of list) {
    let items;
    try {
      const inst = await createTracker(t, log);
      items = await inst.listAssigned({ limit: Number(cfg.poll?.limit ?? 50) });
    } catch (err) {
      log("FAIL " + t.name + " — " + (err?.message ?? err));
      continue;
    }
    const allowed = cfg.poll?.onlyStatus ?? ["todo", "in_progress"];
    for (const it of items) {
      if (allowed?.length && !allowed.includes(it.statusCategory)) continue;
      const r = await enqueue(t, it, state, { force: Boolean(opt.force), dryRun: Boolean(opt.dryRun) }, cfg);
      if (!r.changed) continue;
      (r.isNew ? created : updated).push(r.key);
      if (!opt.dryRun) log((r.isNew ? "新增 " : "更新 ") + r.key + " -> " + path.relative(ROOT, r.dir));
    }
  }
  if (!opt.dryRun) saveState(state);
  log("新增 " + created.length + " 个，更新 " + updated.length + " 个" + (opt.dryRun ? "（dry-run，未落盘）" : "") + "。");
  return { created, updated };
}

async function cmdPoll(cfg, opt) {
  await pollOnce(cfg, opt);
}

async function cmdServe(cfg, opt) {
  const interval = Number(opt.interval ?? cfg.poll?.intervalMs ?? 300000);
  log("常驻轮询，间隔 " + interval + "ms，Ctrl+C 退出。");
  for (;;) {
    try {
      await pollOnce(cfg, { ...opt, force: false });
      if (cfg.automation?.publishComment !== false) await publishReady(cfg, opt);
    } catch (err) {
      log("轮询出错：" + (err?.message ?? err));
    }
    await new Promise((r) => setTimeout(r, interval));
  }
}

function findTask(taskArg) {
  const parts = String(taskArg).split("/");
  const trackerSlug = slugifyName(parts[0]);
  const issueSlug = slugOf({ key: parts[1] ?? "" });
  const dir = taskDir(trackerSlug, issueSlug);
  if (!fs.existsSync(dir)) fail("找不到任务目录：" + path.relative(ROOT, dir) + "（先跑 poll）");
  return { trackerSlug, issueSlug, dir };
}

function reportFile(dir) {
  const candidates = [
    path.join(dir, "report.md"),
    path.join(dir, "result.json"),
  ];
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

async function publishTask(cfg, taskArg, opt) {
  const { trackerSlug, issueSlug, dir } = findTask(taskArg);
  const meta = readJson(path.join(dir, "meta.json"), null);
  if (!meta) fail("任务缺少 meta.json：" + path.relative(ROOT, dir));
  const tcfg = (cfg.trackers ?? []).find((t) => slugifyName(t.name) === trackerSlug);
  if (!tcfg) fail("配置里找不到 tracker：" + trackerSlug);

  let text = "";
  const rf = path.join(dir, "report.md");
  if (fs.existsSync(rf)) text = fs.readFileSync(rf, "utf8");
  else {
    const runFile = runReportPath(meta);
    if (fs.existsSync(runFile)) text = fs.readFileSync(runFile, "utf8");
  }
  if (!text) fail("没有可发布的报告，先跑完 08 阶段");

  const issue = { id: meta.issue.id, key: meta.issue.key, url: meta.issue.url, title: meta.issue.title };
  const inst = await createTracker(tcfg, log);
  const caps = capabilitiesOf({ capabilities: (await loadAdapter(tcfg.kind)).capabilities });
  if (opt.dryRun) {
    log("dry-run：将发布 " + text.length + " 字符到 " + meta.issue.url);
    return { ok: true, dryRun: true };
  }
  let res;
  if (caps.postComment) res = await inst.postComment(issue, text);
  else if (caps.appendBlocks) res = await inst.appendReport(issue, text);
  else fail("tracker " + tcfg.name + " 既不支持评论也不支持追加 block，无法回写");
  writeJson(path.join(dir, "published.json"), { at: new Date().toISOString(), res, chars: text.length });
  log("已回写 " + meta.issue.key + "：" + (res?.url ?? meta.issue.url));
  return res;
}

async function cmdPublish(cfg, opt) {
  const taskArg = opt.pos?.[0] ?? "";
  // 不带参数 = 把所有「有报告且未回写」的任务一次性发出去，给自动化用。
  if (!taskArg) {
    const n = await publishReady(cfg, opt);
    log("已回写 " + n + " 个任务。");
    return;
  }
  await publishTask(cfg, taskArg, opt);
}

async function publishReady(cfg, opt) {
  if (!fs.existsSync(QUEUE)) return 0;
  let n = 0;
  for (const trackerSlug of fs.readdirSync(QUEUE)) {
    const tdir = path.join(QUEUE, trackerSlug);
    if (!fs.statSync(tdir).isDirectory()) continue;
    for (const issueSlug of fs.readdirSync(tdir)) {
      const dir = path.join(tdir, issueSlug);
      if (!fs.existsSync(path.join(dir, "report.md"))) continue;
      if (fs.existsSync(path.join(dir, "published.json"))) continue;
      try {
        await publishTask(cfg, trackerSlug + "/" + issueSlug, opt);
        n++;
      } catch (err) {
        log("回写失败 " + trackerSlug + "/" + issueSlug + "：" + (err?.message ?? err));
      }
    }
  }
  return n;
}

// ---------- 入口 ----------

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0] ?? "doctor";
  const { pos, opt } = parseArgs(argv.slice(1));
  opt.pos = pos;

  if (cmd === "help" || cmd === "-h" || cmd === "--help") {
    log(fs.readFileSync(path.join(ROOT, "bin", "watch.mjs"), "utf8").split("\n").slice(1, 20).join("\n"));
    return;
  }

  const cfg = loadConfig(opt.config);
  if (cmd === "doctor") return cmdDoctor(cfg, opt);
  if (cmd === "list") return cmdList(cfg, opt);
  if (cmd === "poll") return cmdPoll(cfg, opt);
  if (cmd === "serve") return cmdServe(cfg, opt);
  if (cmd === "report") return cmdReport(cfg, opt);
  if (cmd === "publish") return cmdPublish(cfg, opt);
  fail("未知子命令：" + cmd + "（可用：doctor/list/poll/serve/report/publish）", 2);
}

main().catch((err) => {
  process.stderr.write("错误：" + (err?.stack ?? err) + "\n");
  process.exit(1);
});