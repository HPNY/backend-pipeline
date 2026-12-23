//
// watch CLI 端到端测试：评判账本、分诊闸门、待确认清单、报告回写真实性、brownfield 审批、
// 离开视野复查、到期视图、心跳通知。全部走临时目录 + fake 适配器，不访问真实平台。
//
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const WATCH = path.join(ROOT, "bin", "watch.mjs");
const FAKE_ISSUES = path.join(ROOT, "examples", "tracker", "fake-issues.json");
const T1 = "fake-local/fake-1001";
const T2 = "fake-local/fake-1002";

function makeEnv(auto = {}, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bp-watch2-"));
  const issues = path.join(dir, "issues.json");
  if (opts.issues) fs.writeFileSync(issues, JSON.stringify({ issues: opts.issues }, null, 2));
  else fs.copyFileSync(FAKE_ISSUES, issues);
  const comments = path.join(dir, "comments.json");
  const cfg = path.join(dir, "trackers.config.json");
  const tracker = { name: "fake-local", kind: "fake", file: issues, commentsFile: comments, owner: "dev01", ...(opts.tracker ?? {}) };
  fs.writeFileSync(cfg, JSON.stringify({
    trackers: [tracker],
    poll: { intervalMs: 60000, limit: 20, onlyStatus: ["todo", "in_progress"] },
    automation: { stack: "spring-boot", ...auto },
  }, null, 2));
  const env = {
    ...process.env,
    BP_TRACKER_CONFIG: cfg,
    BP_QUEUE_DIR: path.join(dir, "queue"),
    BP_LEDGER_DIR: path.join(dir, "ledger"),
    BP_HEARTBEAT_FILE: path.join(dir, "heartbeat.json"),
    BP_TRACKER_STATE: path.join(dir, "legacy-state.json"),
  };
  delete env.BP_NOTIFY_WEBHOOKS;
  const taskDir = (task = T1) => path.join(dir, "queue", ...task.split("/"));
  env.taskDir = taskDir;
  env.comments = comments;
  env.issues = issues;
  return { dir, cfg, env, issues, comments, taskDir };
}

function runWatch(env, args, opts = {}) {
  return spawnSync(process.execPath, [WATCH, ...args], { cwd: ROOT, env, encoding: "utf8", timeout: 60000, ...opts });
}
function runWatchAsync(env, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WATCH, ...args], { cwd: ROOT, env, ...opts });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}
const readJson = (file, fallback = null) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; } };
const readLedger = (env) => ({
  snapshots: readJson(path.join(env.BP_LEDGER_DIR, "snapshots.json"), {}),
  judged: readJson(path.join(env.BP_LEDGER_DIR, "judged.json"), {}),
});
const readComments = (env) => readJson(env.comments, []);
const writeReport = (env, text, task = T1) => {
  fs.mkdirSync(env.taskDir(task), { recursive: true });
  fs.writeFileSync(path.join(env.taskDir(task), "report.md"), text);
};
const issuesDoc = (env) => readJson(env.issues);
const saveIssues = (env, doc) => fs.writeFileSync(env.issues, JSON.stringify(doc, null, 2));

function report(verdict = "通过", extra = "") {
  return [
    "# 自检报告：订单导出接口",
    "",
    "## 1. 完成范围",
    "",
    "- 完成导出接口与单测。" + extra,
    "",
    "## 2. 未完成项",
    "",
    "- 无。",
    "",
    "## 3. 验收对照表",
    "",
    "| 验收 | 结论 | 证据 |",
    "| --- | --- | --- |",
    "| AC-01 按时间过滤 | 通过 | OrderController.java:42；OrderServiceTest 通过 |",
    "",
    "## 4. 闸门结果",
    "",
    "| 阶段 | 闸门 | 结果 | 证据 |",
    "| --- | --- | --- | --- |",
    "| 00a | g00a-triage | 通过 | triage.json verdict=auto |",
    "| 07 | g07-test | 通过 | 07-验证记录.exec.json 退出码 0 |",
    "",
    "## 5. 已知限制与范围外",
    "",
    "- 不含退款。",
    "",
    "## 6. 最终结论",
    "",
    verdict,
    "",
  ].join("\n");
}

// ---------- 基础：doctor / list ----------

test("watch doctor/list 能列出指派给我的需求", () => {
  const env = makeEnv();
  const doctor = runWatch(env.env, ["doctor"]);
  assert.equal(doctor.status, 0, doctor.stderr + doctor.stdout);
  assert.match(doctor.stdout, /全部 1 个 tracker 可用/);
  const list = runWatch(env.env, ["list", "--json"]);
  assert.equal(list.status, 0, list.stderr);
  const rows = JSON.parse(list.stdout);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.key).sort(), ["FAKE-1001", "FAKE-1002"]);
  const text = runWatch(env.env, ["list"]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /FAKE-1001/);
  assert.match(text.stdout, /FAKE-1002/);
});

test("watch 对未知 tracker 与未知子命令报错", () => {
  const env = makeEnv();
  const a = runWatch(env.env, ["poll", "--once", "--tracker", "nope"]);
  assert.notEqual(a.status, 0);
  assert.match(a.stderr, /没有匹配的 tracker/);
  const b = runWatch(env.env, ["definitely-not-a-command"]);
  assert.notEqual(b.status, 0);
  assert.match(b.stderr + b.stdout, /未知|用法|help/);
});

// ---------- P0-① 评判账本：扫描过 ≠ 评判过 ----------

test("poll 只写快照与待评判，不推进评判水位；未 judge 不得 publish", () => {
  const env = makeEnv();
  const r1 = runWatch(env.env, ["poll", "--once"]);
  assert.equal(r1.status, 0, r1.stderr + r1.stdout);
  assert.match(r1.stdout, /新增 2 个，更新 0 个/);
  assert.match(r1.stdout, /待评判 2 个/);
  assert.match(r1.stdout, /待评判 fake-local:1001/);
  const dir = env.taskDir(T1);
  for (const f of ["requirement.md", "meta.json", "prompt.md"]) assert.ok(fs.existsSync(path.join(dir, f)), f + " 应存在");
  const prompt = fs.readFileSync(path.join(dir, "prompt.md"), "utf8");
  assert.match(prompt, /watch\.mjs judge/);
  assert.match(prompt, /08-自检报告\.md/);
  const ledger = readLedger(env.env);
  assert.deepEqual(Object.keys(ledger.snapshots).sort(), ["fake-local:1001", "fake-local:1002"]);
  assert.equal(ledger.snapshots["fake-local:1001"].fp.length, 16);
  assert.deepEqual(Object.keys(ledger.judged), []);

  writeReport(env.env, report());
  const early = runWatch(env.env, ["publish", T1]);
  assert.notEqual(early.status, 0);
  assert.match(early.stderr, /尚未评判为 auto/);
  assert.equal(readComments(env.env).length, 0);
  assert.equal(readJson(path.join(dir, "published.json")), null);

  const r2 = runWatch(env.env, ["poll", "--once"]);
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /新增 0 个，更新 0 个/);
  assert.match(r2.stdout, /待评判 2 个/);

  const j = runWatch(env.env, ["judge", T1, "--verdict", "auto", "--category", "independent"]);
  assert.equal(j.status, 0, j.stderr + j.stdout);
  assert.match(j.stdout, /已评判 fake-local:1001：auto（independent），可继续自动开发/);
  const after = readLedger(env.env);
  assert.equal(after.judged["fake-local:1001"].verdict, "auto");
  assert.equal(after.judged["fake-local:1001"].paused, false);

  const r3 = runWatch(env.env, ["poll", "--once"]);
  assert.equal(r3.status, 0, r3.stderr);
  assert.match(r3.stdout, /待评判 1 个/);
  assert.doesNotMatch(r3.stdout, /待评判 fake-local:1001/);

  const pub = runWatch(env.env, ["publish", T1]);
  assert.equal(pub.status, 0, pub.stderr + pub.stdout);
  assert.match(pub.stdout, /已回写 FAKE-1001/);
  assert.equal(readComments(env.env).length, 1);
  const published = readJson(path.join(dir, "published.json"));
  assert.equal(published.revision, 1);
  assert.equal(published.verdict, "通过");
  assert.equal(published.commentId, "1");
  assert.match(published.reportHash, /^[0-9a-f]{64}$/);
});

test("poll 幂等：同指纹不重复入队，--force 才重拉且不产生评判结论", () => {
  const env = makeEnv();
  runWatch(env.env, ["poll", "--once"]);
  const fp1 = readLedger(env.env).snapshots["fake-local:1001"].fp;
  const again = runWatch(env.env, ["poll", "--once"]);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /新增 0 个，更新 0 个/);
  const forced = runWatch(env.env, ["poll", "--once", "--force"]);
  assert.equal(forced.status, 0, forced.stderr);
  assert.match(forced.stdout, /新增 0 个，更新 2 个/);
  const ledger = readLedger(env.env);
  assert.equal(ledger.snapshots["fake-local:1001"].fp, fp1);
  assert.deepEqual(Object.keys(ledger.judged), []);
});

test("poll --dry-run 不落盘：不写队列、不写账本", () => {
  const env = makeEnv();
  const r = runWatch(env.env, ["poll", "--once", "--dry-run"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /新增 2 个，更新 0 个（dry-run，未落盘）/);
  assert.equal(fs.existsSync(env.env.BP_QUEUE_DIR), false);
  assert.equal(fs.existsSync(env.env.BP_LEDGER_DIR), false);
});

test("旧 .tracker-state.json 迁移：已有快照按更新入队，不伪造评判", () => {
  const env = makeEnv();
  fs.writeFileSync(env.env.BP_TRACKER_STATE, JSON.stringify({
    "fake-local:1001": { updatedAt: "2026-12-20T02:10:00.000Z", slug: "fake-1001", tracker: "fake-local", title: "订单导出接口", enqueuedAt: "2026-12-20T03:00:00.000Z" },
  }));
  const before = runWatch(env.env, ["ledger", "--json"]);
  assert.equal(before.status, 0, before.stderr);
  const rows = JSON.parse(before.stdout);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, "pending");
  assert.equal(rows[0].fp, "legacy");
  const r = runWatch(env.env, ["poll", "--once"]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /新增 1 个，更新 1 个/);
  const ledger = readLedger(env.env);
  assert.equal(ledger.snapshots["fake-local:1001"].legacy, undefined);
  assert.match(ledger.snapshots["fake-local:1001"].fp, /^[0-9a-f]{16}$/);
  assert.deepEqual(Object.keys(ledger.judged), []);
});

// ---------- P0-② 分诊：needs-info 回写待确认清单并暂停 ----------

test("judge needs-info 必须先有待确认清单，回写一次；新变化重新待评判并重发", () => {
  const env = makeEnv();
  runWatch(env.env, ["poll", "--once"]);
  const missing = runWatch(env.env, ["judge", T1, "--verdict", "needs-info"]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /必须先写待确认清单/);
  assert.deepEqual(Object.keys(readLedger(env.env).judged), []);

  fs.writeFileSync(path.join(env.taskDir(T1), "pending-questions.md"), "# 待确认清单\n\n1. 导出字段是否包含收货人手机号？\n2. 单次上限 1 万行是否含表头？\n");
  const j = runWatch(env.env, ["judge", T1, "--verdict", "needs-info", "--note", "缺字段口径"]);
  assert.equal(j.status, 0, j.stderr + j.stdout);
  assert.match(j.stdout, /待确认清单已回写/);
  const comments = readComments(env.env);
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /## 需求待确认清单/);
  assert.match(comments[0].body, /收货人手机号/);
  const judged = readLedger(env.env).judged["fake-local:1001"];
  assert.equal(judged.verdict, "needs-info");
  assert.equal(judged.paused, true);
  assert.equal(judged.pauseReason, "needs-info");

  writeReport(env.env, report());
  const pub = runWatch(env.env, ["publish", T1]);
  assert.notEqual(pub.status, 0);
  assert.match(pub.stderr, /暂停状态（needs-info）/);
  assert.equal(readComments(env.env).length, 1);

  const poll = runWatch(env.env, ["poll", "--once"]);
  assert.equal(poll.status, 0, poll.stderr);
  assert.match(poll.stdout, /待评判 1 个，已暂停 1 个/);
  assert.match(poll.stdout, /已暂停 fake-local:1001（needs-info）/);

  const again = runWatch(env.env, ["judge", T1, "--verdict", "needs-info"]);
  assert.equal(again.status, 0, again.stderr + again.stdout);
  assert.match(again.stdout, /不重复发送/);
  assert.equal(readComments(env.env).length, 1);

  // 平台需求出现新变化：旧结论作废，重新进入待评判，确认清单作为新评论重发
  const doc = issuesDoc(env.env);
  const it = doc.issues.find((x) => x.id === "1001");
  it.body += "\n- 新增：支持 xlsx 导出";
  it.updatedAt = new Date().toISOString();
  saveIssues(env.env, doc);
  const changed = runWatch(env.env, ["poll", "--once"]);
  assert.equal(changed.status, 0, changed.stderr);
  assert.match(changed.stdout, /更新 fake-local:1001/);
  assert.match(changed.stdout, /待评判 2 个/);
  const blocked = runWatch(env.env, ["publish", T1]);
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /尚未评判为 auto（当前状态：待评判）/);
  const reask = runWatch(env.env, ["judge", T1, "--verdict", "needs-info"]);
  assert.equal(reask.status, 0, reask.stderr + reask.stdout);
  assert.equal(readComments(env.env).length, 2);
});

test("judge 需要合法判定与类别；非 auto 判定一律暂停", () => {
  const env = makeEnv();
  runWatch(env.env, ["poll", "--once"]);
  const bad = runWatch(env.env, ["judge", T1, "--verdict", "ship-it"]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /合法判定/);
  const badCat = runWatch(env.env, ["judge", T1, "--verdict", "auto", "--category", "whatever"]);
  assert.notEqual(badCat.status, 0);
  assert.match(badCat.stderr, /category 不合法/);
  const nm = runWatch(env.env, ["judge", T2, "--verdict", "not-mine"]);
  assert.equal(nm.status, 0, nm.stderr + nm.stdout);
  assert.match(nm.stdout, /已暂停，不会入队也不会回写/);
  assert.equal(readLedger(env.env).judged["fake-local:1002"].pauseReason, "not-mine");
  writeReport(env.env, report(), T2);
  const pub = runWatch(env.env, ["publish", T2]);
  assert.notEqual(pub.status, 0);
  assert.match(pub.stderr, /暂停状态（not-mine）/);
  const res = runWatch(env.env, ["resume", T2]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /重新进入待评判/);
  assert.equal(readLedger(env.env).judged["fake-local:1002"].verdict, null);
  const pub2 = runWatch(env.env, ["publish", T2]);
  assert.notEqual(pub2.status, 0);
  assert.match(pub2.stderr, /尚未评判为 auto/);
});

// ---------- P0-⑤ 回写真实性、幂等与修订 ----------

test("publish 校验报告结构，失败留痕；同内容不重发，变更发修订 v2", () => {
  const env = makeEnv();
  runWatch(env.env, ["poll", "--once"]);
  assert.equal(runWatch(env.env, ["judge", T1, "--verdict", "auto", "--category", "independent"]).status, 0);
  writeReport(env.env, "# 自检报告\n\n## 最终结论\n\n通过\n");
  const bad = runWatch(env.env, ["publish", T1]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /报告未通过发布校验/);
  const failed = readJson(path.join(env.taskDir(T1), "publish-failed.json"));
  assert.ok(failed && Array.isArray(failed.errors) && failed.errors.length >= 4);
  assert.equal(readComments(env.env).length, 0);
  assert.equal(readJson(path.join(env.taskDir(T1), "published.json")), null);

  writeReport(env.env, report());
  const first = runWatch(env.env, ["publish", T1]);
  assert.equal(first.status, 0, first.stderr + first.stdout);
  assert.match(first.stdout, /已回写 FAKE-1001/);
  let comments = readComments(env.env);
  assert.equal(comments.length, 1);
  assert.match(comments[0].body, /## 1\. 完成范围/);
  assert.doesNotMatch(comments[0].body, /修订 v/);
  let published = readJson(path.join(env.taskDir(T1), "published.json"));
  assert.equal(published.revision, 1);
  assert.equal(published.commentId, "1");
  const firstHash = published.reportHash;
  assert.equal(readJson(path.join(env.taskDir(T1), "publish-failed.json")), null);

  const dup = runWatch(env.env, ["publish", T1]);
  assert.equal(dup.status, 0, dup.stderr);
  assert.match(dup.stdout, /报告未变化，跳过回写/);
  assert.equal(readComments(env.env).length, 1);

  writeReport(env.env, report("通过", " 新增导出进度字段。"));
  const rev = runWatch(env.env, ["publish", T1]);
  assert.equal(rev.status, 0, rev.stderr + rev.stdout);
  comments = readComments(env.env);
  assert.equal(comments.length, 2);
  assert.ok(comments[1].body.startsWith("> 修订 v2：报告已更新，以下为最新版本。\n\n"));
  assert.match(comments[1].body, /新增导出进度字段/);
  published = readJson(path.join(env.taskDir(T1), "published.json"));
  assert.equal(published.revision, 2);
  assert.equal(published.commentId, "2");
  assert.notEqual(published.reportHash, firstHash);
  const dup2 = runWatch(env.env, ["publish", T1]);
  assert.equal(dup2.status, 0, dup2.stderr);
  assert.match(dup2.stdout, /报告未变化，跳过回写：FAKE-1001（v2）/);
  assert.equal(readComments(env.env).length, 2);
});

test("publish 回写调用失败时写 publish-failed.json 且不写 published.json，恢复后可重试", () => {
  const env = makeEnv();
  runWatch(env.env, ["poll", "--once"]);
  runWatch(env.env, ["judge", T1, "--verdict", "auto", "--category", "independent"]);
  writeReport(env.env, report());
  fs.mkdirSync(env.comments, { recursive: true }); // 让 fake 写评论时 EISDIR
  const bad = runWatch(env.env, ["publish", T1]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /EISDIR|回写调用失败/);
  const failed = readJson(path.join(env.taskDir(T1), "publish-failed.json"));
  assert.ok(failed && /^回写调用失败：/.test(failed.error));
  assert.equal(readJson(path.join(env.taskDir(T1), "published.json")), null);
  fs.rmSync(env.comments, { recursive: true, force: true });
  const ok = runWatch(env.env, ["publish", T1]);
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  assert.equal(readComments(env.env).length, 1);
  assert.equal(readJson(path.join(env.taskDir(T1), "publish-failed.json")), null);
  assert.equal(readJson(path.join(env.taskDir(T1), "published.json")).revision, 1);
});

test("只有最终结论为通过且显式配置时才自动流转，不通过绝不改状态", () => {
  const env = makeEnv({ transitionAfterDone: true, doneStatus: "Done" });
  runWatch(env.env, ["poll", "--once"]);
  runWatch(env.env, ["judge", T1, "--verdict", "auto", "--category", "independent"]);
  writeReport(env.env, report("不通过"));
  const r1 = runWatch(env.env, ["publish", T1]);
  assert.equal(r1.status, 0, r1.stderr + r1.stdout);
  assert.equal(issuesDoc(env.env).issues.find((x) => x.id === "1001").status, "Open");
  let published = readJson(path.join(env.taskDir(T1), "published.json"));
  assert.equal(published.verdict, "不通过");
  assert.equal(published.transition, undefined);
  assert.doesNotMatch(r1.stdout, /已自动流转/);
  writeReport(env.env, report("通过"));
  const r2 = runWatch(env.env, ["publish", T1]);
  assert.equal(r2.status, 0, r2.stderr + r2.stdout);
  assert.match(r2.stdout, /已自动流转 FAKE-1001 → Done/);
  assert.equal(issuesDoc(env.env).issues.find((x) => x.id === "1001").status, "Done");
  published = readJson(path.join(env.taskDir(T1), "published.json"));
  assert.equal(published.transition.to, "Done");
  assert.equal(published.revision, 2);
});

test("report 单任务可回退读 runs/<runSlug>/08-自检报告.md；report --all 扫队列；批量 publish 两处都认", () => {
  const env = makeEnv();
  runWatch(env.env, ["poll", "--once"]);
  for (const t of [T1, T2]) {
    runWatch(env.env, ["judge", t, "--verdict", "auto", "--category", "independent"]);
  }
  const runDirs = { [T1]: path.join(ROOT, "runs", "fake-local-fake-1001"), [T2]: path.join(ROOT, "runs", "fake-local-fake-1002") };
  for (const dir of Object.values(runDirs)) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "08-自检报告.md"), report());
  }
  try {
    const single = runWatch(env.env, ["report", T1]);
    assert.equal(single.status, 0, single.stderr + single.stdout);
    assert.match(single.stdout, /## 1\. 完成范围/);
    // report --all 只扫队列；把 T1 的报告复制进队列（08 阶段完成后的标准动作）
    fs.copyFileSync(path.join(runDirs[T1], "08-自检报告.md"), path.join(env.taskDir(T1), "report.md"));
    const all = runWatch(env.env, ["report", "--all"]);
    assert.equal(all.status, 0, all.stderr + all.stdout);
    assert.match(all.stdout, /共 1 份报告/);
    assert.match(all.stdout, /FAKE|fake-local\/fake-1001/);
    // T1 走队列 report.md，T2 没有复制但 runs 下已有 08 报告 → 批量 publish 两个都应发出
    const pub = runWatch(env.env, ["publish"]);
    assert.equal(pub.status, 0, pub.stderr + pub.stdout);
    assert.match(pub.stdout, /已回写 2 个任务/);
    assert.equal(readComments(env.env).length, 2);
    const again = runWatch(env.env, ["publish"]);
    assert.equal(again.status, 0, again.stderr + again.stdout);
    assert.match(again.stdout, /已回写 0 个任务/);
    assert.equal(readComments(env.env).length, 2);
  } finally {
    for (const dir of Object.values(runDirs)) {
      const rf = path.join(dir, "08-自检报告.md");
      if (fs.existsSync(rf)) fs.rmSync(rf, { force: true });
      try { fs.rmdirSync(dir); } catch { /* 目录非空则保留，不删除其他产物 */ }
    }
  }
});

// ---------- P1-⑧ brownfield 审批 ----------

test("brownfield 必须人工 approve --by 才能回写，审批人写入 published.json", () => {
  const env = makeEnv({ mode: "brownfield", requireApproval: true });
  const poll = runWatch(env.env, ["poll", "--once"]);
  assert.equal(poll.status, 0, poll.stderr);
  const meta = readJson(path.join(env.taskDir(T1), "meta.json"));
  assert.equal(meta.mode, "brownfield");
  const prompt = fs.readFileSync(path.join(env.taskDir(T1), "prompt.md"), "utf8");
  assert.match(prompt, /存量仓库改动（brownfield）/);
  assert.match(prompt, /approve/);
  assert.match(prompt, /不得 git commit \/ push \/ 切分支/);
  assert.match(prompt, /只改工作区文件/);
  runWatch(env.env, ["judge", T1, "--verdict", "auto", "--category", "needs-backend"]);
  writeReport(env.env, report());
  const blocked = runWatch(env.env, ["publish", T1]);
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /需要人工审批后才能回写/);
  assert.equal(readComments(env.env).length, 0);
  const noBy = runWatch(env.env, ["approve", T1]);
  assert.notEqual(noBy.status, 0);
  assert.match(noBy.stderr, /--by/);
  const ap = runWatch(env.env, ["approve", T1, "--by", "alice", "--note", "reviewed diff"]);
  assert.equal(ap.status, 0, ap.stderr + ap.stdout);
  assert.match(ap.stdout, /已记录人工审批：FAKE-1001 by alice/);
  const approval = readJson(path.join(env.taskDir(T1), "approval.json"));
  assert.equal(approval.by, "alice");
  assert.equal(approval.note, "reviewed diff");
  const pub = runWatch(env.env, ["publish", T1]);
  assert.equal(pub.status, 0, pub.stderr + pub.stdout);
  assert.equal(readJson(path.join(env.taskDir(T1), "published.json")).approvedBy, "alice");
  assert.equal(readComments(env.env).length, 1);
});

// ---------- P1-⑥⑦ 离开视野复查与暂停恢复 ----------

test("上游关闭自动暂停（closed_upstream），恢复前不得回写", () => {
  const env = makeEnv();
  runWatch(env.env, ["poll", "--once"]);
  runWatch(env.env, ["judge", T1, "--verdict", "auto", "--category", "independent"]);
  writeReport(env.env, report());
  const doc = issuesDoc(env.env);
  const it = doc.issues.find((x) => x.id === "1001");
  it.status = "Done";
  it.updatedAt = new Date().toISOString();
  saveIssues(env.env, doc);
  const poll = runWatch(env.env, ["poll", "--once"]);
  assert.equal(poll.status, 0, poll.stderr + poll.stdout);
  assert.match(poll.stdout, /本轮离开视野：closed_upstream fake-local:1001/);
  assert.match(poll.stdout, /已暂停 fake-local:1001（closed_upstream）/);
  const judged = readLedger(env.env).judged["fake-local:1001"];
  assert.equal(judged.paused, true);
  assert.equal(judged.pauseReason, "closed_upstream");
  assert.equal(judged.closedUpstream, true);
  const pub = runWatch(env.env, ["publish", T1]);
  assert.notEqual(pub.status, 0);
  assert.match(pub.stderr, /暂停状态（closed_upstream）/);
  assert.equal(readComments(env.env).length, 0);
  const again = runWatch(env.env, ["poll", "--once"]);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /已暂停 fake-local:1001（closed_upstream）/);
  const res = runWatch(env.env, ["resume", T1]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /已恢复 fake-local:1001/);
  assert.equal(readLedger(env.env).judged["fake-local:1001"].paused, false);
});

test("需求被改派给他人自动暂停（owner_dropped），人工 resume 后可继续", () => {
  const env = makeEnv();
  runWatch(env.env, ["poll", "--once"]);
  runWatch(env.env, ["judge", T2, "--verdict", "auto", "--category", "independent"]);
  writeReport(env.env, report(), T2);
  const doc = issuesDoc(env.env);
  const it = doc.issues.find((x) => x.id === "1002");
  it.assignee = "someone-else";
  it.updatedAt = new Date().toISOString();
  saveIssues(env.env, doc);
  const poll = runWatch(env.env, ["poll", "--once"]);
  assert.equal(poll.status, 0, poll.stderr + poll.stdout);
  assert.match(poll.stdout, /本轮离开视野：owner_dropped fake-local:1002/);
  assert.match(poll.stdout, /已暂停 fake-local:1002（owner_dropped）/);
  const judged = readLedger(env.env).judged["fake-local:1002"];
  assert.equal(judged.paused, true);
  assert.equal(judged.pauseReason, "owner_dropped");
  assert.equal(judged.ownerDropped, true);
  const pub = runWatch(env.env, ["publish", T2]);
  assert.notEqual(pub.status, 0);
  assert.match(pub.stderr, /暂停状态（owner_dropped）/);
  assert.equal(readComments(env.env).length, 0);
  const res = runWatch(env.env, ["resume", T2]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /已恢复 fake-local:1002/);
  const pub2 = runWatch(env.env, ["publish", T2]);
  assert.equal(pub2.status, 0, pub2.stderr + pub2.stdout);
  assert.equal(readComments(env.env).length, 1);
});

// ---------- P2-⑩ 到期视图 ----------

test("watch due 分四桶：已逾期未完成 / 已逾期待验收 / 临期 / 无截止，已完成不列入", () => {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const mk = (id, title, status, dueDate) => ({
    id, key: "DUE-" + id, title, url: "https://example.invalid/due/" + id, status, assignee: "dev01",
    updatedAt: iso(now - 3600000), labels: ["backend"], ...(dueDate ? { dueDate } : {}),
    body: "## 目标\n" + title + " 的验收说明。\n",
  });
  const issues = [
    mk("1", "已逾期未完成", "Open", iso(now - 86400000)),
    mk("2", "已逾期待验收", "待验收", iso(now - 2 * 86400000)),
    mk("3", "临期需求", "In Progress", iso(now + 2 * 86400000)),
    mk("4", "无截止需求", "Open"),
    mk("5", "已完成但有截止", "Done", iso(now - 3 * 86400000)),
  ];
  const env = makeEnv({}, { issues });
  const r = runWatch(env.env, ["due", "--json", "--within", "3d"]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const out = JSON.parse(r.stdout);
  assert.equal(out.withinMs, 3 * 86400000);
  assert.deepEqual(out.buckets.overdueOpen.map((x) => x.key), ["DUE-1"]);
  assert.deepEqual(out.buckets.overdueAcceptance.map((x) => x.key), ["DUE-2"]);
  assert.deepEqual(out.buckets.upcoming.map((x) => x.key), ["DUE-3"]);
  assert.deepEqual(out.buckets.noDue.map((x) => x.key), ["DUE-4"]);
  const text = runWatch(env.env, ["due"]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /## 已逾期未完成（1）/);
  assert.match(text.stdout, /## 已逾期待验收（1）/);
  assert.match(text.stdout, /## 临期（3d 内）（1）/);
  assert.match(text.stdout, /## 无截止（未完成）（1）/);
  assert.match(text.stdout, /合计 4 条未完成需求/);
  assert.doesNotMatch(text.stdout, /DUE-5/);
  const bad = runWatch(env.env, ["due", "--within", "soon"]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--within 不合法/);
});

// ---------- P2-⑪ 心跳与通知 ----------

test("每轮 poll 都写心跳（含零变化），webhook 用 env: 引用，notify 支持 dry-run 与真实发送", async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      received.push({ method: req.method, url: req.url, body: JSON.parse(body) });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{\"ok\":true}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const env = makeEnv({ notify: { webhooks: ["env:BP_TEST_HOOK"], timeoutMs: 5000 } });
    env.env.BP_TEST_HOOK = "http://127.0.0.1:" + port + "/hook";
    const r1 = await runWatchAsync(env.env, ["poll", "--once"]);
    assert.equal(r1.status, 0, r1.stderr + r1.stdout);
    assert.match(r1.stdout, /通知已发送：成功 1，失败 0/);
    assert.equal(received.length, 1);
    assert.equal(received[0].method, "POST");
    assert.equal(received[0].url, "/hook");
    assert.equal(received[0].body.event, "heartbeat");
    assert.equal(received[0].body.summary.created, 2);
    assert.match(received[0].body.text, /\[backend-pipeline\] heartbeat/);
    assert.equal(received[0].body.ok, true);
    const hb1 = readJson(env.env.BP_HEARTBEAT_FILE);
    assert.equal(hb1.mode, "poll");
    assert.equal(hb1.ok, true);
    assert.equal(hb1.summary.created, 2);
    assert.equal(hb1.summary.pending, 2);

    const r2 = await runWatchAsync(env.env, ["poll", "--once"]);
    assert.equal(r2.status, 0, r2.stderr + r2.stdout);
    assert.equal(received.length, 2, "零变化也要发心跳");
    assert.equal(received[1].body.summary.created, 0);
    assert.equal(received[1].body.summary.updated, 0);
    assert.equal(received[1].body.summary.pending, 2);
    const hb2 = readJson(env.env.BP_HEARTBEAT_FILE);
    assert.ok(Date.parse(hb2.at) >= Date.parse(hb1.at));
    assert.equal(hb2.summary.created, 0);

    const dry = await runWatchAsync(env.env, ["notify", "--dry-run"]);
    assert.equal(dry.status, 0, dry.stderr + dry.stdout);
    assert.match(dry.stdout, /dry-run：将通知 1 个通道/);
    assert.match(dry.stdout, /待评判 2/);
    assert.equal(received.length, 2, "dry-run 不能真的发请求");

    const real = await runWatchAsync(env.env, ["notify"]);
    assert.equal(real.status, 0, real.stderr + real.stdout);
    assert.match(real.stdout, /通知已发送：成功 1，失败 0/);
    assert.equal(received.length, 3);
    assert.equal(received[2].body.pending.length, 2);

    // 未配置任何通道时 notify 明确报错
    const env2 = makeEnv();
    const none = runWatch(env2.env, ["notify"]);
    assert.notEqual(none.status, 0);
    assert.match(none.stderr, /没有配置通知通道/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---------- P2-⑪ init-config 向导 ----------

test("watch init-config 按 kind 生成配置：密钥只写 env: 引用，已存在需 --force", () => {
  const env = makeEnv();
  const out = path.join(env.dir, "generated", "trackers.config.json");
  const r = runWatch(env.env, ["init-config", "--kind", "github", "--out", out]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /已写入配置/);
  const raw = fs.readFileSync(out, "utf8");
  const doc = JSON.parse(raw);
  assert.equal(doc.trackers.length, 1);
  assert.equal(doc.trackers[0].kind, "github");
  assert.match(doc.trackers[0].token, /^env:/);
  assert.equal(doc.automation.requireApproval, true);
  assert.equal(doc.automation.mode, "auto");
  assert.deepEqual(doc.automation.repos, []);
  assert.deepEqual(doc.automation.notify.webhooks, []);
  const again = runWatch(env.env, ["init-config", "--kind", "github", "--out", out]);
  assert.notEqual(again.status, 0);
  assert.match(again.stderr, /配置文件已存在/);
  const forced = runWatch(env.env, ["init-config", "--kind", "fake", "--out", out, "--force"]);
  assert.equal(forced.status, 0, forced.stderr + forced.stdout);
  const doc2 = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(doc2.trackers[0].kind, "fake");
  assert.ok(!path.isAbsolute(doc2.trackers[0].file), "fake 相对路径应相对输出配置目录");
  const unknown = runWatch(env.env, ["init-config", "--kind", "nope", "--out", path.join(env.dir, "x.json")]);
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /没有匹配的 tracker/);
});
