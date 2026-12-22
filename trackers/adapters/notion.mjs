//
// Notion 适配器。
// 文档：developers.notion.com/reference
//
// 配置：
//   token      必填，建议写 "env:NOTION_TOKEN"（internal integration，需已共享页面/数据库）
//   databaseId 必填，需求所在数据库 id
//   userId     可选，限定「指派人」属性等于该 user id；不填则只按状态过滤
//   assigneeProp 可选，指派人属性名，默认 "Assignee"
//   statusProp 可选，状态属性名，默认 "Status"
//   statusDone 可选，视为已完成的选项名数组
//
// 能力限制（必须知道）：Notion 官方 API 不提供创建评论的接口。
// 因此本适配器 capabilities.postComment = false，postComment() 直接抛错。
// 需要「回写」时，用 appendReport(issue, markdown) 把报告作为 block 追加到页面正文末尾，
// 这是 Notion 里唯一能「留痕」的官方做法。

import { httpJson } from "../lib/http.mjs";
import { normalizeCategory, toRequirementText } from "../lib/contract.mjs";

export const adapter = {
  kind: "notion",
  capabilities: { postComment: false, transitions: true, appendBlocks: true },
  create: (cfg, log) => new Notion(cfg, log),
};

const VERSION = "2022-06-28";

function propTitle(props) {
  for (const p of Object.values(props ?? {})) {
    if (p?.type === "title") return (p.title ?? []).map((t) => t.plain_text ?? "").join("");
  }
  return "";
}

function propStatus(props, name) {
  const p = props?.[name];
  if (!p) return "";
  return p.status?.name ?? p.select?.name ?? p.multi_select?.map((s) => s.name).join(", ") ?? "";
}

function propPeople(props, name) {
  const p = props?.[name];
  return (p?.people ?? []).map((u) => u.name ?? u.id);
}

class Notion {
  constructor(cfg, log) {
    if (!cfg.token) throw new Error("notion 配置缺少 token");
    if (!cfg.databaseId) throw new Error("notion 配置缺少 databaseId");
    this.cfg = cfg;
    this.log = log;
    this.db = String(cfg.databaseId).replace(/-/g, "");
    this.api = String(cfg.apiBase ?? "https://api.notion.com/v1").replace(/\/+$/, "");
    this.headers = {
      authorization: "Bearer " + cfg.token,
      "notion-version": VERSION,
      "content-type": "application/json",
    };
    this.doneNames = new Set(cfg.statusDone ?? ["Done", "已完成", "Complete", "Completed"]);
  }

  isDone(name) {
    return this.doneNames.has(String(name ?? "").trim());
  }

  async listAssigned({ limit = 50 } = {}) {
    const r = await httpJson(this.api + "/databases/" + this.db + "/query", {
      method: "POST",
      headers: this.headers,
      body: { page_size: limit, sorts: [{ timestamp: "last_edited_time", direction: "descending" }] },
    });
    return (r?.results ?? [])
      .filter((p) => p.object === "page" && p.properties)
      .filter((p) => {
        const st = propStatus(p.properties, this.cfg.statusProp ?? "Status");
        return st && !this.isDone(st);
      })
      .filter((p) => {
        if (!this.cfg.userId) return true;
        const people = propPeople(p.properties, this.cfg.assigneeProp ?? "Assignee");
        return people.some((n) => n === this.cfg.userId || String(n).includes(this.cfg.userId));
      })
      .map((p) => {
        const status = propStatus(p.properties, this.cfg.statusProp ?? "Status");
        return {
          id: p.id,
          key: "NOTION-" + String(p.id).slice(0, 8),
          title: propTitle(p.properties) || "(无标题)",
          url: p.url ?? "",
          status: status || "Unknown",
          statusCategory: normalizeCategory(status),
          assignee: propPeople(p.properties, this.cfg.assigneeProp ?? "Assignee").join(", "),
          updatedAt: p.last_edited_time ?? new Date(0).toISOString(),
          labels: [],
          raw: p,
        };
      });
  }

  // 正文在 blocks 里，需要分页把 children 摊平。
  async blocks(blockId) {
    const out = [];
    let cursor = null;
    for (;;) {
      const q = new URLSearchParams({ page_size: "100" });
      if (cursor) q.set("start_cursor", cursor);
      const r = await httpJson(this.api + "/blocks/" + blockId + "/children?" + q, { headers: this.headers });
      for (const b of r?.results ?? []) out.push(b);
      if (!r?.has_more) break;
      cursor = r.next_cursor;
    }
    return out;
  }

  blockText(b) {
    const t = b.type;
    const body = b[t] ?? {};
    const rich = (body.rich_text ?? []).map((x) => x.plain_text ?? "").join("");
    if (t === "paragraph") return rich;
    if (t === "heading_1") return "## " + rich;
    if (t === "heading_2") return "### " + rich;
    if (t === "heading_3") return "#### " + rich;
    if (t === "bulleted_list_item") return "- " + rich;
    if (t === "numbered_list_item") return "1. " + rich;
    if (t === "to_do") return "- [" + (body.checked ? "x" : " ") + "] " + rich;
    const fence = String.fromCharCode(96, 96, 96);
    if (t === "code") return fence + (body.language ?? "") + "\n" + rich + "\n" + fence;
    if (t === "quote" || t === "callout") return "> " + rich;
    if (t === "divider") return "---";
    return rich;
  }

  async fetchRequirement(issue) {
    const p = await httpJson(this.api + "/pages/" + String(issue.id).replace(/-/g, ""), { headers: this.headers });
    const blocks = await this.blocks(p.id ?? issue.id);
    const lines = blocks.map((b) => this.blockText(b)).filter(Boolean);
    const text = toRequirementText(
      { ...issue, title: propTitle(p.properties) || issue.title, status: propStatus(p.properties, this.cfg.statusProp ?? "Status") || issue.status },
      lines.join("\n"),
      { source: "Notion", databaseId: this.db },
    );
    return { text, meta: { source: "notion", url: p.url ?? issue.url, fetchedAt: new Date().toISOString() } };
  }

  // Notion 没有评论 API，这里明确拒绝，避免上层以为评论已发出。
  async postComment() {
    throw new Error("notion 适配器不支持 postComment：Notion 官方 API 无创建评论接口，请改用 appendReport() 把报告追加为页面 block");
  }

  // 用「追加 block」模拟评论：把报告作为正文末尾的新段落追加。
  async appendReport(issue, markdown) {
    const lines = String(markdown ?? "").split(/\r?\n/);
    const blocks = [];
    for (const line of lines) {
      const h = /^(#{1,3})\s+(.*)$/.exec(line);
      if (h) {
        const type = "heading_" + h[1].length;
        blocks.push({ object: "block", type, [type]: { rich_text: [{ type: "text", text: { content: h[2] } }] } });
        continue;
      }
      blocks.push({ object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: line || " " } }] } });
    }
    const r = await httpJson(this.api + "/blocks/" + String(issue.id).replace(/-/g, "") + "/children", {
      method: "PATCH",
      headers: this.headers,
      body: { children: blocks.slice(0, 100) },
    });
    return { ok: true, count: (r?.results ?? []).length, url: issue.url };
  }

  async listTransitions() {
    return [
      { id: "Done", name: "标记完成", to: "Done" },
      { id: "In progress", name: "标记开发中", to: "In progress" },
    ];
  }

  async transition(issue, status) {
    await httpJson(this.api + "/pages/" + String(issue.id).replace(/-/g, ""), {
      method: "PATCH",
      headers: this.headers,
      body: {
        properties: {
          [this.cfg.statusProp ?? "Status"]: { select: { name: String(status) } },
        },
      },
    });
    return { ok: true };
  }
}