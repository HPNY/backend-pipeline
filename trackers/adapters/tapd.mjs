//
// TAPD 适配器（腾讯敏捷研发协作平台）。
// 文档：tapd.qq.com 开放接口（api.tapd.cn）
//
// 配置：
//   workspaceId  必填，工作项所在工作空间 id
//   username     必填（与 password 搭配），TAPD 登录名
//   password     必填，建议写 "env:TAPD_PASSWORD"
//   apiBase      可选，默认 https://api.tapd.cn
//   status       可选，筛选状态，默认 all
//
// 说明：TAPD 返回体是 { data: [ { Story: {...} } ] } 这种双层包裹，
// 需要逐层拆；需求描述字段是 description，富文本里可能带 <p> 标签，
// 用 stripHtml 粗略转成纯文本，避免把 HTML 直接喂给大模型。

import { httpJson, basicAuth } from "../lib/http.mjs";
import { normalizeCategory, toRequirementText } from "../lib/contract.mjs";

export const adapter = {
  kind: "tapd",
  capabilities: { postComment: true, transitions: true },
  create: (cfg, log) => new Tapd(cfg, log),
};

function stripHtml(html) {
  return String(html ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

class Tapd {
  constructor(cfg, log) {
    if (!cfg.workspaceId) throw new Error("tapd 配置缺少 workspaceId");
    if (!cfg.username || !cfg.password) throw new Error("tapd 配置需要 username + password");
    this.cfg = cfg;
    this.log = log;
    this.api = String(cfg.apiBase ?? "https://api.tapd.cn").replace(/\/+$/, "");
    this.headers = { accept: "application/json", authorization: basicAuth(cfg.username, cfg.password) };
  }

  // TAPD 的响应统一包一层 data，数组项再按资源类型包一层。
  unwrap(list, typeName) {
    if (!Array.isArray(list)) return [];
    return list.map((row) => (row && typeof row === "object" && row[typeName] ? row[typeName] : row));
  }

  async listAssigned({ limit = 50 } = {}) {
    const q = new URLSearchParams({
      workspace_id: String(this.cfg.workspaceId),
      assigned: this.cfg.username,
      status: this.cfg.status ?? "all",
      pagesize: String(limit),
    });
    const r = await httpJson(this.api + "/stories?" + q, { headers: this.headers });
    return this.unwrap(r?.data, "Story").map((s) => ({
      id: String(s.id),
      key: "TAPD-" + s.id,
      title: s.name ?? "(无标题)",
      url: this.cfg.urlPrefix ? this.cfg.urlPrefix + "/story/" + s.id : "",
      status: s.status ?? "Unknown",
      statusCategory: normalizeCategory(s.status),
      assignee: s.assigned ?? this.cfg.username,
      updatedAt: s.modified ? String(s.modified).replace(" ", "T") + "+08:00" : new Date(0).toISOString(),
      labels: s.tags ? String(s.tags).split(/[,，]/).map((t) => t.trim()).filter(Boolean) : [],
      raw: s,
    }));
  }

  async fetchRequirement(issue) {
    const q = new URLSearchParams({ workspace_id: String(this.cfg.workspaceId) });
    const r = await httpJson(this.api + "/stories/" + issue.id + "?" + q, { headers: this.headers });
    const s = this.unwrap([r?.data], "Story")[0] ?? {};
    const text = toRequirementText(
      { ...issue, title: s.name ?? issue.title, status: s.status ?? issue.status },
      stripHtml(s.description),
      { source: "TAPD", workspaceId: this.cfg.workspaceId },
    );
    return { text, meta: { source: "tapd", url: issue.url, fetchedAt: new Date().toISOString() } };
  }

  async postComment(issue, markdown) {
    await httpJson(this.api + "/comments", {
      method: "POST",
      headers: { ...this.headers, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        workspace_id: String(this.cfg.workspaceId),
        object_type: "story",
        object_id: String(issue.id),
        description: String(markdown ?? ""),
      }).toString(),
    });
    return { ok: true, url: issue.url };
  }

  async listTransitions() {
    return [
      { id: "Done", name: "标记完成", to: "完成" },
      { id: "Rejected", name: "标记拒绝", to: "拒绝" },
      { id: "Pause", name: "标记暂停", to: "暂停" },
    ];
  }

  async transition(issue, status) {
    await httpJson(this.api + "/stories/" + issue.id, {
      method: "PUT",
      headers: { ...this.headers, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        workspace_id: String(this.cfg.workspaceId),
        "story[status]": String(status),
      }).toString(),
    });
    return { ok: true };
  }
}