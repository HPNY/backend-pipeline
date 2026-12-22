//
// Jira 适配器。Cloud 用 REST API v3 + ADF 评论；Server/DC 用 v2 + 纯文本评论。
// 文档：developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/
//
// 配置：
//   baseUrl      必填，如 https://acme.atlassian.net
//   email        必填（Cloud 用邮箱 + API Token）
//   apiToken     必填，建议写 "env:JIRA_TOKEN"
//   personalToken 可选，Server/DC 的 PAT，设置后走 Bearer
//   project      可选，限定项目 key，如 ORD
//   statuses     可选，只认这些状态，如 ["待开发","进行中"]
//   jql          可选，整段自定义 JQL（优先级最高）
//   cloud        可选，强制 true/false，默认按域名自动判断
//

import { httpJson, basicAuth } from "../lib/http.mjs";
import { normalizeCategory, toRequirementText } from "../lib/contract.mjs";

const FIELDS = "summary,description,status,assignee,updated,labels,issuetype,project";

export const adapter = {
  kind: "jira",
  capabilities: { postComment: true, transitions: true },
  create: (cfg, log) => new Jira(cfg, log),
};

class Jira {
  constructor(cfg, log) {
    if (!cfg.baseUrl) throw new Error("jira 配置缺少 baseUrl");
    this.base = String(cfg.baseUrl).replace(/\/+$/, "");
    this.log = log;
    this.cfg = cfg;
    this.cloud = cfg.cloud ?? /\.atlassian\.net$/i.test(new URL(this.base).hostname);
    this.api = this.cloud ? "/rest/api/3" : "/rest/api/2";
    this.headers = { accept: "application/json" };
    if (cfg.personalToken) this.headers.authorization = "Bearer " + cfg.personalToken;
    else {
      if (!cfg.email || !cfg.apiToken) throw new Error("jira 需要 email + apiToken，或 personalToken");
      this.headers.authorization = basicAuth(cfg.email, cfg.apiToken);
    }
  }

  // 构造 JQL：默认「指派给我 + 未完成」，可按项目/状态收窄。
  buildJql({ since } = {}) {
    if (this.cfg.jql) return String(this.cfg.jql);
    const parts = ["assignee = currentUser()"];
    if (this.cfg.project) parts.push("project = " + this.cfg.project);
    if (Array.isArray(this.cfg.statuses) && this.cfg.statuses.length) {
      const q = this.cfg.statuses.map((s) => '"' + String(s).replace(/"/g, '\\"') + '"').join(", ");
      parts.push("status in (" + q + ")");
    } else {
      parts.push("statusCategory != Done");
    }
    if (since) {
      const t = new Date(since);
      if (!Number.isNaN(t.getTime())) parts.push("updated >= " + t.toISOString().slice(0, 19).replace("T", " "));
    }
    return parts.join(" AND ");
  }

  // 新版 /search/jql；老实例回退到 /search。
  async search(jql, maxResults) {
    const q = new URLSearchParams({ jql, fields: FIELDS, maxResults: String(maxResults) });
    try {
      return await httpJson(this.base + this.api + "/search/jql?" + q, { headers: this.headers });
    } catch (e) {
      if (e.status === 404 || e.status === 410 || e.status === 400) {
        this.log?.("Jira /search/jql 不可用（HTTP " + e.status + "），回退到 /search");
        return await httpJson(this.base + this.api + "/search?" + q, { headers: this.headers });
      }
      throw e;
    }
  }

  async listAssigned({ since, limit = 50 } = {}) {
    const data = await this.search(this.buildJql({ since }), limit);
    return (data?.issues ?? []).map((it) => {
      const f = it.fields ?? {};
      return {
        id: String(it.id),
        key: it.key,
        title: f.summary ?? "(无标题)",
        url: this.base + "/browse/" + it.key,
        status: f.status?.name ?? "Unknown",
        statusCategory: normalizeCategory(f.status?.statusCategory?.key ?? f.status?.name),
        assignee: f.assignee?.displayName ?? "",
        updatedAt: f.updated ?? new Date(0).toISOString(),
        labels: f.labels ?? [],
        raw: it,
      };
    });
  }

  async fetchRequirement(issue) {
    const url = this.base + this.api + "/issue/" + encodeURIComponent(issue.key) + "?fields=" + FIELDS;
    const it = await httpJson(url, { headers: this.headers });
    const f = it.fields ?? {};
    const text = toRequirementText(
      { ...issue, title: f.summary ?? issue.title, status: f.status?.name ?? issue.status, assignee: f.assignee?.displayName ?? issue.assignee },
      adfToText(f.description),
      { source: "Jira", labels: f.labels },
    );
    return { text, meta: { source: "jira", url: this.base + "/browse/" + it.key, fetchedAt: new Date().toISOString() } };
  }

  async postComment(issue, markdown) {
    const body = this.cloud
      ? { body: markdownToAdf(markdown) }
      : { body: String(markdown ?? "") };
    const r = await httpJson(this.base + this.api + "/issue/" + encodeURIComponent(issue.key) + "/comment", {
      method: "POST",
      headers: this.headers,
      body,
    });
    return { ok: true, id: String(r?.id ?? ""), url: this.base + "/browse/" + issue.key };
  }

  async listTransitions(issue) {
    const r = await httpJson(this.base + this.api + "/issue/" + encodeURIComponent(issue.key) + "/transitions", { headers: this.headers });
    return (r?.transitions ?? []).map((t) => ({ id: String(t.id), name: t.name, to: t.to?.name }));
  }

  async transition(issue, transitionId) {
    await httpJson(this.base + this.api + "/issue/" + encodeURIComponent(issue.key) + "/transitions", {
      method: "POST",
      headers: this.headers,
      body: { transition: { id: String(transitionId) } },
    });
    return { ok: true };
  }
}

// ------------------------------------------------------------ ADF 转换
// Jira Cloud 的评论只接受 Atlassian Document Format，纯文本会被 400 拒绝。
// 这里实现够用的子集：标题/段落/有序无序列表/代码块/表格/加粗/行内码/链接。

function t(text, marks) {
  const node = { type: "text", text: String(text).replace(/\u0000/g, "") };
  if (marks?.length) node.marks = marks;
  return node;
}

function inline(s) {
  const out = [];
  const re = /(\*\*[^*]+\*\*|\x60[^\x60]+\x60|\[[^\]]+\]\([^)\s]+\))/g;
  let last = 0;
  let m;
  while ((m = re.exec(s))) {
    if (m.index > last) out.push(t(s.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith("**")) out.push(t(tok.slice(2, -2), [{ type: "strong" }]));
    else if (tok.startsWith("\x60")) out.push(t(tok.slice(1, -1), [{ type: "code" }]));
    else {
      const mm = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(tok);
      out.push(t(mm[1], [{ type: "link", attrs: { href: mm[2] } }]));
    }
    last = m.index + tok.length;
  }
  if (last < s.length) out.push(t(s.slice(last)));
  return out.length ? out : [t(" ")];
}

function cell(nodes, header) {
  return { type: header ? "tableHeader" : "tableCell", content: [{ type: "paragraph", content: nodes }] };
}

export function markdownToAdf(md) {
  const FENCE = /^(\x60{3})/;
  const lines = String(md ?? "").replace(/\r\n/g, "\n").split("\n");
  const content = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!line.trim()) { i++; continue; }

    if (FENCE.test(line)) {
      const lang = line.replace(FENCE, "").trim();
      const buf = [];
      i++;
      while (i < lines.length && !FENCE.test(lines[i])) buf.push(lines[i++]);
      i++;
      const node = { type: "codeBlock", content: [{ type: "text", text: buf.join("\n") }] };
      if (lang) node.attrs = { language: lang };
      content.push(node);
      continue;
    }

    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      content.push({ type: "heading", attrs: { level: Math.min(h[1].length, 6) }, content: inline(h[2]) });
      i++;
      continue;
    }

    if (/^\s*>/.test(line)) {
      const buf = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ""));
      content.push({ type: "blockquote", content: [{ type: "paragraph", content: inline(buf.join(" ")) }] });
      continue;
    }

    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push({ type: "listItem", content: [{ type: "paragraph", content: inline(lines[i++].replace(/^\s*[-*+]\s+/, "")) }] });
      }
      content.push({ type: "bulletList", content: items });
      continue;
    }

    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push({ type: "listItem", content: [{ type: "paragraph", content: inline(lines[i++].replace(/^\s*\d+[.)]\s+/, "")) }] });
      }
      content.push({ type: "orderedList", attrs: { order: 1 }, content: items });
      continue;
    }

    if (/^\s*\|/.test(line)) {
      const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) {
        const raw = lines[i++].trim();
        if (/^\|[\s:|-]+\|?$/.test(raw) && !/[^\s:|-]/.test(raw)) continue;
        rows.push(raw.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim()));
      }
      if (rows.length) {
        const width = Math.max(...rows.map((r) => r.length));
        const body = rows.map((r, ri) => ({
          type: "tableRow",
          content: Array.from({ length: width }, (_, ci) => cell(inline(r[ci] ?? ""), ri === 0)),
        }));
        content.push({ type: "table", attrs: { isNumberColumnEnabled: false, layout: "default", width: 600 }, content: body });
      }
      continue;
    }

    const buf = [line.trim()];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,6}\s|\x60{3}|\s*>|\s*[-*+]\s|\s*\d+[.)]\s|\s*\|)/.test(lines[i])
    ) {
      buf.push(lines[i++].trim());
    }
    content.push({ type: "paragraph", content: inline(buf.join(" ")) });
  }

  return { type: "doc", version: 1, content: content.length ? content : [{ type: "paragraph", content: [t(" ")] }] };
}

// ADF → 纯文本，把 Jira 描述取回成需求原文。
export function adfToText(node) {
  if (node == null) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(adfToText).join("");
  switch (node.type) {
    case "doc":
    case "blockQuote":
    case "bulletList":
    case "orderedList":
    case "listItem":
    case "panel":
    case "section":
      return (node.content ?? []).map(adfToText).join(node.type === "listItem" ? "\n" : "");
    case "paragraph":
      return (node.content ?? []).map(adfToText).join("") + "\n";
    case "heading":
      return "#".repeat(node.attrs?.level ?? 2) + " " + (node.content ?? []).map(adfToText).join("") + "\n";
    case "codeBlock":
      return "\x60\x60\x60\n" + (node.content ?? []).map(adfToText).join("") + "\n\x60\x60\x60\n";
    case "text": {
      const marks = node.marks ?? [];
      let s = node.text ?? "";
      if (marks.some((m) => m.type === "strong")) s = "**" + s + "**";
      if (marks.some((m) => m.type === "code")) s = "\x60" + s + "\x60";
      const link = marks.find((m) => m.type === "link");
      if (link) s = "[" + s + "](" + (link.attrs?.href ?? "") + ")";
      return s;
    }
    case "hardBreak":
      return "\n";
    case "table": {
      const rows = (node.content ?? []).map((row) =>
        "|" + (row.content ?? []).map((c) => (c.content ?? []).map(adfToText).join(" ").replace(/\n/g, " ").trim()).join("|") + "|",
      );
      return rows.join("\n") + "\n";
    }
    case "tableRow":
    case "tableCell":
    case "tableHeader":
      return (node.content ?? []).map(adfToText).join(" ");
    default:
      return (node.content ?? []).map(adfToText).join("");
  }
}