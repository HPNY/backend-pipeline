// 机器验证（bin/lib/verify.mjs）与 pipeline verify / run 分诊硬闸门的测试。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { discoverProject, execFileOf, verifyRun } from "../bin/lib/verify.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const PIPELINE = path.join(ROOT, "bin", "pipeline.mjs");
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, "pipeline.json"), "utf8"));

const NODE_OK = `node -e "console.log('step-ok')"`;
const NODE_FAIL = `node -e "console.error('boom-marker'); process.exit(3)"`;

/** 建临时 run 目录：.meta.json + 06-代码/<project> 下的 marker 文件。 */
function makeRun({ stack = "node-demo", project = "app", files = ["package.json"] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bp-verify-"));
  fs.writeFileSync(path.join(dir, ".meta.json"), JSON.stringify({ slug: "t", stack }));
  const proj = path.join(dir, "06-代码", project);
  fs.mkdirSync(proj, { recursive: true });
  for (const f of files) fs.writeFileSync(path.join(proj, f), "{}");
  return { dir, proj, cleanup: () => rmWithRetry(dir) };
}

/** Windows 上被超时杀死的 shell 留下的子进程可能短暂占用 cwd（EBUSY），删除时重试等待。 */
function rmWithRetry(target, tries = 60, waitMs = 100) {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < tries; i++) {
    try { fs.rmSync(target, { recursive: true, force: true }); return; }
    catch (err) { if (i === tries - 1) throw err; Atomics.wait(cell, 0, 0, waitMs); }
  }
}

/** 剥离 ANSI 颜色码后再做文本断言。 */
const plain = (s) => String(s ?? "").replace(/\x1b\[[0-9;]*m/g, "");

const demoConfig = (commands) => ({ verify: { "node-demo": { markers: ["package.json"], commands } } });
const silent = () => {};

// ---------- discoverProject ----------

test("discoverProject：在 06-代码 下找到含 marker 的工程目录，跳过 node_modules/target 等噪音", () => {
  const r = makeRun();
  try {
    fs.mkdirSync(path.join(r.dir, "06-代码", "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(r.dir, "06-代码", "node_modules", "pkg", "package.json"), "{}");
    fs.mkdirSync(path.join(r.dir, "06-代码", "app", "node_modules", "dep"), { recursive: true });
    fs.writeFileSync(path.join(r.dir, "06-代码", "app", "node_modules", "dep", "package.json"), "{}");
    fs.mkdirSync(path.join(r.dir, "06-代码", "app", "target"), { recursive: true });
    fs.writeFileSync(path.join(r.dir, "06-代码", "app", "target", "package.json"), "{}");
    const found = discoverProject(r.dir, ["package.json"]);
    assert.equal(found.dir, r.proj);
    assert.equal(found.hits.length, 1);
    assert.equal(found.hits[0].depth, 1);
  } finally { r.cleanup(); }
});

test("discoverProject：没有 marker 或没有 06-代码 时返回 null", () => {
  const r = makeRun({ files: ["readme.txt"] });
  try {
    const found = discoverProject(r.dir, ["package.json"]);
    assert.equal(found.dir, null);
    assert.deepEqual(found.hits, []);
  } finally { r.cleanup(); }
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "bp-verify-empty-"));
  try { assert.equal(discoverProject(empty, ["package.json"]).dir, null); } finally { fs.rmSync(empty, { recursive: true, force: true }); }
});

// ---------- verifyRun：成功 / 失败 / 超时 ----------

test("verifyRun 成功：逐条真实执行命令，写 ok:true 的机器记录（含退出码、耗时、输出摘要）", () => {
  const r = makeRun();
  try {
    const logs = [];
    const rec = verifyRun({ dir: r.dir, slug: "demo", config: demoConfig([
      { name: "first", cmd: NODE_OK, timeoutMs: 30000 },
      { name: "second", cmd: `node -e "console.log('second-ok')"`, timeoutMs: 30000 }
    ]), log: (l) => logs.push(l) });
    assert.equal(rec.ok, true);
    assert.equal(rec.schema, 1);
    assert.equal(rec.run, "demo");
    assert.equal(rec.stack, "node-demo");
    assert.equal(rec.projectDir, "06-代码/app");
    assert.equal(rec.commands.length, 2);
    assert.deepEqual(rec.commands.map((c) => c.name), ["first", "second"]);
    for (const c of rec.commands) {
      assert.equal(c.exitCode, 0);
      assert.equal(c.ok, true);
      assert.equal(c.timedOut, false);
      assert.equal(c.error, null);
      assert.ok(c.durationMs >= 0);
    }
    assert.match(rec.commands[0].outputTail, /step-ok/);
    assert.match(rec.commands[1].outputTail, /second-ok/);
    assert.ok(rec.startedAt && rec.verifiedAt);
    // 落盘的记录与返回值一致，且路径固定为 07-验证记录.exec.json
    const onDisk = JSON.parse(fs.readFileSync(execFileOf(r.dir), "utf8"));
    assert.deepEqual(onDisk, rec);
    assert.ok(logs.some((l) => /已写入/.test(l)));
  } finally { r.cleanup(); }
});

test("verifyRun 失败：退出码非 0 记为 ok:false 并停止后续命令，但仍写记录", () => {
  const r = makeRun();
  try {
    const rec = verifyRun({ dir: r.dir, slug: "demo", config: demoConfig([
      { name: "broken", cmd: NODE_FAIL, timeoutMs: 30000 },
      { name: "never", cmd: NODE_OK, timeoutMs: 30000 }
    ]), log: silent });
    assert.equal(rec.ok, false);
    assert.equal(rec.commands.length, 1);
    assert.equal(rec.commands[0].name, "broken");
    assert.equal(rec.commands[0].exitCode, 3);
    assert.equal(rec.commands[0].ok, false);
    assert.match(rec.commands[0].outputTail, /boom-marker/);
    const onDisk = JSON.parse(fs.readFileSync(execFileOf(r.dir), "utf8"));
    assert.equal(onDisk.ok, false);
    assert.equal(onDisk.commands.length, 1);
  } finally { r.cleanup(); }
});

test("verifyRun 超时：timedOut:true、ok:false，不把超时当通过", () => {
  const r = makeRun();
  try {
    const rec = verifyRun({ dir: r.dir, slug: "demo", config: demoConfig([
      { name: "slow", cmd: `node -e "setTimeout(() => {}, 1500)"`, timeoutMs: 250 },
      { name: "never", cmd: NODE_OK, timeoutMs: 30000 }
    ]), log: silent });
    assert.equal(rec.ok, false);
    assert.equal(rec.commands.length, 1);
    assert.equal(rec.commands[0].timedOut, true);
    assert.equal(rec.commands[0].ok, false);
    assert.notEqual(rec.commands[0].exitCode, 0);
  } finally { r.cleanup(); }
});

test("verifyRun 输出摘要只保留末尾 4000 字符", () => {
  const r = makeRun();
  try {
    const rec = verifyRun({ dir: r.dir, slug: "demo", config: demoConfig([
      { name: "noisy", cmd: `node -e "console.log('HEAD-' + 'x'.repeat(9000) + '-TAIL')"`, timeoutMs: 30000 }
    ]), log: silent });
    assert.equal(rec.ok, true);
    assert.equal(rec.commands[0].outputTail.length, 4000);
    assert.match(rec.commands[0].outputTail, /-TAIL$/);
    assert.ok(!rec.commands[0].outputTail.includes("HEAD-"));
  } finally { r.cleanup(); }
});

test("verifyRun 错误：栈未声明验证命令、找不到工程、多个同级候选需 --cwd、--cwd 不存在", () => {
  const r = makeRun({ stack: "generic" });
  try {
    assert.throws(() => verifyRun({ dir: r.dir, slug: "demo", config: CONFIG, log: silent }), /没有在 pipeline\.json 的 verify 中声明验证命令/);
  } finally { r.cleanup(); }

  const none = makeRun({ files: ["readme.txt"] });
  try {
    assert.throws(() => verifyRun({ dir: none.dir, slug: "demo", config: demoConfig([{ name: "a", cmd: NODE_OK }]), log: silent }), /找不到含 package\.json 的工程目录/);
  } finally { none.cleanup(); }

  const two = makeRun({ project: "a" });
  try {
    fs.mkdirSync(path.join(two.dir, "06-代码", "b"), { recursive: true });
    fs.writeFileSync(path.join(two.dir, "06-代码", "b", "package.json"), "{}");
    assert.throws(() => verifyRun({ dir: two.dir, slug: "demo", config: demoConfig([{ name: "a", cmd: NODE_OK }]), log: silent }), /找到多个同级的候选工程，请用 --cwd 指定/);
    const rec = verifyRun({ dir: two.dir, slug: "demo", cwd: "06-代码/b", config: demoConfig([{ name: "a", cmd: NODE_OK }]), log: silent });
    assert.equal(rec.ok, true);
    assert.equal(rec.projectDir, "06-代码/b");
    assert.throws(() => verifyRun({ dir: two.dir, slug: "demo", cwd: "06-代码/nope", config: demoConfig([{ name: "a", cmd: NODE_OK }]), log: silent }), /--cwd 指向的目录不存在/);
  } finally { two.cleanup(); }
});

// ---------- BP_MAVEN：spring-boot 栈用指定 maven 可执行文件替换 mvn ----------

function fakeMaven(dir) {
  if (process.platform === "win32") {
    const file = path.join(dir, "fake-mvn.cmd");
    fs.writeFileSync(file, "@echo off\r\necho FAKE-MVN %*\r\nexit /b %FAKE_EXIT%\r\n");
    return file;
  }
  const file = path.join(dir, "fake-mvn.sh");
  fs.writeFileSync(file, "#!/bin/sh\necho \"FAKE-MVN $*\"\nexit \"${FAKE_EXIT:-0}\"\n");
  fs.chmodSync(file, 0o755);
  return file;
}

test("verifyRun：spring-boot 栈用 BP_MAVEN 指定的可执行文件执行声明的 mvn 命令，退出码如实落盘", () => {
  const r = makeRun({ stack: "spring-boot", files: ["pom.xml"] });
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "bp-fakemvn-"));
  try {
    const mvn = fakeMaven(bin);
    const config = { verify: { "spring-boot": { markers: ["pom.xml"], commands: [{ name: "test", cmd: "mvn -q test", timeoutMs: 30000 }] } } };
    const ok = verifyRun({ dir: r.dir, slug: "sb", config, env: { ...process.env, BP_MAVEN: mvn, FAKE_EXIT: "0" }, log: silent });
    assert.equal(ok.ok, true);
    assert.equal(ok.commands[0].exitCode, 0);
    assert.match(ok.commands[0].cmd, /fake-mvn/);
    assert.match(ok.commands[0].outputTail, /FAKE-MVN -q test/);
    const bad = verifyRun({ dir: r.dir, slug: "sb", config, env: { ...process.env, BP_MAVEN: mvn, FAKE_EXIT: "5" }, log: silent });
    assert.equal(bad.ok, false);
    assert.equal(bad.commands[0].exitCode, 5);
    assert.match(bad.commands[0].outputTail, /FAKE-MVN -q test/);
    const onDisk = JSON.parse(fs.readFileSync(execFileOf(r.dir), "utf8"));
    assert.equal(onDisk.ok, false);
  } finally { r.cleanup(); fs.rmSync(bin, { recursive: true, force: true }); }
});

// ---------- CLI：verify 子命令 ----------

function runPipeline(args, env = process.env) {
  return spawnSync(process.execPath, [PIPELINE, ...args], { cwd: ROOT, env, encoding: "utf8", timeout: 120000 });
}

const RUN_SLUG = "zz-verify-cli-" + process.pid;

test("pipeline verify CLI：真实执行并写 exec 记录；失败退出码 1；未声明栈报错", () => {
  const dir = path.join(ROOT, "runs", RUN_SLUG);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, "06-代码", "app"), { recursive: true });
  fs.writeFileSync(path.join(dir, "06-代码", "app", "pom.xml"), "<project/>");
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "bp-fakemvn-"));
  try {
    fs.writeFileSync(path.join(dir, ".meta.json"), JSON.stringify({ slug: RUN_SLUG, stack: "spring-boot" }));
    const mvn = fakeMaven(bin);
    const ok = runPipeline(["verify", RUN_SLUG], { ...process.env, BP_MAVEN: mvn, FAKE_EXIT: "0" });
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);
    assert.match(plain(ok.stdout), /验证通过：1 条命令全部退出码 0/);
    const rec = JSON.parse(fs.readFileSync(path.join(dir, "07-验证记录.exec.json"), "utf8"));
    assert.equal(rec.ok, true);
    assert.equal(rec.run, RUN_SLUG);
    assert.equal(rec.stack, "spring-boot");
    assert.equal(rec.commands[0].exitCode, 0);
    assert.match(rec.commands[0].outputTail, /FAKE-MVN -q test/);

    const bad = runPipeline(["verify", RUN_SLUG], { ...process.env, BP_MAVEN: mvn, FAKE_EXIT: "5" });
    assert.equal(bad.status, 1);
    assert.match(plain(bad.stderr + bad.stdout), /验证未通过：请修复后重新执行 verify，不要手改机器记录/);
    const rec2 = JSON.parse(fs.readFileSync(path.join(dir, "07-验证记录.exec.json"), "utf8"));
    assert.equal(rec2.ok, false);
    assert.equal(rec2.commands[0].exitCode, 5);

    fs.writeFileSync(path.join(dir, ".meta.json"), JSON.stringify({ slug: RUN_SLUG, stack: "generic" }));
    const undeclared = runPipeline(["verify", RUN_SLUG]);
    assert.equal(undeclared.status, 1);
    assert.match(undeclared.stderr, /没有在 pipeline\.json 的 verify 中声明验证命令/);

    const missing = runPipeline(["verify"]);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /verify <slug>/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(bin, { recursive: true, force: true }); }
});

// ---------- CLI：run 的分诊硬闸门 ----------

const RUN_TRIAGE = "zz-triage-cli-" + process.pid;

const autoMd = [
  "# 需求分诊：示例", "", "## 1. 分诊结论", "", "| 判定 | 类别 | 一句话理由 |", "| --- | --- | --- |", "| auto | independent | 需求边界清晰 |", "",
  "## 2. 缺口清单", "", "| 编号 | 缺口 | 证据 | 找谁确认 | 是否阻塞 | 对实现的影响 |", "| --- | --- | --- | --- | --- | --- |", "| G-01 | 导出格式 | 原文未约定 | 需求提出人 | 否 | 采用 CSV |", "",
  "## 3. 取证记录", "", "| 序号 | 来源 | 取证方式（可复现） | 结论 |", "| --- | --- | --- | --- |", "| 1 | 原文 | 阅读 00-需求原文.md | 边界清晰 |", "",
  "## 4. 下一步", "", "进入 01 需求澄清。", ""
].join("\n");
const autoJson = JSON.stringify({
  verdict: "auto", category: "independent", reason: "需求边界清晰可直接实现",
  gaps: [{ id: "G-01", item: "导出格式", evidence: "原文未约定", whoCanAnswer: "需求提出人", blocking: false, impact: "采用 CSV" }], evidence: []
}, null, 2);

function writeTriage(dir, verdict) {
  if (verdict === "auto") {
    fs.writeFileSync(path.join(dir, "00a-分诊.md"), autoMd);
    fs.writeFileSync(path.join(dir, "triage.json"), autoJson);
    return;
  }
  // needs-info：一项阻塞缺口 + 待确认清单
  const md = autoMd.replace("| auto | independent |", "| needs-info | needs-backend |").replace("| 否 | 采用 CSV |", "| 是 | 导出格式未定无法实现 |");
  fs.writeFileSync(path.join(dir, "00a-分诊.md"), md);
  const j = JSON.parse(autoJson);
  j.verdict = "needs-info"; j.category = "needs-backend"; j.gaps[0].blocking = true; j.gaps[0].impact = "导出格式未定无法实现";
  fs.writeFileSync(path.join(dir, "triage.json"), JSON.stringify(j, null, 2));
  fs.writeFileSync(path.join(dir, "pending-questions.md"), "1. 导出文件采用 CSV 还是 Excel？请需求提出人确认。");
}

test("pipeline run CLI：00a 未分诊或 needs-info 时拦截 01–08；auto 通过后才渲染提示词", () => {
  const dir = path.join(ROOT, "runs", RUN_TRIAGE);
  fs.rmSync(dir, { recursive: true, force: true });
  try {
    const init = runPipeline(["init", RUN_TRIAGE, "--req", path.join(ROOT, "examples", "requirements", "order-center.md"), "--stack", "spring-boot"]);
    assert.equal(init.status, 0, init.stderr + init.stdout);

    // 1) 什么都没做：被 g00a 拦截
    const before = runPipeline(["run", RUN_TRIAGE, "01"]);
    assert.equal(before.status, 1);
    assert.match(before.stderr, /00a 分诊闸门尚未通过，不能进入阶段 01/);
    assert.equal(fs.existsSync(path.join(dir, ".prompts", "01-需求澄清与验收标准.md")), false);
    // 00 与 00a 自身仍可渲染
    const s00 = runPipeline(["run", RUN_TRIAGE, "00"]);
    assert.equal(s00.status, 0, s00.stderr);
    assert.match(s00.stdout, /阶段 00/);

    // 2) needs-info：闸门本身通过，但硬闸门拒绝进入 01–08
    writeTriage(dir, "needs-info");
    const check = runPipeline(["check", RUN_TRIAGE, "00a"]);
    assert.equal(check.status, 0, check.stderr + check.stdout);
    for (const st of ["01", "06", "08"]) {
      const blocked = runPipeline(["run", RUN_TRIAGE, st]);
      assert.equal(blocked.status, 1, "needs-info 时阶段 " + st + " 不应放行");
      assert.match(blocked.stderr, /不是 auto：流水线停在 00a，不能进入阶段/);
    }

    // 3) auto：放行并写出提示词文件
    writeTriage(dir, "auto");
    const check2 = runPipeline(["check", RUN_TRIAGE, "00a"]);
    assert.equal(check2.status, 0, check2.stderr + check2.stdout);
    const ok = runPipeline(["run", RUN_TRIAGE, "01"]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /阶段 01 · 需求澄清/);
    assert.ok(fs.existsSync(path.join(dir, ".prompts", "01-需求澄清与验收标准.md")));
    const prompt = fs.readFileSync(path.join(dir, ".prompts", "01-需求澄清与验收标准.md"), "utf8");
    assert.match(prompt, /00a · 需求分诊与可执行性判定/);
    assert.match(prompt, /标明级别（阻塞 \/ 非阻塞）/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
