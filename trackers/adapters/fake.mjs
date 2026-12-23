//
// fake 适配器：不访问任何网络，从本地 JSON 读需求，把评论/状态写回本地 JSON。
// 用途：单元测试、离线演示、以及在没有平台账号时先跑通整条链路。
//
// 配置：
//   file        必填，issues JSON 路径，结构 { "issues": [ ... ] }
//   commentsFile 可选，评论单独写到这个 JSON（默认写回 file 的 comments 字段）

import fs from "node:fs";
import path from "node:path";
import { normalizeCategory, toRequirementText } from "../lib/contract.mjs";

export const adapter = {
  kind: "fake",
  capabilities: { postComment: true, transitions: true },
  create: (cfg, log) => new Fake(cfg, log),
};

class Fake {
  constructor(cfg, log) {
    if (!cfg.file) throw new Error("fake 配置缺少 file（issues JSON 路径）");
    this.file = path.resolve(String(cfg.file));
    this.commentsFile = cfg.commentsFile ? path.resolve(String(cfg.commentsFile)) : null;
    this.cfg = cfg;
    this.log = log;
  }

  read() {
    return JSON.parse(fs.readFileSync(this.file, "utf8"));
  }

  write(doc) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(doc, null, 2) + "\n");
  }

  async listAssigned({ since } = {}) {
    const doc = this.read();
    const list = doc.issues ?? [];
    // 与真实平台对齐：配置了 owner 就只返回指派给该用户的需求（支持 ';' 分隔多人）。
    const owner = this.cfg.owner ?? this.cfg.assignee;
    const mine = owner ? String(owner).split(";").map((s) => s.trim()).filter(Boolean) : null;
    return list
      .filter((it) => !since || Date.parse(it.updatedAt ?? 0) > Date.parse(since))
      .filter((it) => !mine || mine.includes(String(it.assignee ?? "")))
      .map((it) => ({
        id: String(it.id),
        key: it.key ?? "FAKE-" + it.id,
        title: it.title ?? "(无标题)",
        url: it.url ?? "",
        status: it.status ?? "Open",
        statusCategory: normalizeCategory(it.status),
        assignee: it.assignee ?? "",
        updatedAt: it.updatedAt ?? new Date(0).toISOString(),
        labels: it.labels ?? [],
        dueDate: it.dueDate ?? it.due ?? null,
        priority: it.priority ?? null,
        commentCount: Array.isArray(it.comments) ? it.comments.length : undefined,
        raw: it,
      }));
  }

  /** 复查单条需求：用于 poll 时对「本轮列表里没出现」的快照做离开视野复查。 */
  async fetchIssue(id) {
    const doc = this.read();
    const it = (doc.issues ?? []).find((x) => String(x.id) === String(id));
    if (!it) return null;
    return {
      id: String(it.id),
      key: it.key ?? "FAKE-" + it.id,
      title: it.title ?? "(无标题)",
      url: it.url ?? "",
      status: it.status ?? "Open",
      statusCategory: normalizeCategory(it.status),
      assignee: it.assignee ?? "",
      updatedAt: it.updatedAt ?? new Date(0).toISOString(),
      labels: it.labels ?? [],
      dueDate: it.dueDate ?? it.due ?? null,
      priority: it.priority ?? null,
      commentCount: Array.isArray(it.comments) ? it.comments.length : undefined,
      raw: it,
    };
  }

  async fetchRequirement(issue) {
    const doc = this.read();
    const it = (doc.issues ?? []).find((x) => String(x.id) === String(issue.id)) ?? {};
    const text = toRequirementText(
      { ...issue, title: it.title ?? issue.title, status: it.status ?? issue.status },
      it.body ?? "",
      { source: "fake", labels: it.labels },
    );
    return { text, meta: { source: "fake", url: issue.url, fetchedAt: new Date().toISOString() } };
  }

  async postComment(issue, markdown) {
    const entry = { issueId: String(issue.id), key: issue.key, body: String(markdown ?? ""), at: new Date().toISOString() };
    if (this.commentsFile) {
      let list = [];
      if (fs.existsSync(this.commentsFile)) list = JSON.parse(fs.readFileSync(this.commentsFile, "utf8"));
      list.push(entry);
      fs.mkdirSync(path.dirname(this.commentsFile), { recursive: true });
      fs.writeFileSync(this.commentsFile, JSON.stringify(list, null, 2) + "\n");
      return { ok: true, id: String(list.length), url: issue.url };
    }
    const doc = this.read();
    doc.comments = doc.comments ?? [];
    doc.comments.push(entry);
    this.write(doc);
    return { ok: true, id: String(doc.comments.length), url: issue.url };
  }

  async listTransitions() {
    return [
      { id: "done", name: "标记完成", to: "Done" },
      { id: "in_progress", name: "标记开发中", to: "In Progress" },
    ];
  }

  async transition(issue, id) {
    const doc = this.read();
    const it = (doc.issues ?? []).find((x) => String(x.id) === String(issue.id));
    if (!it) throw new Error("fake: 找不到 issue " + issue.id);
    // 同时接受迁移 id（done/in_progress）与目标状态值（Done/In Progress），与真实平台「传状态值」的用法对齐。
    const target = String(id ?? "");
    it.status = /^(done|in_progress|in progress|in-progress)$/i.test(target) ? (target.toLowerCase() === "done" ? "Done" : "In Progress") : target;
    it.updatedAt = new Date().toISOString();
    this.write(doc);
    return { ok: true };
  }
}
