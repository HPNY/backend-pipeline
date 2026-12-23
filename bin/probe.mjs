#!/usr/bin/env node
// bin/probe.mjs — backend-pipeline 只读 OpenAPI/Swagger 取证探针（零第三方依赖，Node 20+）。
//
// 用法：node bin/probe.mjs swagger --url <http(s) URL | file:// URL | 本地路径> [选项]
// 约束：只读。HTTP 只发 GET；本地只读 --url 指定文件；唯一会写入的是 --cache 指定文件。
// 设计：抓取/缓存/CLI 在文件后半部分；解析、展开、检索全部是导出的纯函数，便于单测。
// 详细参数、JSON 字段与已知限制见 --help。

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import https from "node:https";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_MAX_DEPTH = 3;
export const DEFAULT_RETRIES = 3;
export const DEFAULT_RETRY_DELAY = 3000;
export const DEFAULT_TIMEOUT = 15000;
export const CACHE_FALLBACK_NOTICE = "实时抓取失败，使用缓存";

const HTTP_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const TICK = String.fromCharCode(96); // Markdown 反引号

export class ProbeError extends Error {
  constructor(message, code = "PROBE_ERROR") {
    super(message);
    this.name = "ProbeError";
    this.code = code;
  }
}

function usageError(message) {
  return new ProbeError(message, "USAGE");
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return obj !== null && obj !== undefined && Object.prototype.hasOwnProperty.call(obj, key);
}

function stripBom(text) {
  return typeof text === "string" && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function safeDecode(text) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function errorMessage(err) {
  if (err instanceof Error) return err.message;
  return String(err);
}

function normalizeKeywords(input) {
  const raw = input === undefined || input === null ? [] : Array.isArray(input) ? input : [input];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    for (const piece of item.split(/[,，]/)) {
      const text = piece.trim();
      if (!text) continue;
      const lower = text.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      out.push(text);
    }
  }
  return out;
}

function normalizePathFilters(input) {
  const raw = input === undefined || input === null ? [] : Array.isArray(input) ? input : [input];
  const out = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const text = item.trim();
    if (!text) continue;
    const segments = text
      .split("/")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => s.toLowerCase());
    out.push({ raw: text, segments });
  }
  return out;
}

function normalizeDefQueries(input) {
  const raw = input === undefined || input === null ? [] : Array.isArray(input) ? input : [input];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const text = item.trim();
    if (!text) continue;
    const lower = text.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(text);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. JSON Pointer / $ref 解析
// ---------------------------------------------------------------------------

function unescapePointerToken(token) {
  // RFC 6901：先 ~1 -> /，再 ~0 -> ~（顺序不能反，否则 ~01 会被误解成 /）。
  return token.replace(/~1/g, "/").replace(/~0/g, "~");
}

function escapePointerToken(token) {
  return String(token).replace(/~/g, "~0").replace(/\//g, "~1");
}

/**
 * 解析本地 $ref（JSON Pointer 片段，如 "#/definitions/Order"、"#/components/schemas/Order"、
 * "#/components/parameters/TraceId" 或任意 "#/..." 本地指针）。
 * 支持 "/" 分段、~1/~0 反转义、数组下标与 %xx 百分号解码。
 * 返回目标值；找不到、非本地引用（外部文件/URL）或指针非法时返回 undefined（不抛错）。
 */
export function resolveRef(root, ref) {
  if (typeof ref !== "string" || !ref.startsWith("#")) return undefined;
  const fragment = ref.slice(1);
  if (fragment === "") return root;
  if (!fragment.startsWith("/")) return undefined;
  const decoded = safeDecode(fragment);
  let cur = root;
  for (const rawToken of decoded.split("/").slice(1)) {
    const token = unescapePointerToken(rawToken);
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    if (Array.isArray(cur)) {
      if (!/^(0|[1-9][0-9]*)$/.test(token)) return undefined;
      const index = Number(token);
      if (index >= cur.length) return undefined;
      cur = cur[index];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, token)) return undefined;
      cur = cur[token];
    }
  }
  return cur;
}

/** 沿 $ref 链解析非 schema 对象（parameter / response / requestBody / pathItem 等），带循环保护。 */
export function derefObject(root, obj, seen) {
  const visited = seen instanceof Set ? seen : new Set();
  let cur = obj;
  let guard = 0;
  while (isPlainObject(cur) && typeof cur.$ref === "string") {
    if (visited.has(cur.$ref) || guard > 64) return undefined;
    visited.add(cur.$ref);
    guard += 1;
    const next = resolveRef(root, cur.$ref);
    if (next === undefined) return undefined;
    cur = next;
  }
  return cur;
}

/** 仅当 $ref 直接指向命名 schema（#/definitions/X 或 #/components/schemas/X）时返回名字。 */
function refNameOf(ref) {
  if (typeof ref !== "string") return undefined;
  const m = /^#\/(?:definitions|components\/schemas)\/([^/]+)$/.exec(ref);
  if (!m) return undefined;
  return unescapePointerToken(safeDecode(m[1]));
}

/** 引用末尾的标签，用于未解析/截断时的占位文案。 */
function refLabelOf(ref) {
  if (typeof ref !== "string") return "";
  const parts = ref.split("/");
  const last = parts[parts.length - 1] || "";
  return unescapePointerToken(safeDecode(last)) || ref;
}

function schemasOf(spec) {
  if (!isPlainObject(spec)) return {};
  if (isPlainObject(spec.components) && isPlainObject(spec.components.schemas)) return spec.components.schemas;
  if (isPlainObject(spec.definitions)) return spec.definitions;
  return {};
}

function refForSchemaName(spec, name) {
  if (isPlainObject(spec?.components?.schemas) && hasOwn(spec.components.schemas, name)) {
    return "#/components/schemas/" + escapePointerToken(name);
  }
  if (isPlainObject(spec?.definitions) && hasOwn(spec.definitions, name)) {
    return "#/definitions/" + escapePointerToken(name);
  }
  return undefined;
}

function findSchemaName(spec, query) {
  const schemas = schemasOf(spec);
  if (hasOwn(schemas, query)) return query;
  const lower = String(query).toLowerCase();
  for (const name of Object.keys(schemas)) {
    if (name.toLowerCase() === lower) return name;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 2. Schema 展开（$ref / allOf / oneOf / anyOf / additionalProperties / 循环与深度截断）
// ---------------------------------------------------------------------------

const METADATA_KEYS = [
  "description",
  "title",
  "format",
  "enum",
  "example",
  "default",
  "deprecated",
  "readOnly",
  "writeOnly",
];

function copyMeta(node, schema) {
  if (typeof schema.description === "string") node.description = schema.description;
  if (typeof schema.title === "string") node.title = schema.title;
  if (typeof schema.format === "string") node.format = schema.format;
  if (Array.isArray(schema.enum)) node.enum = [...schema.enum];
  if (hasOwn(schema, "example")) node.example = schema.example;
  if (hasOwn(schema, "default")) node.default = schema.default;
  if (hasOwn(schema, "deprecated")) node.deprecated = schema.deprecated === true;
  if (hasOwn(schema, "readOnly")) node.readOnly = schema.readOnly === true;
  if (hasOwn(schema, "writeOnly")) node.writeOnly = schema.writeOnly === true;
}

function overlayFrom(schema) {
  const out = {};
  for (const key of METADATA_KEYS) {
    if (hasOwn(schema, key) && schema[key] !== undefined) out[key] = schema[key];
  }
  if (hasOwn(schema, "nullable") || hasOwn(schema, "x-nullable")) {
    out.nullable = schema.nullable === true || schema["x-nullable"] === true;
  }
  return out;
}

function applyOverlay(node, overlay) {
  for (const key of METADATA_KEYS) {
    if (hasOwn(overlay, key) && overlay[key] !== undefined) node[key] = overlay[key];
  }
  if (hasOwn(overlay, "nullable")) node.nullable = overlay.nullable === true;
  return node;
}

function normalizeMaxDepth(value, fallback = DEFAULT_MAX_DEPTH) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

/**
 * 把 schema 展开成归一化节点树（纯函数，不修改入参）。
 *
 * 节点字段：
 *   type       结构类型 object|array|string|number|integer|boolean|...（由 $ref 解析后的真实类型）
 *   refName    $ref 指向命名 schema 时的名字（#/definitions/X 或 #/components/schemas/X）
 *   nullable   是否可空（nullable:true / x-nullable:true / type 数组含 "null"）
 *   description/title/format/enum/example/default/deprecated/readOnly/writeOnly
 *   properties 子节点数组（对象）；每个子节点带 name 与 required 布尔
 *   required   本层必填字段名数组
 *   items      数组元素节点（数组）
 *   additionalProperties  映射值节点（对象）
 *   oneOf/anyOf  各分支的展开节点数组
 *   truncated + reason("depth"|"cycle") + placeholder  截断占位
 *   unresolved + placeholder  找不到目标 / 外部引用未展开
 *
 * 深度语义：根节点 depth=0；每下降一层属性 depth+1；数组 items 不额外消耗深度；
 * $ref 链每跳 +1。depth >= maxDepth 的对象/引用/组合不再展开（标量、数组的标量元素仍显示）。
 * 循环引用按"当前祖先链上的 $ref"检测，同一 schema 出现在不同兄弟分支时可正常重复展开。
 *
 * @param {object} root 原始 spec（或 parseSpec 的返回值）
 * @param {object|string} schema schema 对象、本地 $ref 字符串（#/...）或 schema 名
 * @param {{maxDepth?: number, depth?: number, seen?: string[]}} [options]
 */
export function derefSchema(root, schema, options = {}) {
  const spec = root && typeof root === "object" && isPlainObject(root.raw) ? root.raw : root;
  const maxDepth = normalizeMaxDepth(options.maxDepth, DEFAULT_MAX_DEPTH);
  const depth = Number.isInteger(options.depth) && options.depth > 0 ? options.depth : 0;
  const seen = Array.isArray(options.seen) ? options.seen.slice() : [];
  return expandNode(spec, schema, depth, seen, maxDepth);
}

function expandNode(root, schema, depth, seen, maxDepth) {
  if (schema === true) return { type: "any" };
  if (schema === false) return { type: "never" };
  if (typeof schema === "string") {
    if (schema.startsWith("#")) {
      schema = { $ref: schema };
    } else {
      const ref = refForSchemaName(root, schema);
      if (!ref) return { type: "unknown", unresolved: true, placeholder: "未找到 schema：" + schema };
      schema = { $ref: ref };
    }
  }
  if (!isPlainObject(schema)) return { type: "unknown" };

  // ---- $ref 分支 ----
  if (typeof schema.$ref === "string") {
    const ref = schema.$ref;
    const refName = refNameOf(ref);
    const refLabel = refLabelOf(ref);
    const siblings = {};
    for (const key of Object.keys(schema)) {
      if (key !== "$ref") siblings[key] = schema[key];
    }
    const overlay = overlayFrom(siblings);
    const base = { type: "ref", ref, refLabel };
    if (refName) base.refName = refName;

    if (!ref.startsWith("#")) {
      return applyOverlay(
        { ...base, unresolved: true, external: true, placeholder: "$ref: " + refLabel + " (外部引用，仅支持本地 $ref，未展开)" },
        overlay
      );
    }
    if (seen.includes(ref)) {
      return applyOverlay(
        { ...base, truncated: true, reason: "cycle", placeholder: "$ref: " + refLabel + " (循环引用，已截断)" },
        overlay
      );
    }
    if (depth >= maxDepth) {
      return applyOverlay(
        { ...base, truncated: true, reason: "depth", placeholder: "$ref: " + refLabel + " (深度超限，已截断)" },
        overlay
      );
    }
    const target = resolveRef(root, ref);
    if (target === undefined || target === null) {
      return applyOverlay(
        { ...base, unresolved: true, placeholder: "$ref: " + refLabel + " (未找到)" },
        overlay
      );
    }
    if (!isPlainObject(target) && typeof target !== "boolean") {
      return applyOverlay(
        { ...base, unresolved: true, placeholder: "$ref: " + refLabel + " (目标不是 schema)" },
        overlay
      );
    }
    const nextSeen = seen.concat(ref);
    if (isPlainObject(target) && typeof target.$ref === "string") {
      // 引用链：每跳 +1 深度，继续检测循环。
      const chained = expandNode(root, target, depth + 1, nextSeen, maxDepth);
      const merged = { ...chained, ref, refLabel, refName: refName || chained.refName };
      if (!merged.refName) delete merged.refName;
      return applyOverlay(merged, overlay);
    }
    const expanded = expandNode(root, target, depth, nextSeen, maxDepth);
    const merged = { ...expanded, ref, refLabel, refName: refName || expanded.refName };
    if (!merged.refName) delete merged.refName;
    return applyOverlay(merged, overlay);
  }

  // ---- 普通 schema 分支 ----
  const node = {};
  copyMeta(node, schema);

  let type;
  let nullable = schema.nullable === true || schema["x-nullable"] === true;
  if (Array.isArray(schema.type)) {
    const types = schema.type.filter((t) => typeof t === "string");
    if (types.includes("null")) nullable = true;
    type = types.find((t) => t !== "null");
  } else if (typeof schema.type === "string") {
    type = schema.type;
  }
  if (!type) {
    if (schema.properties !== undefined || schema.additionalProperties !== undefined || schema.allOf !== undefined) type = "object";
    else if (schema.items !== undefined) type = "array";
    else if (Array.isArray(schema.enum) && schema.enum.length > 0) {
      const v = schema.enum[0];
      type = typeof v === "number" ? (Number.isInteger(v) ? "integer" : "number") : typeof v;
    }
  }
  if (type) node.type = type;
  node.nullable = nullable;

  // 数组：items 与数组节点同深度（数组包装不消耗深度），因此即便 depth == maxDepth，
  // 标量数组（string[] 等）仍能显示完整类型；对象元素会被下一层截断。
  if (type === "array" || schema.items !== undefined) {
    node.type = "array";
    node.items = schema.items !== undefined ? expandNode(root, schema.items, depth, seen, maxDepth) : { type: "any" };
    return node;
  }

  const objectLike =
    type === "object" ||
    schema.properties !== undefined ||
    schema.additionalProperties !== undefined ||
    schema.allOf !== undefined ||
    schema.oneOf !== undefined ||
    schema.anyOf !== undefined;
  if (!objectLike) return node;

  if (depth >= maxDepth) {
    node.truncated = true;
    node.reason = "depth";
    node.placeholder = "{…递归/过深，已截断}";
    return node;
  }

  const props = [];
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required.filter((x) => typeof x === "string") : []);

  // 自身 properties
  if (isPlainObject(schema.properties)) {
    for (const [propName, propSchema] of Object.entries(schema.properties)) {
      const child = expandNode(root, propSchema, depth + 1, seen, maxDepth);
      child.name = propName;
      child.required = requiredSet.has(propName);
      props.push(child);
    }
  }

  // allOf：同层合并字段与 required（成员可以是 $ref；成员内的 ref 走 seen 循环保护）
  let additional;
  if (schema.additionalProperties !== undefined) {
    if (schema.additionalProperties === true) additional = { type: "any" };
    else if (schema.additionalProperties === false) additional = false;
    else additional = expandNode(root, schema.additionalProperties, depth + 1, seen, maxDepth);
  }
  if (Array.isArray(schema.allOf)) {
    for (const member of schema.allOf) {
      const m = expandNode(root, member, depth, seen, maxDepth);
      if (Array.isArray(m.properties)) {
        for (const p of m.properties) {
          if (!props.some((x) => x.name === p.name)) props.push(p);
        }
      }
      if (Array.isArray(m.required)) for (const r of m.required) requiredSet.add(r);
      if (additional === undefined && m.additionalProperties !== undefined) additional = m.additionalProperties;
    }
  }
  if (props.length) {
    for (const p of props) p.required = requiredSet.has(p.name);
    node.properties = props;
  }
  if (requiredSet.size) node.required = [...requiredSet];
  if (additional !== undefined) node.additionalProperties = additional;

  for (const key of ["oneOf", "anyOf"]) {
    if (Array.isArray(schema[key])) {
      node[key] = schema[key].map((alt) => expandNode(root, alt, depth, seen, maxDepth));
    }
  }
  return node;
}

/**
 * 生成人类可读的类型标签：解析后的 $ref 名、数组 []、可空 "| null"。
 * 例：Order / OrderItem[] / OrderItem[] | null / (string | null)[] / integer | null。
 */
export function typeLabel(node) {
  if (!node || typeof node !== "object") return "any";
  let base;
  if (node.type === "array" || (node.items && !node.refName)) {
    const inner = node.items ? typeLabel(node.items) : "any";
    const needsParens = inner.includes("|") && !(inner.startsWith("(") && inner.endsWith(")"));
    base = (needsParens ? "(" + inner + ")" : inner) + "[]";
  } else if (node.refName) {
    base = node.refName;
  } else if ((node.unresolved || node.truncated) && node.refLabel) {
    base = node.refLabel;
  } else if (Array.isArray(node.oneOf) || Array.isArray(node.anyOf)) {
    const alts = [].concat(Array.isArray(node.oneOf) ? node.oneOf : [], Array.isArray(node.anyOf) ? node.anyOf : []);
    const labels = [...new Set(alts.map(typeLabel))];
    base = labels.length === 0 ? "any" : labels.length === 1 ? labels[0] : "(" + labels.join(" | ") + ")";
  } else if (node.type === "object") {
    base = "object";
  } else if (typeof node.type === "string") {
    base = node.type;
  } else {
    base = "any";
  }
  if (node.nullable && !/\|\s*null\)?$/.test(base)) base = base + " | null";
  return base;
}

function findTruncation(node) {
  if (!node || typeof node !== "object") return null;
  if (node.truncated) return { truncated: true, placeholder: node.placeholder };
  if (node.type === "array" && node.items) return findTruncation(node.items);
  return null;
}

function variantsOf(node) {
  if (!node || typeof node !== "object") return null;
  const out = [];
  for (const key of ["oneOf", "anyOf"]) {
    if (!Array.isArray(node[key])) continue;
    for (const alt of node[key]) {
      const variant = { kind: key, type: typeLabel(alt) };
      if (typeof alt.title === "string" && alt.title) variant.title = alt.title;
      if (typeof alt.description === "string" && alt.description) variant.description = alt.description;
      if (alt.truncated) {
        variant.truncated = true;
        if (alt.placeholder) variant.placeholder = alt.placeholder;
      }
      const fields = fieldsFromNode(alt);
      if (fields.length) variant.fields = fields;
      out.push(variant);
    }
  }
  return out.length ? out : null;
}

function toFieldInfo(node, name, required) {
  const info = { name, type: typeLabel(node), required: !!required, nullable: !!node.nullable };
  if (typeof node.description === "string" && node.description) info.description = node.description;
  if (typeof node.title === "string" && node.title) info.title = node.title;
  if (typeof node.format === "string" && node.format) info.format = node.format;
  if (Array.isArray(node.enum)) info.enum = [...node.enum];
  if (hasOwn(node, "example")) info.example = node.example;
  if (hasOwn(node, "default")) info.default = node.default;
  if (node.refName) info.refName = node.refName;
  if (node.deprecated === true) info.deprecated = true;
  const children = fieldsFromNode(node);
  if (children.length) info.fields = children;
  const variants = variantsOf(node) || (node.type === "array" && node.items ? variantsOf(node.items) : null);
  if (variants) info.variants = variants;
  const trunc = findTruncation(node);
  if (trunc) {
    info.truncated = true;
    if (trunc.placeholder) info.placeholder = trunc.placeholder;
  } else if (node.unresolved) {
    info.unresolved = true;
    if (node.placeholder) info.placeholder = node.placeholder;
  }
  return info;
}

function fieldsFromNode(node) {
  if (!node || typeof node !== "object") return [];
  const kids = [];
  if (Array.isArray(node.properties)) {
    for (const p of node.properties) kids.push(toFieldInfo(p, p.name, !!p.required));
  }
  const ap = node.additionalProperties;
  if (
    ap &&
    typeof ap === "object" &&
    ((Array.isArray(ap.properties) && ap.properties.length > 0) ||
      ap.items !== undefined ||
      Array.isArray(ap.oneOf) ||
      Array.isArray(ap.anyOf))
  ) {
    kids.push(toFieldInfo(ap, "[key]", false));
  }
  if (kids.length) return kids;
  if (node.type === "array" && node.items) return fieldsFromNode(node.items);
  return [];
}

/**
 * 描述一个 schema：返回人类友好的字段清单（递归 children 挂在 fields 上）。
 * target 可以是 schema 名（先精确后大小写不敏感精确匹配；找不到返回 null）、本地 $ref 或 schema 对象。
 * 返回 {name, type, description?, title?, nullable, required[], fields[], variants?, enum?, example?, truncated?}。
 * 字段项：{name, type, required, nullable, description?, title?, format?, enum?, example?, default?, refName?,
 *          deprecated?, fields?, variants?, truncated?, placeholder?, unresolved?}。
 * 其中 type 为解析后的展示类型（如 Order、OrderItem[]、string | null）。
 */
export function describeSchema(root, target, options = {}) {
  const spec = root && typeof root === "object" && isPlainObject(root.raw) ? root.raw : root;
  const maxDepth = normalizeMaxDepth(options.maxDepth, DEFAULT_MAX_DEPTH);
  let schema = target;
  let requestedName = null;
  if (typeof target === "string") {
    if (target.startsWith("#/")) {
      schema = { $ref: target };
    } else {
      const found = findSchemaName(spec, target);
      if (!found) return null;
      requestedName = found;
      schema = { $ref: refForSchemaName(spec, found) };
    }
  }
  if (!isPlainObject(schema) && typeof schema !== "boolean") return null;
  const node = derefSchema(spec, schema, { maxDepth, depth: options.depth || 0 });
  const name = requestedName || node.refName || options.name || null;
  const desc = {
    name,
    type: node.type === "array" ? typeLabel(node) : node.type || typeLabel(node),
    nullable: !!node.nullable,
    required: Array.isArray(node.required) ? [...node.required] : [],
    fields: fieldsFromNode(node),
  };
  if (typeof node.title === "string" && node.title) desc.title = node.title;
  if (typeof node.description === "string" && node.description) desc.description = node.description;
  if (Array.isArray(node.enum)) desc.enum = [...node.enum];
  if (hasOwn(node, "example")) desc.example = node.example;
  if (hasOwn(node, "default")) desc.default = node.default;
  const variants = variantsOf(node);
  if (variants) desc.variants = variants;
  const trunc = findTruncation(node);
  if (trunc) {
    desc.truncated = true;
    if (trunc.placeholder) desc.placeholder = trunc.placeholder;
  } else if (node.unresolved) {
    desc.unresolved = true;
    if (node.placeholder) desc.placeholder = node.placeholder;
  }
  return desc;
}

// ---------------------------------------------------------------------------
// 3. Spec 解析 / 端点与 Schema 引用提取
// ---------------------------------------------------------------------------

function looksLikeSpec(value) {
  if (!isPlainObject(value)) return false;
  if (hasOwn(value, "paths") && !isPlainObject(value.paths)) return false;
  const hasPaths = isPlainObject(value.paths);
  const hasVersion = typeof value.swagger === "string" || typeof value.openapi === "string";
  const hasSchemas = isPlainObject(value.definitions) || isPlainObject(value.components);
  return hasPaths || hasVersion || hasSchemas;
}

/**
 * 解析 spec（对象或 JSON 字符串），兼容 Swagger 2.0（definitions）与 OpenAPI 3.x（components.schemas）。
 * 返回归一化模型：{format, specVersion, title, version, description, basePath, servers, paths,
 *                 endpoints, schemas, schemaNames, raw}。非法输入抛 ProbeError（code=INVALID_JSON/INVALID_SPEC）。
 * 只读：不拼接 basePath/servers，paths 原样展示。
 */
export function parseSpec(input) {
  let spec = input;
  if (typeof input === "string" || Buffer.isBuffer(input)) {
    const text = stripBom(Buffer.isBuffer(input) ? input.toString("utf8") : input);
    try {
      spec = JSON.parse(text);
    } catch (err) {
      throw new ProbeError("Spec 不是合法 JSON：" + err.message, "INVALID_JSON");
    }
  }
  if (!isPlainObject(spec)) throw new ProbeError("Spec 顶层必须是 JSON 对象", "INVALID_SPEC");
  if (hasOwn(spec, "paths") && !isPlainObject(spec.paths)) throw new ProbeError("Spec 的 paths 字段必须是对象", "INVALID_SPEC");
  if (!looksLikeSpec(spec)) {
    throw new ProbeError("不是有效的 Swagger/OpenAPI 文档（缺少 paths/swagger/openapi/definitions/components）", "INVALID_SPEC");
  }
  let format;
  if (typeof spec.openapi === "string") format = "openapi3";
  else if (typeof spec.swagger === "string") format = "swagger2";
  else if (isPlainObject(spec.components) && isPlainObject(spec.components.schemas)) format = "openapi3";
  else format = "swagger2";
  const rawPaths = isPlainObject(spec.paths) ? spec.paths : {};
  const schemas = schemasOf(spec);
  return {
    format,
    specVersion: typeof spec.openapi === "string" ? spec.openapi : typeof spec.swagger === "string" ? spec.swagger : "unknown",
    title: typeof spec.info?.title === "string" && spec.info.title ? spec.info.title : "(未命名)",
    version: typeof spec.info?.version === "string" && spec.info.version ? spec.info.version : "(未知版本)",
    description: typeof spec.info?.description === "string" ? spec.info.description : "",
    basePath: typeof spec.basePath === "string" ? spec.basePath : null,
    servers: Array.isArray(spec.servers) ? spec.servers.map((s) => (isPlainObject(s) ? s.url : null)).filter((u) => typeof u === "string") : [],
    paths: Object.keys(rawPaths),
    endpoints: listOperations(spec),
    schemas,
    schemaNames: Object.keys(schemas),
    raw: spec,
  };
}

function resolvePathItem(spec, rawPathItem) {
  if (!isPlainObject(rawPathItem)) return null;
  if (typeof rawPathItem.$ref === "string") {
    const target = derefObject(spec, rawPathItem);
    if (isPlainObject(target)) return { ...target, ...rawPathItem };
  }
  return rawPathItem;
}

/**
 * 收集某个操作引用的全部 schema：路径级参数 + 操作级参数（后者覆盖前者）、
 * Swagger 2 body/formData、OpenAPI 3 requestBody.content、responses（含 $ref 解引用）。
 * 返回 {parameters: [已解引用的原始参数对象], requests: [...], responses: [...]}。
 */
function collectOperationParts(spec, pathItem, rawOp) {
  const parameters = [];
  const index = new Map();
  const addParam = (raw) => {
    const p = derefObject(spec, raw);
    if (!isPlainObject(p)) return;
    const key = String(p.in ?? "") + "\u0000" + String(p.name ?? "");
    if (index.has(key)) parameters[index.get(key)] = p;
    else {
      index.set(key, parameters.length);
      parameters.push(p);
    }
  };
  if (Array.isArray(pathItem?.parameters)) for (const p of pathItem.parameters) addParam(p);
  if (Array.isArray(rawOp?.parameters)) for (const p of rawOp.parameters) addParam(p);

  const requests = [];
  const responses = [];
  const pushContent = (content, base) => {
    if (!isPlainObject(content)) return;
    for (const [contentType, media] of Object.entries(content)) {
      if (isPlainObject(media) && media.schema !== undefined) {
        const entry = { ...base, contentType, schema: media.schema };
        if (base.role === "request") requests.push(entry);
        else responses.push(entry);
      }
    }
  };

  for (const p of parameters) {
    const via = typeof p.in === "string" ? p.in : "query";
    const name = typeof p.name === "string" ? p.name : via;
    const base = {
      role: "request",
      via,
      name,
      required: p.required === true,
      description: typeof p.description === "string" ? p.description : "",
    };
    if (p.schema !== undefined) requests.push({ ...base, contentType: "", schema: p.schema });
    if (isPlainObject(p.content)) pushContent(p.content, base);
  }

  let rb = rawOp?.requestBody;
  if (isPlainObject(rb)) rb = derefObject(spec, rb);
  if (isPlainObject(rb)) {
    const base = {
      role: "request",
      via: "body",
      name: "body",
      required: rb.required === true,
      description: typeof rb.description === "string" ? rb.description : "",
    };
    if (isPlainObject(rb.content)) pushContent(rb.content, base);
    else if (rb.schema !== undefined) requests.push({ ...base, contentType: "", schema: rb.schema });
  }

  if (isPlainObject(rawOp?.responses)) {
    for (const [status, rawResp] of Object.entries(rawOp.responses)) {
      if (status.startsWith("x-")) continue;
      let resp = rawResp;
      if (isPlainObject(resp) && typeof resp.$ref === "string") resp = derefObject(spec, resp);
      if (!isPlainObject(resp)) continue;
      const base = { role: "response", status, description: typeof resp.description === "string" ? resp.description : "" };
      if (isPlainObject(resp.content)) pushContent(resp.content, base);
      else if (resp.schema !== undefined) {
        const produces = Array.isArray(rawOp.produces) ? rawOp.produces : Array.isArray(spec.produces) ? spec.produces : [];
        responses.push({ ...base, contentType: typeof produces[0] === "string" ? produces[0] : "", schema: resp.schema });
      }
    }
  }
  responses.sort((a, b) => String(a.status).localeCompare(String(b.status), "en", { numeric: true }));
  return { parameters, requests, responses };
}

/** 递归收集 schema 里出现的本地 schema 引用名（跟随 $ref 目标，循环安全；跳过 example/default）。 */
function collectSchemaRefNames(spec, schema) {
  const names = new Set();
  const visitedRefs = new Set();
  const scan = (value, depth) => {
    if (depth > 64 || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) scan(item, depth + 1);
      return;
    }
    if (typeof value.$ref === "string") {
      const ref = value.$ref;
      const name = refNameOf(ref);
      if (name) names.add(name);
      if (ref.startsWith("#") && !visitedRefs.has(ref)) {
        visitedRefs.add(ref);
        const target = resolveRef(spec, ref);
        if (target !== undefined) scan(target, depth + 1);
      }
    }
    for (const [key, child] of Object.entries(value)) {
      if (key === "$ref" || key === "example" || key === "examples" || key === "default") continue;
      scan(child, depth + 1);
    }
  };
  scan(schema, 0);
  return [...names];
}

function buildOperationSummary(spec, pathKey, method, rawOp, pathItem) {
  const parts = collectOperationParts(spec, pathItem, rawOp);
  const schemaSet = new Set();
  for (const entry of parts.requests.concat(parts.responses)) {
    for (const name of collectSchemaRefNames(spec, entry.schema)) schemaSet.add(name);
  }
  return {
    method: method.toUpperCase(),
    path: pathKey,
    summary: typeof rawOp.summary === "string" ? rawOp.summary : "",
    description: typeof rawOp.description === "string" ? rawOp.description : "",
    operationId: typeof rawOp.operationId === "string" ? rawOp.operationId : "",
    tags: Array.isArray(rawOp.tags) ? rawOp.tags.filter((t) => typeof t === "string") : [],
    deprecated: rawOp.deprecated === true,
    schemas: [...schemaSet].sort(),
  };
}

/**
 * 列出 spec 中全部操作（GET/PUT/POST/DELETE/OPTIONS/HEAD/PATCH/TRACE），按 path、方法顺序排序。
 * 每项：{method, path, summary, description, operationId, tags, deprecated, schemas}。
 * 支持路径级 parameters（与操作级合并，操作级覆盖同名同位置参数）、参数/响应/请求体/pathItem 的本地 $ref。
 */
export function listOperations(input) {
  const spec = input && typeof input === "object" && isPlainObject(input.raw) ? input.raw : input;
  if (!isPlainObject(spec) || !isPlainObject(spec.paths)) return [];
  const out = [];
  for (const [pathKey, rawPathItem] of Object.entries(spec.paths)) {
    if (pathKey.startsWith("x-")) continue;
    const pathItem = resolvePathItem(spec, rawPathItem);
    if (!isPlainObject(pathItem)) continue;
    for (const method of HTTP_METHODS) {
      const rawOp = pathItem[method];
      if (!isPlainObject(rawOp)) continue;
      out.push(buildOperationSummary(spec, pathKey, method, rawOp, pathItem));
    }
  }
  const order = (m) => HTTP_METHODS.indexOf(String(m).toLowerCase());
  out.sort((a, b) => {
    if (a.path < b.path) return -1;
    if (a.path > b.path) return 1;
    return order(a.method) - order(b.method);
  });
  return out;
}

// ---------------------------------------------------------------------------
// 4. 关键词 / 路径段检索
// ---------------------------------------------------------------------------

function fieldAtomFromNode(node, entity, pathText, field, required) {
  const atom = { where: "field", entity, field, path: pathText, type: typeLabel(node), required: !!required, nullable: !!node.nullable };
  if (typeof node.description === "string" && node.description) atom.description = node.description;
  if (typeof node.title === "string" && node.title) atom.title = node.title;
  if (typeof node.format === "string" && node.format) atom.format = node.format;
  if (Array.isArray(node.enum)) atom.enum = [...node.enum];
  if (hasOwn(node, "example")) atom.example = node.example;
  if (hasOwn(node, "default")) atom.default = node.default;
  const trunc = findTruncation(node);
  if (trunc) {
    atom.truncated = true;
    if (trunc.placeholder) atom.placeholder = trunc.placeholder;
  }
  return atom;
}

/**
 * 遍历展开后的节点树，产出带归属的字段原子：entity 为字段定义所在的命名 schema
 * （进入 $ref 属性/数组元素时切换），path 为实体内部的字段路径（内联嵌套保留 a.b / items[].sku）。
 */
function collectFieldAtoms(rootNode, rootEntity) {
  const atoms = [];
  const seen = new Set();
  const descend = (node, entity, prefix) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node.properties) && node.properties.length) {
      let childEntity = entity;
      let childPrefix = prefix;
      if (node.refName && node.refName !== entity) {
        childEntity = node.refName;
        childPrefix = "";
      }
      for (const prop of node.properties) {
        const fieldPath = childPrefix + prop.name;
        const key = childEntity + "\u0000" + fieldPath;
        if (seen.has(key)) continue;
        seen.add(key);
        atoms.push(fieldAtomFromNode(prop, childEntity, fieldPath, prop.name, prop.required));
        descend(prop, childEntity, fieldPath + ".");
      }
    }
    const ap = node.additionalProperties;
    if (
      ap &&
      typeof ap === "object" &&
      ((Array.isArray(ap.properties) && ap.properties.length > 0) ||
        ap.items !== undefined ||
        Array.isArray(ap.oneOf) ||
        Array.isArray(ap.anyOf))
    ) {
      descend(ap, entity, (prefix || "") + "[key].");
    }
    if (node.type === "array" && node.items) descend(node.items, entity, prefix + "[]");
    for (const key of ["oneOf", "anyOf"]) {
      if (Array.isArray(node[key])) {
        for (const alt of node[key]) descend(alt, entity, prefix);
      }
    }
  };
  descend(rootNode, rootEntity, "");
  return atoms;
}

function collectOperationAtoms(spec, op, pathItem, rawOp, maxDepth) {
  const atoms = [];
  const add = (where, text, value) => {
    if (typeof text === "string" && text.trim()) atoms.push({ where, text, value: value === undefined ? text : value });
  };
  add("path", op.path, op.path);
  add("method", op.method, op.method);
  add("summary", op.summary, op.summary);
  add("description", op.description, op.description);
  add("operationId", op.operationId, op.operationId);
  for (const tag of op.tags) add("tag", tag, tag);

  const parts = collectOperationParts(spec, pathItem, rawOp);
  for (const p of parts.parameters) {
    const name = typeof p.name === "string" ? p.name : "";
    const description = typeof p.description === "string" ? p.description : "";
    if (name) add("parameter", name, name);
    if (description) add("parameter", description, (name || p.in || "参数") + " 描述");
  }

  const schemaNames = new Set();
  for (const entry of parts.requests.concat(parts.responses)) {
    const node = derefSchema(spec, entry.schema, { maxDepth });
    const fallback = entry.role === "response" ? "response " + entry.status : entry.name || "body";
    const entity = node.refName || fallback;
    for (const atom of collectFieldAtoms(node, entity)) atoms.push(atom);
    for (const name of collectSchemaRefNames(spec, entry.schema)) schemaNames.add(name);
  }
  for (const name of schemaNames) add("schema", name, name);
  return atoms;
}

function matchFieldAtom(atom, kws) {
  const parts = {
    name: atom.field || "",
    description: atom.description || "",
    title: atom.title || "",
    enum: Array.isArray(atom.enum) ? atom.enum.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(" ") : "",
  };
  const lowerParts = Object.entries(parts)
    .map(([k, v]) => [k, v.toLowerCase()])
    .filter(([, v]) => v);
  const matchedIn = new Set();
  const keywords = [];
  for (const kw of kws) {
    let any = false;
    for (const [part, text] of lowerParts) {
      if (text.includes(kw.lower)) {
        matchedIn.add(part);
        any = true;
      }
    }
    if (any) keywords.push(kw.raw);
  }
  return keywords.length ? { matchedIn: [...matchedIn], keywords } : null;
}

function fieldHitFromAtom(atom, hit) {
  const { where, ...rest } = atom;
  return { ...rest, matchedIn: hit.matchedIn, keywords: hit.keywords };
}

function dedupeFieldMatches(list) {
  const map = new Map();
  for (const f of list) {
    const key = f.entity + "\u0000" + f.path;
    const cur = map.get(key);
    if (!cur) {
      map.set(key, { ...f, keywords: [...f.keywords], matchedIn: [...f.matchedIn] });
    } else {
      for (const k of f.keywords) if (!cur.keywords.includes(k)) cur.keywords.push(k);
      for (const m of f.matchedIn) if (!cur.matchedIn.includes(m)) cur.matchedIn.push(m);
    }
  }
  return [...map.values()];
}

/**
 * 在端点中检索（纯函数）。filters:
 *   kw      string | string[]   关键词（逗号可分隔；任一命中；大小写不敏感）
 *   path    string | string[]   路径段过滤（按 '/' 拆段后整段相等；过滤器各段都需出现在端点路径段中）
 *   maxDepth number              展开深度，默认 3
 * 返回命中的端点数组（每项在 listOperations 的字段外增加 matchedBy[] 与 fieldHits[]）：
 *   matchedBy: [{where, value, kw} | {where:"path", value, filter}]，where ∈ path|method|summary|description|
 *              operationId|tag|parameter|schema|field
 *   fieldHits: [{entity, field, path, type, required, nullable, description?, enum?, example?, default?, matchedIn[], keywords[]}]
 * kw 与 path 同时给出为 AND；多个 kw 为 OR；多个 path 过滤值需同时满足。无任何命中返回 []。
 */
export function findOperations(specOrModel, filters = {}) {
  const spec = specOrModel && typeof specOrModel === "object" && isPlainObject(specOrModel.raw) ? specOrModel.raw : specOrModel;
  const kws = normalizeKeywords(filters.kw).map((raw) => ({ raw, lower: raw.toLowerCase() }));
  const pathFilters = normalizePathFilters(filters.path);
  const maxDepth = normalizeMaxDepth(filters.maxDepth, DEFAULT_MAX_DEPTH);
  const results = [];
  for (const op of listOperations(spec)) {
    const pathSegments = op.path.split("/").filter(Boolean).map((s) => s.toLowerCase());
    const pathEvidence = [];
    let pathOk = true;
    for (const pf of pathFilters) {
      if (!pf.segments.every((seg) => pathSegments.includes(seg))) {
        pathOk = false;
        break;
      }
      pathEvidence.push({ where: "path", value: op.path, filter: pf.raw });
    }
    if (!pathOk) continue;
    if (kws.length === 0) {
      results.push({ ...op, matchedBy: pathEvidence, fieldHits: [] });
      continue;
    }
    const pathItem = resolvePathItem(spec, spec.paths[op.path]);
    const rawOp = pathItem ? pathItem[op.method.toLowerCase()] : null;
    const atoms = collectOperationAtoms(spec, op, pathItem || {}, rawOp || {}, maxDepth);
    // 关键词证据与路径证据分开收集：给了 --kw 时，必须真的有关键词命中才算交集命中，
    // 不能因为 --path 命中了就放行（否则 --kw 退款 --path reorder 会返回未含「退款」的 /reorder）。
    const kwEvidence = [];
    const fieldHits = [];
    const seenFields = new Set();
    for (const atom of atoms) {
      if (atom.where === "field") {
        const hit = matchFieldAtom(atom, kws);
        if (!hit) continue;
        const key = atom.entity + "\u0000" + atom.path;
        if (seenFields.has(key)) continue;
        seenFields.add(key);
        fieldHits.push(fieldHitFromAtom(atom, hit));
        for (const kw of hit.keywords) kwEvidence.push({ where: "field", value: atom.entity + "." + atom.path, kw });
      } else {
        const text = String(atom.text || "").toLowerCase();
        for (const kw of kws) {
          if (text.includes(kw.lower)) kwEvidence.push({ where: atom.where, value: atom.value, kw: kw.raw });
        }
      }
    }
    if (kwEvidence.length === 0) continue;
    results.push({ ...op, matchedBy: [...pathEvidence, ...kwEvidence], fieldHits });
  }
  return results;
}

// ---------------------------------------------------------------------------
// 5. 抓取 / 缓存 / 探测编排
// ---------------------------------------------------------------------------

function toIntegerOption(value, fallback, name, min) {
  if (value === undefined || value === null || value === "") return fallback;
  const n = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isInteger(n) || n < min) throw new ProbeError(name + " 需要 >= " + min + " 的整数，收到：" + value, "USAGE");
  return n;
}

function classifySource(input) {
  if (typeof input !== "string" || !input.trim()) throw new ProbeError("缺少 --url 参数（http(s) URL、file:// URL 或本地文件路径）", "USAGE");
  const s = input.trim();
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("protocol");
    } catch {
      throw new ProbeError("无效的 URL：" + s, "INVALID_URL");
    }
    return { kind: "remote", url: s };
  }
  if (/^file:\/\//i.test(s)) {
    let p;
    try {
      p = fileURLToPath(s);
    } catch (err) {
      throw new ProbeError("无效的 file:// URL：" + s + "（" + errorMessage(err) + "）", "INVALID_URL");
    }
    return { kind: "local", path: p };
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) {
    throw new ProbeError("不支持的 URL 协议：" + s + "（仅支持 http://、https://、file:// 或本地文件路径）", "UNSUPPORTED_URL");
  }
  return { kind: "local", path: s };
}

function readLocalText(filePath, display) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    const reason = err && err.code === "ENOENT" ? "文件不存在" : errorMessage(err);
    throw new ProbeError("读取本地文件失败：" + display + "（" + reason + "）", "LOCAL_READ_FAILED");
  }
  if (stat.isDirectory()) throw new ProbeError("读取本地文件失败：" + display + " 是目录，不是文件", "LOCAL_READ_FAILED");
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (err) {
    throw new ProbeError("读取本地文件失败：" + display + "（" + errorMessage(err) + "）", "LOCAL_READ_FAILED");
  }
}

function parseAndValidateText(text, where) {
  let raw;
  try {
    raw = JSON.parse(stripBom(text));
  } catch (err) {
    throw new ProbeError(where + " 不是合法 JSON：" + err.message, "INVALID_JSON");
  }
  if (!looksLikeSpec(raw)) {
    throw new ProbeError(where + " 不是有效的 Swagger/OpenAPI 文档（顶层需为对象且含 paths/swagger/openapi/definitions/components）", "INVALID_SPEC");
  }
  return raw;
}

function tryWriteCache(cacheAbs, text, notices) {
  try {
    fs.mkdirSync(path.dirname(cacheAbs), { recursive: true });
    fs.writeFileSync(cacheAbs, text, "utf8");
    notices.push({ level: "info", message: "已写入缓存：" + cacheAbs });
    return true;
  } catch (err) {
    notices.push({ level: "warn", message: "写入缓存失败：" + cacheAbs + "（" + errorMessage(err) + "）" });
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 只发 GET 的 JSON 文本抓取；非 2xx、超时、网络错误、超限都会 reject（由调用方决定重试/降级）。 */
function httpGetText(rawUrl, options = {}) {
  const timeout = options.timeout === undefined ? DEFAULT_TIMEOUT : options.timeout;
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(rawUrl);
    } catch {
      reject(new ProbeError("无效的 URL：" + rawUrl, "INVALID_URL"));
      return;
    }
    const mod = url.protocol === "https:" ? https : http;
    let settled = false;
    let timer = null;
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    let req;
    try {
      req = mod.request(
        url,
        {
          method: "GET",
          headers: {
            Accept: "application/json, */*;q=0.1",
            "User-Agent": "backend-pipeline-probe/1.0",
            Connection: "close",
          },
        },
        (res) => {
          const chunks = [];
          let total = 0;
          res.on("data", (chunk) => {
            if (settled) return;
            total += chunk.length;
            if (total > MAX_RESPONSE_BYTES) {
              done(new ProbeError("响应体超过 " + MAX_RESPONSE_BYTES + " 字节上限", "RESPONSE_TOO_LARGE"));
              req.destroy();
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            if (settled) return;
            const status = res.statusCode ?? 0;
            if (status < 200 || status >= 300) {
              done(new ProbeError("HTTP " + status + (res.statusMessage ? " " + res.statusMessage : ""), "HTTP_STATUS"));
              return;
            }
            done(null, Buffer.concat(chunks).toString("utf8"));
          });
          res.on("error", (err) => done(err instanceof ProbeError ? err : new ProbeError("读取响应失败：" + errorMessage(err), "NETWORK")));
          res.on("aborted", () => done(new ProbeError("响应在完成前被中断", "NETWORK")));
        }
      );
    } catch (err) {
      done(err instanceof ProbeError ? err : new ProbeError("发起请求失败：" + errorMessage(err), "NETWORK"));
      return;
    }
    timer = setTimeout(() => {
      done(new ProbeError("请求超时（" + timeout + "ms 内未完成）", "TIMEOUT"));
      req.destroy();
    }, timeout);
    req.on("error", (err) => done(err instanceof ProbeError ? err : new ProbeError("网络错误：" + errorMessage(err), "NETWORK")));
    req.end();
  });
}

/**
 * 读取 spec 文本/对象：http(s) 实时抓取（重试）→ 成功写缓存；全部失败且有缓存 → 降级缓存；
 * 本地路径 / file:// 直接读取（不存在或非法直接抛错，不走缓存降级）。
 * 返回 {raw, text, source, fetchedFrom:"network"|"local"|"cache", fromCache, warning?, attempts?, failures?,
 *       cachePath?, cacheWritten?, notices:[{level,message}]}。
 * 不打印任何内容（由 CLI 负责把 notices 写到 stderr）。
 */
export async function loadSpec(url, options = {}) {
  const notices = [];
  const retries = toIntegerOption(options.retries, DEFAULT_RETRIES, "--retries", 1);
  const retryDelay = toIntegerOption(options.retryDelay, DEFAULT_RETRY_DELAY, "--retry-delay", 0);
  const timeout = toIntegerOption(options.timeout, DEFAULT_TIMEOUT, "--timeout", 1);
  const cache = typeof options.cache === "string" && options.cache.trim() ? options.cache.trim() : null;
  const cacheAbs = cache ? path.resolve(cache) : null;
  const target = classifySource(url);

  if (target.kind === "local") {
    const text = readLocalText(target.path, url);
    const raw = parseAndValidateText(text, url);
    let cacheWritten;
    if (cacheAbs) cacheWritten = tryWriteCache(cacheAbs, text, notices);
    return { raw, text, source: url, fetchedFrom: "local", fromCache: false, cachePath: cacheAbs, cacheWritten, notices };
  }

  const failures = [];
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      const text = await httpGetText(target.url, { timeout });
      const raw = parseAndValidateText(text, target.url);
      let cacheWritten;
      if (cacheAbs) cacheWritten = tryWriteCache(cacheAbs, text, notices);
      return { raw, text, source: url, fetchedFrom: "network", fromCache: false, attempts: attempt, cachePath: cacheAbs, cacheWritten, notices };
    } catch (err) {
      failures.push("第 " + attempt + "/" + retries + " 次：" + errorMessage(err));
      if (attempt < retries) {
        const wait = retryDelay * Math.pow(2, attempt - 1);
        if (wait > 0) await sleep(wait);
      }
    }
  }
  const failureSummary = failures.join("；");
  if (cacheAbs) {
    if (fs.existsSync(cacheAbs)) {
      let text;
      try {
        text = fs.readFileSync(cacheAbs, "utf8");
      } catch (err) {
        throw new ProbeError("实时抓取失败（" + failureSummary + "），且读取缓存失败：" + cacheAbs + "（" + errorMessage(err) + "）", "CACHE_READ_FAILED");
      }
      let raw;
      try {
        raw = parseAndValidateText(text, cacheAbs);
      } catch (err) {
        throw new ProbeError("实时抓取失败（" + failureSummary + "），且缓存不可用：" + cacheAbs + "（" + errorMessage(err) + "）", "CACHE_INVALID");
      }
      const warning = CACHE_FALLBACK_NOTICE + "：" + cacheAbs;
      notices.push({ level: "warn", message: warning + "（" + failureSummary + "）" });
      return { raw, text, source: url, fetchedFrom: "cache", fromCache: true, warning, attempts: retries, failures, cachePath: cacheAbs, cacheWritten: false, notices };
    }
    throw new ProbeError("实时抓取失败（" + failureSummary + "），且缓存文件不存在：" + cacheAbs, "FETCH_FAILED");
  }
  throw new ProbeError("实时抓取失败（" + failureSummary + "），未指定 --cache，无可用缓存", "FETCH_FAILED");
}

function paramTypeLabel(spec, p) {
  if (p.schema !== undefined) return typeLabel(derefSchema(spec, p.schema, { maxDepth: 0 }));
  let t = typeof p.type === "string" ? p.type : "any";
  if (p.type === "array" || p.items) {
    let inner = "any";
    if (isPlainObject(p.items)) {
      if (typeof p.items.type === "string") inner = p.items.type;
      else if (typeof p.items.$ref === "string") inner = refNameOf(p.items.$ref) || refLabelOf(p.items.$ref);
    }
    t = inner + "[]";
  }
  if (p.nullable === true || p["x-nullable"] === true) t += " | null";
  return t;
}

function enrichMatch(model, match, maxDepth) {
  const spec = model.raw;
  const pathItem = resolvePathItem(spec, spec.paths[match.path]);
  const rawOp = pathItem ? pathItem[match.method.toLowerCase()] : null;
  const parts = collectOperationParts(spec, pathItem || {}, rawOp || {});
  const parameters = parts.parameters.map((p) => {
    const info = {
      name: typeof p.name === "string" ? p.name : "",
      in: typeof p.in === "string" ? p.in : "",
      required: p.required === true,
      type: paramTypeLabel(spec, p),
    };
    if (typeof p.description === "string" && p.description) info.description = p.description;
    if (Array.isArray(p.enum)) info.enum = [...p.enum];
    else if (Array.isArray(p.schema?.enum)) info.enum = [...p.schema.enum];
    return info;
  });
  const describeEntry = (entry) => {
    const fallback = entry.role === "response" ? "response " + entry.status : entry.name || "body";
    return describeSchema(spec, entry.schema, { maxDepth, name: fallback }) || { name: fallback, type: "any", nullable: false, required: [], fields: [] };
  };
  const requestSchemas = parts.requests.map((entry) => {
    const out = { via: entry.via, name: entry.name, required: !!entry.required };
    if (entry.contentType) out.contentType = entry.contentType;
    if (entry.description) out.description = entry.description;
    out.schema = describeEntry(entry);
    return out;
  });
  const responseSchemas = parts.responses.map((entry) => {
    const out = { status: entry.status };
    if (entry.description) out.description = entry.description;
    if (entry.contentType) out.contentType = entry.contentType;
    out.schema = describeEntry(entry);
    return out;
  });
  return { ...match, parameters, requestSchemas, responseSchemas };
}

function resolveDefs(model, defList, maxDepth) {
  const names = Object.keys(model.schemas);
  const picked = [];
  const seen = new Set();
  for (const q of defList) {
    const lower = q.toLowerCase();
    let hits = names.filter((n) => n.toLowerCase() === lower);
    if (hits.length === 0) hits = names.filter((n) => n.toLowerCase().includes(lower));
    for (const n of hits) {
      if (seen.has(n)) continue;
      seen.add(n);
      picked.push(n);
    }
  }
  picked.sort();
  return picked.map((name) => {
    const d = describeSchema(model.raw, name, { maxDepth });
    return d || { name, type: "unknown", nullable: false, required: [], fields: [], error: "无法描述该 schema" };
  });
}

/**
 * 探测入口（async）：读取/抓取 → 解析 → 按 --kw/--path/--def 输出结构化结果（不打印、不 exit）。
 * opts: {url, cache?, kw?, path?, def?, maxDepth?/depth?, retries?, retryDelay?, timeout?}
 * 返回值即 --json 的顶层对象：{ok, mode, source, fetchedFrom, fromCache, warning?, notices, ...,
 *   title, version, specVersion, format, stats, query, endpoints, schemas, matches, fieldMatches, schemaMatches?}。
 * 失败抛 ProbeError（抓取失败且无缓存/缓存不可用、本地文件不存在、spec 非法、参数非法）。
 */
export async function probeSwagger(opts = {}) {
  const url = typeof opts.url === "string" ? opts.url.trim() : "";
  if (!url) throw usageError("缺少 --url 参数（http(s) URL、file:// URL 或本地文件路径）");
  const maxDepth = toIntegerOption(opts.maxDepth ?? opts.depth, DEFAULT_MAX_DEPTH, "--depth", 0);
  const retries = toIntegerOption(opts.retries, DEFAULT_RETRIES, "--retries", 1);
  const retryDelay = toIntegerOption(opts.retryDelay, DEFAULT_RETRY_DELAY, "--retry-delay", 0);
  const timeout = toIntegerOption(opts.timeout, DEFAULT_TIMEOUT, "--timeout", 1);
  const loaded = await loadSpec(url, { cache: opts.cache, retries, retryDelay, timeout });
  const model = parseSpec(loaded.raw);
  const kwList = normalizeKeywords(opts.kw);
  const pathFilters = normalizePathFilters(opts.path);
  const defList = normalizeDefQueries(opts.def);
  const query = { kw: kwList, path: pathFilters.map((p) => p.raw), def: defList };
  const base = {
    ok: true,
    mode: "overview",
    source: loaded.source,
    fetchedFrom: loaded.fetchedFrom,
    fromCache: !!loaded.fromCache,
    title: model.title,
    version: model.version,
    specVersion: model.specVersion,
    format: model.format,
    stats: { paths: model.paths.length, endpoints: model.endpoints.length, schemas: model.schemaNames.length },
    query,
  };
  if (loaded.warning) {
    base.warning = loaded.warning;
    base.stale = true;
  }
  if (loaded.attempts !== undefined) base.attempts = loaded.attempts;
  if (loaded.failures) base.failures = loaded.failures;
  if (loaded.cachePath) {
    base.cachePath = loaded.cachePath;
    base.cacheWritten = !!loaded.cacheWritten;
  }
  base.notices = loaded.notices;

  const hasQueryFilter = kwList.length > 0 || pathFilters.length > 0;
  const schemaMatches = defList.length ? resolveDefs(model, defList, maxDepth) : null;

  if (hasQueryFilter) {
    const found = findOperations(model, { kw: kwList, path: query.path, maxDepth });
    const matches = found.map((m) => enrichMatch(model, m, maxDepth));
    const fieldMatches = dedupeFieldMatches(matches.flatMap((m) => m.fieldHits || []));
    let schemaNames = [...new Set(matches.flatMap((m) => m.schemas || []))].sort();
    const result = { ...base, mode: "query", endpoints: matches, schemas: schemaNames, matches, fieldMatches };
    if (schemaMatches) {
      result.schemaMatches = schemaMatches;
      schemaNames = [...new Set(schemaNames.concat(schemaMatches.map((d) => d.name).filter(Boolean)))].sort();
      result.schemas = schemaNames;
    }
    return result;
  }

  if (schemaMatches) {
    const names = schemaMatches.map((d) => d.name).filter(Boolean);
    const endpoints = model.endpoints.filter((op) => (op.schemas || []).some((n) => names.includes(n)));
    return { ...base, mode: "def", endpoints, schemas: names, matches: schemaMatches, fieldMatches: [], schemaMatches };
  }

  return { ...base, mode: "overview", endpoints: model.endpoints, schemas: [...model.schemaNames].sort(), matches: model.endpoints, fieldMatches: [] };
}

// ---------------------------------------------------------------------------
// 6. 人类可读输出
// ---------------------------------------------------------------------------

function clip(text, max = 240) {
  const s = String(text).replace(/\s+/g, " ").trim();
  return s.length > max ? s.slice(0, Math.max(0, max - 1)) + "…" : s;
}

function formatScalar(value) {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function mdCell(text) {
  return clip(text, 400).replace(/\|/g, "\\|");
}

function fieldNote(field) {
  const parts = [];
  if (field.description) parts.push(clip(field.description, 160));
  if (Array.isArray(field.enum)) parts.push("enum: " + clip(field.enum.map(formatScalar).join(" / "), 120));
  if (hasOwn(field, "example")) parts.push("example: " + clip(formatScalar(field.example), 80));
  if (hasOwn(field, "default")) parts.push("default: " + clip(formatScalar(field.default), 80));
  if (field.truncated) parts.push("⚠ " + (field.placeholder || "已截断"));
  if (field.unresolved) parts.push("⚠ " + (field.placeholder || "未解析"));
  return parts.join("；");
}

function flattenFields(fields, prefix = "") {
  const rows = [];
  for (const field of fields || []) {
    let pathText;
    if (field.name === "[key]") {
      pathText = prefix.endsWith(".") ? prefix.slice(0, -1) + "[key]" : prefix + "[key]";
    } else {
      pathText = prefix + field.name;
    }
    rows.push({ ...field, path: pathText });
    if (Array.isArray(field.fields) && field.fields.length) {
      let childPrefix;
      if (field.name === "[key]") childPrefix = pathText + ".";
      else {
        const m = /((?:\[\])+)(?:\s*\|\s*null)?$/.exec(field.type || "");
        childPrefix = pathText + (m ? m[1] : "") + ".";
      }
      rows.push(...flattenFields(field.fields, childPrefix));
    }
  }
  return rows;
}

function renderFieldTable(fields) {
  const out = ["| 字段 | 类型 | 必填 | 说明 |", "| --- | --- | --- | --- |"];
  for (const row of flattenFields(fields)) {
    out.push("| " + TICK + mdCell(row.path) + TICK + " | " + TICK + mdCell(row.type) + TICK + " | " + (row.required ? "是" : "否") + " | " + mdCell(fieldNote(row) || "—") + " |");
  }
  return out;
}

function renderSchemaView(schema, lines) {
  const meta = [];
  if (schema.description) meta.push("说明：" + clip(schema.description, 200));
  meta.push("类型：" + TICK + schema.type + TICK);
  if (Array.isArray(schema.required) && schema.required.length) meta.push("必填：" + schema.required.join("、"));
  if (Array.isArray(schema.enum)) meta.push("enum：" + clip(schema.enum.map(formatScalar).join(" / "), 160));
  if (hasOwn(schema, "example")) meta.push("example：" + clip(formatScalar(schema.example), 120));
  if (hasOwn(schema, "default")) meta.push("default：" + clip(formatScalar(schema.default), 120));
  if (schema.truncated) meta.push("⚠ " + (schema.placeholder || "已截断"));
  if (schema.unresolved) meta.push("⚠ " + (schema.placeholder || "未解析"));
  lines.push(meta.join("；"));
  const rows = flattenFields(schema.fields || []);
  if (rows.length) {
    lines.push("");
    lines.push(...renderFieldTable(schema.fields));
    for (const row of rows) {
      if (!Array.isArray(row.variants) || row.variants.length === 0) continue;
      row.variants.forEach((variant, i) => {
        lines.push("");
        lines.push("**字段 " + TICK + row.path + TICK + " 的 " + variant.kind + " 变体 " + (i + 1) + (variant.title ? "（" + variant.title + "）" : "") + "**（类型：" + TICK + variant.type + TICK + "）" + (variant.description ? "：" + clip(variant.description, 120) : ""));
        if (Array.isArray(variant.fields) && variant.fields.length) {
          lines.push("");
          lines.push(...renderFieldTable(variant.fields));
        }
      });
    }
  } else if (!Array.isArray(schema.variants) || schema.variants.length === 0) {
    lines.push("（无字段：标量或纯映射类型）");
  }
  if (Array.isArray(schema.variants) && schema.variants.length) {
    schema.variants.forEach((variant, i) => {
      lines.push("");
      lines.push("**" + variant.kind + " 变体 " + (i + 1) + (variant.title ? "（" + variant.title + "）" : "") + "**（类型：" + TICK + variant.type + TICK + "）" + (variant.description ? "：" + clip(variant.description, 120) : "") + (variant.truncated ? " ⚠ " + (variant.placeholder || "已截断") : ""));
      if (Array.isArray(variant.fields) && variant.fields.length) {
        lines.push("");
        lines.push(...renderFieldTable(variant.fields));
      }
    });
  }
}

const WHERE_LABELS = { path: "path", method: "method", summary: "summary", description: "description", operationId: "operationId", tag: "tag", parameter: "参数", response: "响应", schema: "schema", field: "字段" };

function renderEndpointDetail(m, lines) {
  lines.push("### " + m.method + " " + m.path + (m.summary ? " — " + m.summary : ""));
  const meta = [];
  if (m.operationId) meta.push("operationId：" + TICK + m.operationId + TICK);
  if (Array.isArray(m.tags) && m.tags.length) meta.push("tags：" + m.tags.join("、"));
  if (m.deprecated) meta.push("已废弃（deprecated）");
  if (m.description) meta.push("说明：" + clip(m.description, 240));
  if (meta.length) lines.push("- " + meta.join("；"));
  if (Array.isArray(m.matchedBy) && m.matchedBy.length) {
    const bits = m.matchedBy.map((e) => {
      const w = WHERE_LABELS[e.where] || e.where;
      const val = clip(String(e.value ?? ""), 140);
      if (e.kw !== undefined) return w + " " + TICK + val + TICK + "（关键词 " + e.kw + "）";
      if (e.filter !== undefined) return w + " " + TICK + val + TICK + "（路径段过滤 " + e.filter + "）";
      return w + " " + TICK + val + TICK;
    });
    lines.push("- 命中依据：" + bits.join("；"));
  }
  if (Array.isArray(m.fieldHits) && m.fieldHits.length) {
    lines.push("- 命中字段：" + m.fieldHits.map((f) => f.entity + "." + f.path + (f.description ? "（" + clip(f.description, 60) + "）" : "")).join("；"));
  }
  lines.push("");
  lines.push("#### 参数");
  if (Array.isArray(m.parameters) && m.parameters.length) {
    for (const p of m.parameters) {
      const bits = [p.in || "query", p.type || "any", p.required ? "必填" : "可选"];
      if (Array.isArray(p.enum)) bits.push("enum: " + clip(p.enum.map(formatScalar).join(" / "), 100));
      lines.push("- " + TICK + p.name + TICK + "（" + bits.join("，") + "）" + (p.description ? "：" + clip(p.description, 160) : ""));
    }
  } else {
    lines.push("（无）");
  }
  lines.push("");
  if (Array.isArray(m.requestSchemas) && m.requestSchemas.length) {
    for (const req of m.requestSchemas) {
      const label = req.via === "body" ? "请求体" : "参数结构：" + req.name;
      const bits = [req.via, req.contentType, req.required ? "必填" : "可选"].filter(Boolean).join("，");
      lines.push("#### " + label + "（" + bits + "）");
      renderSchemaView(req.schema, lines);
      lines.push("");
    }
  } else {
    lines.push("#### 请求体");
    lines.push("（无）");
    lines.push("");
  }
  if (Array.isArray(m.responseSchemas) && m.responseSchemas.length) {
    for (const resp of m.responseSchemas) {
      const bits = [resp.contentType, resp.description ? clip(resp.description, 120) : ""].filter(Boolean).join("，");
      lines.push("#### 响应 " + resp.status + (bits ? "（" + bits + "）" : ""));
      renderSchemaView(resp.schema, lines);
      lines.push("");
    }
  } else {
    lines.push("#### 响应");
    lines.push("（无）");
    lines.push("");
  }
}

function filterSummary(q) {
  const bits = [];
  if (q.kw?.length) bits.push("关键词「" + q.kw.join("」「") + "」");
  if (q.path?.length) bits.push("路径段「" + q.path.join("」「") + "」");
  if (q.def?.length) bits.push("Schema「" + q.def.join("」「") + "」");
  return bits.join(" + ") || "（无过滤条件）";
}

/** 把 probeSwagger 的结果渲染为 Markdown 风格的人类可读文本（纯函数）。 */
export function renderHuman(result) {
  const r = result;
  const q0 = r.query || {};
  // 无命中的约定输出（见 --help）：人类可读文本直接以「未找到匹配」开头，退出码仍为 0。
  if (r.mode === "query" && !(r.matches || []).length && !(r.schemaMatches || []).length) {
    return "未找到匹配：" + filterSummary(q0) + " 没有命中任何端点或字段。";
  }
  if (r.mode === "def" && !(r.schemaMatches || []).length) {
    return "未找到匹配：" + filterSummary(q0) + " 没有命中任何 Schema。";
  }
  const lines = [];
  lines.push("# OpenAPI/Swagger 取证报告");
  const fromLabel = r.fetchedFrom === "cache" ? "缓存降级" : r.fetchedFrom === "local" ? "本地文件" : "实时抓取";
  lines.push("- 来源：" + r.source + "（" + fromLabel + "）");
  if (r.warning) lines.push("- ⚠️ " + r.warning);
  lines.push("- 规范：" + (r.format === "swagger2" ? "Swagger" : "OpenAPI") + " " + r.specVersion);
  lines.push("- 标题：" + r.title);
  lines.push("- 版本：" + r.version);
  lines.push("- 规模：端点 " + r.stats.endpoints + " 个 / 路径 " + r.stats.paths + " 个 / Schema " + r.stats.schemas + " 个");
  const q = r.query || {};
  const filterBits = [];
  if (q.kw?.length) filterBits.push("--kw " + q.kw.join(", "));
  if (q.path?.length) filterBits.push("--path " + q.path.join(" "));
  if (q.def?.length) filterBits.push("--def " + q.def.join(" "));
  if (filterBits.length) lines.push("- 查询条件：" + filterBits.join("；"));
  lines.push("");

  if (r.mode === "overview") {
    lines.push("## 端点一览（" + r.endpoints.length + "）");
    if (!r.endpoints.length) lines.push("（spec 中没有定义任何端点）");
    for (const ep of r.endpoints) lines.push("- " + ep.method + " " + ep.path + " — " + (ep.summary || "（无 summary）"));
    lines.push("");
    lines.push("## Schema 一览（" + r.schemas.length + "）");
    lines.push(r.schemas.length ? r.schemas.join("、") : "（spec 中没有定义任何 Schema）");
    return lines.join("\n");
  }

  if (r.mode === "query") {
    if (!r.matches.length) {
      lines.push("未找到匹配：" + filterSummary(q) + " 没有命中任何端点或字段。");
      lines.push("");
    } else {
      lines.push("## 命中端点（" + r.matches.length + "）");
      for (const m of r.matches) lines.push("- " + m.method + " " + m.path + " — " + (m.summary || "（无 summary）"));
      lines.push("");
      if (Array.isArray(r.fieldMatches) && r.fieldMatches.length) {
        lines.push("## 命中字段（" + r.fieldMatches.length + "）");
        for (const f of r.fieldMatches) {
          const note = fieldNote(f);
          lines.push("- " + f.entity + "." + f.path + " — " + f.type + (f.required ? "（必填）" : "") + (note ? " — " + note : "") + " — 命中：" + f.matchedIn.join("/") + "（" + f.keywords.join("、") + "）");
        }
        lines.push("");
      }
      lines.push("## 命中端点详情（" + r.matches.length + "）");
      lines.push("");
      for (const m of r.matches) renderEndpointDetail(m, lines);
    }
  }

  if (Array.isArray(r.schemaMatches)) {
    if (r.schemaMatches.length) {
      lines.push("## 命中的 Schema（" + r.schemaMatches.length + "）");
      lines.push("");
      for (const desc of r.schemaMatches) {
        lines.push("### Schema: " + (desc.name || "(匿名)"));
        renderSchemaView(desc, lines);
        lines.push("");
      }
    } else if (r.mode === "def") {
      lines.push("未找到匹配：" + filterSummary(q) + " 没有命中任何 Schema。");
      lines.push("");
    } else {
      lines.push("未找到匹配的 Schema：" + (q.def ? q.def.join(", ") : ""));
      lines.push("");
    }
  }

  if (r.mode === "def" && Array.isArray(r.endpoints) && r.endpoints.length) {
    lines.push("## 引用该 Schema 的端点（" + r.endpoints.length + "）");
    for (const ep of r.endpoints) lines.push("- " + ep.method + " " + ep.path + " — " + (ep.summary || "（无 summary）"));
    lines.push("");
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd();
}

// ---------------------------------------------------------------------------
// 7. CLI
// ---------------------------------------------------------------------------

const HELP_TEXT = [
  "backend-pipeline OpenAPI/Swagger 取证探针（只读，零第三方依赖，Node 20+）",
  "",
  "用法:",
  "  node bin/probe.mjs swagger --url <URL|文件> [选项]",
  "  node bin/probe.mjs --help",
  "",
  "必填:",
  "  --url <http(s)://… | file://… | 本地路径>",
  "        要读取的 Swagger 2.0 / OpenAPI 3.x JSON 文档。",
  "        http(s): GET 拉取；失败按 --retries/--retry-delay 重试；",
  "                 全部失败且 --cache 指定的缓存存在时降级读缓存（退出码 0，明确提示「实时抓取失败，使用缓存」）。",
  "        本地路径 / file://: 直接读取；不存在、非法或非 spec 则报错（退出码非 0，不降级缓存）。",
  "",
  "选项:",
  "  --cache <file>        抓取成功后把原始 spec 原文写入该文件（自动创建父目录），提示走 stderr；",
  "                        实时抓取全部失败时，若该文件存在且是有效 spec 则作为缓存降级使用。",
  "  --kw <词[,词…]>       关键词过滤（可重复或逗号分隔，任一命中即可；大小写不敏感）。",
  "                        匹配范围：path、HTTP 方法、summary、description、operationId、tags、参数名与参数描述、",
  "                        请求体/响应体展开后的字段名、字段描述、标题与 enum 值、被引用的 schema 名。",
  "                        输出命中端点清单、命中字段（实体.字段）以及命中端点的请求/响应实体字段表（深度受限）。",
  "  --path <路径段>       路径段过滤（可重复，大小写不敏感）。把 --path 与端点路径都按 '/' 拆段；",
  "                        过滤器中的每一段都必须与端点路径中的某一段整段相等（不做段内子串匹配）。",
  "                        例：--path orders 命中 /orders、/orders/{id}；--path order 命中 /order 但不命中 /reorder；",
  "                        --path /orders/{id} 命中 /orders/{id} 及其子路径。多个 --path 值需同时满足。",
  "  --def <实体名>        Schema 名过滤（可重复，大小写不敏感；先大小写不敏感精确匹配，无精确再子串匹配）。",
  "                        输出字段清单：字段名、解析后的类型（$ref 名/数组/可空）、必填标记、说明/enum/example/default；",
  "                        并列出直接或间接引用该 schema 的端点。",
  "  --json                向 stdout 输出结构化 JSON（提示/告警只走 stderr，不污染 stdout）。",
  "  --retries <n>         实时抓取最多尝试次数（含首次），默认 3；取值 >= 1。",
  "  --retry-delay <ms>    首次重试前等待毫秒数，默认 3000；之后每次翻倍（指数退避）。",
  "  --timeout <ms>        单次 HTTP 请求超时毫秒数，默认 15000。",
  "  --depth <n>           $ref/嵌套展开深度上限，默认 3（超过输出截断占位；0 表示不展开子字段）。",
  "  -h, --help            显示本帮助（--help 可放在任意位置）。",
  "",
  "过滤组合:",
  "  --kw 与 --path 同时给出时取交集（AND）；多个 --kw 之间为 OR；多个 --path 值需同时满足。",
  "  --def 可与 --kw/--path 同时使用：同时输出端点命中与 Schema 清单。",
  "  不传 --kw/--path/--def 时输出概览（标题/版本/端点与 Schema 计数/全部端点一行一个/Schema 名单）。",
  "  过滤后无命中：人类可读输出以「未找到匹配」开头，退出码 0；--json 时 ok:true 且 matches: []。",
  "",
  "退出码:",
  "  0  成功（含缓存降级成功、无命中）",
  "  1  运行失败（抓取失败且无可用缓存、本地文件不存在/非法、spec 非法等）",
  "  2  用法错误（未知子命令、缺少 --url、未知选项、数值非法）",
  "",
  "JSON 输出字段（--json）:",
  "  ok            恒为 true（失败时进程非 0 且 stdout 不输出 JSON）",
  "  mode          \"overview\" | \"query\" | \"def\"",
  "  source        传入的 --url 原值",
  "  fetchedFrom   \"network\" | \"local\" | \"cache\"",
  "  fromCache     是否因实时抓取失败而降级使用缓存",
  "  warning       仅降级时出现：「实时抓取失败，使用缓存：<cachePath>」",
  "  stale         仅降级时为 true；attempts 为实时尝试次数；failures 为每次失败原因",
  "  cachePath / cacheWritten  给出 --cache 时出现；cacheWritten 表示本次是否成功写入",
  "  notices       [{level:\"info\"|\"warn\", message}]，与写到 stderr 的提示一致",
  "  title, version, specVersion, format (\"swagger2\"|\"openapi3\")",
  "  stats         {paths, endpoints, schemas}",
  "  query         {kw:[...], path:[...], def:[...]}",
  "  endpoints     概览=全部端点；query=命中的端点（额外含 matchedBy/fieldHits/parameters/requestSchemas/responseSchemas）；",
  "                def=直接或间接引用命中 schema 的端点（紧凑对象）",
  "  schemas       相关 schema 名数组（概览=全部；query=命中端点引用的；def=命中的）",
  "  matches       概览=全部端点；query=命中端点；仅 --def 时=命中的 schema 描述",
  "  fieldMatches  query 模式下命中的字段（跨端点去重）",
  "  schemaMatches 给出 --def 时命中的 schema 描述数组（含 fields）",
  "  端点（紧凑）：{method, path, summary, description, operationId, tags, deprecated, schemas}",
  "  命中端点额外字段：matchedBy [{where, value, kw|filter}], fieldHits [字段命中], parameters [{name, in, required, type, description?, enum?}],",
  "                   requestSchemas [{via, name, required, contentType?, description?, schema}],",
  "                   responseSchemas [{status, description?, contentType?, schema}]",
  "  字段命中：{entity, field, path, type, required, nullable, description?, title?, format?, enum?, example?, default?, truncated?, placeholder?, matchedIn[], keywords[]}",
  "  Schema 描述：{name, type, nullable, required[], fields[], description?, title?, enum?, example?, default?, variants?, truncated?, placeholder?}",
  "  字段项：{name, type, required, nullable, description?, title?, format?, enum?, example?, default?, refName?, deprecated?, fields?, variants?, truncated?, placeholder?, unresolved?}",
  "  变体：{kind:\"oneOf\"|\"anyOf\", type, title?, description?, fields?}",
  "",
  "示例:",
  "  node bin/probe.mjs swagger --url http://127.0.0.1:8080/v2/api-docs --cache runs/demo/.cache/swagger.json",
  "  node bin/probe.mjs swagger --url tests/fixtures/swagger/swagger2.json --kw 退款 --path orders",
  "  node bin/probe.mjs swagger --url tests/fixtures/swagger/openapi3.json --def Ticket --json",
  "",
  "已知限制:",
  "  - 仅解析本地 $ref（#/… 任意本地 JSON Pointer，支持 ~1/~0 与 %xx）；外部文件/URL 引用不抓取，输出截断占位。",
  "  - 只读：只发 GET；只写 --cache 指定文件；不跟随 3xx 重定向（非 2xx 一律视为失败）；不修改业务系统。",
  "  - 仅支持 JSON spec（不解析 YAML）；不做完整规范校验；忽略 XML/form 编码细节与 example/default 里的 $ref。",
  "  - 循环引用与超过 --depth 的嵌套只输出截断占位；oneOf/anyOf 以 variants 展示，不合并为同一对象的字段。",
  "  - 关键词匹配为大小写不敏感的子串匹配（中文直接子串）；--path 为整段相等匹配，不做段内子串匹配。",
  "",
].join("\n");

/** 解析 argv（不含 node 与脚本路径）。返回 {help:true} 或 {help:false, command, json, opts}；非法抛 ProbeError(USAGE)。 */
export function parseArgs(argv = []) {
  const args = Array.isArray(argv) ? argv.slice() : [];
  if (args.includes("--help") || args.includes("-h")) return { help: true };
  if (args.length === 0) throw usageError("缺少子命令；仅支持 swagger");
  const command = args.shift();
  if (command.startsWith("-")) throw usageError("缺少子命令；仅支持 swagger（收到选项 " + command + "）");
  if (command !== "swagger") throw usageError("未知子命令：" + command + "（仅支持 swagger）");
  const opts = { kw: [], path: [], def: [] };
  let json = false;
  const takeValue = (name, inline) => {
    if (inline !== undefined) return inline;
    if (args.length === 0) throw usageError("选项 " + name + " 缺少参数值");
    const next = args[0];
    if (next.startsWith("--")) throw usageError("选项 " + name + " 缺少参数值（遇到 " + next + "）");
    args.shift();
    return next;
  };
  while (args.length) {
    let token = args.shift();
    if (!token.startsWith("-")) throw usageError("多余的参数：" + token);
    let inline;
    if (token.startsWith("--") && token.includes("=")) {
      const i = token.indexOf("=");
      inline = token.slice(i + 1);
      token = token.slice(0, i);
    }
    switch (token) {
      case "--url":
        opts.url = takeValue(token, inline);
        break;
      case "--cache":
        opts.cache = takeValue(token, inline);
        break;
      case "--kw":
        opts.kw.push(takeValue(token, inline));
        break;
      case "--path":
        opts.path.push(takeValue(token, inline));
        break;
      case "--def":
        opts.def.push(takeValue(token, inline));
        break;
      case "--json":
        if (inline !== undefined) throw usageError("--json 是开关，不接受参数值");
        json = true;
        break;
      case "--retries":
        opts.retries = parseIntegerArg(token, takeValue(token, inline), 1);
        break;
      case "--retry-delay":
        opts.retryDelay = parseIntegerArg(token, takeValue(token, inline), 0);
        break;
      case "--timeout":
        opts.timeout = parseIntegerArg(token, takeValue(token, inline), 1);
        break;
      case "--depth":
        opts.maxDepth = parseIntegerArg(token, takeValue(token, inline), 0);
        break;
      default:
        throw usageError("未知选项：" + token);
    }
  }
  if (opts.url === undefined || String(opts.url).trim() === "") throw usageError("缺少必填参数 --url <http(s) URL 或本地文件路径>");
  return { help: false, command, json, opts };
}

function parseIntegerArg(name, raw, min) {
  const text = String(raw).trim();
  if (!/^-?\d+$/.test(text)) throw usageError(name + " 需要整数，收到：" + raw);
  const n = Number(text);
  if (!Number.isSafeInteger(n) || n < min) throw usageError(name + " 需要 >= " + min + " 的整数，收到：" + raw);
  return n;
}

/** CLI 入口：返回退出码（不直接 process.exit）。正常结果与 notices 由这里写到 stdout/stderr。 */
export async function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    process.stderr.write("错误：" + errorMessage(err) + "\n运行 node bin/probe.mjs --help 查看用法。\n");
    return 2;
  }
  if (parsed.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }
  try {
    const result = await probeSwagger(parsed.opts);
    for (const notice of result.notices || []) {
      process.stderr.write((notice.level === "warn" ? "警告：" : "提示：") + notice.message + "\n");
    }
    if (parsed.json) process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    else process.stdout.write(renderHuman(result) + "\n");
    return 0;
  } catch (err) {
    process.stderr.write("错误：" + errorMessage(err) + "\n");
    return err && err.code === "USAGE" ? 2 : 1;
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (invokedPath && invokedPath === import.meta.url) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    process.stderr.write("错误：" + errorMessage(err) + "\n");
    process.exitCode = 1;
  });
}
