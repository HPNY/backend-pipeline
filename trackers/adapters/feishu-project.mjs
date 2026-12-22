//
// 飞书项目（原 Meego）适配器。
// 文档：project.feishu.cn 的开放接口（/isv 应用或自建插件）
//
// 配置：
//   pluginToken 必填，插件 token，建议写 "env:FEISHU_PLUGIN_TOKEN"
//   userKey     必填，操作人 user_key，建议写 "env:FEISHU_USER_KEY"
//   projectId   必填，项目 id（数字）
//   apiBase     可选，默认 https://project.feishu.cn
//   typeId      可选，限定工作项类型 id
//   paths       可选，覆盖接口路径，如 { search: "/open_apijs/work_item/search" }
//
// 注意：飞书项目的接口路径随版本（基线版/专业版）与租户配置变化较大，
// 本适配器只依赖「工作项查询 + 工作项详情 + 评论 + 状态更新」四条主链路，
// 若你的租户路径不同，在 cfg.paths 里覆盖即可，不用改代码。

import { httpJson } from "../lib/http.mjs";
import { normalizeCategory, toRequirementText } from "../lib/contract.mjs";

export const adapter = {
  kind: "feishu-project",
  capabilities: { postComment: true, transitions: true },
  create: (cfg, log) => new FeishuProject(cfg, log),
};

class FeishuProject {
  constructor(cfg, log) {
    if (!cfg.pluginToken || !cfg.userKey) throw new Error("feishu-project 配置需要 pluginToken + userKey");
    if (!cfg.projectId) throw new Error("feishu-project 配置缺少 projectId");
    this.cfg = cfg;
    this.log = log;
    this.base = String(cfg.apiBase ?? "https://project.feishu.cn").replace(/\/+$/, "");
    this.paths = {
      search: "/open_apijs/work_item/search",
      detail: "/open_apijs/work_item/get",
      comment: "/open_apijs/work_item/comment/add",
      transition: "/open_apijs/work_item/update",
      ...(cfg.paths ?? {}),
    };
    this.headers = {
      "content-type": "application/json",
      "x-plugin-token": cfg.pluginToken,
      "x-user-key": cfg.userKey,
    };
  }

  // 飞书项目返回 { code: 0, data: {...} }，非 0 视为错误。
  unwrap(r) {
    if (r && typeof r === "object" && "code" in r && r.code !== 0) {
      throw new Error("飞书项目接口错误 " + r.code + "：" + (r.msg ?? JSON.stringify(r).slice(0, 200)));
    }
    return r?.data ?? r ?? {};
  }

  async listAssigned({ limit = 50 } = {}) {
    const r = await httpJson(this.base + this.paths.search, {
      method: "POST",
      headers: this.headers,
      body: {
        project_id: String(this.cfg.projectId),
        page_size: limit,
        conditions: [
          { field: "assignee", type: "USER", value: [this.cfg.userKey] },
        ],
      },
    });
    const data = this.unwrap(r);
    const items = data.items ?? data.work_items ?? [];
    return items.map((it) => ({
      id: String(it.id),
      key: String(it.number ?? it.id),
      title: it.name ?? it.title ?? "(无标题)",
      url: this.cfg.urlPrefix ? this.cfg.urlPrefix + "/work_item/" + it.id : "",
      status: it.status?.name ?? it.status ?? "Unknown",
      statusCategory: normalizeCategory(it.status?.category ?? it.status?.name ?? it.status),
      assignee: it.assignee?.name ?? this.cfg.userKey,
      updatedAt: it.update_time ? new Date(Number(it.update_time)).toISOString() : new Date(0).toISOString(),
      labels: (it.labels ?? []).map((l) => l.name ?? l),
      raw: it,
    }));
  }

  async fetchRequirement(issue) {
    const r = await httpJson(this.base + this.paths.detail, {
      method: "POST",
      headers: this.headers,
      body: { project_id: String(this.cfg.projectId), work_item_id: String(issue.id) },
    });
    const it = this.unwrap(r);
    const body = it.description?.content ?? it.description ?? "";
    const text = toRequirementText(
      { ...issue, title: it.name ?? issue.title, status: it.status?.name ?? issue.status },
      typeof body === "string" ? body : JSON.stringify(body),
      { source: "飞书项目", projectId: this.cfg.projectId },
    );
    return { text, meta: { source: "feishu-project", url: issue.url, fetchedAt: new Date().toISOString() } };
  }

  async postComment(issue, markdown) {
    const r = await httpJson(this.base + this.paths.comment, {
      method: "POST",
      headers: this.headers,
      body: {
        project_id: String(this.cfg.projectId),
        work_item_id: String(issue.id),
        content: String(markdown ?? ""),
      },
    });
    const data = this.unwrap(r);
    return { ok: true, id: String(data.id ?? ""), url: issue.url };
  }

  async listTransitions(issue) {
    const r = await httpJson(this.base + this.paths.detail, {
      method: "POST",
      headers: this.headers,
      body: { project_id: String(this.cfg.projectId), work_item_id: String(issue.id) },
    });
    const it = this.unwrap(r);
    const states = it.transitions ?? it.status?.transitions ?? [];
    return states.map((s) => ({ id: String(s.id ?? s.name), name: s.name ?? String(s.id), to: s.name ?? String(s.id) }));
  }

  async transition(issue, stateId) {
    await httpJson(this.base + this.paths.transition, {
      method: "POST",
      headers: this.headers,
      body: {
        project_id: String(this.cfg.projectId),
        work_item_id: String(issue.id),
        fields: [{ field: "status", value: String(stateId) }],
      },
    });
    return { ok: true };
  }
}