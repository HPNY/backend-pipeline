//
// TAPD 适配器（腾讯敏捷研发协作平台）。
// 文档：tapd.qq.com 开放接口（api.tapd.cn）
//
// 配置：
//   workspaceId  必填，工作项所在工作空间 id
//   token        推荐，个人访问令牌 → Authorization: Bearer <token>（可由配置层 env: 解析）
//   username     与 password 搭配（Basic 鉴权），也作为 owner 过滤值的回退
//   password     建议写 "env:TAPD_PASSWORD"
//   owner        可选，按处理人过滤需求；缺省用 username。token-only 时必填 owner 或 username
//   apiBase      可选，默认 https://api.tapd.cn
//   urlPrefix    可选，浏览器链接前缀，如 https://www.tapd.cn/<workspaceId>
//   statusMap    可选，{ 原始状态名: "todo"|"in_progress"|"done" }，按工作空间覆盖状态归类
//   transitions  可选，项目自定义状态流转列表（状态值是项目自定义的，不再写死）
//   poll.limit   可选，默认每页 50
//
// 与真实 TAPD 响应对齐的要点（对照归档 tapd-workflow 的实测脚本）：
//   - 列表用 GET /stories?workspace_id&owner&with_v_status=1&limit&page，
//     按服务端原始返回行数分页（不能用 owner 过滤后的长度判停），owner 用 ";" 分隔后精确匹配；
//   - 状态归类优先用 with_v_status=1 带回的中文 v_status；
//   - 评论字段是 entry_type:"stories" / entry_id / description / author，写后必须回读确认；
//   - 响应体 status 必须是 1 或 "1"，否则带 TAPD info 抛错。
//
// 说明：TAPD 返回体是 { status, info, data }，列表 data 形如 [ { Story: {...} } ]
// 或 [ { Comment: {...} } ]，需要逐层拆；需求描述字段是 description，富文本里可能带 <p> 标签，
// 用 stripHtml 粗略转成纯文本，避免把 HTML 直接喂给大模型。

import { httpJson, basicAuth } from "../lib/http.mjs";
import { normalizeCategory, toRequirementText } from "../lib/contract.mjs";

export const adapter = {
  kind: "tapd",
  capabilities: { postComment: true, transitions: true },
  create: (cfg, log) => new Tapd(cfg, log),
};

const DEFAULT_API_BASE = "https://api.tapd.cn";
const MAX_PAGES = 200; // 分页安全上限：服务端忽略 page/limit 时防止死循环
const COMMENT_PAGE_SIZE = 200;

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

function toIsoTime(v) {
  if (v === undefined || v === null) return new Date(0).toISOString();
  if (typeof v === "number" && Number.isFinite(v)) return new Date(v).toISOString();
  const raw = String(v).trim();
  if (!raw) return new Date(0).toISOString();
  // 已是 ISO 8601（带 T）则原样保留，不改动调用方依赖的时区/毫秒表示。
  if (/^\d{4}-\d{2}-\d{2}[Tt]/.test(raw) && !Number.isNaN(Date.parse(raw))) return raw;
  // TAPD 列表常见格式：YYYY-MM-DD HH:mm:ss（北京时间，无时区）。
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(raw);
  if (m) return m[1] + "-" + m[2] + "-" + m[3] + "T" + m[4] + ":" + m[5] + ":" + (m[6] ?? "00") + "+08:00";
  const t = Date.parse(raw);
  if (!Number.isNaN(t)) return new Date(t).toISOString();
  return new Date(0).toISOString();
}

function toRawRows(data) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object") return [data];
  return [];
}

function unwrapStory(row) {
  if (!row || typeof row !== "object") return null;
  if (row.Story && typeof row.Story === "object") return row.Story;
  if (row.story && typeof row.story === "object") return row.story;
  if (row.id !== undefined && row.id !== null) return row;
  return null;
}

function extractStoryFromData(data) {
  if (Array.isArray(data)) {
    for (const row of data) {
      const s = unwrapStory(row);
      if (s) return s;
    }
    return null;
  }
  if (data && typeof data === "object") {
    if (data.Story && typeof data.Story === "object") return data.Story;
    if (data.story && typeof data.story === "object") return data.story;
    if (data.id !== undefined && data.id !== null) return data;
  }
  return null;
}

function unwrapComment(row) {
  if (!row || typeof row !== "object") return null;
  if (row.Comment && typeof row.Comment === "object") return row.Comment;
  if (row.comment && typeof row.comment === "object") return row.comment;
  if (row.id !== undefined || row.description !== undefined) return row;
  return null;
}

// 新建评论的响应 data 可能是 {id} / {Comment:{id}} / [{Comment:{id}}]（也兼容直接数组）。
function extractCreatedCommentId(data) {
  if (data === undefined || data === null) return null;
  if (Array.isArray(data)) {
    for (const item of data) {
      const id = extractCreatedCommentId(item);
      if (id !== null) return id;
    }
    return null;
  }
  if (typeof data === "object") {
    for (const key of ["Comment", "comment"]) {
      if (data[key] && typeof data[key] === "object") {
        const id = extractCreatedCommentId(data[key]);
        if (id !== null) return id;
      }
    }
    if (data.id !== undefined && data.id !== null && String(data.id) !== "") return String(data.id);
    if (data.comment_id !== undefined && data.comment_id !== null && String(data.comment_id) !== "") return String(data.comment_id);
  }
  return null;
}

function parseCommentCount(v) {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" && typeof v !== "string") return undefined;
  if (typeof v === "string" && v.trim() === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function normalizeLimit(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

// owner 字段存在时按 ";" 拆分做精确成员匹配（alice 不匹配 alice2 / malice）；字段缺失时保留该行。
function ownerMatches(story, owner) {
  const rawOwner = story.owner;
  if (rawOwner === undefined || rawOwner === null) return true;
  const members = String(rawOwner).split(";").map((x) => x.trim()).filter(Boolean);
  return members.includes(owner);
}

function assertTapdOk(res, action) {
  if (res && typeof res === "object" && (res.status === 1 || res.status === "1")) return res;
  const status = res && typeof res === "object" ? res.status : undefined;
  const info = res && typeof res === "object" ? res.info : undefined;
  const infoText = info !== undefined && info !== null && String(info) !== "" ? String(info) : "（无 info）";
  const err = new Error("TAPD " + action + "失败：status=" + String(status ?? "无") + "，info=" + infoText);
  err.tapdStatus = status;
  err.tapdInfo = info;
  throw err;
}

function timeValue(created) {
  if (created === undefined || created === null) return NaN;
  const raw = String(created).trim();
  if (!raw) return NaN;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(raw);
  if (m) return Date.parse(m[1] + "-" + m[2] + "-" + m[3] + "T" + m[4] + ":" + m[5] + ":" + (m[6] ?? "00") + "+08:00");
  return Date.parse(raw);
}

// 创建响应没给评论 id 时：在回读列表里找 author 与 description 都相同的最新一条。
function pickLatestMatchingComment(list, author, description) {
  let best = null;
  let bestTime = -Infinity;
  for (const c of list) {
    if (String(c.author ?? "").trim() !== author) continue;
    if (String(c.description ?? "") !== description) continue;
    const parsed = timeValue(c.created);
    const t = Number.isNaN(parsed) ? -Infinity : parsed;
    // 时间相同或缺失时取列表中靠后的（列表通常按创建时间升序），尽量拿到最新一条。
    if (!best || t >= bestTime) { best = c; bestTime = t; }
  }
  return best;
}

class Tapd {
  constructor(cfg, log) {
    if (!cfg || typeof cfg !== "object") throw new Error("tapd 配置缺失");
    if (!cfg.workspaceId) throw new Error("tapd 配置缺少 workspaceId");
    this.cfg = cfg;
    this.log = log;
    this.workspaceId = String(cfg.workspaceId);
    this.api = String(cfg.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, "");
    const token = cfg.token === undefined || cfg.token === null ? "" : String(cfg.token).trim();
    const ownerFromCfg = cfg.owner !== undefined && cfg.owner !== null && String(cfg.owner).trim() !== ""
      ? String(cfg.owner).trim()
      : (cfg.username !== undefined && cfg.username !== null ? String(cfg.username).trim() : "");
    if (token) {
      // Bearer 优先：token-only 不要求 username/password，但必须知道按哪个 owner 过滤。
      if (!ownerFromCfg) throw new Error("tapd 使用 token 鉴权时必须配置 owner（或 username），用于按处理人过滤需求");
      this.owner = ownerFromCfg;
      this.headers = { accept: "application/json", authorization: "Bearer " + token };
    } else if (cfg.username && cfg.password) {
      // 向后兼容：没有 token 时回退 Basic。
      this.owner = ownerFromCfg || String(cfg.username).trim();
      this.headers = { accept: "application/json", authorization: basicAuth(cfg.username, cfg.password) };
    } else {
      throw new Error("tapd 配置缺少鉴权凭据：请配置 token（Bearer 个人访问令牌），或同时配置 username + password（Basic）");
    }
  }

  async _request(url, opts = {}) {
    try {
      return await httpJson(url, { ...opts, headers: { ...this.headers, ...(opts.headers ?? {}) } });
    } catch (e) {
      const err = new Error("TAPD 请求失败：" + (e?.message ?? e));
      err.cause = e;
      if (e?.status !== undefined) err.status = e.status;
      if (e?.body !== undefined) err.body = e.body;
      throw err;
    }
  }

  _mapStory(s) {
    const id = String(s.id);
    const prefix = this.cfg.urlPrefix ? String(this.cfg.urlPrefix).replace(/\/+$/, "") : "";
    const item = {
      id,
      key: "TAPD-" + id,
      title: s.name ?? "(无标题)",
      url: prefix ? prefix + "/story/" + id : "",
      status: s.v_status ?? s.status ?? "Unknown",
      vStatus: s.v_status ?? null,
      statusCategory: normalizeCategory(s.v_status ?? s.status, this.cfg.statusMap),
      assignee: s.owner ?? this.owner,
      updatedAt: toIsoTime(s.modified),
      labels: s.tags ? String(s.tags).split(/[,，]/).map((t) => t.trim()).filter(Boolean) : [],
      dueDate: s.due ?? null,
      priority: s.priority_label ?? s.priority ?? null,
      raw: s,
    };
    const cc = parseCommentCount(s.comment_count);
    if (cc !== undefined) item.commentCount = cc;
    return item;
  }

  async listAssigned({ limit = this.cfg.poll?.limit ?? 50 } = {}) {
    const pageSize = normalizeLimit(limit, 50);
    const items = [];
    const seen = new Set();
    for (let page = 1; page <= MAX_PAGES; page++) {
      const q = new URLSearchParams();
      q.set("workspace_id", this.workspaceId);
      q.set("owner", this.owner);
      q.set("with_v_status", "1");
      q.set("limit", String(pageSize));
      q.set("page", String(page));
      // 默认不传 status=all（它不是可靠枚举）；只有显式配置了具体状态才附加过滤。
      if (this.cfg.status && this.cfg.status !== "all") q.set("status", String(this.cfg.status));
      const res = await this._request(this.api + "/stories?" + q.toString());
      assertTapdOk(res, "获取需求列表");
      const rawRows = toRawRows(res.data);
      for (const row of rawRows) {
        const s = unwrapStory(row);
        if (!s || s.id === undefined || s.id === null || String(s.id) === "") continue;
        if (!ownerMatches(s, this.owner)) continue;
        const id = String(s.id);
        if (seen.has(id)) continue;
        seen.add(id);
        items.push(this._mapStory(s));
      }
      // 判停只看服务端原始返回行数：owner 过滤或按 id 去重后的长度可能小于 limit，不能拿来判停。
      if (rawRows.length < pageSize) break;
      if (page === MAX_PAGES) this.log?.("TAPD 需求分页达到上限 " + MAX_PAGES + " 页，已停止继续拉取");
    }
    return items;
  }

  // 分页拉取某需求的全部评论（原始行数判停 + 按 id 去重 + 安全上限）。
  async _fetchComments(entryId, action) {
    const id = String(entryId);
    const comments = [];
    const seen = new Set();
    for (let page = 1; page <= MAX_PAGES; page++) {
      const q = new URLSearchParams();
      q.set("workspace_id", this.workspaceId);
      q.set("entry_type", "stories");
      q.set("entry_id", id);
      q.set("limit", String(COMMENT_PAGE_SIZE));
      q.set("page", String(page));
      const res = await this._request(this.api + "/comments?" + q.toString());
      assertTapdOk(res, action);
      const rawRows = toRawRows(res.data);
      for (const row of rawRows) {
        const c = unwrapComment(row);
        if (!c) continue;
        if (c.id !== undefined && c.id !== null && String(c.id) !== "") {
          const cid = String(c.id);
          if (seen.has(cid)) continue;
          seen.add(cid);
        }
        comments.push(c);
      }
      if (rawRows.length < COMMENT_PAGE_SIZE) break;
      if (page === MAX_PAGES) this.log?.("TAPD 评论分页达到上限 " + MAX_PAGES + " 页，已停止继续拉取");
    }
    return comments;
  }

  async fetchRequirement(issue) {
    if (!issue || issue.id === undefined || issue.id === null || String(issue.id) === "") {
      throw new Error("TAPD 获取需求详情失败：缺少 issue.id");
    }
    const id = String(issue.id);
    const q = new URLSearchParams({ workspace_id: this.workspaceId });
    const res = await this._request(this.api + "/stories/" + encodeURIComponent(id) + "?" + q.toString());
    assertTapdOk(res, "获取需求详情");
    const s = extractStoryFromData(res.data);
    if (!s) throw new Error("TAPD 获取需求详情失败：响应 data 中没有 Story（id=" + id + "）");

    const comments = await this._fetchComments(id, "获取评论");
    const body = stripHtml(s.description);
    const issueWith = {
      ...issue,
      title: s.name ?? issue.title,
      status: s.v_status ?? s.status ?? issue.status,
      assignee: s.owner ?? issue.assignee ?? this.owner,
    };
    const base = toRequirementText(issueWith, body, { source: "TAPD", workspaceId: this.cfg.workspaceId });
    const commentLines = comments.map((c) => {
      const author = c.author ?? "未知";
      const created = c.created ?? "";
      const content = stripHtml(c.description);
      return "- **" + author + "**（" + created + "）：" + content;
    });
    const section = ["## 评论（" + comments.length + " 条）", "", ...commentLines].join("\n");
    const text = base.replace(/\s+$/, "") + "\n\n" + section + "\n";
    const meta = {
      source: "tapd",
      url: issue.url,
      workspaceId: this.cfg.workspaceId,
      fetchedAt: new Date().toISOString(),
      vStatus: s.v_status ?? null,
      status: s.v_status ?? s.status ?? issue.status ?? "Unknown",
      commentCount: comments.length,
      dueDate: s.due ?? null,
      priority: s.priority_label ?? s.priority ?? null,
    };
    return { text, meta };
  }

  async postComment(issue, markdown) {
    if (!issue || issue.id === undefined || issue.id === null || String(issue.id) === "") {
      throw new Error("TAPD 发表评论失败：缺少 issue.id");
    }
    const entryId = String(issue.id);
    const description = String(markdown ?? "");
    const form = new URLSearchParams({
      workspace_id: this.workspaceId,
      entry_type: "stories",
      entry_id: entryId,
      description,
      author: this.owner,
    });
    const res = await this._request(this.api + "/comments", {
      method: "POST",
      headers: { ...this.headers, "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    assertTapdOk(res, "发表评论");

    let id = extractCreatedCommentId(res.data);
    if (id === null) {
      // 创建响应没给 id：先回读列表，按 author + description 找最新一条。
      const list = await this._fetchComments(entryId, "回读评论");
      const found = pickLatestMatchingComment(list, this.owner, description);
      if (!found) throw new Error("TAPD 回读评论失败：创建响应未返回评论 id，且回读列表中找不到 author 与 description 相同的评论");
      if (found.id === undefined || found.id === null || String(found.id) === "") throw new Error("TAPD 回读评论失败：匹配到的评论缺少 id");
      id = String(found.id);
    }

    // 无论 id 来自创建响应还是回读匹配，都必须再回读确认该 id 存在且 entry_id 属于当前需求。
    const confirmed = await this._fetchComments(entryId, "回读确认评论");
    const hit = confirmed.find((c) => c.id !== undefined && c.id !== null && String(c.id) === id);
    if (!hit) throw new Error("TAPD 回读评论失败：回读列表中找不到新评论 id=" + id);
    if (String(hit.entry_id ?? "") !== entryId) {
      throw new Error("TAPD 回读评论失败：评论 id=" + id + " 的 entry_id 与需求不匹配（期望 " + entryId + "，实际 " + String(hit.entry_id) + "）");
    }
    return { ok: true, id, url: issue.url };
  }

  async listTransitions() {
    // 状态值是项目自定义的（如 planning / status_2 / status_3 / developing / resolved），不再写死通用枚举。
    return this.cfg.transitions ?? [];
  }

  async transition(issue, status) {
    if (!issue || issue.id === undefined || issue.id === null || String(issue.id) === "") {
      throw new Error("TAPD 更新需求状态失败：缺少 issue.id");
    }
    if (status === undefined || status === null || String(status).trim() === "") {
      throw new Error("TAPD 更新需求状态失败：缺少目标状态");
    }
    // 按归档 tapd_write.py 的 status 子命令实测写法：POST /stories（不是 PUT /stories/{id}），
    // 表单字段 workspace_id + id + status；status 传项目自定义值（如 resolved / status_2 / developing）。
    // 这里只校验写入响应 status==1；状态枚举与字段权限仍需在各自真实租户验证。
    const form = new URLSearchParams({
      workspace_id: this.workspaceId,
      id: String(issue.id),
      status: String(status),
    });
    const res = await this._request(this.api + "/stories", {
      method: "POST",
      headers: { ...this.headers, "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    assertTapdOk(res, "更新需求状态");
    return { ok: true };
  }
}
