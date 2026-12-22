// Markdown 结构解析工具：流水线各阶段校验器共用。
// 只依赖 Node 标准库，不引入任何第三方包。

/** 去掉行尾空白，保留原始行号语义。 */
export function lines(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").split("\n");
}

/**
 * 解析标题层级，返回 [{ level, title, body, startLine, endLine }]。
 * body 为该标题到下一个同级或更高级标题之间的内容（不含标题行本身）。
 */
export function sections(text) {
  const src = lines(text);
  const heads = [];
  let inFence = false;
  for (let i = 0; i < src.length; i++) {
    const line = src[i];
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (m) heads.push({ level: m[1].length, title: m[2], startLine: i + 1 });
  }
  return heads.map((h, idx) => {
    const next = heads.slice(idx + 1).find((n) => n.level <= h.level);
    const endLine = next ? next.startLine - 1 : src.length;
    return {
      ...h,
      endLine,
      // 有后继标题时，正文到「后继标题上一行」为止；没有后继时一直取到文件末尾
      body: src.slice(h.startLine, next ? endLine - 1 : src.length).join("\n")
    };
  });
}

/** 按关键词模糊查找标题，返回第一个命中；keywords 为子串数组，命中任一即可。 */
export function findSection(text, keywords, level) {
  const all = sections(text);
  const pool = level ? all.filter((s) => s.level === level) : all;
  for (const kw of keywords) {
    const hit = pool.find((s) => s.title.includes(kw));
    if (hit) return hit;
  }
  return null;
}

/** 解析全部 Markdown 表格，返回 [{ headers, rows, startLine }]。 */
export function tables(text) {
  const src = lines(text);
  const out = [];
  let inFence = false;
  for (let i = 0; i < src.length; i++) {
    if (/^\s*(```|~~~)/.test(src[i])) inFence = !inFence;
    if (inFence) continue;
    if (!/^\s*\|/.test(src[i])) continue;
    const headerLine = i;
    const headers = splitRow(src[i]);
    let j = i + 1;
    if (j < src.length && /^\s*\|?\s*:?-{2,}/.test(src[j])) j++;
    const rows = [];
    while (j < src.length && /^\s*\|/.test(src[j])) {
      rows.push(splitRow(src[j]));
      j++;
    }
    if (headers.length) out.push({ headers, rows, startLine: headerLine + 1 });
    i = j - 1;
  }
  return out;
}

function splitRow(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

/** 找到表头包含全部关键词的第一张表。 */
export function findTable(text, keywords) {
  return (
    tables(text).find((t) =>
      keywords.every((kw) => t.headers.some((h) => h.includes(kw)))
    ) ?? null
  );
}

/** 统计正则命中次数。 */
export function countRe(text, re) {
  const flags = re.flags.includes("g") ? re.flags : re.flags + "g";
  return (String(text ?? "").match(new RegExp(re.source, flags)) ?? []).length;
}

/** 是否命中正则。 */
export function matches(text, re) {
  return new RegExp(re.source, re.flags).test(String(text ?? ""));
}

/** 去掉围栏代码块内容，用于「正文里是否提到某词」这类判断。 */
export function withoutFences(text) {
  return String(text ?? "").replace(/```[\s\S]*?```/g, "").replace(/~~~[\s\S]*?~~~/g, "");
}

/** 去掉行内代码与强调标记，便于做纯文本匹配。 */
export function plain(text) {
  return String(text ?? "")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]*)\*\*/g, "$1")
    .replace(/\*([^*]*)\*/g, "$1");
}

/** 提取 Markdown 复选框条目：- [ ] / - [x]。 */
export function checkboxes(text) {
  const src = lines(text);
  const out = [];
  for (let i = 0; i < src.length; i++) {
    const m = /^\s*[-*]\s+\[([ xX])\]\s+(.*)$/.exec(src[i]);
    if (m) out.push({ done: m[1].toLowerCase() === "x", text: m[2].trim(), line: i + 1 });
  }
  return out;
}

/** 提取形如 AC-01 / F-01 / 验收-1 的编号。 */
export function ids(text, re = /\b(?:AC|F|UC|REQ)[-_]?\d+\b/gi) {
  // 先去重再统一大写：否则 AC-01 与 ac-01 会被当成两个不同编号
  const hits = String(text ?? "").match(re) ?? [];
  return [...new Set(hits.map((s) => s.toUpperCase()))];
}
