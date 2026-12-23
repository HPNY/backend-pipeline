// tests/probe.test.mjs — bin/probe.mjs 的单元测试与 CLI 端到端测试。
// 运行：node --test tests/probe.test.mjs
// 不访问外网：HTTP 用例只连 127.0.0.1 上由 tests/fixtures/swagger/fake-server.mjs 启动的假服务。
// 说明：spawnSync 会阻塞本进程事件循环，所以假 HTTP 服务必须跑在独立子进程里。

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  parseSpec,
  resolveRef,
  derefSchema,
  describeSchema,
  listOperations,
  findOperations,
  probeSwagger,
  renderHuman,
  typeLabel,
} from "../bin/probe.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const BIN = path.join(ROOT, "bin", "probe.mjs");
const SWAGGER_DIR = path.join(HERE, "fixtures", "swagger");
const SWAGGER2_PATH = path.join(SWAGGER_DIR, "swagger2.json");
const OPENAPI3_PATH = path.join(SWAGGER_DIR, "openapi3.json");
const FAKE_SERVER = path.join(SWAGGER_DIR, "fake-server.mjs");
const TICK = String.fromCharCode(96);

const swagger2 = JSON.parse(fs.readFileSync(SWAGGER2_PATH, "utf8"));
const openapi3 = JSON.parse(fs.readFileSync(OPENAPI3_PATH, "utf8"));
const swagger2Model = parseSpec(swagger2);
const openapi3Model = parseSpec(openapi3);

// ---------------------------------------------------------------------------
// 测试辅助
// ---------------------------------------------------------------------------

function runCli(args, options = {}) {
  const res = spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 25000,
    windowsHide: true,
    ...options,
  });
  return { status: res.status, stdout: res.stdout || "", stderr: res.stderr || "", signal: res.signal, error: res.error };
}

function tmpDir(prefix = "bp-probe-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        data += chunk;
      });
      res.on("end", () => {
        try {
          resolve(JSON.parse(data));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("error", reject);
  });
}

/** 以独立子进程启动假服务，等到它打印 "PORT <n>" 后返回 {url, stats(), stop()}。 */
function startFakeServer(args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [FAKE_SERVER, ...args], {
      cwd: ROOT,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let out = "";
    let err = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error("fake server did not start in time. stderr=" + err));
    }, 8000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      err += chunk;
    });
    child.stdout.on("data", (chunk) => {
      out += chunk;
      const m = /^PORT (\d+)$/m.exec(out);
      if (!m || settled) return;
      settled = true;
      clearTimeout(timer);
      const port = Number(m[1]);
      resolve({
        port,
        url: "http://127.0.0.1:" + port + "/v2/api-docs",
        stats: () => httpJson("http://127.0.0.1:" + port + "/_stats"),
        stop: () =>
          new Promise((resolveStop) => {
            if (child.exitCode !== null || child.signalCode !== null) {
              resolveStop();
              return;
            }
            const killer = setTimeout(() => {
              try {
                child.kill("SIGKILL");
              } catch {
                // ignore
              }
            }, 2000);
            child.once("exit", () => {
              clearTimeout(killer);
              resolveStop();
            });
            try {
              child.kill("SIGTERM");
            } catch {
              clearTimeout(killer);
              resolveStop();
            }
          }),
      });
    });
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    child.on("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error("fake server exited early: code=" + code + " stderr=" + err));
    });
  });
}

const pathsOf = (list) => list.map((m) => m.method + " " + m.path);

// ---------------------------------------------------------------------------
// 一、纯函数
// ---------------------------------------------------------------------------

test("resolveRef：任意本地 JSON Pointer、~1/~0 反转义、数组下标、%xx 与未找到", () => {
  const doc = {
    definitions: { "a/b": { v: 1 }, "m~n": { v: 2 }, "sp ace": { v: 3 }, "~1": { v: 4 } },
    arr: ["x", "y"],
    components: { parameters: { P: { name: "p" } }, schemas: { "Order/Item": { type: "string" } } },
  };
  assert.deepEqual(resolveRef(doc, "#/definitions/a~1b"), { v: 1 });
  assert.deepEqual(resolveRef(doc, "#/definitions/m~0n"), { v: 2 });
  assert.deepEqual(resolveRef(doc, "#/definitions/sp%20ace"), { v: 3 });
  assert.deepEqual(resolveRef(doc, "#/definitions/~01"), { v: 4 });
  assert.deepEqual(resolveRef(doc, "#/components/schemas/Order~1Item"), { type: "string" });
  assert.equal(resolveRef(doc, "#/arr/1"), "y");
  assert.deepEqual(resolveRef(doc, "#/components/parameters/P"), { name: "p" });
  assert.equal(resolveRef(doc, "#"), doc);
  assert.equal(resolveRef(doc, "#/definitions/missing"), undefined);
  assert.equal(resolveRef(doc, "#/arr/9"), undefined);
  assert.equal(resolveRef(doc, "#/arr/01"), undefined);
  assert.equal(resolveRef(doc, "#/definitions/toString"), undefined);
  assert.equal(resolveRef(doc, "other.json#/definitions/x"), undefined);
  assert.equal(resolveRef(doc, "http://example.invalid/spec.json#/x"), undefined);
  assert.equal(resolveRef(doc, "#definitions"), undefined);
});

test("parseSpec：兼容 Swagger 2.0 definitions 与 OpenAPI 3 components.schemas，非法输入报错", () => {
  assert.equal(swagger2Model.format, "swagger2");
  assert.equal(swagger2Model.specVersion, "2.0");
  assert.equal(swagger2Model.title, "示例商城 API（Swagger 2）");
  assert.equal(swagger2Model.version, "1.0.0");
  assert.equal(swagger2Model.endpoints.length, 9);
  assert.equal(swagger2Model.paths.length, 7);
  assert.equal(swagger2Model.schemaNames.length, 13);
  assert.ok(Object.hasOwn(swagger2Model.schemas, "Order"));
  assert.ok(Object.hasOwn(swagger2Model.schemas, "Result"));
  assert.ok(!Object.hasOwn(swagger2Model.schemas, "Ticket"));

  assert.equal(openapi3Model.format, "openapi3");
  assert.equal(openapi3Model.specVersion, "3.0.3");
  assert.equal(openapi3Model.title, "示例工单 API（OpenAPI 3）");
  assert.equal(openapi3Model.version, "2.1.0");
  assert.equal(openapi3Model.endpoints.length, 7);
  assert.equal(openapi3Model.paths.length, 5);
  assert.equal(openapi3Model.schemaNames.length, 10);
  assert.ok(Object.hasOwn(openapi3Model.schemas, "Ticket"));
  assert.ok(Object.hasOwn(openapi3Model.schemas, "NotifyChannel"));

  // 字符串输入（含 UTF-8 BOM）与模型输入
  assert.equal(parseSpec(JSON.stringify(swagger2)).title, swagger2.info.title);
  assert.equal(parseSpec("\uFEFF" + JSON.stringify(openapi3)).title, openapi3.info.title);
  assert.equal(listOperations(openapi3Model).length, 7);

  assert.throws(() => parseSpec("{bad"), /不是合法 JSON/);
  assert.throws(() => parseSpec("[]"), /顶层必须是 JSON 对象/);
  assert.throws(() => parseSpec({ foo: 1 }), /不是有效的 Swagger\/OpenAPI/);
  assert.throws(() => parseSpec({ paths: [] }), /paths 字段必须是对象/);
});

test("derefSchema：Swagger 2 穿透 Result → data(Order) → items(OrderItem[])，默认深度 3 后截断", () => {
  const node = derefSchema(swagger2, { $ref: "#/definitions/Result" });
  assert.equal(node.type, "object");
  assert.equal(node.refName, "Result");
  assert.equal(typeLabel(node), "Result");
  const data = node.properties.find((p) => p.name === "data");
  assert.equal(data.refName, "Order");
  assert.equal(typeLabel(data), "Order");
  assert.equal(data.description, "业务数据（订单）"); // $ref 兄弟节点的 description 覆盖
  const orderNo = data.properties.find((p) => p.name === "orderNo");
  assert.equal(orderNo.type, "string");
  assert.equal(orderNo.required, true);
  const items = data.properties.find((p) => p.name === "items");
  assert.equal(items.type, "array");
  assert.equal(typeLabel(items), "OrderItem[]");
  assert.equal(items.required, true);
  assert.equal(items.items.refName, "OrderItem");
  const sku = items.items.properties.find((p) => p.name === "sku");
  assert.equal(sku.type, "string");
  assert.equal(sku.required, true);
  assert.equal(sku.description, "商品 SKU 编码");
  const product = items.items.properties.find((p) => p.name === "product");
  assert.equal(product.refName, "Product");
  assert.equal(product.truncated, true);
  assert.equal(product.reason, "depth");
  assert.match(product.placeholder, /深度超限/);
  assert.equal(product.properties, undefined);
  // 内联对象 receiver 也被展开
  const receiver = data.properties.find((p) => p.name === "receiver");
  assert.equal(receiver.type, "object");
  assert.deepEqual(receiver.properties.map((p) => p.name), ["name", "phone", "address"]);
  // 按名字/本地 ref 字符串调用，以及接受模型对象
  assert.equal(derefSchema(swagger2, "Result").refName, "Result");
  assert.equal(derefSchema(swagger2Model, "#/definitions/Result").refName, "Result");
  // maxDepth=1 时 Order 自身已不可展开
  const shallow = derefSchema(swagger2, { $ref: "#/definitions/Result" }, { maxDepth: 1 });
  const shallowData = shallow.properties.find((p) => p.name === "data");
  assert.equal(shallowData.truncated, true);
  assert.equal(shallowData.reason, "depth");
  assert.equal(shallowData.refName, "Order");
});

test("derefSchema：OpenAPI 3 穿透 ApiResponse → data(Ticket) → attachments(Attachment[])，第 3 层后截断", () => {
  const node = derefSchema(openapi3, { $ref: "#/components/schemas/ApiResponse" });
  assert.equal(node.refName, "ApiResponse");
  const data = node.properties.find((p) => p.name === "data");
  assert.equal(data.refName, "Ticket");
  const attachments = data.properties.find((p) => p.name === "attachments");
  assert.equal(typeLabel(attachments), "Attachment[]");
  assert.equal(attachments.required, true);
  const attachment = attachments.items;
  assert.equal(attachment.refName, "Attachment");
  assert.equal(attachment.truncated, undefined);
  const fileId = attachment.properties.find((p) => p.name === "fileId");
  assert.equal(fileId.type, "string");
  assert.equal(fileId.required, true);
  assert.equal(fileId.description, "文件 ID");
  const uploader = attachment.properties.find((p) => p.name === "uploader");
  assert.equal(uploader.refName, "User");
  assert.equal(uploader.truncated, true);
  assert.equal(uploader.reason, "depth");
});

test("derefSchema：循环引用安全截断（Category 自引用、Order↔Customer、User、Comment），大深度也不挂", () => {
  const category = derefSchema(swagger2, { $ref: "#/definitions/Category" }, { maxDepth: 50 });
  assert.equal(category.refName, "Category");
  const parent = category.properties.find((p) => p.name === "parent");
  assert.equal(parent.refName, "Category");
  assert.equal(parent.nullable, true);
  assert.equal(parent.truncated, true);
  assert.equal(parent.reason, "cycle");
  assert.match(parent.placeholder, /循环引用/);
  assert.equal(typeLabel(parent), "Category | null");
  const children = category.properties.find((p) => p.name === "children");
  assert.equal(children.type, "array");
  assert.equal(children.items.truncated, true);
  assert.equal(children.items.reason, "cycle");
  assert.equal(typeLabel(children), "Category[]");

  const order = derefSchema(swagger2, { $ref: "#/definitions/Order" }, { maxDepth: 20 });
  const customer = order.properties.find((p) => p.name === "customer");
  assert.equal(customer.refName, "Customer");
  assert.equal(customer.truncated, undefined);
  const orders = customer.properties.find((p) => p.name === "orders");
  assert.equal(orders.items.truncated, true);
  assert.equal(orders.items.reason, "cycle");

  const user = derefSchema(openapi3, { $ref: "#/components/schemas/User" }, { maxDepth: 99 });
  const manager = user.properties.find((p) => p.name === "manager");
  assert.equal(manager.truncated, true);
  assert.equal(manager.reason, "cycle");

  const comment = derefSchema(openapi3, { $ref: "#/components/schemas/Comment" }, { maxDepth: 99 });
  const parentComment = comment.properties.find((p) => p.name === "parent");
  assert.equal(parentComment.truncated, true);
  assert.equal(parentComment.reason, "cycle");
  // describeSchema 同样终止并给出截断占位
  const desc = describeSchema(swagger2, "Category", { maxDepth: 50 });
  const parentField = desc.fields.find((f) => f.name === "parent");
  assert.equal(parentField.truncated, true);
  assert.match(parentField.placeholder, /循环引用/);
});

test("derefSchema/describeSchema：allOf 合并、oneOf 变体、additionalProperties、可空与类型标签", () => {
  const audit = describeSchema(openapi3, "TicketAudit");
  assert.equal(audit.name, "TicketAudit");
  assert.deepEqual([...audit.required].sort(), ["action", "createdBy", "ticketId"]);
  assert.deepEqual(audit.fields.map((f) => f.name), ["createdBy", "createdAt", "updatedAt", "ticketId", "action", "remark"]);
  const remark = audit.fields.find((f) => f.name === "remark");
  assert.equal(remark.type, "string | null");
  assert.equal(remark.nullable, true);
  const action = audit.fields.find((f) => f.name === "action");
  assert.deepEqual(action.enum, ["CREATE", "UPDATE", "CLOSE"]);
  assert.equal(action.required, true);
  const createdBy = audit.fields.find((f) => f.name === "createdBy");
  assert.equal(createdBy.required, true);

  const notify = describeSchema(openapi3, "NotifyChannel");
  assert.equal(notify.variants.length, 2);
  assert.equal(notify.variants[0].kind, "oneOf");
  assert.deepEqual(notify.variants[0].fields.map((f) => f.name), ["type", "email"]);
  assert.deepEqual(notify.variants[1].fields.map((f) => f.name), ["type", "webhook", "secret"]);
  assert.equal(notify.variants[1].fields.find((f) => f.name === "secret").type, "string | null");
  assert.equal(notify.variants[1].title, "Webhook 通知");

  const ticketNode = derefSchema(openapi3, { $ref: "#/components/schemas/Ticket" });
  const labels = ticketNode.properties.find((p) => p.name === "labels");
  assert.equal(labels.type, "object");
  assert.equal(labels.additionalProperties.type, "string");
  const extra = ticketNode.properties.find((p) => p.name === "extra");
  assert.equal(extra.additionalProperties.refName, "Attachment");
  assert.ok(extra.additionalProperties.properties.some((p) => p.name === "fileId"));
  const ticketDesc = describeSchema(openapi3, "Ticket");
  const extraField = ticketDesc.fields.find((f) => f.name === "extra");
  assert.equal(extraField.fields[0].name, "[key]");
  assert.equal(extraField.fields[0].type, "Attachment");
  assert.ok(extraField.fields[0].fields.some((f) => f.name === "fileId"));

  assert.equal(typeLabel(derefSchema(swagger2, { type: "array", nullable: true, items: { type: "string", nullable: true } })), "(string | null)[] | null");
  assert.equal(typeLabel(derefSchema(swagger2, { type: "array", items: { type: "array", items: { type: "integer" } } })), "integer[][]");
  assert.equal(typeLabel({ type: "string", nullable: true }), "string | null");
});

test("derefSchema：$ref 链、未找到、外部引用、指向属性子路径的本地指针", () => {
  const custom = {
    definitions: {
      A: { $ref: "#/definitions/B" },
      B: { type: "object", properties: { name: { type: "string", description: "名称" } } },
      Missing: { $ref: "#/definitions/Nope" },
      Ext: { $ref: "./other.json#/definitions/X" },
      Self: { $ref: "#/definitions/Self" },
    },
  };
  const a = derefSchema(custom, { $ref: "#/definitions/A" });
  assert.equal(a.refName, "A");
  assert.equal(a.properties[0].name, "name");
  const missing = derefSchema(custom, { $ref: "#/definitions/Missing" });
  assert.equal(missing.unresolved, true);
  assert.match(missing.placeholder, /未找到/);
  const ext = derefSchema(custom, { $ref: "./other.json#/definitions/X" });
  assert.equal(ext.unresolved, true);
  assert.equal(ext.external, true);
  assert.match(ext.placeholder, /外部引用/);
  const self = derefSchema(custom, { $ref: "#/definitions/Self" }, { maxDepth: 100 });
  assert.equal(self.truncated, true);
  assert.equal(self.reason, "cycle");
  const idNode = derefSchema(swagger2, { $ref: "#/definitions/Order/properties/id" });
  assert.equal(idNode.type, "integer");
  assert.equal(typeLabel(idNode), "integer");
  assert.equal(derefSchema(custom, "NoSuchSchema").unresolved, true);
});

test("describeSchema：Order 字段清单（类型/必填/中文说明/enum/example/可空/嵌套截断）", () => {
  const order = describeSchema(swagger2, "Order");
  assert.equal(order.name, "Order");
  assert.equal(order.type, "object");
  assert.equal(order.description, "订单实体");
  assert.deepEqual(order.required, ["id", "orderNo", "status", "amount", "items"]);
  const byName = Object.fromEntries(order.fields.map((f) => [f.name, f]));
  assert.equal(byName.id.type, "integer");
  assert.equal(byName.id.required, true);
  assert.equal(byName.id.example, 10001);
  assert.equal(byName.id.description, "订单 ID");
  assert.equal(byName.status.type, "OrderStatus");
  assert.equal(byName.status.required, true);
  assert.ok(byName.status.enum.includes("REFUNDED"));
  assert.equal(byName.status.example, "PAID");
  assert.equal(byName.refundableAmount.type, "number | null");
  assert.equal(byName.refundableAmount.nullable, true);
  assert.equal(byName.refundableAmount.required, false);
  assert.equal(byName.closedAt.type, "string | null");
  assert.equal(byName.items.type, "OrderItem[]");
  assert.equal(byName.items.required, true);
  const sku = byName.items.fields.find((f) => f.name === "sku");
  assert.equal(sku.type, "string");
  assert.equal(sku.required, true);
  const tags = byName.items.fields.find((f) => f.name === "tags");
  assert.equal(tags.type, "string[]");
  const product = byName.items.fields.find((f) => f.name === "product");
  assert.equal(product.type, "Product");
  assert.ok(product.fields.some((f) => f.name === "name" && f.type === "string"));
  const category = product.fields.find((f) => f.name === "category");
  assert.equal(category.type, "Category");
  assert.equal(category.truncated, true);
  assert.match(category.placeholder, /深度超限/);
  const receiver = byName.receiver;
  assert.equal(receiver.type, "object");
  assert.deepEqual(receiver.fields.map((f) => f.name), ["name", "phone", "address"]);
  assert.equal(receiver.fields.find((f) => f.name === "name").required, true);
  assert.equal(receiver.fields.find((f) => f.name === "address").required, false);
  const customer = byName.customer;
  assert.equal(customer.type, "Customer");
  const customerOrders = customer.fields.find((f) => f.name === "orders");
  assert.equal(customerOrders.type, "Order[]");
  assert.equal(customerOrders.truncated, true);
  assert.match(customerOrders.placeholder, /循环引用/);
});

test("describeSchema：default/enum/example 摘要、大小写不敏感精确匹配、缺失返回 null", () => {
  const refund = describeSchema(swagger2, "RefundRequest");
  const byName = Object.fromEntries(refund.fields.map((f) => [f.name, f]));
  assert.equal(byName.currency.default, "CNY");
  assert.equal(byName.currency.example, "CNY");
  assert.deepEqual(byName.reason.enum, ["质量问题", "买家误拍", "双方协商一致"]);
  assert.equal(byName.amount.required, true);
  assert.equal(describeSchema(swagger2, "order").name, "Order");
  assert.equal(describeSchema(swagger2, "NoSuchSchema"), null);
  const status = describeSchema(swagger2, "OrderStatus");
  assert.equal(status.type, "string");
  assert.ok(status.enum.includes("PAID"));
  assert.equal(status.fields.length, 0);
});

test("listOperations：Swagger 2 端点排序、路径级参数合并、顶层 parameters/responses $ref 解引用", () => {
  const ops = listOperations(swagger2);
  assert.equal(ops.length, 9);
  assert.deepEqual(pathsOf(ops), [
    "GET /categories/{id}",
    "GET /health",
    "GET /order",
    "GET /orders",
    "POST /orders",
    "GET /orders/{id}",
    "DELETE /orders/{id}",
    "POST /orders/{id}/refund",
    "POST /reorder",
  ]);
  const getOrders = ops.find((o) => o.method === "GET" && o.path === "/orders");
  assert.equal(getOrders.summary, "查询订单列表");
  assert.equal(getOrders.operationId, "listOrders");
  assert.deepEqual(getOrders.tags, ["订单"]);
  for (const name of ["Result", "Order", "OrderItem", "OrderStatus", "ErrorResult"]) assert.ok(getOrders.schemas.includes(name), name);
  const reorder = ops.find((o) => o.path === "/reorder");
  assert.equal(reorder.method, "POST");
  assert.ok(reorder.schemas.includes("OrderItem"));
  assert.ok(reorder.schemas.includes("ReorderRequest"));
  assert.ok(!reorder.schemas.includes("Order"));
  // 列表项不含原始 schema 树，保持紧凑
  assert.deepEqual(Object.keys(getOrders).sort(), ["deprecated", "description", "method", "operationId", "path", "schemas", "summary", "tags"]);
});

test("listOperations：OpenAPI 3 端点、components 下的 parameters/responses/requestBodies 引用", () => {
  const ops = listOperations(openapi3);
  assert.equal(ops.length, 7);
  assert.deepEqual(pathsOf(ops), [
    "GET /health",
    "GET /tickets",
    "POST /tickets",
    "GET /tickets/{ticketId}",
    "PATCH /tickets/{ticketId}",
    "GET /tickets/{ticketId}/audits",
    "POST /tickets/{ticketId}/notify",
  ]);
  const getTicket = ops.find((o) => o.method === "GET" && o.path === "/tickets/{ticketId}");
  assert.equal(getTicket.summary, "查询工单详情");
  for (const name of ["ApiResponse", "Ticket", "Attachment", "Comment", "User", "ErrorDetail"]) assert.ok(getTicket.schemas.includes(name), name);
  const create = ops.find((o) => o.method === "POST" && o.path === "/tickets");
  assert.ok(create.schemas.includes("TicketCreateRequest"));
  assert.ok(create.schemas.includes("ApiResponse"));
  const audits = ops.find((o) => o.path === "/tickets/{ticketId}/audits");
  assert.ok(audits.schemas.includes("TicketAudit"));
  assert.ok(audits.schemas.includes("AuditBase"));
  assert.deepEqual(listOperations(openapi3Model).length, 7);
});

test("findOperations --path：按 '/' 拆段后整段相等，order 不命中 reorder，orders 不命中 reorder", () => {
  assert.deepEqual(pathsOf(findOperations(swagger2, { path: "orders" })), [
    "GET /orders",
    "POST /orders",
    "GET /orders/{id}",
    "DELETE /orders/{id}",
    "POST /orders/{id}/refund",
  ]);
  assert.deepEqual(pathsOf(findOperations(swagger2, { path: "order" })), ["GET /order"]);
  assert.deepEqual(pathsOf(findOperations(swagger2, { path: "/order" })), ["GET /order"]);
  assert.deepEqual(pathsOf(findOperations(swagger2, { path: "/reorder" })), ["POST /reorder"]);
  assert.deepEqual(pathsOf(findOperations(swagger2, { path: "REORDER" })), ["POST /reorder"]);
  assert.deepEqual(pathsOf(findOperations(swagger2, { path: "/ORDER" })), ["GET /order"]);
  assert.deepEqual(pathsOf(findOperations(swagger2, { path: "/orders/{id}" })), [
    "GET /orders/{id}",
    "DELETE /orders/{id}",
    "POST /orders/{id}/refund",
  ]);
  // 多个 --path 值需同时满足（AND）：同时含 orders 段与 refund 段
  assert.deepEqual(pathsOf(findOperations(swagger2, { path: ["/orders", "refund"] })), ["POST /orders/{id}/refund"]);
  // basePath 不参与拼接：/api 不是 spec paths 的段
  assert.deepEqual(findOperations(swagger2, { path: "api" }), []);
  // 无过滤条件返回全部端点
  assert.equal(findOperations(swagger2, {}).length, 9);
});

test("findOperations --kw：大小写不敏感，匹配 path/方法/operationId/summary/description/tag/参数名/字段名与描述/enum/schema 名", () => {
  // 字段名（大小写不敏感）→ 命中所有引用 Order 的端点，且不误伤 /reorder
  const refundable = findOperations(swagger2, { kw: "REFUNDABLEAMOUNT" });
  assert.deepEqual(pathsOf(refundable), [
    "GET /order",
    "GET /orders",
    "POST /orders",
    "GET /orders/{id}",
    "DELETE /orders/{id}",
    "POST /orders/{id}/refund",
  ]);
  assert.ok(refundable.every((m) => !m.path.includes("reorder")));
  const hit = refundable[0].fieldHits[0];
  assert.equal(hit.entity, "Order");
  assert.equal(hit.field, "refundableAmount");
  assert.equal(hit.path, "refundableAmount");
  assert.equal(hit.type, "number | null");
  assert.equal(hit.required, false);
  assert.deepEqual(hit.matchedIn, ["name"]);
  assert.deepEqual(hit.keywords, ["REFUNDABLEAMOUNT"]);
  assert.ok(refundable[0].matchedBy.some((e) => e.where === "field" && e.value === "Order.refundableAmount"));

  // HTTP 方法
  assert.deepEqual(pathsOf(findOperations(swagger2, { kw: "delete" })), ["DELETE /orders/{id}"]);
  const del = findOperations(swagger2, { kw: "delete" })[0];
  assert.ok(del.matchedBy.some((e) => e.where === "method" && e.value === "DELETE"));

  // operationId
  assert.deepEqual(pathsOf(findOperations(swagger2, { kw: "listOrders" })), ["GET /orders"]);
  // summary
  const apply = findOperations(swagger2, { kw: "申请退款" });
  assert.deepEqual(pathsOf(apply), ["POST /orders/{id}/refund"]);
  assert.ok(apply[0].matchedBy.some((e) => e.where === "summary"));
  // description
  const descHit = findOperations(swagger2, { kw: "分页查询订单" });
  assert.deepEqual(pathsOf(descHit), ["GET /orders"]);
  assert.ok(descHit[0].matchedBy.some((e) => e.where === "description"));
  // tag
  assert.deepEqual(pathsOf(findOperations(swagger2, { kw: "系统" })), ["GET /health"]);
  // 参数名（$ref 到 #/parameters/TraceIdHeader）
  const trace = findOperations(swagger2, { kw: "X-Trace-Id" });
  assert.deepEqual(pathsOf(trace), ["GET /orders", "POST /orders", "GET /orders/{id}", "DELETE /orders/{id}"]);
  assert.ok(trace[0].matchedBy.some((e) => e.where === "parameter" && e.value === "X-Trace-Id"));
  // 参数描述
  const traceDesc = findOperations(swagger2, { kw: "串联调用链" });
  assert.deepEqual(pathsOf(traceDesc), ["GET /orders", "POST /orders", "GET /orders/{id}", "DELETE /orders/{id}"]);
  assert.ok(traceDesc[0].matchedBy.some((e) => e.where === "parameter" && e.value === "X-Trace-Id 描述"));

  // 请求体字段名
  const dry = findOperations(swagger2, { kw: "dryRun" });
  assert.deepEqual(pathsOf(dry), ["POST /orders"]);
  assert.deepEqual(dry[0].fieldHits.map((f) => f.entity + "." + f.field), ["CreateOrderRequest.dryRun"]);

  // 字段描述
  const descField = findOperations(swagger2, { kw: "可退款金额" });
  const refundMatch = descField.find((m) => m.method === "POST" && m.path === "/orders/{id}/refund");
  assert.ok(refundMatch);
  assert.ok(refundMatch.fieldHits.some((f) => f.entity === "RefundRequest" && f.field === "amount" && f.matchedIn.includes("description")));
  assert.ok(refundMatch.fieldHits.some((f) => f.entity === "Order" && f.field === "refundableAmount" && f.matchedIn.includes("description")));

  // 字段 enum 值
  const enumHit = findOperations(swagger2, { kw: "质量问题" });
  assert.deepEqual(pathsOf(enumHit), ["POST /orders/{id}/refund"]);
  assert.ok(enumHit[0].fieldHits.some((f) => f.entity === "RefundRequest" && f.field === "reason" && f.matchedIn.includes("enum")));

  // 被引用的 schema 名
  const itemHits = findOperations(swagger2, { kw: "OrderItem" });
  assert.equal(itemHits.length, 7);
  assert.ok(itemHits.every((m) => m.matchedBy.some((e) => e.where === "schema" && e.value === "OrderItem")));
  assert.ok(itemHits.some((m) => m.path === "/reorder"));

  // 逗号分隔 / 多关键词 OR
  assert.deepEqual(pathsOf(findOperations(swagger2, { kw: "再次下单,健康检查" })), ["GET /health", "POST /reorder"]);
  assert.deepEqual(pathsOf(findOperations(swagger2, { kw: ["再次下单", "健康检查"] })), ["GET /health", "POST /reorder"]);

  // 无命中
  assert.deepEqual(findOperations(swagger2, { kw: "绝不存在的关键词xyz" }), []);
});

test("findOperations：--kw 与 --path 取交集；OpenAPI 3 的 allOf/oneOf 展开字段与路径级参数可检索", () => {
  assert.deepEqual(pathsOf(findOperations(swagger2, { kw: "退款", path: "orders" })), [
    "GET /orders",
    "POST /orders",
    "GET /orders/{id}",
    "DELETE /orders/{id}",
    "POST /orders/{id}/refund",
  ]);
  assert.deepEqual(findOperations(swagger2, { kw: "退款", path: "reorder" }), []);
  assert.deepEqual(pathsOf(findOperations(swagger2, { kw: "再次下单", path: "orders" })), []);

  // allOf 合并出来的字段可命中
  const audit = findOperations(openapi3, { kw: "createdBy" });
  assert.deepEqual(pathsOf(audit), ["GET /tickets/{ticketId}/audits"]);
  assert.ok(audit[0].fieldHits.some((f) => f.entity === "TicketAudit" && f.field === "createdBy" && f.required === true));

  // oneOf 变体字段可命中
  const webhook = findOperations(openapi3, { kw: "webhook" });
  assert.deepEqual(pathsOf(webhook), ["POST /tickets/{ticketId}/notify"]);
  assert.ok(webhook[0].fieldHits.some((f) => f.entity === "NotifyChannel" && f.field === "webhook"));

  // 路径级参数（$ref 到 components.parameters）被继承
  const ticketId = findOperations(openapi3, { kw: "ticketId" });
  assert.deepEqual(pathsOf(ticketId), [
    "GET /tickets/{ticketId}",
    "PATCH /tickets/{ticketId}",
    "GET /tickets/{ticketId}/audits",
    "POST /tickets/{ticketId}/notify",
  ]);
  assert.ok(ticketId.every((m) => m.matchedBy.some((e) => e.where === "parameter" && e.value === "ticketId")));
  const trace = findOperations(openapi3, { kw: "X-Trace-Id" });
  assert.deepEqual(pathsOf(trace), ["GET /tickets", "POST /tickets"]);
});

test("probeSwagger（本地文件）：概览/查询/--def 精确优先与子串回退/无命中/file:// URL/错误", async () => {
  const overview = await probeSwagger({ url: SWAGGER2_PATH });
  assert.equal(overview.ok, true);
  assert.equal(overview.mode, "overview");
  assert.equal(overview.source, SWAGGER2_PATH);
  assert.equal(overview.fetchedFrom, "local");
  assert.equal(overview.fromCache, false);
  assert.equal(overview.title, swagger2.info.title);
  assert.equal(overview.version, "1.0.0");
  assert.equal(overview.format, "swagger2");
  assert.equal(overview.endpoints.length, 9);
  assert.equal(overview.matches.length, 9);
  assert.equal(overview.schemas.length, 13);
  assert.deepEqual(overview.stats, { paths: 7, endpoints: 9, schemas: 13 });
  assert.deepEqual(overview.notices, []);
  assert.deepEqual(overview.query, { kw: [], path: [], def: [] });
  assert.ok(!("cachePath" in overview));

  const query = await probeSwagger({ url: SWAGGER2_PATH, kw: ["退款"], path: ["orders"] });
  assert.equal(query.mode, "query");
  assert.equal(query.matches.length, 5);
  assert.equal(query.endpoints.length, 5);
  assert.deepEqual(query.query, { kw: ["退款"], path: ["orders"], def: [] });
  assert.deepEqual(query.fieldMatches.map((f) => f.entity + "." + f.field), ["Order.refundableAmount", "RefundRequest.orderId", "RefundRequest.amount", "RefundRequest.reason"]);
  const createMatch = query.matches.find((m) => m.method === "POST" && m.path === "/orders");
  assert.equal(createMatch.requestSchemas.length, 1);
  assert.equal(createMatch.requestSchemas[0].schema.name, "CreateOrderRequest");
  assert.equal(createMatch.requestSchemas[0].required, true);
  assert.ok(createMatch.responseSchemas.some((r) => r.status === "200" && r.schema.name === "Result"));
  assert.ok(createMatch.responseSchemas.some((r) => r.status === "400" && r.schema.name === "ErrorResult"));
  assert.ok(createMatch.parameters.some((p) => p.name === "X-Trace-Id" && p.in === "header" && p.type === "string"));

  const nohit = await probeSwagger({ url: SWAGGER2_PATH, kw: "zzz-no-such-keyword" });
  assert.equal(nohit.ok, true);
  assert.equal(nohit.mode, "query");
  assert.deepEqual(nohit.matches, []);
  assert.deepEqual(nohit.endpoints, []);
  assert.deepEqual(nohit.fieldMatches, []);

  const exact = await probeSwagger({ url: OPENAPI3_PATH, def: "ticket" });
  assert.equal(exact.mode, "def");
  assert.deepEqual(exact.schemas, ["Ticket"]);
  assert.equal(exact.matches.length, 1);
  assert.equal(exact.matches[0].name, "Ticket");
  assert.deepEqual(exact.matches, exact.schemaMatches);
  assert.deepEqual(exact.endpoints.map((e) => e.method + " " + e.path), ["GET /tickets", "POST /tickets", "GET /tickets/{ticketId}", "PATCH /tickets/{ticketId}"]);

  const sub = await probeSwagger({ url: OPENAPI3_PATH, def: "Attach" });
  assert.deepEqual(sub.schemas, ["Attachment"]);
  const auditSub = await probeSwagger({ url: OPENAPI3_PATH, def: "Audit" });
  assert.deepEqual(auditSub.schemas, ["AuditBase", "TicketAudit"]);
  assert.deepEqual(auditSub.endpoints.map((e) => e.method + " " + e.path), ["GET /tickets/{ticketId}/audits"]);

  const missing = await probeSwagger({ url: OPENAPI3_PATH, def: "NoSuchSchema" });
  assert.equal(missing.ok, true);
  assert.equal(missing.mode, "def");
  assert.deepEqual(missing.matches, []);
  assert.deepEqual(missing.schemaMatches, []);
  assert.deepEqual(missing.schemas, []);
  assert.deepEqual(missing.endpoints, []);

  const viaFileUrl = await probeSwagger({ url: pathToFileURL(SWAGGER2_PATH).href });
  assert.equal(viaFileUrl.ok, true);
  assert.equal(viaFileUrl.title, swagger2.info.title);
  assert.equal(viaFileUrl.fetchedFrom, "local");

  await assert.rejects(() => probeSwagger({ url: path.join(SWAGGER_DIR, "missing-file.json") }), /读取本地文件失败|文件不存在/);
  await assert.rejects(() => probeSwagger({ url: SWAGGER2_PATH, retries: 0 }), /--retries/);
  await assert.rejects(() => probeSwagger({}), /缺少 --url/);
});

test("renderHuman（纯函数）：概览/无命中文案", async () => {
  const overview = await probeSwagger({ url: SWAGGER2_PATH });
  const text = renderHuman(overview);
  assert.match(text, /^# OpenAPI\/Swagger 取证报告/);
  assert.ok(text.includes("- GET /orders — 查询订单列表"));
  const nohit = await probeSwagger({ url: SWAGGER2_PATH, kw: "no-such-word-zzz" });
  assert.match(renderHuman(nohit), /^未找到匹配/);
});

// ---------------------------------------------------------------------------
// 二、CLI 端到端（不访问外网）
// ---------------------------------------------------------------------------

test("CLI --help 与用法错误：退出码、stderr 提示、stdout 不污染", () => {
  const help = runCli(["--help"]);
  assert.equal(help.status, 0);
  assert.equal(help.stderr, "");
  for (const needle of ["用法:", "swagger", "--url", "--cache", "--kw", "--path", "--def", "--json", "--retries", "--retry-delay", "--timeout", "--depth", "JSON 输出字段", "已知限制"]) {
    assert.ok(help.stdout.includes(needle), "help missing " + needle);
  }
  const help2 = runCli(["swagger", "--help"]);
  assert.equal(help2.status, 0);
  assert.match(help2.stdout, /用法:/);

  const noArgs = runCli([]);
  assert.equal(noArgs.status, 2);
  assert.match(noArgs.stderr, /缺少子命令/);
  assert.equal(noArgs.stdout, "");

  const unknown = runCli(["openapi", "--url", SWAGGER2_PATH]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /未知子命令：openapi/);
  assert.equal(unknown.stdout, "");

  const missingUrl = runCli(["swagger"]);
  assert.equal(missingUrl.status, 2);
  assert.match(missingUrl.stderr, /缺少必填参数 --url/);

  const missingValue = runCli(["swagger", "--url"]);
  assert.equal(missingValue.status, 2);
  assert.match(missingValue.stderr, /缺少参数值/);

  const badOption = runCli(["swagger", "--url", SWAGGER2_PATH, "--nope"]);
  assert.equal(badOption.status, 2);
  assert.match(badOption.stderr, /未知选项：--nope/);

  const badRetries = runCli(["swagger", "--url", SWAGGER2_PATH, "--retries", "0"]);
  assert.equal(badRetries.status, 2);
  assert.match(badRetries.stderr, /--retries 需要 >= 1 的整数/);

  const badDelay = runCli(["swagger", "--url", SWAGGER2_PATH, "--retry-delay", "abc"]);
  assert.equal(badDelay.status, 2);
  assert.match(badDelay.stderr, /--retry-delay 需要整数/);

  const extra = runCli(["swagger", "--url", SWAGGER2_PATH, "extra-positional"]);
  assert.equal(extra.status, 2);
  assert.match(extra.stderr, /多余的参数/);
});

test("CLI 本地概览（人类可读）：title/version/端点数/schema 数/全部端点一行一个", () => {
  const res = runCli(["swagger", "--url", SWAGGER2_PATH]);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, "");
  assert.match(res.stdout, /^# OpenAPI\/Swagger 取证报告/);
  assert.ok(res.stdout.includes("- 标题：示例商城 API（Swagger 2）"));
  assert.ok(res.stdout.includes("- 版本：1.0.0"));
  assert.ok(res.stdout.includes("- 规模：端点 9 个 / 路径 7 个 / Schema 13 个"));
  assert.ok(res.stdout.includes("## 端点一览（9）"));
  for (const line of [
    "- GET /categories/{id} — 查询分类详情",
    "- GET /health — 健康检查",
    "- GET /order — 旧版订单查询",
    "- GET /orders — 查询订单列表",
    "- POST /orders — 创建订单",
    "- GET /orders/{id} — 查询订单详情",
    "- DELETE /orders/{id} — 取消订单",
    "- POST /orders/{id}/refund — 申请退款",
    "- POST /reorder — 再次下单",
  ]) {
    assert.ok(res.stdout.includes(line), "missing endpoint line: " + line);
  }
  assert.ok(res.stdout.includes("## Schema 一览（13）"));
  assert.ok(res.stdout.includes("Order、OrderItem"));

  const o3 = runCli(["swagger", "--url", OPENAPI3_PATH]);
  assert.equal(o3.status, 0, o3.stderr);
  assert.ok(o3.stdout.includes("- 规范：OpenAPI 3.0.3"));
  assert.ok(o3.stdout.includes("- 标题：示例工单 API（OpenAPI 3）"));
  assert.ok(o3.stdout.includes("- 规模：端点 7 个 / 路径 5 个 / Schema 10 个"));
  assert.ok(o3.stdout.includes("- PATCH /tickets/{ticketId} — 更新工单状态"));
});

test("CLI 本地概览 --json：可 JSON.parse，含 ok/source/title/version/endpoints/schemas/matches", () => {
  const res = runCli(["swagger", "--url", SWAGGER2_PATH, "--json"]);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr, "");
  const data = JSON.parse(res.stdout);
  assert.equal(data.ok, true);
  assert.equal(data.mode, "overview");
  assert.equal(data.source, SWAGGER2_PATH);
  assert.equal(data.fetchedFrom, "local");
  assert.equal(data.fromCache, false);
  assert.equal(data.title, "示例商城 API（Swagger 2）");
  assert.equal(data.version, "1.0.0");
  assert.equal(data.format, "swagger2");
  assert.equal(data.specVersion, "2.0");
  assert.equal(data.endpoints.length, 9);
  assert.equal(data.matches.length, 9);
  assert.equal(data.schemas.length, 13);
  assert.ok(data.schemas.includes("Order"));
  assert.deepEqual(data.stats, { paths: 7, endpoints: 9, schemas: 13 });
  assert.equal(data.endpoints[0].method, "GET");
  assert.equal(data.endpoints[0].path, "/categories/{id}");

  const o3 = JSON.parse(runCli(["swagger", "--url", OPENAPI3_PATH, "--json"]).stdout);
  assert.equal(o3.ok, true);
  assert.equal(o3.format, "openapi3");
  assert.equal(o3.specVersion, "3.0.3");
  assert.equal(o3.title, "示例工单 API（OpenAPI 3）");
  assert.equal(o3.version, "2.1.0");
  assert.equal(o3.endpoints.length, 7);
  assert.equal(o3.stats.schemas, 10);
  assert.ok(o3.schemas.includes("Ticket"));
  assert.ok(o3.schemas.includes("NotifyChannel"));
});

test("CLI --def：stdout 输出字段名/类型/必填/中文说明/enum/example 与嵌套字段", () => {
  const res = runCli(["swagger", "--url", SWAGGER2_PATH, "--def", "Order"]);
  assert.equal(res.status, 0, res.stderr);
  const out = res.stdout;
  for (const needle of [
    "Schema: Order",
    "订单实体",
    "| 字段 | 类型 | 必填 | 说明 |",
    "| " + TICK + "id" + TICK + " | " + TICK + "integer" + TICK + " | 是 | 订单 ID；example: 10001 |",
    "| " + TICK + "items" + TICK + " | " + TICK + "OrderItem[]" + TICK + " | 是 | 订单明细 |",
    "| " + TICK + "items[].sku" + TICK + " | " + TICK + "string" + TICK + " | 是 | 商品 SKU 编码；example: SKU-001 |",
    "enum: PENDING / PAID / SHIPPED / COMPLETED / CANCELLED / REFUNDED",
    "订单状态",
    "可退款金额（单位：分）；未支付订单为空",
    "收货人姓名",
    "循环引用，已截断",
    "## 引用该 Schema 的端点（6）",
  ]) {
    assert.ok(out.includes(needle), "missing: " + needle);
  }
  // 大小写不敏感精确匹配 OrderStatus（枚举 schema）
  const status = runCli(["swagger", "--url", SWAGGER2_PATH, "--def", "orderstatus"]);
  assert.equal(status.status, 0, status.stderr);
  assert.ok(status.stdout.includes("Schema: OrderStatus"));
  assert.ok(status.stdout.includes("enum：PENDING / PAID / SHIPPED / COMPLETED / CANCELLED / REFUNDED"));
  assert.ok(status.stdout.includes("example：PAID"));
});

test("CLI --def --json：精确优先、无精确再子串、allOf 合并、oneOf 变体与引用端点", () => {
  // 大小写不敏感精确匹配：ticket 只命中 Ticket，不会被子串拉进 TicketCreateRequest/TicketAudit
  const exact = JSON.parse(runCli(["swagger", "--url", OPENAPI3_PATH, "--def", "ticket", "--json"]).stdout);
  assert.equal(exact.ok, true);
  assert.equal(exact.mode, "def");
  assert.deepEqual(exact.schemas, ["Ticket"]);
  assert.equal(exact.schemaMatches.length, 1);
  const ticket = exact.schemaMatches[0];
  assert.equal(ticket.name, "Ticket");
  assert.deepEqual(ticket.required, ["id", "title", "status", "attachments"]);
  const attachments = ticket.fields.find((f) => f.name === "attachments");
  assert.equal(attachments.type, "Attachment[]");
  assert.equal(attachments.required, true);
  assert.equal(attachments.fields.find((f) => f.name === "fileId").required, true);
  const assignee = ticket.fields.find((f) => f.name === "assignee");
  assert.equal(assignee.type, "User");
  assert.equal(assignee.fields.find((f) => f.name === "manager").truncated, true);
  assert.ok(exact.endpoints.some((e) => e.method === "GET" && e.path === "/tickets/{ticketId}"));
  assert.ok(exact.endpoints.every((e) => e.path !== "/health"));

  // 无精确 → 子串回退
  const sub = JSON.parse(runCli(["swagger", "--url", OPENAPI3_PATH, "--def", "Attach", "--json"]).stdout);
  assert.deepEqual(sub.schemas, ["Attachment"]);
  assert.equal(sub.schemaMatches[0].fields.find((f) => f.name === "fileId").required, true);
  const auditSub = JSON.parse(runCli(["swagger", "--url", OPENAPI3_PATH, "--def", "Audit", "--json"]).stdout);
  assert.deepEqual(auditSub.schemas, ["AuditBase", "TicketAudit"]);
  assert.equal(auditSub.schemaMatches.length, 2);

  // allOf：合并 AuditBase 与内联对象的字段/required
  const audit = JSON.parse(runCli(["swagger", "--url", OPENAPI3_PATH, "--def", "TicketAudit", "--json"]).stdout);
  assert.deepEqual([...audit.schemaMatches[0].required].sort(), ["action", "createdBy", "ticketId"]);
  assert.deepEqual(audit.schemaMatches[0].fields.map((f) => f.name), ["createdBy", "createdAt", "updatedAt", "ticketId", "action", "remark"]);
  assert.deepEqual(audit.endpoints.map((e) => e.method + " " + e.path), ["GET /tickets/{ticketId}/audits"]);

  // oneOf：variants 含两个分支，stdout 人类输出也有变体表
  const notifyJson = JSON.parse(runCli(["swagger", "--url", OPENAPI3_PATH, "--def", "NotifyChannel", "--json"]).stdout);
  assert.equal(notifyJson.schemaMatches[0].variants.length, 2);
  assert.deepEqual(notifyJson.schemaMatches[0].variants[0].fields.map((f) => f.name), ["type", "email"]);
  assert.deepEqual(notifyJson.schemaMatches[0].variants[1].fields.map((f) => f.name), ["type", "webhook", "secret"]);
  const notifyText = runCli(["swagger", "--url", OPENAPI3_PATH, "--def", "NotifyChannel"]);
  assert.equal(notifyText.status, 0, notifyText.stderr);
  assert.ok(notifyText.stdout.includes("oneOf 变体 1"));
  assert.ok(notifyText.stdout.includes("oneOf 变体 2"));
  assert.ok(notifyText.stdout.includes(TICK + "email" + TICK));
  assert.ok(notifyText.stdout.includes(TICK + "webhook" + TICK));
});

test("CLI --kw：stdout 命中端点清单、命中字段所在实体/字段名，并展示引用实体的请求/响应字段", () => {
  const res = runCli(["swagger", "--url", SWAGGER2_PATH, "--kw", "refundableAmount"]);
  assert.equal(res.status, 0, res.stderr);
  const out = res.stdout;
  assert.ok(out.includes("## 命中端点（6）"));
  assert.ok(out.includes("- GET /orders — 查询订单列表"));
  assert.ok(out.includes("- POST /orders/{id}/refund — 申请退款"));
  assert.ok(out.includes("## 命中字段（1）"));
  assert.ok(out.includes("Order.refundableAmount — number | null"));
  assert.ok(out.includes("命中：name（refundableAmount）"));
  assert.ok(!/^- POST \/reorder/m.test(out));
  assert.ok(!out.includes("再次下单"));
  // 命中端点的请求/响应实体字段表（未给 --def 也展示，深度受限）
  assert.ok(out.includes("#### 请求体（body，必填）"));
  assert.ok(out.includes("| " + TICK + "args" + TICK + " | " + TICK + "Order" + TICK + " | 是 | 订单参数（包装类透传） |"));
  assert.ok(out.includes("| " + TICK + "args.items[].sku" + TICK + " | " + TICK + "string" + TICK + " | 是 | 商品 SKU 编码；example: SKU-001 |"));
  assert.ok(out.includes("#### 响应 200（application/json，统一响应包装（订单））"));
  assert.ok(out.includes("| " + TICK + "data.items" + TICK + " | " + TICK + "OrderItem[]" + TICK + " | 是 | 订单明细 |"));
  assert.ok(out.includes("深度超限，已截断"));
  assert.ok(out.includes("循环引用，已截断"));

  // 中文关键词 + --path 组合
  const zh = runCli(["swagger", "--url", SWAGGER2_PATH, "--kw", "退款", "--path", "orders"]);
  assert.equal(zh.status, 0, zh.stderr);
  assert.ok(zh.stdout.includes("## 命中端点（5）"));
  assert.ok(zh.stdout.includes("- POST /orders/{id}/refund — 申请退款"));
  assert.ok(zh.stdout.includes("RefundRequest.amount"));
  assert.ok(zh.stdout.includes("RefundRequest.reason"));
  assert.ok(!zh.stdout.includes("旧版订单查询"));
  assert.ok(!/^- GET \/order —/m.test(zh.stdout));

  // 方法关键词
  const del = JSON.parse(runCli(["swagger", "--url", SWAGGER2_PATH, "--kw", "delete", "--json"]).stdout);
  assert.deepEqual(del.matches.map((m) => m.method + " " + m.path), ["DELETE /orders/{id}"]);
  assert.ok(del.matches[0].matchedBy.some((e) => e.where === "method" && e.value === "DELETE"));

  // 逗号分隔多关键词 OR
  const multi = JSON.parse(runCli(["swagger", "--url", SWAGGER2_PATH, "--kw", "再次下单,健康检查", "--json"]).stdout);
  assert.deepEqual(multi.matches.map((m) => m.method + " " + m.path), ["GET /health", "POST /reorder"]);
  assert.deepEqual(multi.query.kw, ["再次下单", "健康检查"]);

  // 重复 --kw 也可
  const repeated = JSON.parse(runCli(["swagger", "--url", SWAGGER2_PATH, "--kw", "再次下单", "--kw", "健康检查", "--json"]).stdout);
  assert.deepEqual(repeated.matches.map((m) => m.method + " " + m.path), ["GET /health", "POST /reorder"]);

  // OpenAPI 3：oneOf 变体字段与内联响应字段
  const webhook = JSON.parse(runCli(["swagger", "--url", OPENAPI3_PATH, "--kw", "webhook", "--json"]).stdout);
  assert.deepEqual(webhook.matches.map((m) => m.method + " " + m.path), ["POST /tickets/{ticketId}/notify"]);
  assert.ok(webhook.fieldMatches.some((f) => f.entity === "NotifyChannel" && f.field === "webhook"));
  assert.ok(webhook.fieldMatches.some((f) => f.entity === "response 200" && f.path === "channel.webhook"));
});

test("CLI --path：段相等匹配的 stdout/JSON 断言（order ≠ reorder，orders ≠ reorder）", () => {
  const orders = JSON.parse(runCli(["swagger", "--url", SWAGGER2_PATH, "--path", "orders", "--json"]).stdout);
  assert.equal(orders.ok, true);
  assert.equal(orders.mode, "query");
  assert.equal(orders.matches.length, 5);
  assert.ok(orders.matches.every((m) => m.path.split("/").includes("orders")));
  assert.ok(orders.matches.every((m) => m.path !== "/reorder"));
  assert.deepEqual(orders.query.path, ["orders"]);
  assert.ok(orders.matches[0].matchedBy.some((e) => e.where === "path" && e.filter === "orders"));

  const order = JSON.parse(runCli(["swagger", "--url", SWAGGER2_PATH, "--path", "order", "--json"]).stdout);
  assert.deepEqual(order.matches.map((m) => m.method + " " + m.path), ["GET /order"]);
  assert.ok(order.matches.every((m) => !m.path.includes("reorder")));

  const reorder = JSON.parse(runCli(["swagger", "--url", SWAGGER2_PATH, "--path", "/reorder", "--json"]).stdout);
  assert.deepEqual(reorder.matches.map((m) => m.method + " " + m.path), ["POST /reorder"]);

  const human = runCli(["swagger", "--url", SWAGGER2_PATH, "--path", "/orders/{id}"]);
  assert.equal(human.status, 0, human.stderr);
  assert.ok(human.stdout.includes("- GET /orders/{id} — 查询订单详情"));
  assert.ok(human.stdout.includes("- DELETE /orders/{id} — 取消订单"));
  assert.ok(human.stdout.includes("- POST /orders/{id}/refund — 申请退款"));
  assert.ok(!/^- POST \/reorder/m.test(human.stdout));

  // basePath 不拼接：/api 不是 paths 的段 → 无命中但退出码 0
  const api = runCli(["swagger", "--url", SWAGGER2_PATH, "--path", "api", "--json"]);
  assert.equal(api.status, 0, api.stderr);
  const apiData = JSON.parse(api.stdout);
  assert.equal(apiData.ok, true);
  assert.deepEqual(apiData.matches, []);
});

test("CLI 无命中：退出码 0、stdout 明确「未找到匹配」、--json 时 ok:true 且 matches 为空", () => {
  const cases = [
    ["--kw", "绝不存在的关键词xyz", "query"],
    ["--path", "no-such-segment", "query"],
    ["--def", "NoSuchSchema", "def"],
  ];
  for (const [flag, value, mode] of cases) {
    const human = runCli(["swagger", "--url", SWAGGER2_PATH, flag, value]);
    assert.equal(human.status, 0, flag + " " + human.stderr);
    assert.match(human.stdout, /未找到匹配/);
    assert.equal(human.stderr, "");

    const js = runCli(["swagger", "--url", SWAGGER2_PATH, flag, value, "--json"]);
    assert.equal(js.status, 0, flag + " " + js.stderr);
    const data = JSON.parse(js.stdout);
    assert.equal(data.ok, true);
    assert.equal(data.mode, mode);
    assert.deepEqual(data.matches, []);
    assert.deepEqual(data.fieldMatches, []);
    assert.deepEqual(data.endpoints, []);
    if (flag === "--def") assert.deepEqual(data.schemaMatches, []);
  }
});

test("CLI 本地文件错误：不存在/非法 JSON/非 spec/不支持的协议 → 非 0 且 stderr 清晰", () => {
  const dir = tmpDir();
  const missing = runCli(["swagger", "--url", path.join(dir, "no-such-file.json")]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /读取本地文件失败/);
  assert.match(missing.stderr, /文件不存在/);
  assert.equal(missing.stdout, "");

  const badJson = path.join(dir, "bad.json");
  fs.writeFileSync(badJson, "{ not json", "utf8");
  const bad = runCli(["swagger", "--url", badJson]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /不是合法 JSON/);
  assert.equal(bad.stdout, "");

  const notSpec = path.join(dir, "not-spec.json");
  fs.writeFileSync(notSpec, JSON.stringify({ hello: "world" }), "utf8");
  const ns = runCli(["swagger", "--url", notSpec]);
  assert.notEqual(ns.status, 0);
  assert.match(ns.stderr, /不是有效的 Swagger\/OpenAPI/);

  const unsupported = runCli(["swagger", "--url", "ftp://127.0.0.1/spec.json"]);
  assert.notEqual(unsupported.status, 0);
  assert.match(unsupported.stderr, /不支持的 URL 协议/);
});

test("CLI file:// URL 与本地文件 + --cache：写入原始 spec，stdout 保持干净", () => {
  const fileUrl = pathToFileURL(SWAGGER2_PATH).href;
  const viaUrl = runCli(["swagger", "--url", fileUrl, "--json"]);
  assert.equal(viaUrl.status, 0, viaUrl.stderr);
  const data = JSON.parse(viaUrl.stdout);
  assert.equal(data.title, swagger2.info.title);
  assert.equal(data.fetchedFrom, "local");
  assert.equal(data.endpoints.length, 9);

  const dir = tmpDir();
  const cache = path.join(dir, "deep", "nested", "cache", "swagger.json");
  const res = runCli(["swagger", "--url", SWAGGER2_PATH, "--cache", cache, "--json"]);
  assert.equal(res.status, 0, res.stderr);
  const cached = JSON.parse(res.stdout);
  assert.equal(cached.ok, true);
  assert.equal(cached.fetchedFrom, "local");
  assert.equal(cached.cacheWritten, true);
  assert.equal(cached.cachePath, cache);
  assert.match(res.stderr, /已写入缓存/);
  assert.deepEqual(JSON.parse(fs.readFileSync(cache, "utf8")), swagger2);

  // 本地文件缺失时即使缓存存在也不降级（本地读取失败直接报错）
  const missingLocal = runCli(["swagger", "--url", path.join(dir, "gone.json"), "--cache", cache]);
  assert.notEqual(missingLocal.status, 0);
  assert.match(missingLocal.stderr, /读取本地文件失败/);
});

test("CLI HTTP：前两次 500、第三次 200 → 共 3 次请求成功；--cache 写入原始 spec 且不污染 --json stdout", async (t) => {
  const dir = tmpDir();
  const cache = path.join(dir, "nested", "cache", "swagger.json");
  const server = await startFakeServer(["--fixture", SWAGGER2_PATH, "--fail-first", "2"]);
  t.after(() => server.stop());

  const res = runCli(["swagger", "--url", server.url, "--cache", cache, "--retry-delay", "0", "--timeout", "5000", "--json"]);
  assert.equal(res.status, 0, res.stderr);
  const data = JSON.parse(res.stdout); // stdout 必须是纯 JSON
  assert.equal(data.ok, true);
  assert.equal(data.fromCache, false);
  assert.equal(data.fetchedFrom, "network");
  assert.equal(data.attempts, 3);
  assert.equal(data.source, server.url);
  assert.equal(data.title, swagger2.info.title);
  assert.equal(data.endpoints.length, 9);
  assert.equal(data.cacheWritten, true);
  assert.equal(data.cachePath, cache);
  assert.match(res.stderr, /已写入缓存/);
  // stdout 必须是纯 JSON：提示只出现在 stderr 与结果对象的 notices 字段里，不能作为裸文本混入 stdout。
  assert.ok(!/^(?:提示|警告)：/m.test(res.stdout));
  assert.ok(data.notices.some((n) => /已写入缓存/.test(n.message)));
  const stats = await server.stats();
  assert.equal(stats.count, 3);
  // 缓存内容是原始 spec，不是探针报告
  assert.deepEqual(JSON.parse(fs.readFileSync(cache, "utf8")), swagger2);

  // 缓存命中后服务恢复正常：仍以实时结果为准（不是有缓存就跳过实时抓取）
  const human = runCli(["swagger", "--url", server.url, "--cache", cache, "--retry-delay", "0", "--timeout", "5000"]);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /^# OpenAPI\/Swagger 取证报告/);
  assert.match(human.stdout, /实时抓取/);
  assert.equal(human.stderr.trim().split(/\r?\n/).length, 1);
  assert.equal((await server.stats()).count, 4);
});

test("CLI HTTP：默认共 3 次尝试（--retries 默认 3），全失败且无缓存 → 非 0", async (t) => {
  const server = await startFakeServer(["--fixture", SWAGGER2_PATH, "--fail-first", "99"]);
  t.after(() => server.stop());
  const res = runCli(["swagger", "--url", server.url, "--retry-delay", "0", "--timeout", "5000"]);
  assert.notEqual(res.status, 0);
  assert.equal(res.stdout, "");
  assert.match(res.stderr, /实时抓取失败/);
  assert.match(res.stderr, /HTTP 500/);
  const stats = await server.stats();
  assert.equal(stats.count, 3);

  // --retries 2 → 只尝试 2 次
  const res2 = runCli(["swagger", "--url", server.url, "--retries", "2", "--retry-delay", "0", "--timeout", "5000", "--json"]);
  assert.notEqual(res2.status, 0);
  assert.equal(res2.stdout, "");
  assert.equal((await server.stats()).count, 5);
});

test("CLI HTTP 缓存降级：抓取成功后关掉服务 → 同一 URL + --cache 明确提示「实时抓取失败，使用缓存」并退出 0；无缓存 → 非 0", async (t) => {
  const dir = tmpDir();
  const cache = path.join(dir, "cache", "swagger.json");
  const server = await startFakeServer(["--fixture", SWAGGER2_PATH]);
  const url = server.url;
  const first = runCli(["swagger", "--url", url, "--cache", cache, "--timeout", "3000", "--json"]);
  assert.equal(first.status, 0, first.stderr);
  const firstData = JSON.parse(first.stdout);
  assert.equal(firstData.fromCache, false);
  assert.equal(firstData.fetchedFrom, "network");
  assert.equal((await server.stats()).count, 1);
  await server.stop();

  // 服务已关闭：实时抓取全部失败 → 降级缓存
  const fallback = runCli(["swagger", "--url", url, "--cache", cache, "--retry-delay", "0", "--timeout", "2000", "--json"]);
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.match(fallback.stderr, /实时抓取失败，使用缓存/);
  const data = JSON.parse(fallback.stdout);
  assert.equal(data.ok, true);
  assert.equal(data.fromCache, true);
  assert.equal(data.fetchedFrom, "cache");
  assert.equal(data.stale, true);
  assert.ok(data.warning.includes("实时抓取失败，使用缓存"));
  assert.equal(data.title, swagger2.info.title);
  assert.equal(data.endpoints.length, 9);
  assert.equal(data.attempts, 3);
  assert.equal(data.failures.length, 3);
  assert.ok(data.notices.some((n) => n.level === "warn" && n.message.includes("实时抓取失败，使用缓存")));
  assert.deepEqual(JSON.parse(fs.readFileSync(cache, "utf8")), swagger2); // 缓存未被污染

  // 人类可读模式：stdout 报告与 stderr 都明确标注
  const human = runCli(["swagger", "--url", url, "--cache", cache, "--retry-delay", "0", "--timeout", "2000"]);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /实时抓取失败，使用缓存/);
  assert.match(human.stderr, /实时抓取失败，使用缓存/);
  assert.ok(human.stdout.includes("- 标题：示例商城 API（Swagger 2）"));

  // 无缓存 + 失败 → 非 0
  const noCache = runCli(["swagger", "--url", url, "--retry-delay", "0", "--timeout", "2000"]);
  assert.notEqual(noCache.status, 0);
  assert.equal(noCache.stdout, "");
  assert.match(noCache.stderr, /实时抓取失败/);

  // 指定了不存在的缓存 → 非 0
  const missingCache = runCli(["swagger", "--url", url, "--cache", path.join(dir, "nope.json"), "--retry-delay", "0", "--timeout", "2000"]);
  assert.notEqual(missingCache.status, 0);
  assert.match(missingCache.stderr, /实时抓取失败/);
  assert.match(missingCache.stderr, /缓存文件不存在/);
});

test("CLI HTTP：200 但非 JSON 视为失败并重试；损坏的缓存不被静默使用", async (t) => {
  const nonJsonServer = await startFakeServer(["--fixture", SWAGGER2_PATH, "--mode", "nonjson"]);
  t.after(() => nonJsonServer.stop());
  const res = runCli(["swagger", "--url", nonJsonServer.url, "--retries", "2", "--retry-delay", "0", "--timeout", "3000", "--json"]);
  assert.notEqual(res.status, 0);
  assert.equal(res.stdout, "");
  assert.match(res.stderr, /实时抓取失败/);
  assert.match(res.stderr, /不是合法 JSON/);
  assert.equal((await nonJsonServer.stats()).count, 2);

  const dir = tmpDir();
  const cache = path.join(dir, "bad-cache.json");
  fs.writeFileSync(cache, "<html>broken cache</html>", "utf8");
  const failServer = await startFakeServer(["--fixture", SWAGGER2_PATH, "--mode", "always-fail"]);
  t.after(() => failServer.stop());
  const res2 = runCli(["swagger", "--url", failServer.url, "--cache", cache, "--retries", "1", "--retry-delay", "0", "--timeout", "3000"]);
  assert.notEqual(res2.status, 0);
  assert.equal(res2.stdout, "");
  assert.match(res2.stderr, /实时抓取失败/);
  assert.match(res2.stderr, /缓存不可用/);
  assert.equal(fs.readFileSync(cache, "utf8"), "<html>broken cache</html>"); // 失败时不会覆盖已有缓存
});

test("CLI HTTP：--timeout 对挂起请求生效（单次尝试快速失败）", async (t) => {
  const server = await startFakeServer(["--mode", "hang"]);
  t.after(() => server.stop());
  const started = Date.now();
  const res = runCli(["swagger", "--url", server.url, "--retries", "1", "--timeout", "250", "--retry-delay", "0"]);
  const elapsed = Date.now() - started;
  assert.notEqual(res.status, 0);
  assert.equal(res.stdout, "");
  assert.match(res.stderr, /实时抓取失败/);
  assert.match(res.stderr, /请求超时/);
  assert.ok(elapsed < 8000, "timeout took too long: " + elapsed + "ms");
  assert.equal((await server.stats()).count, 1);
});
