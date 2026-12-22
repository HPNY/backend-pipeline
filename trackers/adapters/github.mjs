//
// GitHub Issues 适配器。把 issue 当需求，PR 自动排除。
// 文档：docs.github.com/rest/issues/issues
//
// 配置：
//   token    必填，建议写 "env:GITHUB_TOKEN"（需 issues:read + issues:write）
//   repo     必填，"owner/repo"
//   apiBase  可选，默认 https://api.github.com（企业版填 https://ghe.example/api/v3）
//   labels   可选，只认带这些标签的 issue

import { httpJson } from "../lib/http.mjs";
import { normalizeCategory, toRequirementText } from "../lib/contract.mjs";

export const adapter = {
  kind: "github",
  capabilities: { postComment: true, transitions: true },
  create: (cfg, log) => new GitHub(cfg, log),
};

class GitHub {
  constructor(cfg, log) {
    if (!cfg.token) throw new Error("github 配置缺少 token");
    if (!cfg.repo || !/^[^/]+\/[^/]+$/.test(String(cfg.repo))) throw new Error("github 配置需要 repo，格式 owner/repo");
    this.repo = cfg.repo;
    this.api = String(cfg.apiBase ?? "https://api.github.com").replace(/\/+$/, "");
    this.log = log;
    this.cfg = cfg;
    this.headers = {
      accept: "application/vnd.github+json",
      authorization: "Bearer " + cfg.token,
      "x-github-api-version": "2022-11-28",
    };
    this.login = null;
  }

  // GitHub 的 assignee 参数只认用户名，不认 "me"，先取当前登录用户。
  async me() {
    if (this.login) return this.login;
    const u = await httpJson(this.api + "/user", { headers: this.headers });
    this.login = u.login;
    return this.login;
  }

  async listAssigned({ since, limit = 50 } = {}) {
    const user = await this.me();
    const q = new URLSearchParams({
      assignee: user,
      state: "open",
      sort: "updated",
      direction: "desc",
      per_page: String(limit),
    });
    if (since) q.set("since", new Date(since).toISOString());
    const list = await httpJson(this.api + "/repos/" + this.repo + "/issues?" + q, { headers: this.headers });
    return (Array.isArray(list) ? list : [])
      .filter((it) => !it.pull_request)
      .filter((it) => {
        const want = this.cfg.labels;
        if (!Array.isArray(want) || !want.length) return true;
        const have = (it.labels ?? []).map((l) => (typeof l === "string" ? l : l.name));
        return want.every((w) => have.includes(w));
      })
      .map((it) => ({
        id: String(it.number),
        key: this.repo + "#" + it.number,
        title: it.title ?? "(无标题)",
        url: it.html_url ?? "",
        status: it.state === "closed" ? "Closed" : "Open",
        statusCategory: it.state === "closed" ? "done" : "todo",
        assignee: it.assignee?.login ?? user,
        updatedAt: it.updated_at ?? new Date(0).toISOString(),
        labels: (it.labels ?? []).map((l) => (typeof l === "string" ? l : l.name)),
        raw: it,
      }));
  }

  async fetchRequirement(issue) {
    const it = await httpJson(this.api + "/repos/" + this.repo + "/issues/" + issue.id, { headers: this.headers });
    const text = toRequirementText(
      { ...issue, title: it.title ?? issue.title, status: it.state === "closed" ? "Closed" : "Open" },
      it.body ?? "",
      { source: "GitHub", labels: (it.labels ?? []).map((l) => (typeof l === "string" ? l : l.name)) },
    );
    return { text, meta: { source: "github", url: it.html_url ?? issue.url, fetchedAt: new Date().toISOString() } };
  }

  async postComment(issue, markdown) {
    const r = await httpJson(this.api + "/repos/" + this.repo + "/issues/" + issue.id + "/comments", {
      method: "POST",
      headers: this.headers,
      body: { body: String(markdown ?? "") },
    });
    return { ok: true, id: String(r?.id ?? ""), url: r?.html_url ?? issue.url };
  }

  async listTransitions() {
    return [
      { id: "closed", name: "Close issue", to: "Closed" },
      { id: "open", name: "Re-open issue", to: "Open" },
    ];
  }

  async transition(issue, transitionId) {
    const state = transitionId === "closed" ? "closed" : "open";
    await httpJson(this.api + "/repos/" + this.repo + "/issues/" + issue.id, {
      method: "PATCH",
      headers: this.headers,
      body: { state },
    });
    return { ok: true };
  }
}