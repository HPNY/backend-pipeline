//
// trackers 层测试：契约、配置、注册表、fake 适配器往返。watch CLI 端到端见 watch.test.mjs。
// 全部离线，不访问任何真实平台。

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  STATUS_CATEGORIES,
  normalizeCategory,
  validateIssue,
  validateAdapter,
  validateInstance,
  capabilitiesOf,
  toRequirementText,
  slugOf,
} from "../trackers/lib/contract.mjs";
import { loadConfig, resolveValue, resolveEnv, ROOT } from "../trackers/config.mjs";
import { KINDS, loadAdapter, createTracker } from "../trackers/registry.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WATCH = path.join(ROOT, "bin", "watch.mjs");
const FAKE_ISSUES = path.join(ROOT, "examples", "tracker", "fake-issues.json");

// ---------- 契约 ----------

test("normalizeCategory 把中英文状态归到三类", () => {
  assert.equal(normalizeCategory("Done"), "done");
  assert.equal(normalizeCategory("已关闭"), "done");
  assert.equal(normalizeCategory("In Progress"), "in_progress");
  assert.equal(normalizeCategory("开发中"), "in_progress");
  assert.equal(normalizeCategory("Open"), "todo");
  assert.equal(normalizeCategory(""), "todo");
  assert.equal(normalizeCategory(undefined), "todo");
  for (const c of STATUS_CATEGORIES) assert.ok(STATUS_CATEGORIES.includes(normalizeCategory(c)));
});

test("validateIssue 逐项报告缺失与非法字段", () => {
  const good = { id: "1", key: "FAKE-1", title: "t", url: "u", status: "Open", statusCategory: "todo", updatedAt: "2026-01-01T00:00:00.000Z" };
  assert.deepEqual(validateIssue(good), []);
  const bad = validateIssue({ id: "1" });
  assert.ok(bad.some((e) => e.includes("缺少字段 key")));
  assert.ok(bad.some((e) => e.includes("缺少字段 url")));
  assert.ok(bad.some((e) => e.includes("缺少 statusCategory")));
  assert.ok(validateIssue({ ...good, statusCategory: "weird" }).some((e) => e.includes("statusCategory 非法")));
  assert.ok(validateIssue({ ...good, updatedAt: "不是时间" }).some((e) => e.includes("updatedAt")));
  assert.ok(validateIssue(null).length > 0);
});

test("slugOf 产出可安全用作目录名的 slug", () => {
  assert.equal(slugOf({ key: "FAKE-1001" }), "fake-1001");
  assert.equal(slugOf({ key: "ord_42 详情" }), "ord-42");
  assert.equal(slugOf({ id: "9" }), "9");
  assert.match(slugOf({ key: "---" }), /^[a-z0-9][a-z0-9-]*$/);
});

test("toRequirementText 保留平台来源与正文", () => {
  const text = toRequirementText(
    { key: "FAKE-1", title: "导出", url: "https://x/1", status: "Open", assignee: "dev01", updatedAt: "2026-01-01T00:00:00.000Z" },
    "## 背景\n要导出 CSV",
    { source: "fake", labels: ["backend"] },
  );
  assert.match(text, /^# FAKE-1 · 导出/m);
  assert.match(text, /- 来源平台：fake/);
  assert.match(text, /- 标签：backend/);
  assert.match(text, /## 需求正文\n\n## 背景/);
  assert.match(text, /要导出 CSV/);
  assert.match(toRequirementText({ key: "K", title: "T", url: "", status: "Open" }, "   "), /（平台未提供正文）/);
});

test("capabilitiesOf 补齐默认能力", () => {
  assert.deepEqual(capabilitiesOf({}), { postComment: false, transitions: false, appendBlocks: false });
  assert.deepEqual(capabilitiesOf({ capabilities: { appendBlocks: true } }), { postComment: false, transitions: false, appendBlocks: true });
});

test("validateAdapter/validateInstance 区分工厂与实例", () => {
  const factory = { kind: "demo", capabilities: { postComment: true }, create: () => ({}) };
  assert.deepEqual(validateAdapter("demo", factory), []);
  assert.ok(validateAdapter("other", factory).some((e) => e.includes("kind 不匹配")));
  assert.ok(validateAdapter("demo", {}).some((e) => e.includes("create")));
  // 工厂合法但实例缺方法：能力声明必须对账
  const errs = validateInstance("demo", {}, factory);
  assert.ok(errs.some((e) => e.includes("listAssigned")));
  assert.ok(errs.some((e) => e.includes("postComment")));
  const ok = { listAssigned() {}, fetchRequirement() {}, postComment() {} };
  assert.deepEqual(validateInstance("demo", ok, factory), []);
  const tr = { kind: "demo", capabilities: { transitions: true }, create: () => ({ listAssigned() {}, fetchRequirement() {} }) };
  assert.ok(validateInstance("demo", tr.create(), tr).some((e) => e.includes("listTransitions")));
});

// ---------- 配置 ----------

test("resolveValue/resolveEnv 解析 env: 引用并在缺失时报错", () => {
  process.env.BP_TEST_TOKEN = "abc";
  assert.equal(resolveValue("env:BP_TEST_TOKEN"), "abc");
  assert.equal(resolveValue("plain"), "plain");
  assert.throws(() => resolveValue("env:BP_TEST_MISSING_XYZ"), /未设置/);
  const deep = resolveEnv({ a: { b: "env:BP_TEST_TOKEN" }, list: ["env:BP_TEST_TOKEN"] });
  assert.deepEqual(deep, { a: { b: "abc" }, list: ["abc"] });
  delete process.env.BP_TEST_TOKEN;
});

test("loadConfig 校验结构、去重并把顶层字段铺开", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bp-cfg-"));
  const file = path.join(dir, "cfg.json");
  fs.writeFileSync(file, JSON.stringify({
    trackers: [{ name: "a", kind: "fake", file: "x.json" }],
    poll: { intervalMs: 1000, limit: 5 },
    automation: { stack: "nest-ts" },
  }));
  const cfg = loadConfig(file);
  assert.equal(cfg.trackers.length, 1);
  assert.equal(cfg.poll.intervalMs, 1000);
  assert.equal(cfg.automation.stack, "nest-ts");

  fs.writeFileSync(file, JSON.stringify({ trackers: [{ name: "a", kind: "fake" }, { name: "a", kind: "fake" }] }));
  assert.throws(() => loadConfig(file), /重复/);
  fs.writeFileSync(file, JSON.stringify({ trackers: [{ kind: "fake" }] }));
  const noName = loadConfig(file);
  assert.equal(noName.trackers[0].name, "fake");
  fs.writeFileSync(file, JSON.stringify({ trackers: [] }));
  assert.throws(() => loadConfig(file), /没有 trackers/);
  assert.throws(() => loadConfig(path.join(dir, "nope.json")), /找不到配置文件/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("loadConfig 把相对路径按配置文件所在目录解析", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bp-cfg-rel-"));
  const sub = path.join(dir, "conf");
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, "issues.json"), JSON.stringify({ issues: [] }));
  const file = path.join(sub, "cfg.json");
  fs.writeFileSync(file, JSON.stringify({
    trackers: [{ name: "a", kind: "fake", file: "issues.json", commentsFile: "../out/comments.json" }],
    defaults: { file: "issues.json" },
  }));
  const cfg = loadConfig(file);
  assert.equal(cfg.trackers[0].file, path.join(sub, "issues.json"));
  assert.equal(cfg.trackers[0].commentsFile, path.resolve(sub, "../out/comments.json"));
  assert.equal(cfg.defaults.file, path.join(sub, "issues.json"));
  // 绝对路径原样保留
  fs.writeFileSync(file, JSON.stringify({ trackers: [{ name: "a", kind: "fake", file: "/abs/x.json" }] }));
  assert.equal(loadConfig(file).trackers[0].file, "/abs/x.json");
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- 注册表与 fake 适配器 ----------

test("所有内置 kind 都能被加载且通过契约", async () => {
  for (const kind of KINDS) {
    const mod = await loadAdapter(kind);
    assert.equal(mod.kind, kind, kind + " 的 kind 字段不一致");
    assert.equal(typeof mod.create, "function");
  }
  assert.ok(KINDS.includes("fake"));
  await assert.rejects(() => loadAdapter("no-such-kind"));
});

test("fake 适配器往返：列需求、取原文、发评论、流转状态", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bp-fake-"));
  const issues = path.join(dir, "issues.json");
  const comments = path.join(dir, "comments.json");
  fs.writeFileSync(issues, JSON.stringify({ issues: [
    { id: "1", key: "FAKE-1", title: "导出", status: "Open", assignee: "dev01", updatedAt: "2026-01-02T00:00:00.000Z", body: "## 背景\n要导出" },
    { id: "2", key: "FAKE-2", title: "优惠券", status: "In Progress", assignee: "dev01", updatedAt: "2026-01-03T00:00:00.000Z", body: "" },
  ] }));
  const inst = await createTracker({ name: "local", kind: "fake", file: issues, commentsFile: comments }, () => {});

  const list = await inst.listAssigned({ limit: 10 });
  assert.equal(list.length, 2);
  assert.equal(list[0].statusCategory, "todo");
  assert.equal(list[1].statusCategory, "in_progress");

  const req = await inst.fetchRequirement(list[0]);
  assert.match(req.text, /FAKE-1 · 导出/);
  assert.match(req.text, /要导出/);

  const res = await inst.postComment(list[0], "报告正文");
  assert.equal(res.ok, true);
  const stored = JSON.parse(fs.readFileSync(comments, "utf8"));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].body, "报告正文");

  const trans = await inst.listTransitions();
  assert.ok(trans.length >= 1);
  await inst.transition(list[0], "done");
  const after = JSON.parse(fs.readFileSync(issues, "utf8"));
  assert.equal(after.issues[0].status, "Done");
  await assert.rejects(() => inst.transition({ id: "404" }, "done"));
  fs.rmSync(dir, { recursive: true, force: true });
});
