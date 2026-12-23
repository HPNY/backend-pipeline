//
// Tracker 适配器契约。所有平台适配器实现同一组方法，
// watch.mjs 只依赖这层抽象，不关心背后是 Jira 还是禅道。
//

/** 归一化后的需求条目。所有适配器必须产出这个形状。 */
/**
 * @typedef {Object} Issue
 * @property {string} id            平台内部 id（稳定唯一）
 * @property {string} key           人类可读编号，如 ORD-42
 * @property {string} title         标题
 * @property {string} url           浏览器可打开的链接
 * @property {string} status        原始状态名
 * @property {"todo"|"in_progress"|"done"|string} statusCategory 归一化状态
 * @property {string} [assignee]    指派人
 * @property {string} updatedAt     ISO 时间，用于增量水位线
 * @property {string[]} [labels]
 * @property {object} [raw]         平台原始对象，排错用
 */

export const STATUS_CATEGORIES = ["todo", "in_progress", "done"];

const CATEGORY_SET = new Set(STATUS_CATEGORIES);

// 默认规则用「完整状态名精确匹配」，不做子串包含匹配：
// 子串匹配会把「待发布」当成 done（含“发布”）、把「未完成」当成 done（含“完成”），
// 也可能把「验收不通过」之类的否定状态误判。精确集合 + 常见同义词更可控。
// 研发完成/开发完成/待验收/验收中 仍属 in_progress（开发侧交付不等于验收完成）。
const DONE_STATUSES = new Set([
  "done", "completed", "complete", "closed", "resolved", "verified", "released", "implemented",
  "rejected", "cancelled", "canceled", "finished", "fixed", "merged", "shipped", "deployed",
  "已完成", "已关闭", "已解决", "已发布", "已实现", "已拒绝", "已取消", "已作废", "搁置",
  "完成", "关闭", "解决", "发布", "实现", "拒绝", "取消", "作废", "已上线", "已验收", "验收通过",
]);
const IN_PROGRESS_STATUSES = new Set([
  "in progress", "in development", "in dev", "indev", "developing", "development",
  "designing", "in design", "testing", "in testing", "doing", "active", "started",
  "in review", "reviewing", "under review", "in implementation", "implementing",
  "working", "processing", "verifying",
  "开发中", "研发中", "处理中", "进行中", "实现中", "设计中", "测试中", "研发完成", "开发完成",
  "待验收", "验收中", "联调中", "评审中", "验证中", "修复中", "修改中", "发布中",
]);
const TODO_STATUSES = new Set([
  "todo", "to do", "open", "planning", "planned", "plan", "new", "created", "pending",
  "backlog", "triage", "unstarted", "not started", "reopened", "reopen", "re opened",
  "规划", "规划中", "新建", "待处理", "未开始", "重新打开", "待办", "待发布",
  "待开发", "待评审", "待开始", "待排期", "待规划", "未启动", "未处理", "未完成", "重新激活",
]);

// 归一化键：trim → 小写 → 折叠空白，并把 _ 与 - 当作空格（in_progress / in-progress → in progress）。
function canonicalStatus(value) {
  return String(value ?? "").trim().toLowerCase().replace(/[\s_-]+/g, " ");
}

/**
 * 把平台原始状态归到 todo / in_progress / done 三类。
 * @param {*} s 平台原始状态字符串（会先 trim 再小写匹配）
 * @param {Record<string, "todo"|"in_progress"|"done">|Map<string, string>} [statusMap]
 *   按工作空间自定义的映射（raw 原文或小写键均可）。优先级高于默认规则；
 *   值不是合法分类时忽略该条，继续走默认规则。
 */
export function normalizeCategory(s, statusMap) {
  const key = canonicalStatus(s);
  // 1) 配置优先。raw 原文 / 小写键都通过 canonicalStatus 对齐后再比较。
  if (key && statusMap && typeof statusMap === "object") {
    const entries = statusMap instanceof Map ? statusMap.entries() : (Array.isArray(statusMap) ? [] : Object.entries(statusMap));
    for (const [k, v] of entries) {
      if (typeof v !== "string" || !CATEGORY_SET.has(v)) continue; // 仅接受合法分类值
      if (canonicalStatus(k) === key) return v;
    }
  }
  // 2) 默认规则。未知状态/空值沿用旧行为落到 todo，避免把没见过的状态当成已结束。
  if (!key) return "todo";
  if (DONE_STATUSES.has(key)) return "done";
  if (IN_PROGRESS_STATUSES.has(key)) return "in_progress";
  if (TODO_STATUSES.has(key)) return "todo";
  return "todo";
}

/** 校验适配器返回的 issue 形状，返回错误数组（空数组表示合法）。 */
export function validateIssue(it) {
  const errs = [];
  if (!it || typeof it !== "object") return ["issue 不是对象"];
  for (const k of ["id", "key", "title", "url", "status"]) {
    if (typeof it[k] !== "string" || !it[k]) errs.push("缺少字段 " + k);
  }
  if (it.statusCategory && !STATUS_CATEGORIES.includes(it.statusCategory)) {
    errs.push("statusCategory 非法：" + it.statusCategory);
  }
  if (!it.statusCategory) errs.push("缺少 statusCategory");
  if (it.updatedAt && Number.isNaN(Date.parse(it.updatedAt))) errs.push("updatedAt 不是合法时间：" + it.updatedAt);
  return errs;
}

/** 适配器模块导出的工厂对象必须提供的字段。 */
export const FACTORY_FIELDS = ["create"];

/** 实例（create(cfg, log) 的返回值）必须实现的方法。 */
export const REQUIRED_METHODS = ["listAssigned", "fetchRequirement"];

/** 校验模块导出的工厂对象，返回错误数组（空数组表示合法）。 */
export function validateAdapter(kind, adapter) {
  const errs = [];
  if (!adapter || typeof adapter !== "object") return ["适配器导出必须是对象"];
  if (adapter.kind !== kind) errs.push("kind 不匹配：期望 " + kind + "，实际 " + adapter.kind);
  if (typeof adapter.create !== "function") errs.push("缺少 create(cfg, log) 工厂方法");
  if (adapter.capabilities != null && typeof adapter.capabilities !== "object") errs.push("capabilities 必须是对象");
  return errs;
}

/**
 * 校验 create() 返回的实例。工厂校验通过不等于实例可用，
 * 真正调 API 的是实例，所以能力声明要在这里对账。
 */
export function validateInstance(kind, instance, adapter) {
  const errs = validateAdapter(kind, adapter);
  if (errs.length) return errs;
  if (!instance || typeof instance !== "object") return ["create() 必须返回对象"];
  for (const m of REQUIRED_METHODS) if (typeof instance[m] !== "function") errs.push("实例缺少方法 " + m);
  const caps = capabilitiesOf(adapter);
  if (caps.postComment && typeof instance.postComment !== "function") errs.push("声明了 postComment 能力但实例没实现");
  if (caps.transitions && (typeof instance.listTransitions !== "function" || typeof instance.transition !== "function")) {
    errs.push("声明了 transitions 能力但实例没实现 listTransitions/transition");
  }
  if (caps.appendBlocks && typeof instance.appendReport !== "function") errs.push("声明了 appendBlocks 能力但实例没实现 appendReport");
  return errs;
}

export function capabilitiesOf(adapter) {
  return { postComment: false, transitions: false, appendBlocks: false, ...(adapter?.capabilities ?? {}) };
}

/** 把需求原文整理成可落盘的纯文本。适配器只需返回 markdown 字符串。 */
export function toRequirementText(issue, body, extra = {}) {
  const parts = [
    "# " + issue.key + " · " + issue.title,
    "",
    "- 来源平台：" + (extra.source ?? "未知"),
    "- 原始链接：" + issue.url,
    "- 状态：" + issue.status,
    "- 指派人：" + (issue.assignee ?? "未提供"),
    "- 更新时间：" + (issue.updatedAt ?? "未提供"),
  ];
  if (extra.labels?.length) parts.push("- 标签：" + extra.labels.join("、"));
  parts.push("", "## 需求正文", "", body?.trim() || "（平台未提供正文）", "");
  return parts.join("\n");
}

/** run slug：平台编号小写 + 连字符，保证 ^[a-z0-9][a-z0-9-]*$。 */
export function slugOf(issue) {
  const base = (issue.key || issue.id || "req").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return base || "req";
}
