import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  PROJECT_MEMBER_ROLES,
  PROJECT_ROLES,
  PROJECT_ROLE_LABELS,
  defaultPresetForProjectRole,
  isProjectMemberRole,
  isProjectRole,
  roleLabelWithCodeZh,
  roleLabelZh,
  type ProjectMemberRole,
  type ProjectRole,
} from "../src/shared/project-role.ts";
import { isPlainRecord, isRecord } from "../src/shared/guards.ts";
import {
  truncateUtf8ToBytes,
  truncateUtf8WithEllipsis,
  utf8ByteLength,
} from "../src/shared/text-bytes.ts";
import {
  N1_ROLE_LABELS,
  type N1RoleKey,
} from "../src/shared/stage-n1-contracts.ts";
import type { RailRole } from "../src/shared/sidebar-rail-contract.ts";
import {
  defaultPresetForProjectRole as domainDefaultPresetForProjectRole,
  type ProjectMemberRole as DomainProjectMemberRole,
} from "../src/domain/project-governance.ts";
import {
  truncateUtf8ToBytes as roleTruncateUtf8ToBytes,
  utf8ByteLength as roleUtf8ByteLength,
  validateProjectRoleProvisionDraft,
} from "../src/domain/role-provisioning.ts";
import { clipUtf8Bytes } from "../src/app/station-prompt.ts";
import { isPlainRecord as avatarLegacyIsPlainRecord } from "../src/domain/avatar.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

describe("SD-02 shared project role authority", () => {
  it("exposes exactly the three-value role tuple", () => {
    expect(PROJECT_ROLES).toEqual(["pm", "leader", "worker"]);
    expect(PROJECT_MEMBER_ROLES).toBe(PROJECT_ROLES);
    expect(Object.isFrozen(PROJECT_ROLE_LABELS)).toBe(true);
  });

  it("validates only exact pm / leader / worker strings (no trimming or coercion)", () => {
    for (const role of ["pm", "leader", "worker"]) {
      expect(isProjectRole(role)).toBe(true);
      expect(isProjectMemberRole(role)).toBe(true);
    }
    const rejected: unknown[] = [
      "PM", "Leader", "WORKER", "pm ", " pm", "owner", "admin", "", null, undefined, 0, 1, true,
      {}, [], ["pm"], { role: "pm" }, new String("pm"), Symbol("pm"),
    ];
    for (const value of rejected) {
      expect(isProjectRole(value), `value=${String(value)}`).toBe(false);
      expect(isProjectMemberRole(value), `value=${String(value)}`).toBe(false);
    }
  });

  it("maps standard Chinese labels and keeps the fallback contract", () => {
    expect(PROJECT_ROLE_LABELS).toEqual({
      pm: "项目经理",
      leader: "工作线负责人",
      worker: "执行成员",
    });
    expect(roleLabelZh("pm")).toBe("项目经理");
    expect(roleLabelZh("leader")).toBe("工作线负责人");
    expect(roleLabelZh("worker")).toBe("执行成员");
    expect(roleLabelZh("owner")).toBe("");
    expect(roleLabelZh(null)).toBe("");
    expect(roleLabelZh("owner", "未知岗位")).toBe("未知岗位");
    expect(roleLabelWithCodeZh("pm")).toBe("项目经理（pm）");
    expect(roleLabelWithCodeZh("leader")).toBe("工作线负责人（leader）");
    expect(roleLabelWithCodeZh("worker")).toBe("执行成员（worker）");
    expect(roleLabelWithCodeZh("owner", "owner")).toBe("owner");
  });

  it("preserves default preset selection and the historical non-worker fallback", () => {
    expect(defaultPresetForProjectRole("pm")).toBe("super-agent-pm");
    expect(defaultPresetForProjectRole("leader")).toBe("super-agent-pm");
    expect(defaultPresetForProjectRole("worker")).toBe("standard");
    // Unknown runtime values used to fall through to the PM preset; keep that behavior.
    expect(defaultPresetForProjectRole("owner" as ProjectRole)).toBe("super-agent-pm");
    expect(domainDefaultPresetForProjectRole).toBe(defaultPresetForProjectRole);
  });

  it("keeps the historical external type aliases equivalent", () => {
    const role: ProjectRole = "leader";
    const memberRole: ProjectMemberRole = role;
    const domainRole: DomainProjectMemberRole = memberRole;
    const n1Role: N1RoleKey = domainRole;
    const railRole: RailRole = n1Role;
    expect(railRole).toBe("leader");
    expect(Object.keys(N1_ROLE_LABELS)).toEqual(["pm", "leader", "worker"]);
    expect(N1_ROLE_LABELS).toEqual(PROJECT_ROLE_LABELS);
  });

  it("keeps role-provisioning validation behavior unchanged through the shared guard", () => {
    const pm = validateProjectRoleProvisionDraft({ botId: " bot-1 ", role: "pm", sessionTitle: " 项目经理会话 " });
    expect(pm).toMatchObject({
      ok: true,
      value: { botId: "bot-1", role: "pm", streamId: null, sessionTitle: "项目经理会话" },
    });

    const leaderNoStream = validateProjectRoleProvisionDraft({ botId: "bot-2", role: "leader", sessionTitle: "负责人" });
    expect(leaderNoStream).toMatchObject({ ok: false, code: "STREAM_REQUIRED" });

    const leader = validateProjectRoleProvisionDraft({
      botId: "bot-2", role: "leader", streamId: " stream-1 ", sessionTitle: "负责人",
    });
    expect(leader).toMatchObject({ ok: true, value: { role: "leader", streamId: "stream-1" } });

    const worker = validateProjectRoleProvisionDraft({ botId: "bot-3", role: "worker", sessionTitle: "执行者" });
    expect(worker).toMatchObject({ ok: true, value: { role: "worker", streamId: null } });

    const invalid = validateProjectRoleProvisionDraft({ botId: "bot-4", role: "owner", sessionTitle: "x" });
    expect(invalid).toMatchObject({ ok: false, code: "INVALID_ROLE" });
    if (!invalid.ok) expect(invalid.message).toContain("不支持的项目岗位角色：owner");

    const missing = validateProjectRoleProvisionDraft({ botId: "bot-4", role: "   ", sessionTitle: "x" });
    expect(missing).toMatchObject({ ok: false, code: "ROLE_REQUIRED" });
  });
});

describe("SD-04 shared object guards", () => {
  class CustomInstance {
    readonly kind = "custom";
  }

  const cases: ReadonlyArray<{
    readonly label: string;
    readonly value: unknown;
    readonly record: boolean;
    readonly plain: boolean;
  }> = [
    { label: "plain object literal", value: {}, record: true, plain: true },
    { label: "null-prototype object", value: Object.create(null), record: true, plain: true },
    { label: "array", value: [], record: false, plain: false },
    { label: "array with properties", value: Object.assign([1, 2], { a: 1 }), record: false, plain: false },
    { label: "Date", value: new Date(), record: true, plain: false },
    { label: "Map", value: new Map(), record: true, plain: false },
    { label: "Set", value: new Set(), record: true, plain: false },
    { label: "RegExp", value: /x/, record: true, plain: false },
    { label: "class instance", value: new CustomInstance(), record: true, plain: false },
    { label: "object with custom prototype", value: Object.create({ inherited: true }), record: true, plain: false },
    { label: "boxed String", value: new String("pm"), record: true, plain: false },
    { label: "null", value: null, record: false, plain: false },
    { label: "undefined", value: undefined, record: false, plain: false },
    { label: "number", value: 1, record: false, plain: false },
    { label: "string", value: "pm", record: false, plain: false },
    { label: "boolean", value: true, record: false, plain: false },
    { label: "function", value: () => undefined, record: false, plain: false },
  ];

  for (const c of cases) {
    it(`separates isRecord / isPlainRecord for ${c.label}`, () => {
      expect(isRecord(c.value)).toBe(c.record);
      expect(isPlainRecord(c.value)).toBe(c.plain);
    });
  }

  it("proves the two guards are not interchangeable", () => {
    expect(isRecord(new Date())).toBe(true);
    expect(isPlainRecord(new Date())).toBe(false);
    expect(isRecord(new CustomInstance())).toBe(true);
    expect(isPlainRecord(new CustomInstance())).toBe(false);
    expect(isRecord({ nested: 1 })).toBe(true);
    expect(isPlainRecord({ nested: 1 })).toBe(true);
  });

  it("isPlainRecord accepts Object.prototype and null prototypes only", () => {
    expect(isPlainRecord(Object.create(Object.prototype))).toBe(true);
    expect(isPlainRecord(Object.create(null))).toBe(true);
    expect(isPlainRecord(Object.create({}))).toBe(false);
    expect(isPlainRecord(new (class PlainLike {})())).toBe(false);
  });

  it("keeps avatar's historical isPlainRecord export as the loose isRecord alias", () => {
    const date = new Date();
    expect(avatarLegacyIsPlainRecord(date)).toBe(isRecord(date));
    expect(avatarLegacyIsPlainRecord(Object.create(null))).toBe(true);
    expect(avatarLegacyIsPlainRecord(new CustomInstance())).toBe(true);
    expect(avatarLegacyIsPlainRecord([])).toBe(false);
    expect(avatarLegacyIsPlainRecord(null)).toBe(false);
  });
});

describe("SD-13 shared UTF-8 byte helpers", () => {
  const wellFormedCorpus = [
    "",
    "a",
    "abc",
    "é",
    "e\u0301",
    "中文",
    "😀",
    "a中😀é",
    "a\uD83D\uDE00b",
    "line\nbreak\ttab",
    "…",
    "中文abc😀xyz",
  ];
  const rawCorpus = [...wellFormedCorpus, "\uD800", "x\uD800y", "\uDC00", "\uD83D\uDE00"];

  it("matches Buffer.byteLength byte for byte (including lone surrogates)", () => {
    for (const value of rawCorpus) {
      expect(utf8ByteLength(value), JSON.stringify(value)).toBe(Buffer.byteLength(value, "utf8"));
    }
  });

  it("counts ASCII, 2-byte, 3-byte and 4-byte code points", () => {
    expect(utf8ByteLength("")).toBe(0);
    expect(utf8ByteLength("a")).toBe(1);
    expect(utf8ByteLength("é")).toBe(2);
    expect(utf8ByteLength("中")).toBe(3);
    expect(utf8ByteLength("😀")).toBe(4);
    expect(utf8ByteLength("中文ab")).toBe(8);
    expect(utf8ByteLength("a😀b")).toBe(6);
  });

  it("truncates to at most maxBytes without splitting code points or surrogate pairs", () => {
    expect(truncateUtf8ToBytes("中文abc", 4)).toBe("中");
    expect(truncateUtf8ToBytes("中文abc", 3)).toBe("中");
    expect(truncateUtf8ToBytes("中文abc", 2)).toBe("");
    expect(truncateUtf8ToBytes("中文abc", 6)).toBe("中文");
    expect(truncateUtf8ToBytes("中文abc", 7)).toBe("中文a");
    expect(truncateUtf8ToBytes("a😀b", 4)).toBe("a");
    expect(truncateUtf8ToBytes("a😀b", 5)).toBe("a😀");
    expect(truncateUtf8ToBytes("a😀b", 6)).toBe("a😀b");
    expect(truncateUtf8ToBytes("😀😀", 7)).toBe("😀");
    expect(truncateUtf8ToBytes("abc", 0)).toBe("");
    expect(truncateUtf8ToBytes("abc", -1)).toBe("");
    expect(truncateUtf8ToBytes("abc", 3)).toBe("abc");
    expect(truncateUtf8ToBytes("abc", 10)).toBe("abc");
    expect(truncateUtf8ToBytes("中", 2)).toBe("");
    expect(truncateUtf8ToBytes("", 0)).toBe("");
  });

  it("never exceeds the byte budget and never emits a broken surrogate pair on valid input", () => {
    for (const value of wellFormedCorpus) {
      const total = utf8ByteLength(value);
      for (let max = -2; max <= total + 2; max += 1) {
        const out = truncateUtf8ToBytes(value, max);
        expect(utf8ByteLength(out)).toBeLessThanOrEqual(Math.max(0, max));
        expect(out.isWellFormed()).toBe(true);
        expect(value.startsWith(out)).toBe(true);
      }
    }
  });

  it("reserves three bytes for the trailing ellipsis and appends it only when truncated", () => {
    expect(truncateUtf8WithEllipsis("abcdef", 10)).toBe("abcdef");
    expect(truncateUtf8WithEllipsis("abcdef", 6)).toBe("abcdef");
    expect(truncateUtf8WithEllipsis("abcdef", 5)).toBe("ab…");
    expect(truncateUtf8WithEllipsis("abcdef", 4)).toBe("a…");
    expect(truncateUtf8WithEllipsis("abcdef", 3)).toBe("…");
    // Historical clipUtf8Bytes edge: budgets below the 3-byte ellipsis still yield "…".
    expect(truncateUtf8WithEllipsis("abcdef", 2)).toBe("…");
    expect(truncateUtf8WithEllipsis("abcdef", 0)).toBe("");
    expect(truncateUtf8WithEllipsis("abcdef", -5)).toBe("");
    expect(truncateUtf8WithEllipsis("", 0)).toBe("");
    expect(truncateUtf8WithEllipsis("中文abc", 8)).toBe("中…");
    expect(truncateUtf8WithEllipsis("中文abc", 7)).toBe("中…");
    expect(truncateUtf8WithEllipsis("中文abc", 6)).toBe("中…");
    expect(truncateUtf8WithEllipsis("中文abc", 5)).toBe("…");
    expect(truncateUtf8WithEllipsis("a😀b", 5)).toBe("a…");
    expect(truncateUtf8WithEllipsis("a😀b", 4)).toBe("a…");
    expect(truncateUtf8WithEllipsis("a😀b", 3)).toBe("…");
    expect(truncateUtf8WithEllipsis("😀😀", 4)).toBe("…");
    expect(truncateUtf8WithEllipsis("😀😀", 7)).toBe("😀…");
  });

  it("appends the ellipsis and stays well-formed for every valid-input boundary", () => {
    for (const value of wellFormedCorpus) {
      const total = utf8ByteLength(value);
      for (let max = 3; max <= total + 2; max += 1) {
        const out = truncateUtf8WithEllipsis(value, max);
        expect(out.isWellFormed()).toBe(true);
        expect(utf8ByteLength(out)).toBeLessThanOrEqual(max);
        if (total <= max) expect(out).toBe(value);
        else expect(out.endsWith("…")).toBe(true);
      }
    }
  });

  it("keeps the legacy re-exports byte-for-byte equivalent to the shared helpers", () => {
    expect(roleUtf8ByteLength).toBe(utf8ByteLength);
    expect(roleTruncateUtf8ToBytes).toBe(truncateUtf8ToBytes);
    for (const value of rawCorpus) {
      expect(roleUtf8ByteLength(value)).toBe(utf8ByteLength(value));
      for (const max of [-1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 12, 100]) {
        expect(roleTruncateUtf8ToBytes(value, max)).toBe(truncateUtf8ToBytes(value, max));
        expect(clipUtf8Bytes(value, max)).toBe(truncateUtf8WithEllipsis(value, max));
      }
    }
  });
});

describe("shared base modules stay browser-safe", () => {
  const files = ["src/shared/project-role.ts", "src/shared/guards.ts", "src/shared/text-bytes.ts"];
  for (const relativePath of files) {
    it(`${relativePath} has no node:* import, Buffer or require()`, () => {
      const source = readFileSync(join(REPO_ROOT, relativePath), "utf8");
      expect(source).not.toMatch(/\bfrom\s+["']node:/);
      expect(source).not.toMatch(/\bimport\s*\(\s*["']node:/);
      expect(source).not.toContain("Buffer");
      expect(source).not.toContain("require(");
    });
  }
});
