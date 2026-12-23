#!/usr/bin/env node
//
// backend-pipeline 命令行。
//
//   node bin/pipeline.mjs init <slug> --req <file|-> [--stack <profile>] [--title <t>]
//   node bin/pipeline.mjs run  <slug> <stageId>        # 渲染该阶段的 Agent 提示词
//   node bin/pipeline.mjs check <slug> [stageId]       # 执行闸门校验
//   node bin/pipeline.mjs status <slug>                # 阶段进度
//   node bin/pipeline.mjs list                         # 列出所有 run
//   node bin/pipeline.mjs stacks                       # 列出栈 profile
//   node bin/pipeline.mjs verify <slug> [--cwd <dir>]  # 真实执行构建/测试并写 07-验证记录.exec.json
//
// 设计要点：流水线本身完全确定性、零依赖；智能全部放在 prompts/ 里。
// 这样它可以被任意 Agent 运行时驱动（Claude Code / Codex / DSH subagent / 手写脚本）。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runGate, extractEndpoints } from "./lib/validate.mjs";
import { verifyRun } from "./lib/verify.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const RUNS = path.join(ROOT, "runs");

const c = (s) => "\u001b[36m" + s + "\u001b[0m";
const g = (s) => "\u001b[32m" + s + "\u001b[0m";
const r = (s) => "\u001b[31m" + s + "\u001b[0m";
const y = (s) => "\u001b[33m" + s + "\u001b[0m";
const dim = (s) => "\u001b[2m" + s + "\u001b[0m";
const bold = (s) => "\u001b[1m" + s + "\u001b[0m";

function die(msg, code = 1) {
  process.stderr.write(r("x ") + msg + "\n");
  process.exit(code);
}

function loadConfig() {
  const file = path.join(ROOT, "pipeline.json");
  if (!fs.existsSync(file)) die("找不到 " + file);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function stageOf(config, id) {
  const s = config.stages.find((x) => x.id === id || x.id === String(id).padStart(2, "0"));
  if (!s) die("未知阶段 " + id + "。可用阶段：" + config.stages.map((x) => x.id + "=" + x.name).join(", "));
  return s;
}

function runDirOf(slug) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    die("run 名不合法：" + slug + "（只允许小写字母、数字、连字符）");
  }
  return path.join(RUNS, slug);
}

function read(p) {
  try { return fs.readFileSync(p, "utf8"); } catch { return ""; }
}

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  const walk = (d, prefix) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name === ".git" || e.name === "target") continue;
      const rel = prefix ? prefix + "/" + e.name : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), rel);
      else out.push(rel);
    }
  };
  walk(dir, "");
  return out.sort();
}

/** 读取某阶段的所有产物，拼成一段文本。 */
function stageText(dir, stage) {
  return (stage.outputs ?? [])
    .map((rel) => {
      const abs = path.join(dir, rel);
      if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
        return listFiles(abs)
          .map((f) => "// ---- " + rel + "/" + f + " ----\n" + read(path.join(abs, f)))
          .join("\n");
      }
      return read(abs);
    })
    .join("\n");
}

function stackProfile(name) {
  if (!name || name === "generic") return { name: "generic", text: "未指定栈 profile，按通用分层架构实现。" };
  const file = path.join(ROOT, "stacks", name + ".md");
  if (!fs.existsSync(file)) {
    const dir = path.join(ROOT, "stacks");
    const avail = fs.existsSync(dir)
      ? fs.readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => f.replace(/\.md$/, "")).join(", ")
      : "（无）";
    die("未知栈 profile：" + name + "。可用：" + avail);
  }
  return { name, text: read(file) };
}

/** 构造闸门校验上下文。 */
function makeCtx(dir, config, stage) {
  const byId = Object.fromEntries(config.stages.map((s) => [s.id, s]));
  return {
    runDir: dir,
    config,
    stage,
    gate: config.gates[stage.gate] ?? {},
    // 先按阶段 id 查产物；查不到时按「相对路径」或「去掉 .md 的名字」读单个文件
    // （g07 需要读 07-验证记录.md，它不属于任何阶段的 outputs 目录）
    text: (id) => {
      if (byId[id]) return stageText(dir, byId[id]);
      for (const cand of [id, id + ".md"]) {
        const abs = path.join(dir, cand);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return read(abs);
      }
      return "";
    },
    stat: (rel) => {
      const abs = path.join(dir, rel);
      if (!fs.existsSync(abs)) return null;
      const body = read(abs);
      return { body, lines: body.split("\n").length, chars: body.length };
    },
    listFiles: (rel) => listFiles(path.join(dir, rel))
  };
}

// ------------------------------------------------------------ init
function cmdInit(slug, opts) {
  const config = loadConfig();
  const dir = runDirOf(slug);
  if (fs.existsSync(dir)) die("run 已存在：" + dir);

  let req = "";
  if (opts.req) {
    if (opts.req === "-") {
      req = fs.readFileSync(0, "utf8");
    } else {
      const abs = path.resolve(process.cwd(), opts.req);
      if (!fs.existsSync(abs)) die("需求文件不存在：" + abs);
      req = read(abs);
    }
  }
  if (!req.trim()) die("必须提供需求：--req <文件路径> 或 --req -（从 stdin 读）");

  const stack = stackProfile(opts.stack);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, ".prompts"), { recursive: true });

  const meta = {
    slug,
    title: opts.title ?? slug,
    stack: stack.name,
    createdAt: new Date().toISOString(),
    pipelineVersion: config.version,
    requirementSource: opts.req
  };
  fs.writeFileSync(path.join(dir, ".meta.json"), JSON.stringify(meta, null, 2) + "\n");

  const header = [
    "# 需求原文 · " + meta.title,
    "#",
    "# 提出人：未提供　提出时间：未提供　期望交付：未提供　技术栈：" + stack.name
  ].join("\n");
  fs.writeFileSync(path.join(dir, "00-需求原文.md"), header + "\n\n" + req.trim() + "\n");

  for (const s of config.stages) {
    if (!s.template) continue;
    const tpl = read(path.join(ROOT, s.template));
    if (!tpl) continue;
    // 模板只作为「结构参考」放进 .templates/，绝不预置为产物。
    // 否则闸门会在 Agent 什么都没做的情况下直接通过 ——
    // 尤其是 07 的验证记录模板里写着「退出码：0」，会把没跑过的测试判成通过。
    const dest = path.join(dir, ".templates", path.basename(s.template));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, tpl);
  }
  fs.mkdirSync(path.join(dir, "06-代码"), { recursive: true });
  fs.mkdirSync(path.join(dir, "07-测试"), { recursive: true });

  console.log(g("OK ") + "已创建 run " + c(slug));
  console.log(dim("  目录  " + dir));
  console.log(dim("  栈    " + stack.name));
  console.log(dim("  下一步 node bin/pipeline.mjs run " + slug + " 01"));
}

// ------------------------------------------------------------ run
function cmdRun(slug, stageId) {
  const config = loadConfig();
  const dir = runDirOf(slug);
  if (!fs.existsSync(dir)) die("run 不存在：" + dir);
  const stage = stageOf(config, stageId);
  const meta = JSON.parse(read(path.join(dir, ".meta.json")) || "{}");
  const stack = stackProfile(meta.stack);

  // 分诊是硬闸门：只有 00a 通过且判定为 auto，才允许渲染 01–08 的执行提示词。
  // 否则 needs-info / blocked / not-mine 的任务会被「继续往下跑」悄悄推进。
  if (!["00", "00a"].includes(stage.id)) {
    const triageStage = config.stages.find((s) => s.id === "00a");
    const tr = triageStage ? runGate(triageStage.gate, makeCtx(dir, config, triageStage)) : { ok: false, errors: ["pipeline.json 缺少 00a 分诊阶段"] };
    if (!tr.ok) die("00a 分诊闸门尚未通过，不能进入阶段 " + stage.id + "：\n  " + tr.errors.slice(0, 5).join("\n  ") + "\n先完成需求分诊，再运行 check " + slug + " 00a。");
    let triage = null;
    try { triage = JSON.parse(read(path.join(dir, "triage.json")) || "{}"); } catch { triage = null; }
    if (triage?.verdict !== "auto") die("分诊判定为 " + (triage?.verdict ?? "未知") + "，不是 auto：流水线停在 00a，不能进入阶段 " + stage.id + "。needs-info / blocked 先补齐待确认清单并等待回复；not-mine 交回需求方。");
  }

  const parts = [];
  parts.push("# 阶段 " + stage.id + " · " + stage.name);
  parts.push("");
  parts.push("> 你是后端工程师 Agent。本提示词由 backend-pipeline 自动生成，请严格按下述约束产出产物。");
  parts.push("");
  parts.push("## 1. 本阶段必须做到");
  parts.push("");
  parts.push(stage.must.map((m) => "- " + m).join("\n"));
  parts.push("");
  parts.push("## 2. 必须产出的文件");
  parts.push("");
  for (const o of stage.outputs) {
    parts.push("- " + path.join(dir, o) + (o.endsWith("/") ? "（目录）" : ""));
  }
  parts.push("");
  if (stage.template) {
    const tplPath = path.join(dir, ".templates", path.basename(stage.template));
    parts.push(
      "产物结构必须遵循模板 " + tplPath +
        "（已放在 run 目录的 .templates/ 下：按它的章节标题产出，不要删掉章节标题；" +
        "模板里的示例业务只是写法示范，必须替换成本需求的真实内容）"
    );
    parts.push("");
  }
  parts.push("## 3. 技术栈约定");
  parts.push("");
  parts.push(stack.text.trim());
  parts.push("");
  parts.push("## 4. 上游产物（唯一事实来源，禁止臆造）");
  parts.push("");
  for (const up of stage.reads) {
    const us = config.stages.find((s) => s.id === up);
    if (!us) continue;
    parts.push("### 上游 " + us.id + " · " + us.name);
    parts.push("");
    parts.push(stageText(dir, us).trim() || "（空）");
    parts.push("");
  }
  parts.push("## 5. 硬约束");
  parts.push("");
  parts.push("- 不得引入上游产物中不存在的业务概念；需要新增时必须在上游补一条并说明。");
  parts.push("- 不得留 TODO / FIXME / 待实现 / 空方法体。");
  parts.push("- 每条「已完成」的声明都要能指向证据（文件:行号、测试名、命令输出）。");
  parts.push("- 产物写回上面列出的文件路径，不要另建文件。");
  parts.push("");
  parts.push("## 6. 交付前自检（本阶段闸门）");
  parts.push("");
  parts.push("闸门 " + stage.gate + " 的配置：" + JSON.stringify(config.gates[stage.gate] ?? {}));
  parts.push("");
  parts.push("完成产物后运行：node bin/pipeline.mjs check " + slug + " " + stage.id + " ，必须退出码 0。");
  const prompt = parts.join("\n");

  const out = path.join(dir, ".prompts", stage.id + "-" + stage.name + ".md");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, prompt);
  process.stdout.write(prompt + "\n");
  process.stderr.write("\n" + dim("[prompt 已写入 " + out + "]") + "\n");
}

// ------------------------------------------------------------ check
function cmdCheck(slug, stageId, asJson) {
  const config = loadConfig();
  const dir = runDirOf(slug);
  if (!fs.existsSync(dir)) die("run 不存在：" + dir);
  const targets = stageId ? [stageOf(config, stageId)] : config.stages;

  const results = [];
  let allOk = true;
  for (const s of targets) {
    const res = runGate(s.gate, makeCtx(dir, config, s));
    if (!res.ok) allOk = false;
    results.push({ stage: s.id, name: s.name, gate: s.gate, ...res });
  }

  if (asJson) {
    console.log(JSON.stringify({ ok: allOk, results }, null, 2));
  } else {
    for (const res of results) {
      const mark = res.ok ? g("OK") : r("FAIL");
      console.log(mark + "  " + c(res.stage.padEnd(2)) + " " + res.name + "  " + dim("[" + res.gate + "]"));
      for (const e of res.errors) console.log("      " + r("x") + " " + e);
      for (const w of res.warnings) console.log("      " + y("!") + " " + w);
    }
    console.log("");
    console.log(allOk ? g("闸门全部通过") : r(results.filter((x) => !x.ok).length + " 个阶段未通过闸门"));
  }
  process.exit(allOk ? 0 : 1);
}

// ------------------------------------------------------------ status
function cmdStatus(slug) {
  const config = loadConfig();
  const dir = runDirOf(slug);
  if (!fs.existsSync(dir)) die("run 不存在：" + dir);
  const meta = JSON.parse(read(path.join(dir, ".meta.json")) || "{}");
  console.log("");
  console.log(bold("  " + (meta.title ?? slug)) + dim("   [" + (meta.stack ?? "generic") + "]  " + (meta.createdAt ?? "")));
  console.log("");
  console.log("  " + c("阶段") + " " + c("名称") + "                      " + c("产物") + " " + c("闸门") + "              " + c("结论"));
  let passed = 0;
  for (const s of config.stages) {
    const res = runGate(s.gate, makeCtx(dir, config, s));
    if (res.ok) passed++;
    const hasArtifact = (s.outputs ?? []).some((o) => {
      const abs = path.join(dir, o);
      if (!fs.existsSync(abs)) return false;
      if (fs.statSync(abs).isDirectory()) return listFiles(abs).length > 0;
      return read(abs).trim().length > 0;
    });
    const mark = res.ok ? g("通过") : hasArtifact ? r("未通过") : dim("未开始");
    console.log("  " + c(s.id) + "   " + s.name.padEnd(24) + " " + (hasArtifact ? g("有") : dim("-")).padEnd(6) + " " + s.gate.padEnd(17) + " " + mark);
  }
  console.log("");
  console.log("  " + passed + "/" + config.stages.length + " 阶段通过");
  console.log("");
}

// ------------------------------------------------------------ list
function cmdList() {
  if (!fs.existsSync(RUNS)) { console.log(dim("  还没有任何 run。用 init 创建第一个。")); return; }
  const slugs = fs.readdirSync(RUNS).filter((s) => fs.statSync(path.join(RUNS, s)).isDirectory());
  if (!slugs.length) { console.log(dim("  还没有任何 run。用 init 创建第一个。")); return; }
  const config = loadConfig();
  for (const slug of slugs) {
    const dir = path.join(RUNS, slug);
    const meta = JSON.parse(read(path.join(dir, ".meta.json")) || "{}");
    let passed = 0;
    for (const s of config.stages) {
      if (runGate(s.gate, makeCtx(dir, config, s)).ok) passed++;
    }
    const pct = Math.round((passed / config.stages.length) * 100);
    console.log("  " + c(slug.padEnd(24)) + " " + String(passed).padStart(2) + "/" + config.stages.length + " " + (pct === 100 ? g(pct + "%") : y(pct + "%")) + "  " + dim(meta.title ?? ""));
  }
}

// ------------------------------------------------------------ stacks
function cmdStacks() {
  const dir = path.join(ROOT, "stacks");
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".md")) : [];
  if (!names.length) { console.log(dim("  没有栈 profile。在 stacks/ 下新增 <name>.md 即可。")); return; }
  for (const n of names) console.log("  " + c(n.replace(/\.md$/, "")));
}

// ------------------------------------------------------------ main
// ------------------------------------------------------------ verify
function cmdVerify(slug, opts) {
  const config = loadConfig();
  const dir = runDirOf(slug);
  if (!fs.existsSync(dir)) die("run 不存在：" + dir);
  let record;
  try {
    record = verifyRun({ dir, slug, config, cwd: opts.cwd, env: process.env, log: (m) => console.log(m) });
  } catch (err) {
    die(err?.message ?? String(err));
  }
  if (!record.ok) {
    console.log(r("验证未通过") + "：请修复后重新执行 verify，不要手改机器记录。");
    process.exit(1);
  }
  console.log(g("验证通过") + "：" + record.commands.length + " 条命令全部退出码 0。");
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const opts = { _: [] };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = rest[i + 1];
      if (next && !next.startsWith("--")) { opts[key] = next; i++; }
      else opts[key] = true;
    } else opts._.push(a);
  }

  switch (cmd) {
    case "init": {
      const slug = opts._[0];
      if (!slug) die("用法：init <slug> --req <file|-> [--stack <profile>] [--title <t>]");
      cmdInit(slug, opts);
      break;
    }
    case "run": {
      const [slug, stage] = opts._;
      if (!slug || !stage) die("用法：run <slug> <stageId>");
      cmdRun(slug, stage);
      break;
    }
    case "check": {
      const [slug, stage] = opts._;
      if (!slug) die("用法：check <slug> [stageId]");
      cmdCheck(slug, stage, Boolean(opts.json));
      break;
    }
    case "status": {
      if (!opts._[0]) die("用法：status <slug>");
      cmdStatus(opts._[0]);
      break;
    }
    case "list": cmdList(); break;
    case "stacks": cmdStacks(); break;
    case "verify": {
      const [slug] = opts._;
      if (!slug) die("用法：verify <slug> [--cwd <dir>]");
      cmdVerify(slug, opts);
      break;
    }
    case "endpoints": {
      const [slug, stage] = opts._;
      const config = loadConfig();
      const dir = runDirOf(slug);
      const s = stageOf(config, stage ?? "03");
      for (const e of extractEndpoints(stageText(dir, s))) console.log(e.method.padEnd(6) + " " + e.path);
      break;
    }
    default:
      console.log([
        bold("backend-pipeline") + dim(" —— 后端需求 → 可运行后端工程"),
        "",
        "  " + c("init") + "    <slug> --req <file|-> [--stack <profile>] [--title <t>]   创建 run",
        "  " + c("run") + "     <slug> <stageId>                                  渲染该阶段 Agent 提示词",
        "  " + c("check") + "   <slug> [stageId] [--json]                         执行闸门校验",
        "  " + c("status") + "  <slug>                                          阶段进度",
        "  " + c("list") + "                                                                    列出所有 run",
        "  " + c("stacks") + "                                                                列出栈 profile",
        "  " + c("endpoints") + " <slug> [stageId]                              列出接口契约里的端点",
        "  " + c("verify") + "    <slug> [--cwd <dir>]                              真实执行构建/测试并写机器验证记录",
        "",
        dim("阶段：00 需求原文 → 00a 需求分诊 → 01 需求澄清 → 02 领域建模 → 03 接口契约 → 04 数据模型 → 05 实现计划 → 06 代码实现 → 07 测试验证 → 08 自检交付"),
        dim("只有分诊判定为 auto 才进入 01；needs-info / blocked / not-mine 停在 00a。"),
        ""
      ].join("\n"));
  }
}

main();
