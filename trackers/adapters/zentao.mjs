//
// 禅道（ZenTao）适配器。
// 文档：<你的禅道地址>/api.php/v1 的 OpenAPI 说明
//
// 配置：
//   base     必填，禅道站点根地址，如 https://zentao.example.com
//   account  必填，如 "dev01"
//   password 必填，建议写 "env:ZENTAO_PASSWORD"
//   productId 可选，限定产品线 id
//   status   可选，筛选状态，默认 "all"
//
// 认证：先 POST /api.php/v1/tokens 换 token，之后所有请求带
// Authorization: Bearer <token>。token 过期（401）时自动重取一次。

import { httpJson } from "../lib/http.mjs";
import { normalizeCategory, toRequirementText } from "../lib/contract.mjs";

export const adapter = {
  kind: "zentao",
  capabilities: { postComment: true, transitions: true },
  create: (cfg, log) => new ZenTao(cfg, log),
};

class ZenTao {
  constructor(cfg, log) {
    if (!cfg.base) throw new Error("zentao 配置缺少 base（禅道站点根地址）");
    if (!cfg.account || !cfg.password) throw new Error("zentao 配置需要 account + password");
    this.cfg = cfg;
    this.log = log;
    this.base = String(cfg.base).replace(/\/+$/, "");
    this.token = null;
  }

  async auth(force) {
    if (this.token && !force) return this.token;
    const r = await httpJson(this.base + "/api.php/v1/tokens", {
      method: "POST",
      body: { account: this.cfg.account, password: this.cfg.password },
    });
    this.token = r?.token ?? r?.data?.token ?? null;
    if (!this.token) throw new Error("禅道换取 token 失败：" + JSON.stringify(r).slice(0, 200));
    return this.token;
  }

  async call(pathname, init) {
    const token = await this.auth();
    const headers = { ...(init?.headers ?? {}), authorization: "Bearer " + token };
    try {
      return await httpJson(this.base + pathname, { ...init, headers });
    } catch (err) {
      if (err.status === 401) {
        const fresh = await this.auth(true);
        return await httpJson(this.base + pathname, { ...init, headers: { ...(init?.headers ?? {}), authorization: "Bearer " + fresh } });
      }
      throw err;
    }
  }

  async listAssigned({ limit = 50 } = {}) {
    const q = new URLSearchParams({ assignedTo: this.cfg.account, limit: String(limit) });
    if (this.cfg.productId) q.set("productID", String(this.cfg.productId));
    if (this.cfg.status) q.set("status", this.cfg.status);
    const r = await this.call("/api.php/v1/stories?" + q);
    const list = r?.stories ?? r?.data ?? [];
    return (Array.isArray(list) ? list : []).map((s) => ({
      id: String(s.id),
      key: "ZT-" + s.id,
      title: s.name ?? "(无标题)",
      url: this.base + "/zentao/story-view-" + s.id + ".html",
      status: s.status ?? "Unknown",
      statusCategory: normalizeCategory(s.status),
      assignee: (typeof s.assignedTo === "object" ? s.assignedTo?.account : s.assignedTo) ?? this.cfg.account,
      updatedAt: s.lastEditedDate ? String(s.lastEditedDate).replace(" ", "T") + "+08:00" : new Date(0).toISOString(),
      labels: s.tags ? [s.tags].flat().map((t) => (typeof t === "string" ? t : t?.name)).filter(Boolean) : [],
      raw: s,
    }));
  }

  async fetchRequirement(issue) {
    const r = await this.call("/api.php/v1/stories/" + issue.id);
    const s = r?.story ?? r?.data ?? {};
    const text = toRequirementText(
      { ...issue, title: s.name ?? issue.title, status: s.status ?? issue.status },
      s.spec ?? s.description ?? "",
      { source: "禅道", productId: this.cfg.productId },
    );
    return { text, meta: { source: "zentao", url: issue.url, fetchedAt: new Date().toISOString() } };
  }

  async postComment(issue, markdown) {
    await this.call("/api.php/v1/stories/" + issue.id + "/comments", {
      method: "POST",
      body: { comments: String(markdown ?? "") },
    });
    return { ok: true, url: issue.url };
  }

  async listTransitions() {
    return [
      { id: "closed", name: "关闭需求", to: "已关闭" },
      { id: "active", name: "激活需求", to: "激活" },
      { id: "reviewed", name: "评审通过", to: "已评审" },
    ];
  }

  async transition(issue, status) {
    await this.call("/api.php/v1/stories/" + issue.id, {
      method: "PUT",
      body: { status: String(status) },
    });
    return { ok: true };
  }
}