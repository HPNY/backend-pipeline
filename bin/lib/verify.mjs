// 机器验证：真实执行栈声明的构建/测试命令，并把不可手改的原始结果写入
// 07-验证记录.exec.json。g07 在存在该文件时以它为准，文字记录不再能单独放行。
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const SKIP_DIRS = new Set(["node_modules", "target", ".git", "dist", "build", ".idea", ".gradle", "coverage"]);

/** 在 runs/<slug>/06-代码 下寻找含 markers 文件（如 pom.xml）的工程目录；取最浅的一层，避免多模块子模块干扰。 */
export function discoverProject(runDir, markers = []) {
  const base = path.join(runDir, "06-代码");
  if (!fs.existsSync(base)) return { dir: null, hits: [] };
  const hits = [];
  const walk = (d, depth) => {
    const has = markers.some((m) => fs.existsSync(path.join(d, m)));
    if (has) { hits.push({ dir: d, depth }); return; }
    if (depth >= 4) return;
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || SKIP_DIRS.has(e.name)) continue;
      walk(path.join(d, e.name), depth + 1);
    }
  };
  walk(base, 0);
  hits.sort((a, b) => a.depth - b.depth || a.dir.localeCompare(b.dir));
  return { dir: hits[0]?.dir ?? null, hits };
}

export function execFileOf(runDir) {
  return path.join(runDir, "07-验证记录.exec.json");
}

/** 执行验证命令并落盘 exec 记录。配置/目录错误抛异常；命令失败返回 ok:false 的记录。 */
export function verifyRun({ dir, slug, config, cwd, env = process.env, log = console.log }) {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, ".meta.json"), "utf8"));
  const stack = meta.stack ?? "generic";
  const spec = config.verify?.[stack];
  if (!spec || !Array.isArray(spec.commands) || !spec.commands.length) {
    throw new Error(`栈 ${stack} 没有在 pipeline.json 的 verify 中声明验证命令，无法自动验证；请手动执行并把结果写入 07-验证记录.md`);
  }
  let projectDir = null;
  if (cwd) {
    const abs = path.resolve(dir, String(cwd));
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error("--cwd 指向的目录不存在：" + abs);
    projectDir = abs;
  } else {
    const found = discoverProject(dir, spec.markers ?? []);
    if (!found.dir) throw new Error("在 " + path.join(dir, "06-代码") + " 下找不到含 " + (spec.markers ?? []).join(" / ") + " 的工程目录，无法验证");
    const top = found.hits.filter((h) => h.depth === found.hits[0].depth);
    if (top.length > 1) throw new Error("找到多个同级的候选工程，请用 --cwd 指定：\n  " + top.map((h) => path.relative(dir, h.dir)).join("\n  "));
    projectDir = found.dir;
  }
  const record = {
    schema: 1,
    run: slug,
    stack,
    projectDir: path.relative(dir, projectDir).split(path.sep).join("/") || ".",
    startedAt: new Date().toISOString(),
    verifiedAt: null,
    ok: false,
    commands: []
  };
  log("verify " + slug + "  [" + stack + "]  " + record.projectDir);
  let allOk = true;
  for (const cdef of spec.commands) {
    let command = String(cdef.cmd);
    if (stack === "spring-boot" && env.BP_MAVEN && /^mvn(\.cmd)?\b/.test(command)) {
      command = command.replace(/^mvn(\.cmd)?/, '"' + env.BP_MAVEN + '"');
    }
    const timeoutMs = Number(cdef.timeoutMs ?? 600000);
    const t0 = Date.now();
    const res = spawnSync(command, {
      cwd: projectDir,
      shell: true,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...env, CI: "true", NO_COLOR: "1" },
      windowsHide: true
    });
    const durationMs = Date.now() - t0;
    const timedOut = Boolean(res.error && res.error.code === "ETIMEDOUT");
    const exitCode = typeof res.status === "number" ? res.status : -1;
    const out = ((res.stdout ?? "") + (res.stderr ?? "")).trim();
    const ok = exitCode === 0 && !timedOut && !res.error;
    record.commands.push({
      name: cdef.name ?? command,
      cmd: command,
      exitCode,
      ok,
      timedOut,
      durationMs,
      signal: res.signal ?? null,
      error: res.error ? String(res.error.message ?? res.error) : null,
      outputTail: out.slice(-4000)
    });
    log((ok ? "OK   " : "FAIL ") + String(cdef.name ?? command).padEnd(10) + " " + command + "  exit " + exitCode + "  " + durationMs + "ms");
    if (!ok) {
      allOk = false;
      const tail = out.slice(-1500);
      if (tail) log(tail.split(/\r?\n/).map((l) => "      " + l).join("\n"));
      break;
    }
  }
  record.ok = allOk && record.commands.length > 0;
  record.verifiedAt = new Date().toISOString();
  fs.writeFileSync(execFileOf(dir), JSON.stringify(record, null, 2) + "\n");
  log("已写入 " + execFileOf(dir));
  return record;
}
