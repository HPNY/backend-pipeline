//
// 各需求平台适配器共用的 HTTP 工具。Node 20+ 自带 fetch，不引第三方依赖。
//

/** 把 URL 里的 query 去掉，只留 path，用于报错信息（避免把 token 打进日志）。 */
export function safeUrl(u) {
  try { const x = new URL(u); return x.pathname + (x.search ? "?..." : ""); }
  catch { return String(u).slice(0, 120); }
}

export function basicAuth(user, pass) {
  return "Basic " + Buffer.from(user + ":" + pass, "utf8").toString("base64");
}

export function formEncode(obj) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    p.set(k, Array.isArray(v) ? v.join(",") : String(v));
  }
  return p.toString();
}

/**
 * 发一次 JSON 请求。
 * body 传对象会自动 JSON 序列化；传字符串则原样发送（表单编码时用）。
 * 非 2xx 抛错，错误对象带 status 与 body 前 400 字符。
 */
export async function httpJson(url, opts = {}) {
  const { method = "GET", headers = {}, body, timeoutMs = 30000, raw = false } = opts;
  const h = { accept: "application/json", ...headers };
  let payload;
  if (body !== undefined) {
    if (typeof body === "string") payload = body;
    else { payload = JSON.stringify(body); h["content-type"] ??= "application/json"; }
  }
  let res;
  try {
    res = await fetch(url, { method, headers: h, body: payload, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    const err = new Error("请求失败 " + method + " " + safeUrl(url) + "：" + (e?.message ?? e));
    err.cause = e;
    throw err;
  }
  const text = await res.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = null; } }
  if (!res.ok) {
    const err = new Error("HTTP " + res.status + " " + method + " " + safeUrl(url) + " → " + text.slice(0, 400));
    err.status = res.status;
    err.body = text;
    throw err;
  }
  return raw ? { status: res.status, headers: res.headers, text, data } : data;
}

/** 把嵌套对象摊平成 a.b=c 形式，部分平台（TAPD）用这种传参。 */
export function flatten(obj, prefix = "", out = {}) {
  for (const [k, v] of Object.entries(obj ?? {})) {
    if (v === undefined || v === null) continue;
    const key = prefix ? prefix + "[" + k + "]" : k;
    if (typeof v === "object" && !Array.isArray(v)) flatten(v, key, out);
    else out[key] = Array.isArray(v) ? v.join(",") : String(v);
  }
  return out;
}
