// 阶段校验器：流水线的「闸门」。
// 每个闸门返回 { ok, errors, warnings }，ok=false 时流水线拒绝进入下一阶段。
// 设计原则：只校验「结构上可判定」的事实，不做语义打分；语义质量由 08 自检与人工复核负责。

import {
  sections, findSection, tables, findTable, countRe, matches, withoutFences, plain, checkboxes, ids
} from "./md.mjs";
import { parseReport } from "./report.mjs";

const PLACEHOLDER_RE = /(?:^|[^A-Za-z_])(TODO|FIXME|XXX|TBD|HACK|待实现|待补充|待完善|占位|略)(?:$|[^A-Za-z_])/;
const TRIAGE_VERDICTS = ["auto", "needs-info", "blocked", "not-mine"];
const TRIAGE_CATEGORIES = ["independent", "needs-backend", "uncertain"];

function ok() { return { ok: true, errors: [], warnings: [] }; }
function fail(errors, warnings = []) { return { ok: false, errors, warnings }; }
function nonEmpty(ctx, stageId, label) {
  const t = ctx.text(stageId) ?? "";
  if (t.trim().length < 20) return `阶段 ${stageId} 产物为空或过短（${label}）`;
  return null;
}

/** 从正文里抽出所有端点：支持 `GET /api/v1/x` 行内写法与表格单元格写法。 */
export function extractEndpoints(text) {
  const found = new Map();
  // 支持三种写法：`### POST /api/v1/x`、行内 `GET /api/v1/x`、表格单元格 `| GET | /api/v1/x |`
  // 路径里排除中文标点，避免「GET /api/v1/x。下一句」把后半句吞进路径
  const re = /\b(POST|GET|PUT|PATCH|DELETE)\b[ \t]*[|]?[ \t]*[`"']?(\/[^\s`"|()\[\]。，；：、]+)/g;
  let m;
  while ((m = re.exec(String(text ?? "")))) {
    const method = m[1].toUpperCase();
    const p = m[2].replace(/[.,;:，；：。、]+$/, "");
    const key = method + " " + p;
    if (!found.has(key)) found.set(key, { method, path: p });
  }
  return [...found.values()];
}

/** 只从代码围栏里取 DDL；无围栏时退回全文。只在语句开头认 CREATE TABLE，避免 `SHOW CREATE TABLE` 之类的示例被当成建表语句。 */
function ddlStatements(text) {
  const t = String(text ?? "");
  const fenced = [...t.matchAll(/^[ \t]*```[^\n]*\n([\s\S]*?)^[ \t]*```/gm)].map((m) => m[1]);
  const src = fenced.length ? fenced.join("\n") : t;
  const re = /(?:^|\n)[ \t]*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"']?([\w.]+)/gi;
  const hits = [];
  let m;
  while ((m = re.exec(src))) hits.push({ name: m[1], index: m.index });
  return hits.map((h, i) => ({ name: h.name, body: src.slice(h.index, hits[i + 1]?.index ?? src.length) }));
}

// 验证记录的证据类型：退出码、Maven 构建结论、测试汇总。按出现位置取最后一条，
// 这样「如实记录历史失败轮次」不会被误判成最终失败，而「最终结果非零」也不会被放过。
const EVIDENCE_RE = /(退出码|exit\s*code|返回码|exit)\s*(?:=|:|：|是|为)?\s*([0-9]+)|(BUILD\s+(?:SUCCESS|FAILURE))|Tests\s+run:\s*(\d+),\s*Failures:\s*(\d+)(?:,\s*Errors:\s*(\d+))?/gi;

function lastEvidence(log) {
  const re = new RegExp(EVIDENCE_RE.source, "gi");
  let last = null;
  let m;
  while ((m = re.exec(String(log ?? "")))) {
    if (m[2] !== undefined) last = { ok: Number(m[2]) === 0, value: "退出码 " + m[2] };
    else if (m[3]) last = { ok: /SUCCESS/i.test(m[3]), value: m[3].toUpperCase() };
    else last = { ok: Number(m[5]) + Number(m[6] ?? 0) === 0, value: "Tests run " + m[4] + ", Failures " + m[5] };
  }
  return last;
}

const GATES = {
  // ---------- 00 需求原文 ----------
  "g00-requirement"(ctx) {
    const g = ctx.gate;
    const t = ctx.text("00") ?? "";
    const errors = [];
    if (t.trim().length < (g.minChars ?? 10)) errors.push(`需求原文过短（${t.trim().length} 字符），无法作为后续阶段输入`);
    if (g.forbidPlaceholders && PLACEHOLDER_RE.test(withoutFences(t))) {
      errors.push("需求原文含占位标记（TODO/待补充/略 等），必须先补全再进入下一阶段");
    }
    const warnings = [];
    if (!/提出|来源|日期|时间/.test(t)) warnings.push("建议记录需求提出人与提出时间，便于追溯");
    return errors.length ? fail(errors, warnings) : { ok: true, errors: [], warnings };
  },

  // ---------- 00a 需求分诊 ----------
  "g00a-triage"(ctx) {
    const errors = [];
    const warnings = [];
    const md = ctx.text("00a-分诊") ?? "";
    const e = nonEmpty(ctx, "00a-分诊", "需求分诊");
    if (e) errors.push(e);
    for (const label of ["分诊结论", "缺口清单", "取证记录", "下一步"]) {
      if (!findSection(md, [label])) errors.push(`00a-分诊.md 缺少「${label}」章节`);
    }
    const raw = (ctx.text("triage.json") ?? "").trim();
    if (!raw) {
      errors.push("缺少 triage.json：分诊必须同时产出机器可读判定（verdict / category / gaps / reason / evidence）");
      return fail(errors, warnings);
    }
    let triage;
    try { triage = JSON.parse(raw); } catch (err) { errors.push("triage.json 不是合法 JSON：" + err.message); return fail(errors, warnings); }
    if (!triage || typeof triage !== "object" || Array.isArray(triage)) { errors.push("triage.json 顶层必须是对象"); return fail(errors, warnings); }
    const verdict = triage.verdict;
    const category = triage.category;
    if (!TRIAGE_VERDICTS.includes(verdict)) errors.push(`triage.json 的 verdict 非法：「${verdict}」；只能取 ${TRIAGE_VERDICTS.join(" / ")}`);
    if (!TRIAGE_CATEGORIES.includes(category)) errors.push(`triage.json 的 category 非法：「${category}」；只能取 ${TRIAGE_CATEGORIES.join(" / ")}`);
    if (typeof triage.reason !== "string" || triage.reason.trim().length < 4) errors.push("triage.json 缺少 reason：必须用一句话说明为什么是这个判定与类别");
    const gaps = Array.isArray(triage.gaps) ? triage.gaps : [];
    if (!Array.isArray(triage.gaps)) errors.push("triage.json 的 gaps 必须是数组（没有缺口写 []）");
    const seen = new Set();
    let blocking = 0;
    gaps.forEach((gap, i) => {
      const at = `gaps[${i}]`;
      if (!gap || typeof gap !== "object") { errors.push(`${at} 必须是对象`); return; }
      if (typeof gap.id !== "string" || !/^G-\d+$/.test(gap.id)) errors.push(`${at}.id 必须形如 G-01`);
      else if (seen.has(gap.id)) errors.push(`gaps 中编号重复：${gap.id}`);
      else seen.add(gap.id);
      for (const k of ["item", "evidence", "whoCanAnswer", "impact"]) {
        if (typeof gap[k] !== "string" || gap[k].trim().length < 2) errors.push(`${at}(${gap.id ?? "?"}) 缺少 ${k}`);
      }
      if (typeof gap.blocking !== "boolean") {
        errors.push(`${at}(${gap.id ?? "?"}) 的 blocking 必须是布尔值 true / false，不能是字符串`);
      } else if (gap.blocking) {
        blocking++;
        if (/^(无需确认|无|待定位)$/.test(String(gap.whoCanAnswer ?? "").trim())) {
          errors.push(`${at}(${gap.id}) 是阻塞性缺口，必须写明找谁确认（不能写「${gap.whoCanAnswer}」）`);
        }
      }
    });
    if (verdict === "auto" && blocking > 0) errors.push(`仍有 ${blocking} 项阻塞性缺口却判 auto：存在 blocking:true 时只能判 needs-info 或 blocked`);
    if ((verdict === "needs-info" || verdict === "blocked") && blocking === 0) {
      errors.push(`判定为 ${verdict}，但 gaps 中没有任何 blocking:true 的阻塞性缺口：判定与缺口清单不一致`);
    }
    if (!Array.isArray(triage.evidence)) {
      errors.push("triage.json 的 evidence 必须是数组（没有取证写 []）");
    } else {
      triage.evidence.forEach((rel, i) => {
        if (typeof rel !== "string" || !rel.trim()) { errors.push(`evidence[${i}] 必须是非空相对路径`); return; }
        if (/^([A-Za-z]:|[\\/])/.test(rel) || rel.split(/[\\/]/).includes("..")) { errors.push(`evidence[${i}] 必须是 runs/<slug>/ 内的相对路径：${rel}`); return; }
        let st = null;
        try { st = ctx.stat(rel); } catch { st = null; }
        if (!st) errors.push(`evidence 中列出的证据文件不存在：${rel}（未取证请写 []，不要编造路径）`);
      });
    }
    if (typeof verdict === "string" && TRIAGE_VERDICTS.includes(verdict) && !new RegExp(`(^|[^A-Za-z-])${verdict}([^A-Za-z-]|$)`).test(md)) {
      errors.push(`00a-分诊.md 未写明判定 ${verdict}，与 triage.json 不一致`);
    }
    if (typeof category === "string" && TRIAGE_CATEGORIES.includes(category) && !md.includes(category)) {
      errors.push(`00a-分诊.md 未写明类别 ${category}，与 triage.json 不一致`);
    }
    const gapSec = findSection(md, ["缺口清单"]);
    if (gapSec) {
      const tbl = tables(gapSec.body)[0];
      if (tbl) {
        const bi = tbl.headers.findIndex((h) => /是否阻塞|阻塞/.test(h));
        if (bi >= 0) {
          const mdBlocking = tbl.rows.filter((r) => /^(是|true|blocking|阻塞)$/i.test((r[bi] ?? "").replace(/[*`]/g, "").trim())).length;
          const jsonBlocking = gaps.filter((g) => g && g.blocking === true).length;
          if (mdBlocking !== jsonBlocking) errors.push(`00a-分诊.md 缺口表标为阻塞的有 ${mdBlocking} 项，而 triage.json 有 ${jsonBlocking} 项 blocking:true：两处必须一致`);
        }
      }
      for (const id of seen) if (!md.includes(id)) errors.push(`triage.json 中的缺口 ${id} 未出现在 00a-分诊.md`);
    }
    if (verdict === "needs-info") {
      const q = (ctx.text("pending-questions") ?? "").trim();
      if (q.length < 10) errors.push("判定 needs-info 必须同时产出 runs/<slug>/pending-questions.md（待确认清单）");
    }
    return errors.length ? fail(errors, warnings) : { ok: true, errors: [], warnings };
  },

  // ---------- 01 需求澄清 ----------
  "g01-clarify"(ctx) {
    const g = ctx.gate;
    const t = ctx.text("01") ?? "";
    const errors = [];
    const warnings = [];
    const e = nonEmpty(ctx, "01", "需求澄清");
    if (e) errors.push(e);

    const ac = checkboxes(t);
    if (ac.length < (g.minAcceptance ?? 3)) {
      errors.push(`验收标准不足：需要 ≥ ${g.minAcceptance} 条复选框条目，实际 ${ac.length} 条`);
    }
    if (g.requireGwt) {
      const weak = ac.filter((a) => {
        const s = plain(a.text);
        const hits = [/(假设|给定|Given)/i, /(当|When)/i, /(则|那么|Then|结果)/i].filter((re) => re.test(s)).length;
        return hits < 2;
      });
      if (weak.length) {
        errors.push(`${weak.length} 条验收标准不符合 Given-When-Then 结构（至少含「假设/当/则」中的两项）：` +
          weak.slice(0, 3).map((w) => `第 ${w.line} 行`).join("、"));
      }
    }
    if (g.requireAssumptions && !findSection(t, ["假设", "歧义", "待确认"])) {
      errors.push("缺少「假设 / 歧义点」章节：需求澄清必须显式列出假设及其影响");
    }
    if (g.requireAssumptionLevels) {
      const sec = findSection(t, ["假设", "歧义", "待确认"]);
      const tbl = sec ? tables(sec.body).find((x) => x.headers.some((h) => /假设|歧义|级别|证据来源/.test(h))) : null;
      if (tbl) {
        const li = tbl.headers.findIndex((h) => /级别|分级/.test(h));
        const ei = tbl.headers.findIndex((h) => /证据来源|证据/.test(h));
        if (li < 0) errors.push("假设表缺少「级别」列：每条假设必须标明 阻塞 / 非阻塞");
        else {
          const bad = tbl.rows.filter((r) => !/^(阻塞|非阻塞|blocking|non[- ]?blocking)$/i.test((r[li] ?? "").replace(/[*`]/g, "").trim()));
          if (bad.length) errors.push(`${bad.length} 条假设的「级别」不是 阻塞 / 非阻塞：${bad.slice(0, 3).map((r) => r[0] ?? "?").join("、")}`);
        }
        if (ei < 0) warnings.push("建议假设表增加「证据来源」列：写明取自原文、探针输出还是未取证");
      }
    }
    if (g.requireNonGoals && !findSection(t, ["不做", "范围边界", "非目标", "范围外"])) {
      errors.push("缺少「不做什么 / 范围边界」章节：必须显式声明范围外内容");
    }
    if (!findSection(t, ["P0"])) warnings.push("建议显式标注 P0 / P1 优先级，便于后续裁剪范围");
    return errors.length ? fail(errors, warnings) : { ok: true, errors: [], warnings };
  },

  // ---------- 02 领域模型 ----------
  "g02-domain"(ctx) {
    const g = ctx.gate;
    const t = ctx.text("02") ?? "";
    const errors = [];
    const warnings = [];
    const e = nonEmpty(ctx, "02", "领域模型");
    if (e) errors.push(e);

    const entTable = findTable(t, ["实体"]) ?? findTable(t, ["领域对象"]) ?? findTable(t, ["模型"]);
    if (!entTable) {
      errors.push("缺少实体清单表：表头需包含「实体」列");
    } else if (entTable.rows.length < (g.minEntities ?? 2)) {
      errors.push(`实体数量不足：需要 ≥ ${g.minEntities} 个，实际 ${entTable.rows.length} 个`);
    } else if (!entTable.headers.some((h) => /字段|属性/.test(h))) {
      warnings.push("实体表建议包含「字段」列，明确每个实体的属性");
    }

    const stateSec = findSection(t, ["状态机", "状态流转", "生命周期"]);
    if (!stateSec) {
      errors.push("缺少状态机章节：至少一个实体需要显式状态流转");
    } else {
      // 状态名只从表格的数据行里取：表头（如「当前状态 / 事件 / 目标状态」）不是状态，不能计入
      const stateTable = tables(stateSec.body)[0];
      const stateNames = new Set();
      if (stateTable) {
        for (const row of stateTable.rows) {
          for (const cell of row) {
            const v = cell.replace(/[*`]/g, "").trim();
            if (v && v.length <= 20) stateNames.add(v);
          }
        }
      } else {
        for (const s of stateSec.body.match(/\|\s*[^|\n]{1,30}\s*\|/g) ?? []) {
          const v = s.replace(/\|/g, "").trim();
          if (v) stateNames.add(v);
        }
      }
      const inline = (stateSec.body.match(/→|->/g) ?? []).length;
      const stateCount = Math.max(stateNames.size, inline);
      if (stateCount < (g.minStates ?? 3)) {
        errors.push(`状态数不足：需要 ${g.minStates} 个状态，实际约 ${stateCount} 个`);
      }
      if (!/(非法|禁止|不允许|无效)/.test(stateSec.body)) {
        warnings.push("状态机章节建议说明「非法迁移」，避免实现时漏校验");
      }
    }

    const invSec = findSection(t, ["不变量", "业务规则", "领域规则", "约束"]);
    if (!invSec) {
      errors.push("缺少「领域不变量 / 业务规则」章节");
    } else {
      const rules = (invSec.body.match(/^\s*(?:[-*]|\d+\.)\s+\S/gm) ?? []).length;
      if (rules < (g.minInvariants ?? 2)) {
        errors.push(`领域规则不足：需要 ≥ ${g.minInvariants} 条，实际 ${rules} 条`);
      }
      if (!/(必须|禁止|不得|只能)/.test(invSec.body)) {
        warnings.push("领域规则建议用「必须 / 禁止 / 不得」表述，便于转成断言与测试");
      }
    }

    if (!/(1:1|1:N|1:n|N:M|n:m|一对多|多对多|一对一)/.test(t)) {
      warnings.push("未显式声明实体间基数关系，建议补充");
    }
    return errors.length ? fail(errors, warnings) : { ok: true, errors: [], warnings };
  },

  // ---------- 03 接口契约 ----------
  "g03-api"(ctx) {
    const g = ctx.gate;
    const t = ctx.text("03") ?? "";
    const errors = [];
    const warnings = [];
    const e = nonEmpty(ctx, "03", "接口契约");
    if (e) errors.push(e);

    const eps = extractEndpoints(t);
    if (eps.length < (g.minEndpoints ?? 3)) {
      errors.push(`端点数量不足：需要 ≥ ${g.minEndpoints} 个 METHOD + 路径，实际 ${eps.length} 个`);
    }
    const paths = new Set(eps.map((x) => x.path));
    if (paths.size < eps.length) warnings.push("存在同一路径的多个方法，确认是否属于同一资源");
    if (eps.some((x) => x.path.endsWith("/"))) warnings.push("存在以 / 结尾的路径，建议统一风格");

    if (g.requireErrorCodeTable && !findTable(t, ["错误码"])) {
      errors.push("缺少错误码表：表头需包含「错误码」列");
    }
    if (g.requireConventions) {
      const missing = [];
      if (!/(分页|page|pageNo|pageSize|cursor)/i.test(t)) missing.push("分页约定");
      if (!/(幂等|idempotent|Idempotency-Key)/i.test(t)) missing.push("幂等约定");
      if (!/(鉴权|认证|token|Bearer|权限)/i.test(t)) missing.push("鉴权约定");
      if (!/(统一响应|code.*message.*data|Result|ApiResponse)/i.test(t)) missing.push("统一响应结构");
      if (missing.length) errors.push("缺少约定说明：" + missing.join("、"));
    }
    const acIds = ids(ctx.text("01") ?? "");
    if (acIds.length) {
      const uncovered = acIds.filter((id) => !new RegExp(id.replace("-", "[-_]?"), "i").test(t));
      if (uncovered.length) warnings.push(`以下验收编号未在接口契约中出现：${uncovered.join("、")}`);
    }
    return errors.length ? fail(errors, warnings) : { ok: true, errors: [], warnings };
  },

  // ---------- 04 数据模型 ----------
  "g04-data"(ctx) {
    const g = ctx.gate;
    const t = ctx.text("04") ?? "";
    const errors = [];
    const warnings = [];
    const e = nonEmpty(ctx, "04", "数据模型");
    if (e) errors.push(e);

    const ddls = ddlStatements(t);
    const createCount = ddls.length;
    if (createCount < (g.minTables ?? 2)) {
      errors.push(`DDL 表数量不足：需要 ≥ ${g.minTables} 张 CREATE TABLE，实际 ${createCount} 张`);
    }
    if (g.requirePrimaryKey) {
      const noPk = ddls.filter((tb) => !/PRIMARY\s+KEY/i.test(tb.body));
      if (noPk.length) errors.push(`${noPk.length} 张表缺少 PRIMARY KEY 定义：${noPk.slice(0, 5).map((tb) => tb.name).join("、")}`);
    }
    if (g.requireAuditColumns && !/(created_at|create_time|gmt_create)/i.test(t)) {
      errors.push("缺少审计字段：业务表需要 created_at / updated_at（或等价命名）");
    }
    if (g.requireIndex && !/(CREATE\s+(UNIQUE\s+)?INDEX|\bKEY\s+`?\w+|\bUNIQUE\b)/i.test(t)) {
      errors.push("缺少索引或唯一约束定义");
    }
    if (!/(索引|index)/i.test(t) || !/(理由|原因|为什么|考虑)/.test(t)) {
      warnings.push("索引建议逐条说明建立理由，避免盲目加索引");
    }
    const apiPaths = extractEndpoints(ctx.text("03") ?? "");
    if (apiPaths.length && !/(对齐|差异|一致)/.test(t)) {
      warnings.push("建议增加「与接口契约对齐」章节，逐字段说明差异");
    }
    return errors.length ? fail(errors, warnings) : { ok: true, errors: [], warnings };
  },

  // ---------- 05 实现计划 ----------
  "g05-plan"(ctx) {
    const g = ctx.gate;
    const t = ctx.text("05") ?? "";
    const errors = [];
    const warnings = [];
    const e = nonEmpty(ctx, "05", "实现计划");
    if (e) errors.push(e);

    const manifest = findTable(t, ["路径"]) ?? findTable(t, ["文件"]);
    if (g.requireFileManifest) {
      if (!manifest) {
        errors.push("缺少文件清单表：表头需包含「路径」列，逐行列出将创建的文件");
      } else if (!manifest.headers.some((h) => /职责|作用|说明/.test(h))) {
        errors.push("文件清单表缺少「职责」列");
      } else if (manifest.rows.length < 3) {
        errors.push(`文件清单过短：仅 ${manifest.rows.length} 个文件，不足以覆盖一个可运行工程`);
      }
    }
    if (g.requireAllEndpointsMapped) {
      const eps = extractEndpoints(ctx.text("03") ?? "");
      const uncovered = eps.filter((ep) => !t.includes(ep.path));
      if (uncovered.length) {
        errors.push(`以下端点未在实现计划中映射到承载文件：${uncovered.map((u) => u.method + " " + u.path).join("、")}`);
      }
    }
    if (g.requireTopology && !/(批次|并行|依赖顺序|拓扑|阶段一|Step)/.test(t)) {
      warnings.push("建议给出任务拓扑顺序与可并行批次");
    }
    if (!/(风险|回滚|兼容)/.test(t)) warnings.push("建议补充风险与回滚方案");
    return errors.length ? fail(errors, warnings) : { ok: true, errors: [], warnings };
  },

  // ---------- 06 代码实现 ----------
  "g06-code"(ctx) {
    const g = ctx.gate;
    const errors = [];
    const warnings = [];
    const files = ctx.listFiles("06-代码");
    if (!files.length) {
      return fail(["06-代码/ 目录为空：本阶段必须产出实际代码文件"]);
    }
    if (g.requireManifestFiles) {
      const manifest = findTable(ctx.text("05") ?? "", ["路径"]);
      if (manifest) {
        const declared = manifest.rows
          .map((r) => r[0] ?? "")
          .map((p) => p.replace(/[`*]/g, "").trim())
          .filter((p) => /\.[a-zA-Z0-9]+$/.test(p));
        const missing = declared.filter((p) => !files.some((f) => f.endsWith(p) || p.endsWith(f)));
        if (missing.length) {
          errors.push(`文件清单中有 ${missing.length} 个文件未落地：${missing.slice(0, 5).join("、")}${missing.length > 5 ? " 等" : ""}`);
        }
        // 反向：06-代码/ 下真实存在的源文件必须都登记在清单里，否则新增文件可以静默漏登记
        const SRC_RE = /\.(java|kt|ts|js|mjs|cjs|py|go|rs|rb|php|cs|scala|sql|xml|yml|yaml|properties|json)$/i;
        const SKIP_DIR = /(^|\/)(target|build|dist|node_modules|\.git|out|\.idea|coverage|logs?)\//i;
        const undeclared = files.filter((f) => SRC_RE.test(f) && !SKIP_DIR.test(f) &&
          !declared.some((p) => f.endsWith(p) || p.endsWith(f)));
        if (undeclared.length) {
          errors.push(`${undeclared.length} 个源文件未登记在 05 文件清单中：${undeclared.slice(0, 5).join("、")}${undeclared.length > 5 ? " 等" : ""}`);
        }
      }
    }
    const tooSmall = [];
    for (const f of files) {
      const st = ctx.stat("06-代码/" + f);
      if (!st) continue;
      if (st.lines < (g.minFileLines ?? 5)) tooSmall.push(`${f}（${st.lines} 行）`);
    }
    if (tooSmall.length) errors.push(`以下文件行数过少，疑似空壳：${tooSmall.slice(0, 5).join("、")}`);

    if (g.forbidTodo) {
      const hits = [];
      for (const f of files) {
        const st = ctx.stat("06-代码/" + f);
        if (st && PLACEHOLDER_RE.test(st.body)) hits.push(f);
      }
      if (hits.length) errors.push(`以下文件残留占位标记（TODO/FIXME/待实现 等）：${hits.slice(0, 5).join("、")}`);
    }
    if (!/(统一响应|Result|ApiResponse|ResponseEntity)/.test(files.join("\n") + ctx.text("03"))) {
      warnings.push("未检测到统一响应封装，确认是否按 03 的约定实现");
    }
    return errors.length ? fail(errors, warnings) : { ok: true, errors: [], warnings };
  },

  // ---------- 07 测试与验证 ----------
  "g07-test"(ctx) {
    const g = ctx.gate;
    const errors = [];
    const warnings = [];
    const files = ctx.listFiles("07-测试");
    if (!files.length) return fail(["07-测试/ 目录为空：本阶段必须产出测试代码"]);

    let cases = 0;
    for (const f of files) {
      const st = ctx.stat("07-测试/" + f);
      if (!st) continue;
      cases += countRe(st.body, /\b(?:it|test)\s*\(|@Test\b|def\s+test_|@ParameterizedTest\b/g);
    }
    if (cases < (g.minTestCases ?? 3)) {
      errors.push(`测试用例不足：需要 ≥ ${g.minTestCases} 个，实际 ${cases} 个`);
    }

    const log = ctx.text("07-验证记录") ?? "";
    if (g.requireVerifyLog) {
      if (log.trim().length < 20) errors.push("缺少 07-验证记录.md：必须记录实际执行的命令与结果");
      else if (!/(退出码|exit code|exit=|返回码)/i.test(log)) errors.push("验证记录缺少退出码，无法判定是否通过");
    }
    if (g.requirePassingRun) {
      const ev = lastEvidence(log);
      if (ev && !ev.ok) {
        errors.push(`验证记录最后一次执行的证据为「${ev.value}」，属非零退出/失败结果：测试未通过，不得进入下一阶段`);
      } else if (!ev && log && !/passed|全部通过|成功/i.test(log)) {
        errors.push("验证记录中未找到成功证据（退出码 0 / BUILD SUCCESS / Tests run ... passed）");
      }
    }
    if (g.requireExecRecord !== false) {
      const rec = ctx.stat("07-验证记录.exec.json");
      if (!rec || !rec.body.trim()) {
        errors.push("缺少机器执行证据 07-验证记录.exec.json：07 必须运行 `node bin/pipeline.mjs verify <runSlug>` 真实执行构建与测试，不能只写文字记录");
      } else {
        let exec = null;
        try { exec = JSON.parse(rec.body); } catch (err) { errors.push("07-验证记录.exec.json 不是合法 JSON：" + err.message); }
        if (exec) {
          const cmds = Array.isArray(exec.commands) ? exec.commands : [];
          if (!cmds.length) errors.push("07-验证记录.exec.json 没有任何命令执行记录");
          const failed = cmds.filter((c) => !c || c.exitCode !== 0 || c.timedOut === true);
          if (exec.ok !== true || failed.length) {
            const names = failed.map((c) => `${c?.name ?? c?.cmd ?? "?"}(退出码 ${c?.exitCode ?? "null"}${c?.timedOut ? "，超时" : ""})`).join("、");
            errors.push(`机器验证记录显示验证未通过：${names || "ok 不为 true"}，不得进入下一阶段`);
          }
          if (!exec.verifiedAt || typeof exec.verifiedAt !== "string") warnings.push("机器验证记录缺少 verifiedAt 时间戳");
        }
      }
    }
    const acIds = ids(ctx.text("01") ?? "");
    if (acIds.length) {
      // 只扫文件名会把「07-测试/测试清单.md」里的 AC 编号全判成未覆盖，必须扫文件正文。
      const testText = files.map((f) => ctx.stat("07-测试/" + f)?.body ?? "").join("\n");
      const uncovered = acIds.filter((id) => !new RegExp(id.replace("-", "[-_]?"), "i").test(testText + log));
      if (uncovered.length) warnings.push(`以下验收编号未在测试中出现：${uncovered.join("、")}`);
    }
    return errors.length ? fail(errors, warnings) : { ok: true, errors: [], warnings };
  },

  // ---------- 08 自检 ----------
  "g08-selfcheck"(ctx) {
    const g = ctx.gate;
    const t = ctx.text("08") ?? "";
    const errors = [];
    const warnings = [];
    const e = nonEmpty(ctx, "08", "自检报告");
    if (e) errors.push(e);

    if (g.requireCoverageTable) {
      const tbl = findTable(t, ["验收"]) ?? findTable(t, ["结论"]);
      if (!tbl) {
        errors.push("缺少验收对照表：表头需包含「验收」列，逐条列出验收标准与证据");
      } else if (!tbl.headers.some((h) => /证据|验证|测试/.test(h))) {
        errors.push("验收对照表缺少「证据」列：每条结论必须指向可核查的证据");
      } else if (tbl.rows.length < 1) {
        errors.push("验收对照表为空");
      } else {
        const noEvidence = tbl.rows.filter((r) => {
          const cell = r[tbl.headers.findIndex((h) => /证据|验证|测试/.test(h))] ?? "";
          return !/(:\d+|#L\d+|test|测试|BUILD|退出码|\.java|\.ts)/i.test(cell);
        });
        if (noEvidence.length) errors.push(`${noEvidence.length} 条验收项未给出可核查证据（文件:行号 / 测试名 / 命令输出）`);
      }
    }
    if (g.requireVerdict) {
      if (g.requireStructuredReport !== false) {
        const parsed = parseReport(t);
        for (const err of parsed.errors) errors.push("交付报告不合格：" + err);
        if (parsed.verdict === "不通过") warnings.push("结论为「不通过」：请确认是否应回到上游阶段修正，而不是交付");
      } else if (!/(通过|有条件通过|不通过)/.test(t)) {
        errors.push("缺少最终结论：只能是「通过 / 有条件通过 / 不通过」之一");
      } else if (/不通过/.test(t) && !/有条件通过/.test(t)) {
        warnings.push("结论为「不通过」：请确认是否应回到上游阶段修正，而不是交付");
      }
    }
    if (!/(已知限制|限制|不在本次范围|后续)/.test(t)) warnings.push("建议补充已知限制与范围外说明");
    return errors.length ? fail(errors, warnings) : { ok: true, errors: [], warnings };
  }
};

/** 执行某个闸门。 */
export function runGate(gateId, ctx) {
  const fn = GATES[gateId];
  if (!fn) return fail([`未注册的闸门：${gateId}`]);
  try {
    return fn(ctx);
  } catch (err) {
    return fail([`闸门 ${gateId} 执行异常：${err?.message ?? err}`]);
  }
}

export { PLACEHOLDER_RE };
