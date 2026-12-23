// 自检报告的机器可读解析：缺节、空节、三态结论与哈希/修订前缀。
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { REQUIRED_SECTIONS, VERDICTS, cleanTitle, hasContent, firstVerdict, parseReport, reportHash, revisionBanner } from "../bin/lib/report.mjs";

/** 六节齐全的报告；sections 可覆盖某节正文，传 null 删除该节。 */
function report(over = {}) {
  const defaults = {
    "1. 完成范围": "完成订单导出接口与单元测试。",
    "2. 未完成项": "无。",
    "3. 验收对照表": "| 验收 | 结论 | 证据 |\n| --- | --- | --- |\n| AC-01 | 通过 | OrderServiceTest |",
    "4. 闸门结果": "| 阶段 | 结果 |\n| --- | --- |\n| 00a | 通过 |",
    "5. 已知限制与范围外": "不含 Excel 导出。",
    "6. 最终结论": "通过"
  };
  const all = { ...defaults, ...over };
  return ["# 自检报告：订单导出", ""].concat(...Object.entries(all).filter(([, body]) => body !== null).map(([title, body]) => ["## " + title, "", body, ""])).join("\n");
}

test("报告必需章节为六节，且包含闸门结果", () => {
  assert.deepEqual(REQUIRED_SECTIONS.map((s) => s.key), ["scope", "unfinished", "evidence", "gates", "limits", "verdict"]);
  const gates = REQUIRED_SECTIONS.find((s) => s.key === "gates");
  assert.equal(gates.label, "闸门结果");
  assert.ok(gates.keywords.includes("闸门结果"));
});

test("六节齐全且结论明确时解析通过，并返回各节正文", () => {
  const r = parseReport(report());
  assert.equal(r.ok, true, r.errors.join("；"));
  assert.equal(r.verdict, "通过");
  assert.deepEqual(Object.keys(r.sections), ["scope", "unfinished", "evidence", "gates", "limits", "verdict"]);
  assert.match(r.sections.gates, /00a/);
  assert.match(r.sections.evidence, /AC-01/);
});

test("缺任意一节都被拦截：包括缺闸门结果", () => {
  const titles = ["1. 完成范围", "2. 未完成项", "3. 验收对照表", "4. 闸门结果", "5. 已知限制与范围外", "6. 最终结论"];
  for (const req of REQUIRED_SECTIONS) {
    const title = titles[REQUIRED_SECTIONS.indexOf(req)];
    const r = parseReport(report({ [title]: null }));
    assert.equal(r.ok, false, "缺少 " + req.key + " 应失败");
    assert.match(r.errors.join("；"), new RegExp("缺少必需章节：## " + req.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
});

test("只有标题、正文为空或全是 HTML 注释 / 分隔线也被拦截", () => {
  for (const empty of ["", "   ", "<!-- 待补充 -->", "---", "***"]) {
    const r = parseReport(report({ "4. 闸门结果": empty }));
    assert.equal(r.ok, false);
    assert.match(r.errors.join("；"), /章节内容为空：闸门结果/);
  }
});

test("结论三态：通过 / 有条件通过 / 不通过，均能正确识别（不通过不被通过抢占）", () => {
  assert.equal(parseReport(report({ "6. 最终结论": "结论：通过。" })).verdict, "通过");
  assert.equal(parseReport(report({ "6. 最终结论": "有条件通过：遗留 1 项非阻塞限制。" })).verdict, "有条件通过");
  assert.equal(parseReport(report({ "6. 最终结论": "不通过：集成测试失败。" })).verdict, "不通过");
  assert.equal(parseReport(report({ "6. 最终结论": "**不通过**。" })).verdict, "不通过");
  const r = parseReport(report({ "6. 最终结论": "不通过。虽然单元测试通过，但验收未达标。" }));
  assert.equal(r.ok, true);
  assert.equal(r.verdict, "不通过");
  assert.deepEqual(VERDICTS, ["通过", "有条件通过", "不通过"]);
});

test("最终结论不明确时报告不合格", () => {
  for (const body of ["基本完成", "待定", "尚需评审"]) {
    const r = parseReport(report({ "6. 最终结论": body }));
    assert.equal(r.ok, false);
    assert.match(r.errors.join("；"), /最终结论不明确/);
  }
});

test("只认二级标题：三级标题不能充当必需章节", () => {
  const md = report().replace("## 4. 闸门结果", "### 4. 闸门结果");
  const r = parseReport(md);
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /缺少必需章节：## 闸门结果/);
});

test("标题可带编号或冒号，cleanTitle 统一去掉；同一标题不能顶替两节", () => {
  assert.equal(cleanTitle("4. 闸门结果"), "闸门结果");
  assert.equal(cleanTitle("四、已知限制与范围外"), "已知限制与范围外");
  assert.equal(cleanTitle("最终结论："), "最终结论");
  assert.equal(hasContent("  \n<!-- x -->\n---\n"), false);
  assert.equal(hasContent("有内容"), true);
  const md = report().replace("## 5. 已知限制与范围外", "## 最终结论");
  const r = parseReport(md);
  assert.equal(r.ok, false);
  assert.match(r.errors.join("；"), /缺少必需章节：## 已知限制/);
});

test("firstVerdict 取最早出现的判定词，同位置取最长", () => {
  assert.equal(firstVerdict("先说不通过，再说通过"), "不通过");
  assert.equal(firstVerdict("通过，但只是有条件通过"), "通过");
  assert.equal(firstVerdict("有条件通过"), "有条件通过");
  assert.equal(firstVerdict("**通 过**"), "通过");
  assert.equal(firstVerdict("暂无结论"), null);
});

test("reportHash 是稳定的 sha256；修订前缀包含版本号", () => {
  assert.equal(reportHash("abc"), crypto.createHash("sha256").update("abc").digest("hex"));
  assert.equal(reportHash("abc"), reportHash("abc"));
  assert.notEqual(reportHash("abc"), reportHash("abd"));
  assert.equal(revisionBanner(2), "> 修订 v2：报告已更新，以下为最新版本。\n\n");
});
