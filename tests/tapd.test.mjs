//
// TAPD 适配器离线测试：用本地 node:http 假 TAPD 服务真实验证请求参数、鉴权头、分页与回读。
// 零第三方依赖，不访问真实平台。
//

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import {
  STATUS_CATEGORIES,
  normalizeCategory,
  validateIssue,
  validateAdapter,
  validateInstance,
} from "../trackers/lib/contract.mjs";
import { adapter } from "../trackers/adapters/tapd.mjs";

const WORKSPACE = "ws-1001";
const OWNER = "alice";

// 启动本地假 TAPD：记录每个请求的 method/url/headers/body，并按 handler 返回 JSON（或 __raw 原始响应）。
async function withFake(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const u = new URL(req.url, "http://127.0.0.1");
      const query = {};
      for (const [k, v] of u.searchParams) query[k] = v;
      let form = null;
      const contentType = String(req.headers["content-type"] ?? "");
      if (contentType.toLowerCase().startsWith("application/x-www-form-urlencoded")) {
        form = {};
        for (const [k, v] of new URLSearchParams(raw)) form[k] = v;
      }
      const rec = { method: req.method, url: req.url, pathname: u.pathname, query, headers: req.headers, body: raw, form };
      requests.push(rec);
      let out;
      try {
        out = handler(rec);
      } catch (err) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end("fake tapd handler error: " + (err?.stack ?? err));
        return;
      }
      if (out && Object.prototype.hasOwnProperty.call(out, "__raw")) {
        res.writeHead(out.statusCode ?? 200, { "content-type": "text/plain; charset=utf-8" });
        res.end(String(out.__raw));
        return;
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(out ?? { status: 0, info: "empty fake response" }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const apiBase = "http://127.0.0.1:" + address.port;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  return { apiBase, requests };
}

function tapdCfg(srv, extra = {}) {
  return { kind: "tapd", workspaceId: WORKSPACE, token: "tkn", owner: OWNER, apiBase: srv.apiBase, ...extra };
}

function story(id, extra = {}) {
  return { Story: { id, name: "需求 " + id, v_status: "开发中", status: "developing", owner: OWNER, ...extra } };
}

// ---------- normalizeCategory ----------

test("normalizeCategory 默认规则覆盖中英文状态并避免误判", () => {
  assert.deepEqual(STATUS_CATEGORIES, ["todo", "in_progress", "done"]);
  const done = ["Done", "已完成", "已关闭", "已解决", "已发布", "已实现", "已拒绝", "已取消", "已作废", "搁置", "implemented", "rejected", "cancelled", "canceled", "closed", "completed", "resolved", "verified", "released"];
  for (const s of done) assert.equal(normalizeCategory(s), "done", s);
  const inProgress = ["In Progress", "开发中", "研发中", "处理中", "进行中", "实现中", "设计中", "测试中", "研发完成", "开发完成", "待验收", "验收中", "developing", "in dev", "designing", "testing", "in progress", "doing", "active"];
  for (const s of inProgress) assert.equal(normalizeCategory(s), "in_progress", s);
  const todo = ["Open", "规划", "planning", "新建", "待处理", "未开始", "重新打开", "reopened", "待办"];
  for (const s of todo) assert.equal(normalizeCategory(s), "todo", s);
  // 易误判：否定词与待发布不能被当成已完成
  for (const s of ["不通过", "验收不通过", "待发布", "未完成"]) assert.equal(normalizeCategory(s), "todo", s);
  // 旧断言保持不变
  assert.equal(normalizeCategory("Done"), "done");
  assert.equal(normalizeCategory("已关闭"), "done");
  assert.equal(normalizeCategory("In Progress"), "in_progress");
  assert.equal(normalizeCategory("开发中"), "in_progress");
  assert.equal(normalizeCategory("Open"), "todo");
  assert.equal(normalizeCategory(""), "todo");
  assert.equal(normalizeCategory(undefined), "todo");
  // trim + 小写 + 折叠空白/下划线/连字符
  assert.equal(normalizeCategory("  DONE  "), "done");
  assert.equal(normalizeCategory("  In   Progress "), "in_progress");
  assert.equal(normalizeCategory("in_progress"), "in_progress");
  assert.equal(normalizeCategory("in-progress"), "in_progress");
  assert.equal(normalizeCategory(" 研发完成 "), "in_progress");
  assert.equal(normalizeCategory("搁置"), "done");
  for (const c of STATUS_CATEGORIES) assert.equal(normalizeCategory(c), c, c);
});

test("normalizeCategory 优先使用 statusMap 且仅接受合法分类值", () => {
  // raw 原文键与自定义映射
  assert.equal(normalizeCategory("待评审", { "待评审": "in_progress" }), "in_progress");
  // 小写键 + 输入大小写/空白归一
  assert.equal(normalizeCategory("In Review", { "in review": "done" }), "done");
  assert.equal(normalizeCategory("  IN REVIEW ", { "in review": "in_progress" }), "in_progress");
  // 覆盖默认规则（含中文默认 done 的状态）
  assert.equal(normalizeCategory("已完成", { "已完成": "todo" }), "todo");
  assert.equal(normalizeCategory("测试中", { "测试中": "done" }), "done");
  assert.equal(normalizeCategory("Done", { "Done": "in_progress" }), "in_progress");
  // 非法分类值忽略，回落默认规则
  assert.equal(normalizeCategory("待评审", { "待评审": "closed" }), "todo");
  assert.equal(normalizeCategory("测试中", { "测试中": "bogus" }), "in_progress");
  assert.equal(normalizeCategory("Done", { "Done": "IN_PROGRESS" }), "done");
  assert.equal(normalizeCategory("Done", { "done": 123 }), "done");
  // 无配置 / 空配置 / null
  assert.equal(normalizeCategory("开发中", undefined), "in_progress");
  assert.equal(normalizeCategory("开发中", {}), "in_progress");
  assert.equal(normalizeCategory("开发中", null), "in_progress");
  // 空状态不被 statusMap 劫持
  assert.equal(normalizeCategory("", { "": "done" }), "todo");
});

// ---------- 工厂 / 鉴权 ----------

test("adapter 导出形状与 registry 契约保持不变", async (t) => {
  const srv = await withFake(t, () => ({ status: 1, data: [] }));
  assert.equal(adapter.kind, "tapd");
  assert.deepEqual(adapter.capabilities, { postComment: true, transitions: true });
  assert.equal(typeof adapter.create, "function");
  const inst = adapter.create(tapdCfg(srv), () => {});
  assert.deepEqual(validateAdapter("tapd", adapter), []);
  assert.deepEqual(validateInstance("tapd", inst, adapter), []);
});

test("Bearer 优先：token-only + owner 可用，不要求 username/password", async (t) => {
  const srv = await withFake(t, () => ({ status: 1, data: [] }));
  const inst = adapter.create({ kind: "tapd", workspaceId: WORKSPACE, token: "tkn", owner: OWNER, apiBase: srv.apiBase });
  const items = await inst.listAssigned({ limit: 2 });
  assert.deepEqual(items, []);
  assert.equal(srv.requests.length, 1);
  const req = srv.requests[0];
  assert.equal(req.method, "GET");
  assert.equal(req.pathname, "/stories");
  assert.equal(req.headers.authorization, "Bearer tkn");
  assert.equal(req.headers.accept, "application/json");
  assert.deepEqual(req.query, { workspace_id: WORKSPACE, owner: OWNER, with_v_status: "1", limit: "2", page: "1" });
  for (const k of ["assigned", "pagesize", "status"]) assert.equal(k in req.query, false, k);
});

test("Bearer 优先于 Basic，token-only 可用 username 作 owner，默认 limit 50", async (t) => {
  const srv = await withFake(t, () => ({ status: 1, data: [] }));
  const inst = adapter.create({ kind: "tapd", workspaceId: WORKSPACE, token: "tkn", username: "bob", password: "pw", apiBase: srv.apiBase });
  await inst.listAssigned({ limit: 5 });
  assert.equal(srv.requests[0].headers.authorization, "Bearer tkn");
  assert.equal(srv.requests[0].query.owner, "bob");
  // 只有 token + username（没有 password）也能工作
  const srv2 = await withFake(t, () => ({ status: 1, data: [] }));
  const inst2 = adapter.create({ kind: "tapd", workspaceId: WORKSPACE, token: "tkn2", username: "carol", apiBase: srv2.apiBase });
  await inst2.listAssigned();
  assert.equal(srv2.requests[0].headers.authorization, "Bearer tkn2");
  assert.equal(srv2.requests[0].query.owner, "carol");
  assert.equal(srv2.requests[0].query.limit, "50");
});

test("无 token 时回退 Basic，owner 缺省用 username，可用 cfg.owner 覆盖", async (t) => {
  const srv = await withFake(t, () => ({ status: 1, data: [] }));
  const inst = adapter.create({ kind: "tapd", workspaceId: WORKSPACE, username: "u1", password: "p1", apiBase: srv.apiBase });
  await inst.listAssigned({ limit: 1 });
  assert.equal(srv.requests[0].headers.authorization, "Basic " + Buffer.from("u1:p1").toString("base64"));
  assert.equal(srv.requests[0].headers.accept, "application/json");
  assert.equal(srv.requests[0].query.owner, "u1");
  const srv2 = await withFake(t, () => ({ status: 1, data: [] }));
  const inst2 = adapter.create({ kind: "tapd", workspaceId: WORKSPACE, username: "u1", password: "p1", owner: "alice", apiBase: srv2.apiBase });
  await inst2.listAssigned({ limit: 1 });
  assert.equal(srv2.requests[0].headers.authorization, "Basic " + Buffer.from("u1:p1").toString("base64"));
  assert.equal(srv2.requests[0].query.owner, "alice");
});

test("token 与 Basic 凭据都缺、token-only 缺 owner 时构造抛清晰错误", () => {
  assert.throws(() => adapter.create({ kind: "tapd", workspaceId: WORKSPACE }), /token.*username.*password/);
  assert.throws(() => adapter.create({ kind: "tapd", workspaceId: WORKSPACE, username: "u1" }), /token.*password/);
  assert.throws(() => adapter.create({ kind: "tapd", workspaceId: WORKSPACE, password: "p1" }), /token.*username/);
  assert.throws(() => adapter.create({ kind: "tapd", workspaceId: WORKSPACE, token: "tkn" }), /owner.*username/);
  assert.throws(() => adapter.create({ kind: "tapd", token: "tkn", owner: "alice" }), /workspaceId/);
});

// ---------- listAssigned ----------

test("listAssigned 按原始返回行数分页：第一页 owner 过滤后变少也不提前停，第二页不漏", async (t) => {
  const pages = {
    1: [
      story("101", { name: "我的-1", owner: "alice;bob" }),
      story("102", { name: "别人的", owner: "bob;alice2" }),
    ],
    2: [story("103", { name: "我的-2", v_status: "测试中", status: "status_3", owner: " alice " })],
  };
  const srv = await withFake(t, (req) => {
    if (req.method === "GET" && req.pathname === "/stories") return { status: 1, data: pages[Number(req.query.page)] ?? [] };
    return { status: 0, info: "unexpected " + req.method + " " + req.pathname };
  });
  const inst = adapter.create(tapdCfg(srv), () => {});
  const items = await inst.listAssigned({ limit: 2 });
  assert.deepEqual(items.map((x) => x.id), ["101", "103"]);
  assert.deepEqual(items.map((x) => x.title), ["我的-1", "我的-2"]);
  assert.equal(items[0].statusCategory, "in_progress");
  assert.equal(items[1].statusCategory, "in_progress");
  assert.deepEqual(srv.requests.map((r) => r.query.page), ["1", "2"]);
  for (const r of srv.requests) {
    assert.equal(r.pathname, "/stories");
    assert.equal(r.query.workspace_id, WORKSPACE);
    assert.equal(r.query.owner, "alice");
    assert.equal(r.query.with_v_status, "1");
    assert.equal(r.query.limit, "2");
    for (const k of ["assigned", "pagesize", "status"]) assert.equal(k in r.query, false, k);
  }
});

test("listAssigned 跨页按 id 去重，重复行仍按原始行数继续翻页", async (t) => {
  const pages = {
    1: [story("201"), story("201")],
    2: [story("202", { v_status: "测试中" })],
  };
  const srv = await withFake(t, (req) => ({ status: 1, data: pages[Number(req.query.page)] ?? [] }));
  const inst = adapter.create(tapdCfg(srv), () => {});
  const items = await inst.listAssigned({ limit: 2 });
  assert.deepEqual(items.map((x) => x.id), ["201", "202"]);
  assert.deepEqual(srv.requests.map((r) => r.query.page), ["1", "2"]);
});

test("listAssigned 分页安全上限 200 页：服务端始终返回满页也不会死循环", async (t) => {
  const srv = await withFake(t, (req) => ({ status: 1, data: [story("id-" + req.query.page)] }));
  const logs = [];
  const inst = adapter.create(tapdCfg(srv), (m) => logs.push(m));
  const items = await inst.listAssigned({ limit: 1 });
  assert.equal(srv.requests.length, 200);
  assert.equal(items.length, 200);
  assert.equal(srv.requests[199].query.page, "200");
  assert.ok(logs.some((m) => m.includes("200")), "达到上限应有日志");
});

test("listAssigned 字段映射：v_status 分桶、时间、标签、截止/优先级/评论数/URL", async (t) => {
  const storyA = { id: 1001, name: "需求A", v_status: "开发中", status: "developing", owner: "alice;bob", modified: "2026-01-02 03:04:05", tags: "后端, 导出，  ", comment_count: "7", due: "2026-02-01", priority_label: "高", priority: "3" };
  const storyB = { id: 1002, v_status: "已实现", status: "resolved", owner: "alice", modified: "2026-01-02T03:04:05.000Z", tags: "", comment_count: 0, due: null, priority: "2" };
  const storyC = { id: 1003, v_status: "研发完成", status: "status_2", owner: "alice", comment_count: "not-a-number" };
  const storyD = { id: 1004, v_status: "测试中", status: "status_3" };
  const srv = await withFake(t, () => ({ status: "1", data: [{ Story: storyA }, { Story: storyB }, { Story: storyC }, { Story: storyD }] }));
  const inst = adapter.create(tapdCfg(srv, { urlPrefix: "https://tapd.example.com/ws-1001///" }), () => {});
  const items = await inst.listAssigned({ limit: 50 });
  assert.equal(items.length, 4);
  const [a, b, c, d] = items;

  assert.equal(a.id, "1001");
  assert.equal(a.key, "TAPD-1001");
  assert.equal(a.title, "需求A");
  assert.equal(a.url, "https://tapd.example.com/ws-1001/story/1001");
  assert.equal(a.status, "开发中");
  assert.equal(a.vStatus, "开发中");
  assert.equal(a.statusCategory, "in_progress");
  assert.equal(a.assignee, "alice;bob");
  assert.equal(a.updatedAt, "2026-01-02T03:04:05+08:00");
  assert.deepEqual(a.labels, ["后端", "导出"]);
  assert.equal(a.commentCount, 7);
  assert.equal(a.dueDate, "2026-02-01");
  assert.equal(a.priority, "高");
  assert.deepEqual(a.raw, storyA);
  assert.deepEqual(validateIssue(a), []);

  assert.equal(b.id, "1002");
  assert.equal(b.title, "(无标题)", "name 缺失回退 (无标题)");
  assert.equal(b.status, "已实现");
  assert.equal(b.statusCategory, "done");
  assert.equal(b.updatedAt, "2026-01-02T03:04:05.000Z", "已是 ISO 的时间原样保留");
  assert.deepEqual(b.labels, []);
  assert.equal(b.commentCount, 0, "数字 0 是合法评论数");
  assert.equal(b.dueDate, null);
  assert.equal(b.priority, "2", "priority_label 缺失回退 priority");

  assert.equal(c.title, "(无标题)");
  assert.equal(c.status, "研发完成");
  assert.equal(c.vStatus, "研发完成");
  assert.equal(c.statusCategory, "in_progress");
  assert.equal(c.updatedAt, "1970-01-01T00:00:00.000Z", "modified 缺失用 epoch");
  assert.equal("commentCount" in c, false, "不可转数字的 comment_count 不产出 commentCount");
  assert.equal(c.dueDate, null);
  assert.equal(c.priority, null);
  assert.deepEqual(c.labels, []);

  assert.equal(d.assignee, "alice", "owner 字段缺失回退配置 owner");
  assert.equal(d.status, "测试中");
  assert.equal(d.statusCategory, "in_progress");
  assert.equal(d.vStatus, "测试中");
});

test("listAssigned 未配 urlPrefix 时 url 为空串；statusMap 可覆盖；cfg.status 仅非 all 时附加", async (t) => {
  const rows = [
    story("301", { name: "待评审单", v_status: "待评审", status: "custom_1" }),
    story("302", { name: "待发布单", v_status: "待发布", status: "custom_2" }),
  ];
  const srv = await withFake(t, () => ({ status: 1, data: rows }));
  const inst = adapter.create(tapdCfg(srv, { statusMap: { "待评审": "in_progress" } }), () => {});
  const items = await inst.listAssigned({ limit: 10 });
  assert.equal(items[0].url, "");
  assert.equal(items[0].statusCategory, "in_progress");
  assert.equal(items[1].statusCategory, "todo");
  assert.equal("status" in srv.requests[0].query, false);

  const instAll = adapter.create(tapdCfg(srv, { status: "all" }), () => {});
  await instAll.listAssigned({ limit: 10 });
  assert.equal("status" in srv.requests[1].query, false, "显式 status:all 也不发送");

  const instFiltered = adapter.create(tapdCfg(srv, { status: "custom_1" }), () => {});
  await instFiltered.listAssigned({ limit: 10 });
  assert.equal(srv.requests[2].query.status, "custom_1");
});

test("listAssigned 响应 status:0 抛错且包含 TAPD 与 info", async (t) => {
  const srv = await withFake(t, () => ({ status: 0, info: "invalid token: token expired", data: [] }));
  const inst = adapter.create(tapdCfg(srv), () => {});
  await assert.rejects(() => inst.listAssigned({ limit: 2 }), (err) => {
    assert.match(err.message, /TAPD/);
    assert.ok(err.message.includes("invalid token: token expired"), err.message);
    assert.match(err.message, /info=/);
    return true;
  });
  assert.equal(srv.requests.length, 1);
});

// ---------- fetchRequirement ----------

test("fetchRequirement 去 HTML、分两页拉评论、meta 含 vStatus/dueDate/priority/commentCount", async (t) => {
  const page1 = [];
  for (let i = 0; i < 200; i++) {
    page1.push({ Comment: { id: "c-" + (i + 1), description: i === 0 ? "第一条评论" : "填充评论 " + i, author: i === 0 ? "alice" : "filler", created: "2026-01-02 10:00:00", entry_type: "stories", entry_id: "9001" } });
  }
  const page2 = [
    { Comment: { id: "c-201", description: "<p>评论<b>加粗</b></p><p>第二行 &amp; 结束</p>", author: "bob", created: "2026-01-03 12:00:00", entry_type: "stories", entry_id: "9001" } },
    { Comment: { id: "c-202", description: "最后一条", author: "carol", created: "2026-01-04 08:30:00", entry_type: "stories", entry_id: "9001" } },
  ];
  const storyDetail = { id: "9001", name: "需求详情", v_status: "测试中", status: "status_3", owner: "alice;bob", description: "<p>第一段</p><p>第二段<br/>换行 &amp; 转义</p>", due: "2026-03-01", priority_label: "紧急", priority: "1", modified: "2026-01-05 09:00:00", comment_count: 202 };
  const srv = await withFake(t, (req) => {
    if (req.method === "GET" && req.pathname === "/stories/9001") return { status: 1, data: [{ Story: storyDetail }] };
    if (req.method === "GET" && req.pathname === "/comments") {
      const page = Number(req.query.page);
      return { status: 1, data: page === 1 ? page1 : (page === 2 ? page2 : []) };
    }
    return { status: 0, info: "unexpected " + req.method + " " + req.pathname };
  });
  const inst = adapter.create(tapdCfg(srv, { workspaceId: "ws-req" }), () => {});
  const issue = { id: "9001", key: "TAPD-9001", title: "旧标题", url: "https://tapd.example.com/story/9001", status: "旧状态", assignee: "旧指派人", updatedAt: "2026-01-01T00:00:00.000Z", statusCategory: "todo" };
  const res = await inst.fetchRequirement(issue);

  assert.equal(srv.requests.length, 3);
  assert.equal(srv.requests[0].method, "GET");
  assert.equal(srv.requests[0].pathname, "/stories/9001");
  assert.deepEqual(srv.requests[0].query, { workspace_id: "ws-req" });
  assert.equal(srv.requests[0].headers.authorization, "Bearer tkn");
  assert.equal(srv.requests[0].headers.accept, "application/json");
  assert.deepEqual(srv.requests[1].query, { workspace_id: "ws-req", entry_type: "stories", entry_id: "9001", limit: "200", page: "1" });
  assert.deepEqual(srv.requests[2].query, { workspace_id: "ws-req", entry_type: "stories", entry_id: "9001", limit: "200", page: "2" });
  for (const r of srv.requests.slice(1)) {
    assert.equal(r.method, "GET");
    assert.equal(r.pathname, "/comments");
    assert.equal(r.headers.authorization, "Bearer tkn");
  }

  assert.match(res.text, /^# TAPD-9001 · 需求详情/m);
  assert.ok(res.text.includes("- 来源平台：TAPD"));
  assert.ok(res.text.includes("- 原始链接：https://tapd.example.com/story/9001"));
  assert.ok(res.text.includes("- 状态：测试中"));
  assert.ok(res.text.includes("- 指派人：alice;bob"));
  assert.ok(res.text.includes("第一段\n第二段\n换行 & 转义"), "HTML 应被去标签并反转义");
  assert.equal(res.text.includes("<p>"), false);
  assert.equal(res.text.includes("&amp;"), false);
  assert.ok(res.text.includes("## 评论（202 条）"));
  assert.ok(res.text.includes("- **alice**（2026-01-02 10:00:00）：第一条评论"));
  assert.ok(res.text.includes("- **bob**（2026-01-03 12:00:00）：评论加粗\n第二行 & 结束"), "评论正文也应去 HTML");
  assert.ok(res.text.includes("- **carol**（2026-01-04 08:30:00）：最后一条"), "第二页评论不能漏");

  assert.equal(res.meta.source, "tapd");
  assert.equal(res.meta.url, issue.url);
  assert.equal(res.meta.workspaceId, "ws-req");
  assert.equal(Number.isNaN(Date.parse(res.meta.fetchedAt)), false);
  assert.equal(res.meta.vStatus, "测试中");
  assert.equal(res.meta.status, "测试中");
  assert.equal(res.meta.commentCount, 202);
  assert.equal(res.meta.dueDate, "2026-03-01");
  assert.equal(res.meta.priority, "紧急");
  assert.deepEqual(validateIssue({ ...issue, ...res.meta }), []);
});

test("fetchRequirement 无评论写 0 条；v_status 缺失回退 status，priority 回退 priority，due 缺失为 null", async (t) => {
  const srv = await withFake(t, (req) => {
    if (req.pathname === "/stories/9002") return { status: 1, data: [{ Story: { id: "9002", name: "无评论需求", status: "Open", owner: "alice", description: "", priority: "2" } }] };
    if (req.pathname === "/comments") return { status: 1, data: [] };
    return { status: 0, info: "unexpected" };
  });
  const inst = adapter.create(tapdCfg(srv), () => {});
  const issue = { id: "9002", key: "TAPD-9002", title: "旧标题", url: "https://tapd.example.com/story/9002", status: "旧状态", updatedAt: "2026-01-01T00:00:00.000Z" };
  const res = await inst.fetchRequirement(issue);
  assert.ok(res.text.includes("## 评论（0 条）"));
  assert.ok(res.text.includes("（平台未提供正文）"));
  assert.ok(res.text.includes("- 状态：Open"));
  assert.equal(res.meta.vStatus, null);
  assert.equal(res.meta.status, "Open");
  assert.equal(res.meta.commentCount, 0);
  assert.equal(res.meta.dueDate, null);
  assert.equal(res.meta.priority, "2");
});

test("fetchRequirement 需求或评论响应 status:0 抛错含 TAPD info", async (t) => {
  const srv1 = await withFake(t, () => ({ status: 0, info: "story forbidden", data: [] }));
  const inst1 = adapter.create(tapdCfg(srv1), () => {});
  const issue = { id: "9003", key: "TAPD-9003", title: "t", url: "https://x/story/9003", status: "Open" };
  await assert.rejects(() => inst1.fetchRequirement(issue), (err) => {
    assert.match(err.message, /TAPD/);
    assert.ok(err.message.includes("story forbidden"), err.message);
    return true;
  });
  assert.equal(srv1.requests.length, 1, "需求详情失败后不应再拉评论");

  const srv2 = await withFake(t, (req) => {
    if (req.pathname === "/stories/9003") return { status: 1, data: [{ Story: { id: "9003", name: "t", status: "Open" } }] };
    return { status: 0, info: "comments forbidden", data: [] };
  });
  const inst2 = adapter.create(tapdCfg(srv2), () => {});
  await assert.rejects(() => inst2.fetchRequirement(issue), (err) => {
    assert.match(err.message, /TAPD/);
    assert.ok(err.message.includes("comments forbidden"), err.message);
    return true;
  });
});

// ---------- postComment ----------

test("postComment 成功：表单字段正确、返回 ok+id+url，并回读确认", async (t) => {
  const comments = [];
  const srv = await withFake(t, (req) => {
    if (req.method === "POST" && req.pathname === "/comments") {
      const id = "c-100";
      comments.push({ id, description: req.form.description, author: req.form.author, created: "2026-12-23 14:00:00", entry_type: req.form.entry_type, entry_id: req.form.entry_id });
      return { status: 1, info: "success", data: { id } };
    }
    if (req.method === "GET" && req.pathname === "/comments") return { status: 1, data: comments.map((c) => ({ Comment: c })) };
    return { status: 0, info: "unexpected " + req.method + " " + req.pathname };
  });
  const inst = adapter.create(tapdCfg(srv), () => {});
  const issue = { id: "42", key: "TAPD-42", url: "https://tapd.example.com/story/42", title: "需求" };
  const markdown = "# 自检报告\n\n最终结论：通过\n- 特殊字符 a+b=c & 中文";
  const res = await inst.postComment(issue, markdown);
  assert.deepEqual(res, { ok: true, id: "c-100", url: issue.url });
  assert.equal(srv.requests.length, 2);
  const post = srv.requests[0];
  assert.equal(post.method, "POST");
  assert.equal(post.pathname, "/comments");
  assert.equal(post.headers.authorization, "Bearer tkn");
  assert.equal(post.headers.accept, "application/json");
  assert.ok(String(post.headers["content-type"]).toLowerCase().startsWith("application/x-www-form-urlencoded"));
  assert.deepEqual(post.form, { workspace_id: WORKSPACE, entry_type: "stories", entry_id: "42", description: markdown, author: "alice" });
  assert.equal("object_type" in post.form, false);
  assert.equal("object_id" in post.form, false);
  const get = srv.requests[1];
  assert.equal(get.method, "GET");
  assert.equal(get.pathname, "/comments");
  assert.deepEqual(get.query, { workspace_id: WORKSPACE, entry_type: "stories", entry_id: "42", limit: "200", page: "1" });
  assert.equal(get.headers.authorization, "Bearer tkn");
  assert.equal(get.headers.accept, "application/json");
});

test("postComment 从 {id}/{Comment:{id}}/[{Comment:{id}}] 稳健提取新评论 id", async (t) => {
  const cases = [
    { name: "{id}", data: { id: 501 }, expected: "501" },
    { name: "{Comment:{id}}", data: { Comment: { id: "c-502" } }, expected: "c-502" },
    { name: "[{Comment:{id}}]", data: [{ Comment: { id: 503 } }], expected: "503" },
  ];
  for (const tc of cases) {
    const comments = [];
    const srv = await withFake(t, (req) => {
      if (req.method === "POST") {
        comments.push({ id: tc.expected, description: req.form.description, author: req.form.author, entry_type: req.form.entry_type, entry_id: req.form.entry_id, created: "2026-12-23 14:00:00" });
        return { status: "1", data: tc.data };
      }
      return { status: 1, data: comments.map((c) => ({ Comment: c })) };
    });
    const inst = adapter.create(tapdCfg(srv), () => {});
    const issue = { id: "42", url: "https://tapd.example.com/story/42" };
    const res = await inst.postComment(issue, "报告 " + tc.name);
    assert.equal(res.ok, true, tc.name);
    assert.equal(res.id, tc.expected, tc.name);
    assert.equal(res.url, issue.url, tc.name);
    assert.equal(srv.requests.filter((r) => r.method === "GET").length, 1, tc.name + " 应回读一次");
  }
});

test("postComment 回读可分页找到位于第二页的新评论", async (t) => {
  const page1 = [];
  for (let i = 0; i < 200; i++) page1.push({ Comment: { id: "old-" + i, author: "other", description: "旧评论 " + i, entry_id: "42", created: "2026-01-01 00:00:00" } });
  const newComment = { id: "c-new-page2", author: "alice", description: "分页回读报告", entry_id: "42", entry_type: "stories", created: "2026-12-23 14:00:00" };
  let created = false;
  const srv = await withFake(t, (req) => {
    if (req.method === "POST") { created = true; return { status: 1, data: { id: "c-new-page2" } }; }
    if (req.pathname === "/comments") {
      const page = Number(req.query.page);
      if (page === 1) return { status: 1, data: page1 };
      if (page === 2) return { status: 1, data: created ? [{ Comment: newComment }] : [] };
      return { status: 1, data: [] };
    }
    return { status: 0, info: "unexpected" };
  });
  const inst = adapter.create(tapdCfg(srv), () => {});
  const issue = { id: "42", url: "https://tapd.example.com/story/42" };
  const res = await inst.postComment(issue, "分页回读报告");
  assert.deepEqual(res, { ok: true, id: "c-new-page2", url: issue.url });
  const gets = srv.requests.filter((r) => r.method === "GET");
  assert.deepEqual(gets.map((r) => r.query.page), ["1", "2"]);
  assert.deepEqual(gets.map((r) => r.query.limit), ["200", "200"]);
});

test("postComment 创建响应未给 id 时回读匹配 author+description 的最新一条", async (t) => {
  const description = "回退匹配报告";
  const comments = [
    { id: "c-new", author: "alice", description, entry_id: "42", entry_type: "stories", created: "2026-12-23 10:00:00" },
    { id: "c-old", author: "alice", description, entry_id: "42", entry_type: "stories", created: "2026-12-22 09:00:00" },
    { id: "c-other-author", author: "bob", description, entry_id: "42", entry_type: "stories", created: "2026-12-23 11:00:00" },
    { id: "c-other-desc", author: "alice", description: description + "（旧）", entry_id: "42", entry_type: "stories", created: "2026-12-23 12:00:00" },
  ];
  const srv = await withFake(t, (req) => {
    if (req.method === "POST") return { status: 1, info: "success", data: {} };
    if (req.method === "GET" && req.pathname === "/comments") return { status: 1, data: comments.map((c) => ({ Comment: c })) };
    return { status: 0, info: "unexpected" };
  });
  const inst = adapter.create(tapdCfg(srv), () => {});
  const issue = { id: "42", url: "https://tapd.example.com/story/42" };
  const res = await inst.postComment(issue, description);
  assert.deepEqual(res, { ok: true, id: "c-new", url: issue.url });
  const gets = srv.requests.filter((r) => r.method === "GET");
  assert.equal(gets.length, 2, "一次匹配回读 + 一次确认回读");
  for (const g of gets) assert.equal(g.query.entry_id, "42");
});

test("postComment 未给 id 且回读找不到匹配评论时抛错含「回读」", async (t) => {
  const srv = await withFake(t, (req) => {
    if (req.method === "POST") return { status: 1, data: null };
    return { status: 1, data: [{ Comment: { id: "c-other", author: "bob", description: "其他", entry_id: "42", created: "2026-12-23 10:00:00" } }] };
  });
  const inst = adapter.create(tapdCfg(srv), () => {});
  await assert.rejects(() => inst.postComment({ id: "42", url: "u" }, "我的报告"), (err) => {
    assert.match(err.message, /回读/);
    assert.match(err.message, /TAPD/);
    return true;
  });
  assert.equal(srv.requests.filter((r) => r.method === "GET").length, 1);
});

test("postComment 创建 status:1 但回读找不到评论 id 时抛错含「回读」", async (t) => {
  const srv = await withFake(t, (req) => {
    if (req.method === "POST") return { status: 1, info: "success", data: { id: "c-ghost" } };
    return { status: 1, data: [{ Comment: { id: "c-other", author: "alice", description: "旧", entry_id: "42", created: "2026-12-23 10:00:00" } }] };
  });
  const inst = adapter.create(tapdCfg(srv), () => {});
  await assert.rejects(() => inst.postComment({ id: "42", url: "u" }, "报告"), (err) => {
    assert.match(err.message, /TAPD/);
    assert.match(err.message, /回读/);
    assert.ok(err.message.includes("c-ghost"), err.message);
    return true;
  });
  assert.equal(srv.requests.filter((r) => r.method === "GET").length, 1);
});

test("postComment 回读到同 id 但 entry_id 不匹配时抛错含「回读」", async (t) => {
  const srv = await withFake(t, (req) => {
    if (req.method === "POST") return { status: 1, data: { id: "c-wrong-entry" } };
    return { status: 1, data: [{ Comment: { id: "c-wrong-entry", author: "alice", description: "报告", entry_id: "99", created: "2026-12-23 10:00:00" } }] };
  });
  const inst = adapter.create(tapdCfg(srv), () => {});
  await assert.rejects(() => inst.postComment({ id: "42", url: "u" }, "报告"), (err) => {
    assert.match(err.message, /回读/);
    assert.ok(err.message.includes("entry_id"), err.message);
    return true;
  });
});

test("postComment 创建成功但回读响应 status:0 抛错含 TAPD info 与回读", async (t) => {
  const srv = await withFake(t, (req) => {
    if (req.method === "POST") return { status: 1, data: { id: "c-y" } };
    return { status: 0, info: "readback denied", data: [] };
  });
  const inst = adapter.create(tapdCfg(srv), () => {});
  await assert.rejects(() => inst.postComment({ id: "42", url: "u" }, "报告"), (err) => {
    assert.match(err.message, /TAPD/);
    assert.match(err.message, /回读/);
    assert.ok(err.message.includes("readback denied"), err.message);
    return true;
  });
});

test("postComment 创建响应 status:0 抛错且不进入回读", async (t) => {
  const srv = await withFake(t, (req) => {
    if (req.method === "POST") return { status: 0, info: "无评论权限", data: [] };
    return { status: 1, data: [] };
  });
  const inst = adapter.create(tapdCfg(srv), () => {});
  await assert.rejects(() => inst.postComment({ id: "42", url: "u" }, "报告"), (err) => {
    assert.match(err.message, /TAPD/);
    assert.ok(err.message.includes("无评论权限"), err.message);
    assert.match(err.message, /info=/);
    return true;
  });
  assert.equal(srv.requests.length, 1);
  assert.equal(srv.requests[0].method, "POST");
});

test("postComment HTTP 失败时抛错消息含 TAPD", async (t) => {
  const srv = await withFake(t, () => ({ __raw: "server exploded", statusCode: 500 }));
  const inst = adapter.create(tapdCfg(srv), () => {});
  await assert.rejects(() => inst.postComment({ id: "42", url: "u" }, "报告"), (err) => {
    assert.match(err.message, /TAPD/);
    assert.ok(err.message.includes("server exploded"), err.message);
    return true;
  });
});

// ---------- transitions ----------

test("listTransitions 返回配置的项目自定义状态，不再写死 Done/Rejected/Pause", async () => {
  const transitions = [{ id: "status_2", name: "研发完成", to: "研发完成" }, { id: "resolved", name: "已实现", to: "已实现" }];
  const inst = adapter.create({ kind: "tapd", workspaceId: WORKSPACE, token: "tkn", owner: OWNER, transitions });
  assert.deepEqual(await inst.listTransitions(), transitions);
  const inst2 = adapter.create({ kind: "tapd", workspaceId: WORKSPACE, token: "tkn", owner: OWNER });
  assert.deepEqual(await inst2.listTransitions(), []);
});

test("transition 按归档写法 POST /stories，带 workspace_id/id/status 并校验 status==1", async (t) => {
  const srv = await withFake(t, (req) => {
    if (req.method === "POST" && req.pathname === "/stories") return { status: "1", info: "success", data: { Story: { id: "77", status: "status_2", v_status: "研发完成" } } };
    return { status: 0, info: "unexpected " + req.method + " " + req.pathname };
  });
  const inst = adapter.create(tapdCfg(srv), () => {});
  const res = await inst.transition({ id: "77" }, "status_2");
  assert.deepEqual(res, { ok: true });
  assert.equal(srv.requests.length, 1);
  const req = srv.requests[0];
  assert.equal(req.method, "POST");
  assert.equal(req.pathname, "/stories");
  assert.equal(req.headers.authorization, "Bearer tkn");
  assert.equal(req.headers.accept, "application/json");
  assert.ok(String(req.headers["content-type"]).toLowerCase().startsWith("application/x-www-form-urlencoded"));
  assert.deepEqual(req.form, { workspace_id: WORKSPACE, id: "77", status: "status_2" });
});

test("transition 响应 status:0 抛错含 TAPD info", async (t) => {
  const srv = await withFake(t, () => ({ status: 0, info: "invalid status value", data: [] }));
  const inst = adapter.create(tapdCfg(srv), () => {});
  await assert.rejects(() => inst.transition({ id: "77" }, "bogus"), (err) => {
    assert.match(err.message, /TAPD/);
    assert.ok(err.message.includes("invalid status value"), err.message);
    return true;
  });
});
