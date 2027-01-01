/**
 * P1-8: public error message sanitizer for onboarding gate / preferences envelopes.
 * Proves local absolute paths, file:// URLs, stack frames and raw SQLite handles never leak,
 * while readable Chinese business messages are preserved and short errno codes stay optional.
 */
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PUBLIC_ERROR_FALLBACK,
  sanitizeFirstRunPublicMessage,
} from "../../src/app/onboarding/first-run-gate/public-message.ts";

const CJK_RE = /[\u4e00-\u9fff]/;

describe("sanitizeFirstRunPublicMessage", () => {
  it("strips Windows drive paths, UNC shares, POSIX paths, file URLs and stack frames", () => {
    const samples = [
      "写入失败: I:\\Users\\secret\\control.sqlite",
      "open failed at C:/Users/secret/profile/control.sqlite: permission denied",
      "\\\\fileserver\\secret\\control.sqlite could not be opened",
      "读取 /home/secret/.dsh/control.sqlite 失败",
      "cannot read file:///C:/Users/secret/control.sqlite",
      "Error: failure\n    at open (I:\\Users\\secret\\control.sqlite:12:3)",
      "临时文件 a1b2c3d4e5f60718293a4b5c6d7e8f90.tmp 写入失败",
    ];
    for (const sample of samples) {
      const output = sanitizeFirstRunPublicMessage(sample);
      expect(output.length, sample).toBeGreaterThan(0);
      expect(output, sample).toMatch(CJK_RE);
      for (const forbidden of ["Users", "secret", "control.sqlite", "fileserver", "file://", "a1b2c3d4", "C:", "\\\\"]) {
        expect(output, `${sample} -> ${output}`).not.toContain(forbidden);
      }
    }
  });

  it("never leaks paths even when the raw message mixes Chinese business words with a path", () => {
    const output = sanitizeFirstRunPublicMessage("写入配置失败：I:\\Users\\secret\\control.sqlite 被占用");
    expect(output).toMatch(CJK_RE);
    expect(output).not.toContain("Users");
    expect(output).not.toContain("secret");
    expect(output).not.toContain("control.sqlite");
    expect(output).not.toContain("I:");
  });

  it("maps raw SQLite / errno / English technical details to the Chinese fallback (optionally with short code)", () => {
    expect(sanitizeFirstRunPublicMessage("sqlite is busy")).toBe(DEFAULT_PUBLIC_ERROR_FALLBACK);
    expect(sanitizeFirstRunPublicMessage("SQLITE_BUSY: database is locked")).toBe(DEFAULT_PUBLIC_ERROR_FALLBACK);
    expect(sanitizeFirstRunPublicMessage("UNIQUE constraint failed: sf_settings_kv.key")).toBe(
      DEFAULT_PUBLIC_ERROR_FALLBACK,
    );
    expect(sanitizeFirstRunPublicMessage("settings KV unavailable")).toBe(DEFAULT_PUBLIC_ERROR_FALLBACK);
    expect(sanitizeFirstRunPublicMessage("disk is full")).toBe(DEFAULT_PUBLIC_ERROR_FALLBACK);

    const eperm = sanitizeFirstRunPublicMessage(
      "EPERM: operation not permitted, open 'I:\\Users\\secret\\control.sqlite'",
    );
    expect(eperm).toContain(DEFAULT_PUBLIC_ERROR_FALLBACK);
    expect(eperm).toContain("EPERM");
    expect(eperm).not.toContain("Users");
    expect(eperm).not.toContain("control.sqlite");
    expect(eperm).not.toContain("operation not permitted");
  });

  it("preserves readable Chinese business messages", () => {
    expect(sanitizeFirstRunPublicMessage("设置值格式不合法")).toBe("设置值格式不合法");
    expect(sanitizeFirstRunPublicMessage("任务运行指针格式不正确。")).toBe("任务运行指针格式不正确。");
  });

  it("returns the fallback for empty / non-text / nullish inputs and honors a custom fallback", () => {
    for (const raw of [undefined, null, "", "   ", {}, [], 0 as unknown, Number.NaN]) {
      const output = sanitizeFirstRunPublicMessage(raw);
      expect(output).toBe(DEFAULT_PUBLIC_ERROR_FALLBACK);
    }
    expect(sanitizeFirstRunPublicMessage("sqlite busy", "自定义兜底")).toBe("自定义兜底");
    expect(sanitizeFirstRunPublicMessage("", "   ")).toBe(DEFAULT_PUBLIC_ERROR_FALLBACK);
  });
});
