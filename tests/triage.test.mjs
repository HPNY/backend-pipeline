// 分诊闸门 g00a 与假设分级 g01 的正反例。运行：node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runGate } from "../bin/lib/validate.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, "pipeline.json"), "utf8"));
const fixture = (name) => fs.readFileSync(path.join(HERE, "fixtures", name), "utf8");

/** 建一个临时 run 目录并绑定闸门上下文；返回 cleanup 以便测试结束删除。 */
function makeCtx(files, stageId) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bp-triage-"));
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  const byId = Object.fromEntries(CONFIG.stages.map((s) => [s.id, s]));
  const stage = byId[stageId];
  const read = (rel) => { try { return fs.readFileSync(path.join(dir, rel), "utf8"); } catch { return ""; } };
  const walk = (relDir) => {
    const abs = path.join(dir, relDir);
    if (!fs.existsSync(abs)) return [];
    const out = [];
    const go = (d, prefix) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const rel = prefix ? prefix + "/" + e.name : e.name;
        if (e.isDirectory()) go(path.join(d, e.name), rel); else out.push(rel);
      }
    };
    go(abs, "");
    return out.sort();
  };
  const stageText = (s) => (s.outputs ?? []).map((o) => {
    const abs = path.join(dir, o);
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) return walk(o).map((f) => read(path.join(o, f))).join("\n");
    return read(o);
  }).join("\n");
  const ctx = {
    runDir: dir, config: CONFIG, stage, gate: CONFIG.gates[stage.gate] ?? {},
    text: (id) => {
      if (byId[id]) return stageText(byId[id]);
      for (const cand of [id, id + ".md"]) {
        const abs = path.join(dir, cand);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return read(cand);
      }
      return "";
    },
    stat: (rel) => {
      const abs = path.join(dir, rel);
      if (!fs.existsSync(abs)) return null;
      const body = read(rel);
      return { body, lines: body.split("\n").length, chars: body.length };
    },
    listFiles: (rel) => walk(rel)
  };
  return { dir, ctx, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const EVIDENCE = "evidence/swagger-order.md";
const evidenceFile = "# 取证输出\n\nGET /api/v1/orders/export 命中字段 format。\n";

function triageMd({ verdict = "auto", category = "independent", blocking = "否", gapId = "G-01" } = {}) {
  return [
    "# 需求分诊：订单导出", "",
    "## 1. 分诊结论", "", "| 判定 | 类别 | 一句话理由 |", "| --- | --- | --- |",
    `| ${verdict} | ${category} | 需求边界清晰，可直接实现 |`, "",
    "## 2. 缺口清单", "", "| 编号 | 缺口 | 证据 | 找谁确认 | 是否阻塞 | 对实现的影响 |", "| --- | --- | --- | --- | --- | --- |",
    `| ${gapId} | 导出文件格式未说明 | 原文只约定导出字段 | 需求提出人 | ${blocking} | 采用 CSV，可替换，不影响核心流程 |`, "",
    "## 3. 取证记录", "", "| 序号 | 来源 | 取证方式（可复现） | 结论 |", "| --- | --- | --- | --- |",
    "| 1 | 开放接口文档 | `node bin/probe.mjs swagger --url <url> --kw 导出` | 输出见 evidence/swagger-order.md |", "",
    "## 4. 下一步", "", "按判定进入下一阶段。", ""
  ].join("\n");
}

function triageJson(over = {}) {
  return JSON.stringify({
    verdict: "auto", category: "independent", reason: "需求边界清晰且可直接实现",
    gaps: [{ id: "G-01", item: "导出文件格式未说明", evidence: "原文只约定导出字段", whoCanAnswer: "需求提出人", blocking: false, impact: "采用 CSV，可替换，不影响核心流程" }],
    evidence: [EVIDENCE], ...over
  }, null, 2);
}

function autoFiles(over = {}) {
  return { "00a-分诊.md": triageMd(), "triage.json": triageJson(), [EVIDENCE]: evidenceFile, ...over };
}

function gate(files) {
  const t = makeCtx(files, "00a");
  try { return runGate("g00a-triage", t.ctx); } finally { t.cleanup(); }
}
const errText = (r) => r.errors.join("；");

test("g00a 通过：auto 且无阻塞缺口、证据文件真实存在、Markdown 与 JSON 一致", () => {
  const r = gate(autoFiles());
  assert.equal(r.ok, true, errText(r));
  assert.deepEqual(r.errors, []);
});

test("g00a 拦截：判 auto 却仍有 blocking:true 的缺口", () => {
  const gaps = JSON.parse(triageJson()).gaps; gaps[0].blocking = true;
  const r = gate(autoFiles({ "triage.json": triageJson({ gaps }), "00a-分诊.md": triageMd({ blocking: "是" }) }));
  assert.equal(r.ok, false);
  assert.match(errText(r), /阻塞性缺口却判 auto/);
});

test("g00a 拦截：缺少 triage.json 或 JSON 非法", () => {
  let r = gate({ "00a-分诊.md": triageMd(), [EVIDENCE]: evidenceFile });
  assert.equal(r.ok, false); assert.match(errText(r), /缺少 triage\.json/);
  r = gate(autoFiles({ "triage.json": "{not-json" }));
  assert.equal(r.ok, false); assert.match(errText(r), /不是合法 JSON/);
});

test("g00a 拦截：缺少必需章节、verdict/category 不在枚举内", () => {
  let r = gate(autoFiles({ "00a-分诊.md": "# 需求分诊\n\n判定 auto，类别 independent。只有一段话没有章节。" }));
  assert.equal(r.ok, false); assert.match(errText(r), /缺少「缺口清单」章节/); assert.match(errText(r), /缺少「取证记录」章节/);
  r = gate(autoFiles({ "triage.json": triageJson({ verdict: "go", category: "whatever" }) }));
  assert.equal(r.ok, false); assert.match(errText(r), /verdict 非法/); assert.match(errText(r), /category 非法/);
});

test("g00a 拦截：blocking 不是布尔值、阻塞缺口没写找谁确认", () => {
  const gaps = JSON.parse(triageJson()).gaps; gaps[0].blocking = "true";
  let r = gate(autoFiles({ "triage.json": triageJson({ gaps }) }));
  assert.equal(r.ok, false); assert.match(errText(r), /blocking 必须是布尔值/);
  const gaps2 = JSON.parse(triageJson()).gaps; gaps2[0].blocking = true; gaps2[0].whoCanAnswer = "无";
  r = gate(autoFiles({ "triage.json": triageJson({ gaps: gaps2 }), "00a-分诊.md": triageMd({ blocking: "是" }), "pending-questions.md": "1. 导出文件采用 CSV 还是 Excel？请确认。" }));
  assert.equal(r.ok, false); assert.match(errText(r), /必须写明找谁确认/);
});

test("g00a 拦截：evidence 文件不存在、绝对路径或越出 run 目录", () => {
  let r = gate(autoFiles({ "triage.json": triageJson({ evidence: ["evidence/not-there.md"] }) }));
  assert.equal(r.ok, false); assert.match(errText(r), /证据文件不存在/);
  r = gate(autoFiles({ "triage.json": triageJson({ evidence: ["../secret.md"] }) }));
  assert.equal(r.ok, false); assert.match(errText(r), /必须是 runs\/<slug>\/ 内的相对路径/);
  r = gate(autoFiles({ "triage.json": triageJson({ evidence: ["C:/Windows/win.ini"] }) }));
  assert.equal(r.ok, false); assert.match(errText(r), /必须是 runs\/<slug>\/ 内的相对路径/);
});

test("g00a 拦截：Markdown 未写明判定，或阻塞数与 JSON 不一致", () => {
  const gaps = JSON.parse(triageJson()).gaps; gaps[0].blocking = true;
  const r = gate(autoFiles({
    "triage.json": triageJson({ verdict: "needs-info", category: "needs-backend", gaps }),
    "00a-分诊.md": triageMd({ verdict: "auto", category: "needs-backend", blocking: "否" }),
    "pending-questions.md": "1. 导出文件采用 CSV 还是 Excel？请需求方确认。"
  }));
  assert.equal(r.ok, false);
  assert.match(errText(r), /未写明判定 needs-info/);
  assert.match(errText(r), /标为阻塞的有 0 项，而 triage\.json 有 1 项/);
});

const questions = "1. 导出文件采用 CSV 还是 Excel？\n2. 单次最大导出行数是多少？";
const needsInfoFiles = () => {
  const gaps = JSON.parse(triageJson()).gaps; gaps[0].blocking = true;
  return autoFiles({
    "triage.json": triageJson({ verdict: "needs-info", category: "needs-backend", gaps }),
    "00a-分诊.md": triageMd({ verdict: "needs-info", category: "needs-backend", blocking: "是" }),
    "pending-questions.md": questions
  });
};

test("g00a 通过：needs-info 带阻塞缺口且产出 pending-questions.md", () => {
  const r = gate(needsInfoFiles());
  assert.equal(r.ok, true, errText(r));
});

test("g00a 拦截：needs-info 没有待确认清单", () => {
  const files = needsInfoFiles(); delete files["pending-questions.md"];
  const r = gate(files);
  assert.equal(r.ok, false); assert.match(errText(r), /必须同时产出 runs\/<slug>\/pending-questions\.md/);
});

test("g00a 拦截：判 needs-info / blocked 却没有任何阻塞性缺口", () => {
  for (const verdict of ["needs-info", "blocked"]) {
    const r = gate(autoFiles({ "triage.json": triageJson({ verdict, category: "uncertain" }), "00a-分诊.md": triageMd({ verdict, category: "uncertain", blocking: "否" }), "pending-questions.md": questions }));
    assert.equal(r.ok, false); assert.match(errText(r), /没有任何 blocking:true 的阻塞性缺口/);
  }
});

test("g00a 拦截：缺口编号重复，或 JSON 里的缺口没出现在 Markdown", () => {
  const gaps = JSON.parse(triageJson()).gaps; gaps.push({ ...gaps[0] });
  let r = gate(autoFiles({ "triage.json": triageJson({ gaps }) }));
  assert.equal(r.ok, false); assert.match(errText(r), /编号重复：G-01/);
  const other = JSON.parse(triageJson()).gaps; other[0].id = "G-02";
  r = gate(autoFiles({ "triage.json": triageJson({ gaps: other }) }));
  assert.equal(r.ok, false); assert.match(errText(r), /缺口 G-02 未出现在 00a-分诊\.md/);
});

// ---------- g01：假设必须分级 ----------
function clarify(level = "非阻塞", withLevel = true) {
  const head = withLevel ? "| 编号 | 歧义点 | 假设 | 影响 | 如何证伪 | 级别 | 证据来源 |" : "| 编号 | 歧义点 | 假设 | 影响 | 如何证伪 | 证据来源 |";
  const sep = withLevel ? "| --- | --- | --- | --- | --- | --- | --- |" : "| --- | --- | --- | --- | --- | --- |";
  const row = withLevel ? `| Q1 | 导出格式 | 默认 CSV | 影响文件扩展名 | 需求确认 | ${level} | 原文未约定，采用默认 |` : "| Q1 | 导出格式 | 默认 CSV | 影响文件扩展名 | 需求确认 | 原文未约定，采用默认 |";
  return [
    "# 需求澄清与验收标准", "", "## 歧义点与假设", "", head, sep, row, "", "## 范围边界（不做什么）", "", "- 不做 Excel 导出，理由：本期只需要 CSV。", "", "## 验收标准", "",
    "- [ ] **AC-01** 假设订单已存在，当调用导出接口，则返回 CSV 文件",
    "- [ ] **AC-02** 假设没有符合条件的订单，当调用导出接口，则只返回表头",
    "- [ ] **AC-03** 假设请求未登录，当调用导出接口，则返回 401", ""
  ].join("\n");
}
function g01(files) {
  const t = makeCtx(files, "01");
  try { return runGate("g01-clarify", t.ctx); } finally { t.cleanup(); }
}

test("g01 通过：假设表有级别列且每行均为 阻塞/非阻塞（现有夹具仍通过）", () => {
  for (const md of [clarify(), clarify("阻塞"), fixture("01-good.md")]) {
    const r = g01({ "01-需求澄清.md": md });
    assert.equal(r.ok, true, errText(r));
  }
});

test("g01 拦截：假设表缺少级别列", () => {
  const r = g01({ "01-需求澄清.md": clarify("非阻塞", false) });
  assert.equal(r.ok, false); assert.match(errText(r), /假设表缺少「级别」列/);
});

test("g01 拦截：假设级别不是 阻塞 / 非阻塞 枚举值", () => {
  const r = g01({ "01-需求澄清.md": clarify("视情况") });
  assert.equal(r.ok, false); assert.match(errText(r), /不是 阻塞 \/ 非阻塞/);
});
