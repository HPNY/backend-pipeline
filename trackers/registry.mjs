//
// 适配器注册表。按 kind 动态加载 trackers/adapters/<kind>.mjs。
//

import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateAdapter, validateInstance, capabilitiesOf } from "./lib/contract.mjs";

// Windows 上 new URL(import.meta.url).pathname 会得到 "/C:/..."，
// 再 path.resolve 就变成 "C:\C:\..." 这种双盘符路径，必须用 fileURLToPath。
const ADAPTER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "adapters");
const cache = new Map();

/** 内置 kind 列表，用于错误提示和文档生成。 */
export const KINDS = [
  "jira",
  "github",
  "gitlab",
  "linear",
  "tapd",
  "zentao",
  "feishu-project",
  "notion",
  "fake",
];

export async function loadAdapter(kind) {
  if (cache.has(kind)) return cache.get(kind);
  let mod;
  try {
    mod = await import(pathToFileURL(path.join(ADAPTER_DIR, kind + ".mjs")).href);
  } catch (e) {
    const err = new Error("加载适配器失败 " + kind + "：" + (e?.message ?? e) + "。支持的 kind：" + KINDS.join(", "));
    err.cause = e;
    throw err;
  }
  const adapter = mod.adapter ?? mod.default;
  const errs = validateAdapter(kind, adapter);
  if (errs.length) throw new Error("适配器 " + kind + " 不符合契约：" + errs.join("；"));
  cache.set(kind, adapter);
  return adapter;
}

/** 按配置实例化一个 tracker，并校验实例真的实现了声明的能力。 */
export async function createTracker(cfg, log = () => {}) {
  const adapter = await loadAdapter(cfg.kind);
  let instance;
  try {
    instance = adapter.create(cfg, log);
  } catch (e) {
    throw new Error("实例化适配器 " + cfg.kind + " 失败：" + (e?.message ?? e));
  }
  const errs = validateInstance(cfg.kind, instance, adapter);
  if (errs.length) throw new Error("适配器 " + cfg.kind + " 实例不符合契约：" + errs.join("；"));
  return instance;
}

export { capabilitiesOf };
