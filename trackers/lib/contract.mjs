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

export function normalizeCategory(s) {
  const x = String(s ?? "").toLowerCase();
  if (/done|completed|closed|resolved|已解决|已完成|已关闭|已发布|verified|发布/.test(x)) return "done";
  if (/progress|doing|active|in.?dev|开发中|处理中|进行中|实现中/.test(x)) return "in_progress";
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
