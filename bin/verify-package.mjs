#!/usr/bin/env node
// 校验包完整性：按 MANIFEST.json 的 sha256 逐个文件比对。
// 用法：node bin/verify-package.mjs
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const manifestPath = path.join(ROOT, "MANIFEST.json");

if (!fs.existsSync(manifestPath)) {
  console.error("找不到 MANIFEST.json，无法校验。");
  process.exit(1);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const targets = (manifest.files ?? []).filter((e) => e.path !== "MANIFEST.json");
let ok = 0;
const bad = [];
for (const entry of targets) {
  if (entry.path === "MANIFEST.json") continue; // 自身无法自校验
  const abs = path.join(ROOT, entry.path);
  if (!fs.existsSync(abs)) { bad.push("缺失  " + entry.path); continue; }
  const buf = fs.readFileSync(abs);
  const sum = crypto.createHash("sha256").update(buf).digest("hex");
  if (sum !== entry.sha256) bad.push("不匹配 " + entry.path);
  else ok++;
}

console.log("包名    " + manifest.name);
console.log("版本    " + manifest.version);
console.log("生成于  " + manifest.generatedAt);
console.log("校验    " + ok + " / " + targets.length + " 个文件一致");
if (bad.length) {
  console.log("");
  console.log("以下文件有问题：");
  for (const b of bad) console.log("  " + b);
  process.exit(1);
}
console.log("完整性校验通过。");
