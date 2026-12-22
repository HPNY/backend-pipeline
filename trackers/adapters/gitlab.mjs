//
// GitLab Issues 适配器。
// 文档：docs.gitlab.com/ee/api/issues.html
//
// 配置：
//   token    必填，建议写 "env:GITLAB_TOKEN"（需 api 或 read_api + write_api）
//   project  必填，项目 id 或 URL 编码路径，如 "1234" 或 "group%2Fproj"
//   apiBase  可选，默认 https://gitlab.com/api/v4
//   labels   可选，只认带这些标签的 issue

import { httpJson } from "../lib/http.mjs";
import { normalizeCategory, toRequirementText } from "../lib/contract.mjs";

export const adapter = {
  kind: "gitlab",
  capabilities: { postComment: true, transitions: true },
  create: (cfg, log) => new GitLab(cfg, log),
};

class GitLab {
  constructor(cfg, log) {
    if (!cfg.token) throw new Error("gitlab 配置缺少 token");
    if (!cfg.project) throw new Error("gitlab 配置缺少 project（项目 id 或 URL 编码路径）");
    this.project = String(cfg.project);
    this.api = String(cfg.apiBase ?? "https://gitlab.com/api/v4").replace(/\/+$/, "");
    this.cfg = cfg;
    this.log = log;
    this.headers = { accept: "application/json", "private-token": cfg.token };
  }

  async listAssigned({ since, limit = 50 } = {}) {
    const q = new URLSearchParams({
      scope: "assigned_to_me",
      state: "opened",
      order_by: "updated_at",
      sort: "desc",
      per_page: String(limit),
    });
    if (since) q.set("updated_after", new Date(since).toISOString());
    const list = await httpJson(this.api + "/issues?" + q, { headers: this.headers });
    return (Array.isArray(list) ? list : [])
      .filter((it) => {
        const want = this.cfg.labels;
        if (!Array.isArray(want) || !want.length) return true;
        const have = it.labels ?? [];
        return want.every((w) => have.includes(w));
      })
      .map((it) => ({
        id: String(it.iid),
        key: (it.references?.short ?? "#" + it.iid),
        title: it.title ?? "(无标题)",
        url: it.web_url ?? "",
        status: it.state === "closed" ? "Closed" : "Opened",
        statusCategory: it.state === "closed" ? "done" : "todo",
        assignee: (it.assignees ?? []).map((a) => a.username).join(", "),
        updatedAt: it.updated_at ?? new Date(0).toISOString(),
        labels: it.labels ?? [],
        raw: it,
      }));
  }

  async fetchRequirement(issue) {
    const it = await httpJson(this.api + "/projects/" + this.project + "/issues/" + issue.id, { headers: this.headers });
    const text = toRequirementText(
      { ...issue, title: it.title ?? issue.title, status: it.state === "closed" ? "Closed" : "Opened" },
      it.description ?? "",
      { source: "GitLab", labels: it.labels },
    );
    return { text, meta: { source: "gitlab", url: it.web_url ?? issue.url, fetchedAt: new Date().toISOString() } };
  }

  async postComment(issue, markdown) {
    const r = await httpJson(this.api + "/projects/" + this.project + "/issues/" + issue.id + "/notes", {
      method: "POST",
      headers: this.headers,
      body: { body: String(markdown ?? "") },
    });
    return { ok: true, id: String(r?.id ?? ""), url: issue.url };
  }

  async listTransitions() {
    return [
      { id: "close", name: "Close issue", to: "Closed" },
      { id: "reopen", name: "Reopen issue", to: "Opened" },
    ];
  }

  async transition(issue, transitionId) {
    await httpJson(this.api + "/projects/" + this.project + "/issues/" + issue.id, {
      method: "PUT",
      headers: this.headers,
      body: { state_event: transitionId === "close" ? "close" : "reopen" },
    });
    return { ok: true };
  }
}