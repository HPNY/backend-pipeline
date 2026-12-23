#!/usr/bin/env node
// 测试用假 Swagger 服务（只监听 127.0.0.1，不访问外网）。
// 由 tests/probe.test.mjs 以子进程启动：spawnSync 会阻塞测试进程的事件循环，
// 所以 HTTP 假服务必须跑在独立进程里，CLI 才能被同步调用。
//
// 参数：
//   --fixture <file>     成功时返回的 JSON 夹具路径
//   --fail-first <n>     前 n 个业务 GET 请求返回 --status 指定的失败状态码（默认 500）
//   --status <code>      失败状态码，默认 500
//   --mode <mode>        ok（默认）| always-fail | nonjson | hang
// 控制面：
//   GET /_stats          -> { count }（不计入业务请求数）
//   SIGTERM / SIGINT / stdin 关闭 -> 退出
import http from "node:http";
import fs from "node:fs";

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}

const fixturePath = arg("--fixture", "");
const failFirst = Number(arg("--fail-first", "0"));
const failStatus = Number(arg("--status", "500"));
const mode = arg("--mode", "ok");
const body = fixturePath ? fs.readFileSync(fixturePath, "utf8") : "{}";
let count = 0;

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (url.pathname === "/_stats") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ count }));
    return;
  }
  if (req.method !== "GET") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("method not allowed");
    return;
  }
  count += 1;
  if (mode === "hang") return; // 故意不响应，等客户端超时后由测试杀掉子进程
  if (mode === "nonjson") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<html><body>not json</body></html>");
    return;
  }
  if (mode === "always-fail" || count <= failFirst) {
    res.writeHead(failStatus, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "injected failure", attempt: count }));
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  res.end(body);
});

server.on("error", (err) => {
  process.stderr.write(String(err && err.stack ? err.stack : err) + "\n");
  process.exit(1);
});

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  process.stdout.write("PORT " + addr.port + "\n");
});

const shutdown = () => {
  try {
    server.closeAllConnections?.();
  } catch {
    // ignore
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 300).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
process.stdin.on("end", shutdown);
process.stdin.resume();
// 安全网：即使测试进程异常退出，子进程也不会永久驻留。
setTimeout(() => process.exit(0), 120000).unref();
