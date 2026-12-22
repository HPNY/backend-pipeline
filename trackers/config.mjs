//
// 读取 trackers.config.json，支持 env:NAME 形式的凭证引用。
// 凭证不进仓库：配置文件本身在 .gitignore 里，只提交 example。
//

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, "..");
export const CONFIG_FILE = process.env.BP_TRACKER_CONFIG
  ? path.resolve(process.env.BP_TRACKER_CONFIG)
  : path.join(ROOT, "trackers.config.json");

export function resolveValue(v) {
  if (typeof v !== "string") return v;
  if (v.startsWith("env:")) {
    const name = v.slice(4).trim();
    const val = process.env[name];
    if (!val) throw new Error("环境变量 " + name + " 未设置（配置文件里写的是 " + v + "）");
    return val;
  }
  return v;
}

/** 深度解析 env: 引用，只处理字符串叶子。 */
export function resolveEnv(node, trail = "") {
  if (Array.isArray(node)) return node.map((x, i) => resolveEnv(x, trail + "[" + i + "]"));
  if (node && typeof node === "object") {
    const out = {};
    for (const [k, v] of Object.entries(node)) out[k] = resolveEnv(v, trail ? trail + "." + k : k);
    return out;
  }
  return resolveValue(node);
}

export function loadConfig(file = CONFIG_FILE) {
  if (!fs.existsSync(file)) {
    const err = new Error("找不到配置文件 " + file + "。复制 trackers.config.example.json 并填入凭证。");
    err.code = "ENOENT_CONFIG";
    throw err;
  }
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(raw.trackers) || raw.trackers.length === 0) {
    throw new Error("配置里没有 trackers 数组");
  }
  // 相对路径按配置文件所在目录解析，避免换个 cwd 就找不到 fake-issues.json 这类本地文件
  const baseDir = path.dirname(path.resolve(file));
  const abs = (v) => (typeof v === "string" && v && !path.isAbsolute(v) ? path.resolve(baseDir, v) : v);
  const withPaths = (t) => {
    const out = { ...t };
    for (const k of ["file", "commentsFile"]) if (k in out) out[k] = abs(out[k]);
    return out;
  };
  const seen = new Set();
  const trackers = raw.trackers.map((t, i) => {
    if (!t.kind) throw new Error("trackers[" + i + "] 缺少 kind");
    const name = t.name ?? t.kind;
    if (seen.has(name)) throw new Error("tracker 名重复：" + name);
    seen.add(name);
    return withPaths({ ...resolveEnv(t), name });
  });
  // 顶层铺开 raw，watch.mjs 直接读 cfg.poll / cfg.automation，不必再绕 raw。
  return { ...raw, defaults: withPaths(resolveEnv(raw.defaults ?? {})), trackers, raw };
}

export function pickTrackers(all, name) {
  if (!name) return all;
  const hit = all.filter((t) => t.name === name || t.kind === name);
  if (hit.length === 0) throw new Error("没有名为 " + name + " 的 tracker。已配置：" + all.map((t) => t.name).join(", "));
  return hit;
}
