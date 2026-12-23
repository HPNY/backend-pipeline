// 评判台账：把「平台上看到了什么」与「agent 评判/处理到哪一步」分开记录。
//
//   snapshots.json —— 平台需求快照：每条需求最后一次见到的指纹与状态。
//   judged.json    —— 评判账本：agent 显式 judge 之后才推进的进度。
//
// 核心纪律：扫描过 ≠ 评判过。poll 只更新快照；只有 judge / pause / resume 才写账本。
// 这样 agent 崩溃或还没被拉起时，需求会一直留在「待评判」里，不会被水位线吞掉。

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function sha256Hex(text) {
  return crypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

function sha1Hex(text) {
  return crypto.createHash("sha1").update(String(text ?? ""), "utf8").digest("hex");
}

/**
 * 需求指纹：状态、状态原文、更新时间、评论数、正文摘要。
 * 任何一项变化都会得到不同的 16 位指纹；poll 据此判断「平台上的需求变了」。
 */
export function fingerprint(issue) {
  const raw = issue?.raw ?? {};
  let desc = issue?.description ?? raw.description ?? raw.body ?? "";
  if (desc && typeof desc === "object") desc = JSON.stringify(desc);
  const parts = [
    issue?.status ?? "",
    issue?.vStatus ?? "",
    issue?.updatedAt ?? "",
    issue?.commentCount ?? "",
    sha1Hex(String(desc ?? "")).slice(0, 8),
  ];
  return sha256Hex(parts.join("|")).slice(0, 16);
}

export function ledgerPaths(dir) {
  return {
    dir,
    snapshots: path.join(dir, "snapshots.json"),
    judged: path.join(dir, "judged.json"),
  };
}

function readStrict(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  const text = fs.readFileSync(file, "utf8");
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : fallback;
  } catch (err) {
    throw new Error("台账文件损坏，拒绝继续（避免覆盖丢失）：" + file + " — " + (err?.message ?? err));
  }
}

/**
 * 读取台账。若 snapshots.json 还不存在而旧版 .tracker-state.json 存在，
 * 只把旧水位线迁移为快照（fp 标记为 legacy），不写 judged：
 * 旧任务会重新进入「待评判」再走一次分诊，宁可多问一次，也不吞掉任何一条需求。
 */
export function loadLedger(dir, opts = {}) {
  const files = ledgerPaths(dir);
  const hadSnapshots = fs.existsSync(files.snapshots);
  const ledger = { snapshots: {}, judged: {}, migrated: false };
  if (hadSnapshots) {
    ledger.snapshots = readStrict(files.snapshots, {});
    ledger.judged = readStrict(files.judged, {});
    return ledger;
  }
  const legacyFile = opts.legacyFile;
  if (legacyFile && fs.existsSync(legacyFile)) {
    const legacy = readStrict(legacyFile, {});
    for (const [key, v] of Object.entries(legacy)) {
      if (!v || typeof v !== "object") continue;
      ledger.snapshots[key] = {
        fp: "legacy",
        updatedAt: v.updatedAt ?? null,
        status: null,
        statusCategory: null,
        vStatus: null,
        commentCount: null,
        dueDate: null,
        priority: null,
        slug: v.slug ?? key.split(":")[1] ?? "",
        tracker: v.tracker ?? key.split(":")[0] ?? "",
        title: v.title ?? "",
        assignee: null,
        firstSeenAt: v.enqueuedAt ?? null,
        lastSeenAt: v.enqueuedAt ?? null,
        legacy: true,
      };
      ledger.migrated = true;
    }
  }
  return ledger;
}

export function saveLedger(dir, ledger) {
  fs.mkdirSync(dir, { recursive: true });
  const files = ledgerPaths(dir);
  fs.writeFileSync(files.snapshots, JSON.stringify(ledger.snapshots ?? {}, null, 2) + "\n");
  fs.writeFileSync(files.judged, JSON.stringify(ledger.judged ?? {}, null, 2) + "\n");
}

/**
 * 一条需求当前的处理状态（相对最新快照）：
 *   pending —— 没有评判记录，或评判记录对应的是旧指纹（需求变了要重新评判）
 *   paused  —— 已评判且被暂停（待确认 / 阻塞 / 不归我 / 人工暂停 / 上游已关闭）
 *   judged  —— 已评判且可继续（auto）
 */
export function classify(snapshot, judged) {
  if (!snapshot) return "none";
  if (!judged || judged.fp !== snapshot.fp) return "pending";
  // 暂停优先于「有没有结论」：例如上游关闭时任务可能还没被评判过，也要如实显示为已暂停。
  if (judged.paused) return "paused";
  if (!judged.verdict) return "pending";
  return "judged";
}
