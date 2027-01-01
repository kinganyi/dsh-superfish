/**
 * S4 source discipline guards: readable type >= 15px, no color-mix, no banned
 * copy, no fake INITIAL_* references in production components, no global role
 * selector, and avatar key uses the real botId.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const DIR = path.resolve(process.cwd(), "src/client/components/partners");
const files = readdirSync(DIR).filter((name) => name.endsWith(".ts") || name.endsWith(".tsx"));

function read(name: string): string {
  return readFileSync(path.join(DIR, name), "utf8");
}

describe("S4 source discipline gates", () => {
  it("01. 全组件字号 >= 15px、零 color-mix、零 您 / 工作线 / 旧预览文案 / 原生 select / small", () => {
    const violations: string[] = [];
    for (const file of files) {
      const source = read(file);
      if (source.includes("color-mix(")) violations.push(`${file}: color-mix`);
      if (source.includes("您")) violations.push(`${file}: 您`);
      if (source.includes("工作线")) violations.push(`${file}: 工作线`);
      if (source.includes("本页预览")) violations.push(`${file}: 本页预览`);
      if (source.includes("原型预览")) violations.push(`${file}: 原型预览`);
      if (source.includes("演示快照")) violations.push(`${file}: 演示快照`);
      if (/<select[\s>]/.test(source)) violations.push(`${file}: native select`);
      if (/<small[\s>]/.test(source)) violations.push(`${file}: <small>`);
      const sizes = [...source.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/g)];
      for (const match of sizes) {
        if (Number(match[1]) < 15) violations.push(`${file}: font-size ${match[1]}px`);
      }
      const inlineSizes = [...source.matchAll(/fontSize\s*:\s*"?(\d+)/g)];
      for (const match of inlineSizes) {
        if (Number(match[1]) > 0 && Number(match[1]) < 15) violations.push(`${file}: inline fontSize ${match[1]}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("02. 生产组件零 INITIAL_* 引用（仅 model.ts 定义常量，测试才可 import）", () => {
    const production = files.filter((name) => name !== "model.ts");
    for (const file of production) {
      const source = read(file);
      expect(source, `${file} 引用 INITIAL_*`).not.toMatch(/\bINITIAL_(PARTNERS|FUNCTIONS|BUDGETS|ROLES)\b/);
    }
    for (const file of production) {
      const source = read(file);
      expect(source, `${file} 引用 DATA 假数组`).not.toMatch(/from\s+["']\.\/data(?:\.ts)?["']/);
    }
  });

  it("03. 伙伴详情无全局岗位三选假下拉；头像用真实 botId；权限只读来自 policies", () => {
    const detail = read("PartnerDetail.tsx");
    expect(detail).not.toContain("role-panel");
    expect(detail).not.toContain("role-toggle");
    expect(detail).not.toContain("调整岗位角色");
    expect(detail).not.toContain("role-opt-");
    expect(detail).not.toContain("ROLE_OPTIONS");
    expect(detail).toContain("loadPolicies");
    expect(detail).not.toContain("BotPolicyPanel");
    const avatar = read("PartnerAvatar.tsx");
    expect(avatar).toContain("useAvatar(props.partner.botId)");
    const editor = read("PartnerAvatarEditor.tsx");
    expect(editor).toContain("saveAvatar(partner.botId, value)");
    expect(editor).toContain("value === null");
    expect(editor).toContain("本设备所有伙伴页面同步显示");
    expect(editor).not.toContain("demo-bot-");
  });

  it("04. 真实接口调用清单：bots/functions/revisions/publish/rollback/cases/outcome/policies/memory/receipts", () => {
    const api = read("livePartnersApi.ts");
    for (const needle of [
      '"/bots"',
      "/bots/${enc(botId)}/version",
      "/n1/bots/${enc(botId)}",
      '"/functions"',
      '"/functions/import"',
      "/functions/${enc(functionId)}",
      "/functions/${enc(functionId)}/rollback",
      "/functions/${enc(functionId)}/outcome",
      "/functions/${enc(functionId)}/cases",
      '"/policies"',
      "/memory-buckets",
      "/long-term",
      "/injection-receipt",
      "/memories/${enc(entryId)}/visibility",
      '"/evolution/tasks"',
      "superfishApi.createFunctionRevision",
      "superfishApi.updateFunctionRevision",
      "superfishApi.submitFunctionRevision",
      "superfishApi.publishFunctionRevision",
      "superfishApi.draftFunctionWithAi",
      "superfishApi.mergeFunctions",
    ]) {
      expect(api, `missing ${needle}`).toContain(needle);
    }
    const mapper = read("livePartnersMapper.ts");
    expect(mapper).toContain("criteriaSummary");
    expect(mapper).toContain("predictionJson");
    expect(mapper).toContain("contextJson");
    expect(mapper).toContain("evidenceRequired");
    expect(mapper).not.toContain("needRecord");
    const page = read("LivePartnersPage.tsx");
    expect(page).toContain('bot.status === "active"');
    expect(page).toContain("targetStatus: \"proposed\"");
    expect(page).toContain("expectedCurrentRevisionId");
    const workshop = read("FunctionWorkshop.tsx");
    expect(workshop).toContain("PREDICTION_REQUIRED");
    expect(workshop).toContain("ADMISSION_GATE_FAILED");
    expect(workshop).toContain("publish-error-message");
    expect(workshop).not.toContain("本页预览");
    expect(workshop).not.toContain("预览退化情形");
    expect(workshop).not.toContain("已加入测试队列（演示）");
  });
});
