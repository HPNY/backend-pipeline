// backend-pipeline 自身的单元测试。运行：node --test tests/
// 覆盖两件事：
//   1. bin/lib/md.mjs 的 Markdown 解析行为；
//   2. bin/lib/validate.mjs 每道闸门的判定 —— 好产物必须放行，坏产物必须拦住。
// 闸门是流水线里唯一不可绕过的东西，所以「拦得住」的用例比「放得过」的更多。

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  sections,
  findSection,
  tables,
  findTable,
  countRe,
  withoutFences,
  plain,
  checkboxes,
  ids
} from "../bin/lib/md.mjs";
import { runGate, extractEndpoints } from "../bin/lib/validate.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, "pipeline.json"), "utf8"));
const fixture = (name) => fs.readFileSync(path.join(HERE, "fixtures", name), "utf8");

/** 在临时目录里搭一个 run 目录，返回与该目录绑定的闸门上下文。 */
function ctxWith(files, stageId) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bp-test-"));
  for (const rel of Object.keys(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, files[rel]);
  }
  const byId = Object.fromEntries(CONFIG.stages.map((s) => [s.id, s]));
  const stage = byId[stageId];
  const read = (rel) => {
    try {
      return fs.readFileSync(path.join(dir, rel), "utf8");
    } catch {
      return "";
    }
  };
  const walk = (relDir) => {
    const abs = path.join(dir, relDir);
    if (!fs.existsSync(abs)) return [];
    const out = [];
    const go = (d, prefix) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const rel = prefix ? prefix + "/" + e.name : e.name;
        if (e.isDirectory()) go(path.join(d, e.name), rel);
        else out.push(rel);
      }
    };
    go(abs, "");
    return out.sort();
  };
  const stageText = (s) =>
    (s.outputs ?? [])
      .map((o) => {
        const abs = path.join(dir, o);
        if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
          return walk(o).map((f) => read(path.join(o, f))).join("\n");
        }
        return read(o);
      })
      .join("\n");
  return {
    dir,
    ctx: {
      runDir: dir,
      config: CONFIG,
      stage,
      gate: CONFIG.gates[stage.gate] ?? {},
      text: (id) => {
        if (byId[id]) return stageText(byId[id]);
        for (const cand of [id, id + ".md"]) {
          const abs = path.join(dir, cand);
          if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return read(cand);
        }
        return "";
      },
      stat: (rel) => {
        const abs = path.join(dir, rel);
        if (!fs.existsSync(abs)) return null;
        const body = read(rel);
        return { body, lines: body.split("\n").length, chars: body.length };
      },
      listFiles: (rel) => walk(rel)
    }
  };
}

/** 单阶段闸门用例的简写：把若干文件放进临时目录，跑一道闸门。 */
function gate(gateId, stageId, files) {
  const { ctx } = ctxWith(files, stageId);
  return runGate(gateId, ctx);
}

const java = (cls, n) => {
  const body = [
    "package com.example.order;",
    "",
    "public class " + cls + " {",
    "    public String name() {",
    "        return \"" + cls + "\";",
    "    }",
    "}",
    ""
  ];
  return body.slice(0, n).join("\n");
};

// ---------------------------------------------------------------------------
// md.mjs
// ---------------------------------------------------------------------------

test("sections 解析标题层级与正文，忽略围栏代码块里的井号", () => {
  const md = ["# 一级", "", "正文甲", "", "## 二级", "", "```", "# 伪标题", "```", "", "正文乙"].join("\n");
  const all = sections(md);
  assert.deepEqual(all.map((s) => s.title), ["一级", "二级"]);
  assert.equal(all[0].level, 1);
  assert.match(all[0].body, /正文甲/);
  assert.match(all[1].body, /正文乙/);
  // 围栏里的「# 伪标题」没有被当成标题（上面 titles 已断言），但正文仍原样保留
  assert.match(all[1].body, /伪标题/);
});

test("findSection 按关键词子串命中标题，取第一个命中", () => {
  const md = ["# 需求", "", "## 2. 领域不变量", "", "- 规则一", "", "## 3. 其他", ""].join("\n");
  const hit = findSection(md, ["不变量", "业务规则"]);
  assert.ok(hit);
  assert.equal(hit.title, "2. 领域不变量");
  assert.match(hit.body, /规则一/);
  assert.equal(findSection(md, ["不存在的章节"]), null);
});

test("tables 解析表头与数据行，跳过对齐分隔行", () => {
  const md = ["| 实体 | 字段 |", "| --- | --- |", "| Order | id |", "| Item | sku |", ""].join("\n");
  const all = tables(md);
  assert.equal(all.length, 1);
  assert.deepEqual(all[0].headers, ["实体", "字段"]);
  assert.deepEqual(all[0].rows, [["Order", "id"], ["Item", "sku"]]);
});

test("findTable 要求所有关键词都出现在表头里", () => {
  const md = ["| 路径 | 职责 |", "| --- | --- |", "| a.java | 接口 |", "", "| 错误码 | HTTP |", "| --- | --- |", "| 40001 | 400 |", ""].join("\n");
  assert.ok(findTable(md, ["路径"]));
  assert.ok(findTable(md, ["错误码"]));
  assert.equal(findTable(md, ["路径", "错误码"]), null);
});

test("countRe 统计全部命中次数", () => {
  assert.equal(countRe("CREATE TABLE a; CREATE TABLE b;", /CREATE\s+TABLE/gi), 2);
  assert.equal(countRe("没有", /CREATE\s+TABLE/gi), 0);
});

test("withoutFences 去掉围栏内容，plain 去掉行内代码与加粗", () => {
  const md = "正文 **加粗** `code`\n```\nTODO 占位\n```\n";
  assert.doesNotMatch(withoutFences(md), /TODO/);
  assert.equal(plain("**加粗** `code`"), "加粗 code");
});

test("checkboxes 提取复选框的勾选状态与行号", () => {
  const md = ["# 验收", "", "- [ ] AC-01 假设下单", "- [x] AC-02 已完成"].join("\n");
  const all = checkboxes(md);
  assert.equal(all.length, 2);
  assert.equal(all[0].done, false);
  assert.equal(all[0].line, 3);
  assert.equal(all[1].done, true);
});

test("ids 提取并去重验收编号", () => {
  assert.deepEqual(ids("AC-01 与 ac-01 以及 F-02"), ["AC-01", "F-02"]);
});

// ---------------------------------------------------------------------------
// extractEndpoints
// ---------------------------------------------------------------------------

test("extractEndpoints 识别标题与行内写法", () => {
  const md = ["### POST /api/v1/orders", "", "调用 GET /api/v1/orders 查询"].join("\n");
  const eps = extractEndpoints(md);
  assert.deepEqual(eps, [
    { method: "POST", path: "/api/v1/orders" },
    { method: "GET", path: "/api/v1/orders" }
  ]);
});

test("extractEndpoints 识别 Markdown 表格单元格写法", () => {
  const md = ["| 方法 | 路径 |", "| --- | --- |", "| GET | /api/v1/orders/{orderNo} |"].join("\n");
  const eps = extractEndpoints(md);
  assert.deepEqual(eps, [{ method: "GET", path: "/api/v1/orders/{orderNo}" }]);
});

test("extractEndpoints 去重并剥掉句尾标点", () => {
  const md = "见 POST /api/v1/order。再次 POST /api/v1/order，还有 DELETE /api/v1/order/42。";
  const eps = extractEndpoints(md);
  assert.deepEqual(eps, [
    { method: "POST", path: "/api/v1/order" },
    { method: "DELETE", path: "/api/v1/order/42" }
  ]);
});

// ---------------------------------------------------------------------------
// g01 需求澄清
// ---------------------------------------------------------------------------

test("g01 通过：验收标准齐全且符合 Given-When-Then", () => {
  const r = gate("g01-clarify", "01", { "01-需求澄清.md": fixture("01-good.md") });
  assert.equal(r.ok, true, r.errors.join("；"));
});

test("g01 拦截：没有复选框形式的验收标准", () => {
  const md = fixture("01-good.md").split("\n").filter((l) => !/^\s*- \[[ xX]\]/.test(l)).join("\n");
  const r = gate("g01-clarify", "01", { "01-需求澄清.md": md });
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /验收标准不足/);
});

test("g01 拦截：验收标准不是 Given-When-Then 结构", () => {
  const md = [
    "# 需求",
    "",
    "## 假设与歧义",
    "",
    "- 假设一：无",
    "",
    "## 范围边界",
    "",
    "- 不做退款",
    "",
    "## 验收标准",
    "",
    "- [ ] 下单功能正常",
    "- [ ] 查询功能正常",
    "- [ ] 取消功能正常",
    ""
  ].join("\n");
  const r = gate("g01-clarify", "01", { "01-需求澄清.md": md });
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /Given-When-Then/);
});

test("g01 拦截：缺少「不做什么」章节", () => {
  const md = fixture("01-good.md").replace(/^## 3\. 范围边界.*$/m, "## 3. 其他说明");
  const r = gate("g01-clarify", "01", { "01-需求澄清.md": md });
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /不做什么/);
});

// ---------------------------------------------------------------------------
// g02 领域模型
// ---------------------------------------------------------------------------

test("g02 通过：实体、状态机、不变量齐全", () => {
  const r = gate("g02-domain", "02", { "02-领域模型.md": fixture("02-good.md") });
  assert.equal(r.ok, true, r.errors.join("；"));
});

test("g02 拦截：状态数不足 3 个", () => {
  const md = [
    "# 领域模型",
    "",
    "| 实体 | 字段 |",
    "| --- | --- |",
    "| Order | id |",
    "| Item | sku |",
    "",
    "## 状态机",
    "",
    "| 当前状态 | 目标状态 |",
    "| --- | --- |",
    "| 待支付 | 已支付 |",
    "",
    "## 领域不变量",
    "",
    "- 必须校验金额",
    "- 禁止超卖",
    ""
  ].join("\n");
  const r = gate("g02-domain", "02", { "02-领域模型.md": md });
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /状态数不足/);
});

// ---------------------------------------------------------------------------
// g03 接口契约
// ---------------------------------------------------------------------------

test("g03 通过：端点、错误码表、四项约定齐全", () => {
  const r = gate("g03-api", "03", { "03-接口契约.md": fixture("03-good.md") });
  assert.equal(r.ok, true, r.errors.join("；"));
});

test("g03 拦截：缺少分页 / 幂等 / 鉴权 / 统一响应约定", () => {
  const md = fixture("03-good.md")
    .replace(/分页约定：.*$/m, "")
    .replace(/幂等约定：.*$/m, "")
    .replace(/鉴权约定：.*$/m, "")
    .replace(/统一响应：.*$/m, "");
  const r = gate("g03-api", "03", { "03-接口契约.md": md });
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /缺少约定说明/);
});

test("g03 拦截：端点少于 3 个", () => {
  const md = [
    "# 接口契约",
    "",
    "| 方法 | 路径 |",
    "| --- | --- |",
    "| POST | /api/v1/orders |",
    "",
    "## 通用约定",
    "",
    "- 分页约定：pageNo 从 1 开始",
    "- 幂等约定：支持 Idempotency-Key",
    "- 鉴权约定：Bearer token",
    "- 统一响应：code / message / data",
    "",
    "| 错误码 | HTTP |",
    "| --- | --- |",
    "| 40001 | 400 |",
    ""
  ].join("\n");
  const r = gate("g03-api", "03", { "03-接口契约.md": md });
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /端点数量不足/);
});

// ---------------------------------------------------------------------------
// g04 数据模型
// ---------------------------------------------------------------------------

test("g04 通过：DDL、主键、审计字段、索引齐全", () => {
  const r = gate("g04-data", "04", { "04-数据模型.md": fixture("04-good.md") });
  assert.equal(r.ok, true, r.errors.join("；"));
});

test("g04 拦截：有表没有主键", () => {
  const md = fixture("04-good.md")
    .replace(/^\s*PRIMARY KEY \(id\),$/gm, "")
    .replace(/^\s*UNIQUE KEY uk_order_no.*$/gm, "");
  const r = gate("g04-data", "04", { "04-数据模型.md": md });
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /PRIMARY KEY/);
});

test("g04 拦截：缺少 created_at / updated_at 审计字段", () => {
  const md = fixture("04-good.md").replace(/created_at|updated_at/g, "x_at");
  const r = gate("g04-data", "04", { "04-数据模型.md": md });
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /审计字段/);
});

test("g04 不误判：正文里的 SHOW CREATE TABLE 示例不算建表语句", () => {
  const md = fixture("04-good.md") + "\n\n## 7. 运维查询\n\n```sql\nSHOW CREATE TABLE order_info;\n```\n";
  const r = gate("g04-data", "04", { "04-数据模型.md": md });
  assert.equal(r.ok, true, r.errors.join("；"));
});

// ---------------------------------------------------------------------------
// g05 实现计划
// ---------------------------------------------------------------------------

test("g05 通过：文件清单覆盖全部端点", () => {
  const files = { "05-实现计划.md": fixture("05-good.md"), "03-接口契约.md": fixture("03-good.md") };
  const r = gate("g05-plan", "05", files);
  assert.equal(r.ok, true, r.errors.join("；"));
});

test("g05 拦截：有端点没有映射到承载文件", () => {
  const md = fixture("05-good.md").replace(/POST \/api\/v1\/orders\/\{orderNo\}\/cancel/g, "");
  const files = { "05-实现计划.md": md, "03-接口契约.md": fixture("03-good.md") };
  const r = gate("g05-plan", "05", files);
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /未在实现计划中映射/);
});

// ---------------------------------------------------------------------------
// g06 代码实现
// ---------------------------------------------------------------------------

test("g06 通过：清单里的文件全部落地且没有占位标记", () => {
  const files = {
    "05-实现计划.md": fixture("05-mini.md"),
    "06-代码/src/A.java": java("A", 7),
    "06-代码/src/B.java": java("B", 7),
    "06-代码/src/C.java": java("C", 7)
  };
  const r = gate("g06-code", "06", files);
  assert.equal(r.ok, true, r.errors.join("；"));
});

test("g06 拦截：清单里的文件没有落地", () => {
  const files = {
    "05-实现计划.md": fixture("05-mini.md"),
    "06-代码/src/A.java": java("A", 7),
    "06-代码/src/B.java": java("B", 7)
  };
  const r = gate("g06-code", "06", files);
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /未落地/);
});

test("g06 通过：错误码里的 TODO_NOT_FOUND 不算占位标记", () => {
  const files = {
    "05-实现计划.md": fixture("05-mini.md"),
    "06-代码/src/A.java": java("A", 7),
    "06-代码/src/B.java": java("B", 7) + 'String code = "TODO_NOT_FOUND";\n',
    "06-代码/src/C.java": java("C", 7)
  };
  const r = gate("g06-code", "06", files);
  assert.equal(r.ok, true, r.errors.join("；"));
});

test("g06 拦截：代码里残留 TODO 占位", () => {
  const files = {
    "05-实现计划.md": fixture("05-mini.md"),
    "06-代码/src/A.java": java("A", 7),
    "06-代码/src/B.java": java("B", 7) + "// TODO 补全\n",
    "06-代码/src/C.java": java("C", 7)
  };
  const r = gate("g06-code", "06", files);
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /占位标记/);
});

test("g06 拦截：源文件未登记在文件清单里", () => {
  const files = {
    "05-实现计划.md": fixture("05-mini.md"),
    "06-代码/src/A.java": java("A", 7),
    "06-代码/src/B.java": java("B", 7),
    "06-代码/src/C.java": java("C", 7),
    "06-代码/src/D.java": java("D", 7)
  };
  const r = gate("g06-code", "06", files);
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /未登记/);
});

test("g06 不误判：target/ 下的构建产物不需要登记", () => {
  const files = {
    "05-实现计划.md": fixture("05-mini.md"),
    "06-代码/src/A.java": java("A", 7),
    "06-代码/src/B.java": java("B", 7),
    "06-代码/src/C.java": java("C", 7),
    "06-代码/target/generated-sources/src/Gen.java": java("Gen", 7)
  };
  const r = gate("g06-code", "06", files);
  assert.equal(r.ok, true, r.errors.join("；"));
});

// ---------------------------------------------------------------------------
// g07 测试与验证
// ---------------------------------------------------------------------------

const junit = [
  "package com.example.order;",
  "",
  "import org.junit.jupiter.api.Test;",
  "",
  "class OrderTest {",
  "    @Test void createOrder() {}",
  "    @Test void queryOrder() {}",
  "    @Test void cancelOrder() {}",
  "}",
  ""
].join("\n");

const execOk = JSON.stringify({
  schema: 1,
  run: "t",
  stack: "spring-boot",
  projectDir: "06-代码",
  verifiedAt: "2026-01-01T00:00:00.000Z",
  ok: true,
  commands: [{ name: "test", cmd: "mvn -q test", exitCode: 0, ok: true, timedOut: false, durationMs: 10 }]
});

test("g07 通过：用例数量足够且验证记录显示退出码 0", () => {
  const files = {
    "07-测试/OrderTest.java": junit,
    "07-验证记录.exec.json": execOk,
    "07-验证记录.md": "# 验证记录\n\n执行 mvn -q test，退出码：0，BUILD SUCCESS，Tests run: 3, Failures: 0。\n"
  };
  const r = gate("g07-test", "07", files);
  assert.equal(r.ok, true, r.errors.join("；"));
});

test("g07 通过：验收编号写在测试文件正文里也计入覆盖", () => {
  const files = {
    "01-需求澄清.md": "# 验收标准\n\n- [ ] AC-01 假设空列表 当创建 则返回 201\n- [ ] AC-02 假设空标题 当创建 则返回 400\n",
    "07-测试/OrderTest.java": junit + "\n// 覆盖 AC-01、AC-02\n",
    "07-验证记录.exec.json": execOk,
    "07-验证记录.md": "# 验证记录\n\n执行 mvn -q test，退出码：0，Tests run: 3, Failures: 0。\n"
  };
  const r = gate("g07-test", "07", files);
  assert.equal(r.ok, true, r.errors.join("；"));
  assert.equal(r.warnings.length, 0, r.warnings.join("；"));
});

test("g07 提示：验收编号未出现在测试正文里", () => {
  const files = {
    "01-需求澄清.md": "# 验收标准\n\n- [ ] AC-01 假设空列表 当创建 则返回 201\n",
    "07-测试/OrderTest.java": junit,
    "07-验证记录.exec.json": execOk,
    "07-验证记录.md": "# 验证记录\n\n执行 mvn -q test，退出码：0，Tests run: 3, Failures: 0。\n"
  };
  const r = gate("g07-test", "07", files);
  assert.equal(r.ok, true, r.errors.join("；"));
  assert.match(r.warnings.join("；"), /验收编号未在测试中出现/);
});

test("g07 拦截：验证记录里出现非零退出码", () => {
  const files = {
    "07-测试/OrderTest.java": junit,
    "07-验证记录.md": "# 验证记录\n\n执行 mvn -q test，退出码：1，编译失败。\n"
  };
  const r = gate("g07-test", "07", files);
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /非零退出/);
});

test("g07 通过：如实记录历史失败轮次，以最后一轮为准", () => {
  const log = [
    "# 验证记录",
    "",
    "## 3. 执行记录",
    "",
    "| 轮次 | 命令 | 结果 |",
    "| --- | --- | --- |",
    "| 1 | `mvn -q test` | 退出码 1，编译失败 |",
    "| 2 | `mvn -q test` | BUILD SUCCESS，Tests run: 19, Failures: 0 |",
    ""
  ].join("\n");
  const r = gate("g07-test", "07", { "07-测试/OrderTest.java": junit, "07-验证记录.md": log, "07-验证记录.exec.json": execOk });
  assert.equal(r.ok, true, r.errors.join("；"));
});

test("g07 拦截：最后一轮仍是失败", () => {
  const log = [
    "# 验证记录",
    "",
    "| 轮次 | 命令 | 结果 |",
    "| --- | --- | --- |",
    "| 1 | `mvn -q test` | BUILD SUCCESS，Tests run: 3, Failures: 0 |",
    "| 2 | `mvn -q test` | 退出码 1 |",
    ""
  ].join("\n");
  const r = gate("g07-test", "07", { "07-测试/OrderTest.java": junit, "07-验证记录.md": log });
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /非零退出/);
});

test("g07 通过：退出码=0 的写法也被接受", () => {
  const files = {
    "07-测试/OrderTest.java": junit,
    "07-验证记录.exec.json": execOk,
    "07-验证记录.md": "# 验证记录\n\n执行 `mvn -q test`，退出码=0。\n"
  };
  const r = gate("g07-test", "07", files);
  assert.equal(r.ok, true, r.errors.join("；"));
});

test("g07 拦截：只有文字记录、没有机器执行证据不得放行", () => {
  const r = gate("g07-test", "07", {
    "07-测试/OrderTest.java": junit,
    "07-验证记录.md": "# 验证记录\n\n执行 mvn -q test，退出码：0，BUILD SUCCESS。\n"
  });
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /缺少机器执行证据/);
});

test("g07 拦截：文字记录写通过但机器记录失败", () => {
  const bad = JSON.parse(execOk);
  bad.ok = false;
  bad.commands[0].exitCode = 1;
  bad.commands[0].ok = false;
  const r = gate("g07-test", "07", {
    "07-测试/OrderTest.java": junit,
    "07-验证记录.exec.json": JSON.stringify(bad),
    "07-验证记录.md": "# 验证记录\n\n执行 mvn -q test，退出码：0，全部通过。\n"
  });
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /机器验证记录显示验证未通过/);
});

test("g07 拦截：测试用例不足 3 个", () => {
  const files = {
    "07-测试/OrderTest.java": "class OrderTest {\n    @Test void only() {}\n}\n",
    "07-验证记录.md": "# 验证记录\n\n执行 mvn -q test，退出码：0。\n"
  };
  const r = gate("g07-test", "07", files);
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /测试用例不足/);
});

// ---------------------------------------------------------------------------
// g08 自检报告
// ---------------------------------------------------------------------------

const selfcheck = [
  "# 自检报告",
  "",
  "## 1. 完成范围",
  "",
  "- 订单创建、查询、取消三个接口。",
  "",
  "## 2. 未完成项",
  "",
  "- 无。",
  "",
  "## 3. 验收对照表",
  "",
  "| 验收 | 结论 | 证据 |",
  "| --- | --- | --- |",
  "| AC-01 | 通过 | OrderController.java:42 与 createOrder 测试 |",
  "",
  "## 4. 闸门结果",
  "",
  "| 阶段 | 闸门 | 结果 | 证据 |",
  "| --- | --- | --- | --- |",
  "| 00a | g00a-triage | 通过 | triage.json verdict=auto |",
  "| 07 | g07-test | 通过 | 07-验证记录.exec.json 退出码 0 |",
  "",
  "## 5. 已知限制与范围外",
  "",
  "- 本期不含退款。",
  "",
  "## 6. 最终结论",
  "",
  "通过",
  "",
  ""
].join("\n");

test("g08 通过：验收对照表逐条给出可核查证据", () => {
  const r = gate("g08-selfcheck", "08", { "08-自检报告.md": selfcheck });
  assert.equal(r.ok, true, r.errors.join("；"));
});

test("g08 拦截：验收项没有可核查证据", () => {
  const md = selfcheck.replace("OrderController.java:42 与 createOrder 测试", "应该没问题");
  const r = gate("g08-selfcheck", "08", { "08-自检报告.md": md });
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /未给出可核查证据/);
});

test("g08 拦截：缺少最终结论", () => {
  const md = selfcheck.replace(/通过/g, "待定");
  const r = gate("g08-selfcheck", "08", { "08-自检报告.md": md });
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /最终结论/);
});

test("g08 拦截：旧式三段报告缺少必需章节，发布解析器会拒收", () => {
  const old = ["# 自检报告", "", "## 验收对照", "", "| 验收 | 结论 | 证据 |", "| --- | --- | --- |", "| AC-01 | 通过 | A.java:1 测试 |", "", "## 结论", "", "通过", ""].join("\n");
  const r = gate("g08-selfcheck", "08", { "08-自检报告.md": old });
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /交付报告不合格/);
});
