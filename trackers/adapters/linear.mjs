//
// Linear 适配器（GraphQL）。
// 文档：developers.linear.app/docs/graphql-api/
//
// 配置：
//   apiKey   必填，建议写 "env:LINEAR_API_KEY"（Settings → API 里创建）
//   team     可选，限定 team key，如 ENG
//   apiBase  可选，默认 https://api.linear.app/graphql

import { httpJson } from "../lib/http.mjs";
import { normalizeCategory, toRequirementText } from "../lib/contract.mjs";

export const adapter = {
  kind: "linear",
  capabilities: { postComment: true, transitions: true },
  create: (cfg, log) => new Linear(cfg, log),
};

const ISSUES = [
  "query Issues($filter: IssueFilter, $first: Int) {",
  "  issues(filter: $filter, first: $first) {",
  "    nodes {",
  "      id identifier title description url updatedAt",
  "      state { id name type }",
  "      assignee { id name }",
  "      labels { nodes { name } }",
  "      team { key }",
  "    }",
  "  }",
  "}"
].join("\n");

const COMMENT = [
  "mutation Comment($issueId: String!, $body: String!) {",
  "  commentCreate(input: { issueId: $issueId, body: $body }) { success comment { id } }",
  "}"
].join("\n");

const UPDATE = [
  "mutation Update($id: String!, $stateId: String) {",
  "  issueUpdate(id: $id, input: { stateId: $stateId }) { success }",
  "}"
].join("\n");

class Linear {
  constructor(cfg, log) {
    if (!cfg.apiKey) throw new Error("linear 配置缺少 apiKey");
    this.api = String(cfg.apiBase ?? "https://api.linear.app/graphql");
    this.cfg = cfg;
    this.log = log;
    this.headers = { "content-type": "application/json", authorization: cfg.apiKey };
  }

  async gql(query, variables) {
    const r = await httpJson(this.api, { method: "POST", headers: this.headers, body: { query, variables } });
    if (r?.errors?.length) throw new Error("Linear GraphQL 错误：" + r.errors.map((e) => e.message).join("；"));
    return r?.data ?? {};
  }

  async listAssigned({ limit = 50 } = {}) {
    const filter = { assignee: { isMe: true }, state: { type: { neq: "completed" } } };
    if (this.cfg.team) filter.team = { key: { eq: this.cfg.team } };
    const data = await this.gql(ISSUES, { filter, first: limit });
    return (data?.issues?.nodes ?? []).map((it) => ({
      id: it.id,
      key: it.identifier,
      title: it.title ?? "(无标题)",
      url: it.url ?? "",
      status: it.state?.name ?? "Unknown",
      statusCategory: normalizeCategory(it.state?.type ?? it.state?.name),
      assignee: it.assignee?.name ?? "",
      updatedAt: it.updatedAt ?? new Date(0).toISOString(),
      labels: (it.labels?.nodes ?? []).map((l) => l.name),
      raw: it,
    }));
  }

  async fetchRequirement(issue) {
    const data = await this.gql(
      "query One($id: String!) { issue(id: $id) { id identifier title description url updatedAt state { name type } assignee { name } labels { nodes { name } } } }",
      { id: issue.id },
    );
    const it = data?.issue ?? {};
    const text = toRequirementText(
      { ...issue, title: it.title ?? issue.title, status: it.state?.name ?? issue.status },
      it.description ?? "",
      { source: "Linear", labels: (it.labels?.nodes ?? []).map((l) => l.name) },
    );
    return { text, meta: { source: "linear", url: it.url ?? issue.url, fetchedAt: new Date().toISOString() } };
  }

  async postComment(issue, markdown) {
    const data = await this.gql(COMMENT, { issueId: issue.id, body: String(markdown ?? "") });
    return { ok: Boolean(data?.commentCreate?.success), id: data?.commentCreate?.comment?.id ?? "", url: issue.url };
  }

  async listTransitions(issue) {
    const data = await this.gql(
      "query States($id: String!) { issue(id: $id) { state { id name type } team { states { nodes { id name type } } } } }",
      { id: issue.id },
    );
    const nodes = data?.issue?.team?.states?.nodes ?? [];
    return nodes.map((s) => ({ id: s.id, name: s.name, to: s.name }));
  }

  async transition(issue, stateId) {
    const data = await this.gql(UPDATE, { id: issue.id, stateId: String(stateId) });
    return { ok: Boolean(data?.issueUpdate?.success) };
  }
}