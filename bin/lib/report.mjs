// 自检报告的机器可读校验：发布回写前的最后一道关。
// 只依赖 md.mjs 的标题解析；不依赖任何第三方包。
//
// 设计原则：报告是写给其他开发者看的，也是流水线回写平台的唯一凭据。
// 所以「完成范围 / 未完成项 / 验收证据 / 闸门结果 / 已知限制 / 最终结论」缺一不可，
// 最终结论只接受三态：通过、有条件通过、不通过。

import crypto from "node:crypto";
import { sections } from "./md.mjs";

/** 报告各必需章节：key → 标题关键词（任一命中即可）。 */
export const REQUIRED_SECTIONS = [
  { key: "scope", label: "完成范围", keywords: ["完成范围", "已完成范围", "完成内容"] },
  { key: "unfinished", label: "未完成项", keywords: ["未完成"] },
  { key: "evidence", label: "验收对照表（或验证证据）", keywords: ["验收对照", "验证证据", "验收证据", "验收结果", "验收情况"] },
  { key: "gates", label: "闸门结果", keywords: ["闸门结果", "闸门执行结果"] },
  { key: "limits", label: "已知限制", keywords: ["已知限制", "限制与范围外", "已知局限"] },
  { key: "verdict", label: "最终结论", keywords: ["最终结论"] },
];

export const VERDICTS = ["通过", "有条件通过", "不通过"];

/** 去掉标题前的编号：「1. 」「一、」「(1)」等。 */
export function cleanTitle(title) {
  return String(title ?? "")
    .replace(/^\s*(?:\d+(?:\.\d+)*|[一二三四五六七八九十]+)\s*[.、．)）]\s*/, "")
    .replace(/^\s*[（(]\s*[一二三四五六七八九十\d]+\s*[)）]\s*/, "")
    .replace(/[：:]\s*$/, "")
    .trim();
}

/** 章节正文去掉空白、分隔线、HTML 注释后是否还有内容。 */
export function hasContent(body) {
  const s = String(body ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gm, "")
    .trim();
  return s.length > 0;
}

/**
 * 从最终结论正文中取第一个出现的判定词。
 * 必须按「最长优先 + 位置最早」：否则「不通过」会被「通过」抢先命中。
 */
export function firstVerdict(body) {
  const s = String(body ?? "").replace(/[\s*_`]/g, "");
  let best = null;
  for (const v of VERDICTS) {
    const i = s.indexOf(v);
    if (i === -1) continue;
    if (!best || i < best.index || (i === best.index && v.length > best.verdict.length)) {
      best = { verdict: v, index: i };
    }
  }
  return best ? best.verdict : null;
}

/**
 * 解析并校验一份自检报告。
 * @returns {{ok:boolean, errors:string[], verdict:string|null, sections:Record<string,string>}}
 */
export function parseReport(text) {
  const errors = [];
  const found = {};
  const src = String(text ?? "");
  const heads = sections(src).filter((s) => s.level === 2);
  const used = new Set();
  for (const req of REQUIRED_SECTIONS) {
    let hit = null;
    for (const kw of req.keywords) {
      hit = heads.find((h) => !used.has(h.startLine) && cleanTitle(h.title).includes(kw));
      if (hit) break;
    }
    if (!hit) {
      errors.push("缺少必需章节：## " + req.label);
      continue;
    }
    used.add(hit.startLine);
    const body = String(hit.body ?? "").trim();
    if (!hasContent(body)) {
      errors.push("章节内容为空：" + req.label);
      continue;
    }
    found[req.key] = body;
  }

  let verdict = null;
  if (found.verdict) {
    verdict = firstVerdict(found.verdict);
    if (!verdict) errors.push("最终结论不明确：必须写「通过」「有条件通过」或「不通过」之一");
  }

  return { ok: errors.length === 0, errors, verdict, sections: found };
}

export function reportHash(text) {
  return crypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

/** 修订版评论的前缀：让其他开发者一眼看出这是更新后的版本。 */
export function revisionBanner(revision) {
  return "> 修订 v" + revision + "：报告已更新，以下为最新版本。\n\n";
}
