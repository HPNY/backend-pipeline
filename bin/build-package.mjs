#!/usr/bin/env node
// 生成 MANIFEST.json 与 dist/ 分发包（zip / tar.gz / SHA256SUMS）。
// 用法：node bin/build-package.mjs
// 依赖：Node >= 20；tar.gz 需要系统 tar（Windows 10+ 自带 bsdtar）。zip 由本脚本直接写出，不依赖外部 zip 工具。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const NAME = pkg.name;
const VERSION = pkg.version;
const TOP = NAME + "-" + VERSION;
const DIST = path.join(ROOT, "dist");

const EXCLUDE_DIRS = new Set([".git", "dist", "runs", "queue", "node_modules", ".idea", ".vscode"]);
const EXCLUDE_FILES = new Set(["MANIFEST.json", "trackers.config.json", ".DS_Store", "Thumbs.db"]);

function walk(dir, rel, out) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? rel + "/" + ent.name : ent.name;
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (EXCLUDE_DIRS.has(ent.name)) continue;
      walk(abs, r, out);
    } else if (ent.isFile()) {
      if (EXCLUDE_FILES.has(ent.name) || /\.log$/i.test(ent.name)) continue;
      out.push(r);
    }
  }
  return out;
}

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
const files = walk(ROOT, "", []).sort();
const entries = files.map((rel) => {
  const buf = fs.readFileSync(path.join(ROOT, rel));
  return { path: rel, bytes: buf.length, sha256: sha256(buf) };
});
const manifest = { name: NAME, version: VERSION, generatedAt: new Date().toISOString(), files: entries };
const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
fs.writeFileSync(path.join(ROOT, "MANIFEST.json"), manifestBuf);

// ---- 纯 Node 写 zip（deflate，UTF-8 文件名，固定时间戳便于复现）----
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

function buildZip(items) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of items) {
    const nameBuf = Buffer.from(name, "utf8");
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, body);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(0x031e, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(DOS_TIME, 12);
    cd.writeUInt16LE(DOS_DATE, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);
    offset += local.length + nameBuf.length + body.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(items.length, 8);
  end.writeUInt16LE(items.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, centralBuf, end]);
}

// ---- 落盘 dist ----
fs.mkdirSync(DIST, { recursive: true });
const stage = path.join(DIST, ".stage-" + process.pid);
fs.rmSync(stage, { recursive: true, force: true });
const topDir = path.join(stage, TOP);
fs.mkdirSync(topDir, { recursive: true });
const zipItems = [];
for (const e of entries) {
  const abs = path.join(ROOT, e.path);
  const dest = path.join(topDir, ...e.path.split("/"));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(abs, dest);
  zipItems.push({ name: TOP + "/" + e.path, data: fs.readFileSync(abs) });
}
fs.writeFileSync(path.join(topDir, "MANIFEST.json"), manifestBuf);
zipItems.push({ name: TOP + "/MANIFEST.json", data: manifestBuf });

const zipFile = path.join(DIST, TOP + ".zip");
fs.writeFileSync(zipFile, buildZip(zipItems));

const tgzFile = path.join(DIST, TOP + ".tar.gz");
const tar = spawnSync("tar", ["-czf", tgzFile, "-C", stage, TOP], { stdio: "inherit" });
fs.rmSync(stage, { recursive: true, force: true });
if (tar.error || tar.status !== 0) {
  console.error("tar 打包失败：" + (tar.error ? tar.error.message : "exit " + tar.status));
  process.exit(1);
}

const sums = [zipFile, tgzFile].map((f) => sha256(fs.readFileSync(f)) + "  " + path.basename(f)).join("\n") + "\n";
fs.writeFileSync(path.join(DIST, "SHA256SUMS"), sums, "utf8");

console.log("包名    " + NAME);
console.log("版本    " + VERSION);
console.log("文件    " + entries.length + " 个（另含 MANIFEST.json）");
console.log("清单    " + path.relative(process.cwd(), path.join(ROOT, "MANIFEST.json")));
for (const f of [zipFile, tgzFile, path.join(DIST, "SHA256SUMS")]) {
  console.log("产出    " + path.relative(process.cwd(), f) + "  " + fs.statSync(f).size + " bytes");
}
