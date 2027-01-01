/**
 * v3 service regression: after a submitted create/send, a temporarily unreadable identity
 * must not overwrite the real failure reason already produced by the driver. Real temporary
 * SQLite + real AgentLinkService + synthetic driver only; no real app/account/network.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine";
import { ensureMigrations } from "../src/storage/migrator";
import { AgentLinkService } from "../src/app/orchestration/agent-link-service";
import type {
  LinkCapabilities,
  LinkDriver,
  LinkResult,
  LinkScope,
  LinkTarget,
  LinkTurn,
} from "../src/shared/agent-link";
import {
  QUOTA_EXCEEDED_LABEL,
  QUOTA_EXCEEDED_REASON,
  isQuotaExceededReason,
  isQuotaLimitText,
  quotaExceededMessage,
} from "../src/shared/agent-link-failure-reason";

const FP = "fp-account-one";
const FP2 = "fp-account-two";
const SCOPE: LinkScope = { app: "dsh", deviceId: "dev-A", profileId: "acct-1", workspace: "/ws/a" };

function caps(): LinkCapabilities {
  return {
    tiers: { sidebar: "available", background: "unsupported", task: "unsupported", connector: "unsupported" },
    create: true,
    resume: true,
    context: true,
    observe: true,
  };
}

class ScriptedDriver implements LinkDriver {
  scope: LinkScope = { ...SCOPE };
  capabilities: LinkCapabilities = caps();
  inspectCalls = 0;
  sendCalls = 0;
  sendImpl: ((input: {
    target: LinkTarget; requestId: string; text: string; history: LinkTurn[]; notes: string[];
  }) => LinkResult | Promise<LinkResult>) | null = null;

  async list(): Promise<{ targets: LinkTarget[]; complete: boolean }> {
    return { targets: [], complete: true };
  }

  async inspect(nativeId: string): Promise<{ status: "ready"; target: LinkTarget }> {
    this.inspectCalls += 1;
    return { status: "ready", target: { ...this.scope, nativeId, title: "原会话" } };
  }

  async create(input: { title: string; requestId: string }): Promise<LinkTarget> {
    return { ...this.scope, nativeId: "created-1", title: input.title };
  }

  async send(input: {
    target: LinkTarget; requestId: string; text: string; history: LinkTurn[]; notes: string[];
  }): Promise<LinkResult> {
    this.sendCalls += 1;
    if (this.sendImpl) return await this.sendImpl(input);
    return { status: "completed", reply: `reply:${input.text}`, eventId: `evt-${this.sendCalls}` };
  }

  async observe(): Promise<LinkTurn[]> {
    return [];
  }

  async close(): Promise<void> {}
}

interface Env {
  db: SqlDatabase;
  path: string;
  live: string | null;
  driver: ScriptedDriver;
  service: AgentLinkService;
}

let dir: string;
let seedPath: string;
let serial = 0;
let clock = 0;
const openDbs: SqlDatabase[] = [];

function now(): string {
  clock += 1;
  return new Date(Date.UTC(2026, 11, 29, 5, 0, 0) + clock * 1000).toISOString();
}

function makeEnv(): Env {
  const path = join(dir, `uncertain-${++serial}.sqlite`);
  copyFileSync(seedPath, path);
  const db = openSqlite(path);
  openDbs.push(db);
  const env = {
    db,
    path,
    live: FP as string | null,
    driver: new ScriptedDriver(),
    service: null as unknown as AgentLinkService,
  };
  env.service = new AgentLinkService(db, { now });
  // Mirrors the runtime-installed trusted identity reader.
  env.service.setIdentityReader(() => env.live);
  env.service.registerDriver(env.driver);
  return env;
}

async function bindEnv(): Promise<Env> {
  const env = makeEnv();
  await env.service.bindExisting({
    sessionUid: "sess-1",
    ...SCOPE,
    tier: "sidebar",
    mode: "self",
    nativeId: "native-1",
    keepContext: true,
    identityFingerprint: FP,
  });
  expect(env.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: FP, generation: 1, broken: false });
  return env;
}

function requestRow(env: Env, requestId: string): { status: string; resultJson: string } | undefined {
  return env.db.prepare(
    "SELECT status, result_json AS resultJson FROM sf_agent_link_requests WHERE request_id = ?",
  ).get(requestId) as { status: string; resultJson: string } | undefined;
}

function dbText(env: Env): string {
  const requests = env.db.prepare("SELECT result_json AS v FROM sf_agent_link_requests").all()
    .map((row) => String(row.v ?? ""));
  const turns = env.db.prepare("SELECT text AS v FROM sf_agent_link_turns").all()
    .map((row) => String(row.v ?? ""));
  return [...requests, ...turns].join("\n");
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-agent-link-uncertain-"));
  seedPath = join(dir, "seed.sqlite");
  const seed = openSqlite(seedPath);
  try {
    ensureMigrations(seed, "control");
    seed.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    seed.close();
  }
});

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      /* already closed */
    }
  }
});

afterAll(() => {
  if (dir && dirname(dir) === tmpdir() && basename(dir).startsWith("sf-agent-link-uncertain-")) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  }
});

describe("已提交失败原因保留（身份暂不可读不覆盖真实原因）", () => {
  it("驱动返回 uncertain 且身份暂不可读：保留 RESULT_UNKNOWN/自定义原因、单次调用、不重投，恢复后新请求可完成", async () => {
    const env = await bindEnv();
    let seenText = "";
    env.driver.sendImpl = (input) => {
      seenText = input.text;
      env.live = null; // host cleared the tunnel/cache after a 401
      return { status: "uncertain", reason: "RESULT_UNKNOWN" };
    };
    const first = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "uncertain-1", text: "原文保持不变", expectedGeneration: 1,
    });
    expect(first).toMatchObject({ status: "uncertain", reason: "RESULT_UNKNOWN", generation: 1 });
    expect(first).not.toHaveProperty("reply");
    expect(seenText).toBe("原文保持不变");
    expect(env.driver.sendCalls).toBe(1);
    expect(requestRow(env, "uncertain-1")).toMatchObject({ status: "uncertain" });
    expect(requestRow(env, "uncertain-1")!.resultJson).toContain("RESULT_UNKNOWN");
    expect(requestRow(env, "uncertain-1")!.resultJson).not.toContain("IDENTITY_UNVERIFIED");
    expect(env.service.getBinding("sess-1")).toMatchObject({ status: "unknown", generation: 1 });
    expect(env.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: FP, generation: 1, broken: false });
    expect(dbText(env)).not.toContain("IDENTITY_UNVERIFIED");

    // Same requestId replays the first honest receipt and never calls the driver again.
    const replay = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "uncertain-1", text: "原文保持不变", expectedGeneration: 1,
    });
    expect(replay).toMatchObject({ status: "uncertain", reason: "RESULT_UNKNOWN" });
    expect(env.driver.sendCalls).toBe(1);

    // Restoring readability with the same fingerprint lets a fresh request complete honestly.
    env.live = FP;
    env.driver.sendImpl = null;
    const recovered = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "uncertain-2", text: "恢复后发送", expectedGeneration: 1,
    });
    expect(recovered).toMatchObject({ status: "completed", reply: "reply:恢复后发送", generation: 1 });
    expect(env.driver.sendCalls).toBe(2);

    // A different discloseable reason is preserved just as faithfully.
    env.driver.sendImpl = () => {
      env.live = null;
      return { status: "uncertain", reason: "AUTH_STREAM_ERROR" };
    };
    const second = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "uncertain-3", text: "自定义原因", expectedGeneration: 1,
    });
    expect(second).toMatchObject({ status: "uncertain", reason: "AUTH_STREAM_ERROR" });
    expect(env.driver.sendCalls).toBe(3);
    expect(requestRow(env, "uncertain-3")!.resultJson).toContain("AUTH_STREAM_ERROR");
    expect(requestRow(env, "uncertain-3")!.resultJson).not.toContain("IDENTITY_UNVERIFIED");
  });

  it("驱动 send 抛错且身份暂不可读：仍返回 uncertain RESULT_UNKNOWN，只调用一次且重放不重投", async () => {
    const env = await bindEnv();
    env.driver.sendImpl = () => {
      env.live = null;
      throw new Error("transport authorization failed with HTTP 401");
    };
    const failed = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "throw-1", text: "抛错原文", expectedGeneration: 1,
    });
    expect(failed).toMatchObject({ status: "uncertain", reason: "RESULT_UNKNOWN", generation: 1 });
    expect(failed).not.toHaveProperty("reply");
    expect(env.driver.sendCalls).toBe(1);
    expect(requestRow(env, "throw-1")!.resultJson).toContain("RESULT_UNKNOWN");
    expect(requestRow(env, "throw-1")!.resultJson).not.toContain("IDENTITY_UNVERIFIED");
    expect(env.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: FP, generation: 1, broken: false });

    const retry = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "throw-1", text: "抛错原文", expectedGeneration: 1,
    });
    expect(retry).toMatchObject({ status: "uncertain", reason: "RESULT_UNKNOWN" });
    expect(env.driver.sendCalls).toBe(1);
  });

  it("驱动返回 completed/accepted but 身份不可读：不得报完成，不落成功回复/事件，恢复后可完成", async () => {
    const completedEnv = await bindEnv();
    completedEnv.driver.sendImpl = () => {
      completedEnv.live = null;
      return { status: "completed", reply: "不得落盘的成功回复", eventId: "evt-secret" };
    };
    const completed = await completedEnv.service.sendTurn({
      sessionUid: "sess-1", requestId: "done-1", text: "成功文本", expectedGeneration: 1,
    });
    expect(completed).toMatchObject({ status: "uncertain", reason: "IDENTITY_UNVERIFIED" });
    expect(completed).not.toHaveProperty("reply");
    expect(completed).not.toHaveProperty("eventId");
    expect(completedEnv.driver.sendCalls).toBe(1);
    expect(requestRow(completedEnv, "done-1")!.status).toBe("uncertain");
    expect(dbText(completedEnv)).not.toContain("不得落盘的成功回复");
    expect(dbText(completedEnv)).not.toContain("evt-secret");
    expect(completedEnv.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    expect(completedEnv.service.getBindingIdentity("sess-1")).toEqual({
      fingerprint: FP, generation: 1, broken: false,
    });
    completedEnv.live = FP;
    completedEnv.driver.sendImpl = null;
    expect(await completedEnv.service.sendTurn({
      sessionUid: "sess-1", requestId: "done-2", text: "恢复后完成", expectedGeneration: 1,
    })).toMatchObject({ status: "completed", reply: "reply:恢复后完成" });
    expect(completedEnv.driver.sendCalls).toBe(2);

    const acceptedEnv = await bindEnv();
    acceptedEnv.driver.sendImpl = () => {
      acceptedEnv.live = null;
      return { status: "accepted", eventId: "evt-accepted" };
    };
    const accepted = await acceptedEnv.service.sendTurn({
      sessionUid: "sess-1", requestId: "accepted-1", text: "已接纳文本", expectedGeneration: 1,
    });
    expect(accepted).toMatchObject({ status: "uncertain", reason: "IDENTITY_UNVERIFIED" });
    expect(accepted).not.toHaveProperty("eventId");
    expect(requestRow(acceptedEnv, "accepted-1")!.status).toBe("uncertain");
    expect(dbText(acceptedEnv)).not.toContain("evt-accepted");
    expect(acceptedEnv.driver.sendCalls).toBe(1);
  });

  it("驱动返回 rejected 但身份不可读：保留真实拒绝原因并保持保守 uncertain，不报成功", async () => {
    const env = await bindEnv();
    env.driver.sendImpl = () => {
      env.live = null;
      return { status: "rejected", reason: "AUTH_REQUIRED" };
    };
    const result = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "rejected-1", text: "拒绝文本", expectedGeneration: 1,
    });
    expect(result).toMatchObject({ status: "uncertain", reason: "AUTH_REQUIRED", generation: 1 });
    expect(result).not.toHaveProperty("reply");
    expect(env.driver.sendCalls).toBe(1);
    expect(requestRow(env, "rejected-1")!.status).toBe("uncertain");
    expect(requestRow(env, "rejected-1")!.resultJson).toContain("AUTH_REQUIRED");
    expect(requestRow(env, "rejected-1")!.resultJson).not.toContain("IDENTITY_UNVERIFIED");
  });

  it("已提交后身份 changed 仍隔离清除旧内容；派发前不可读仍拒绝；旧代次仍由 CAS 拒绝", async () => {
    const changedEnv = await bindEnv();
    const seeded = await changedEnv.service.sendTurn({
      sessionUid: "sess-1", requestId: "changed-seed", text: "换号前输入", expectedGeneration: 1,
    });
    expect(seeded).toMatchObject({ status: "completed", reply: "reply:换号前输入" });
    expect(changedEnv.driver.sendCalls).toBe(1);
    expect(changedEnv.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(2);
    changedEnv.driver.sendImpl = () => {
      changedEnv.live = FP2;
      return { status: "completed", reply: "换号旧回复", eventId: "evt-cross" };
    };
    const changed = await changedEnv.service.sendTurn({
      sessionUid: "sess-1", requestId: "changed-1", text: "换号中发送", expectedGeneration: 1,
    });
    expect(changed).toMatchObject({ status: "uncertain", reason: "IDENTITY_CHANGED" });
    expect(changed).not.toHaveProperty("reply");
    expect(changedEnv.driver.sendCalls).toBe(2);
    expect(changedEnv.service.getBindingIdentity("sess-1")).toEqual({
      fingerprint: FP, generation: 1, broken: true,
    });
    expect(changedEnv.service.getBinding("sess-1")?.status).toBe("mismatch");
    expect(dbText(changedEnv)).not.toContain("换号旧回复");
    expect(dbText(changedEnv)).not.toContain("换号前输入");
    expect(changedEnv.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    changedEnv.live = FP;
    const blocked = await changedEnv.service.sendTurn({
      sessionUid: "sess-1", requestId: "changed-2", text: "坏钉不得再发", expectedGeneration: 1,
    });
    expect(blocked).toMatchObject({ status: "rejected", reason: "IDENTITY_CHANGED" });
    expect(changedEnv.driver.sendCalls).toBe(2);

    // Pre-dispatch unreadability still fails closed and touches no driver.
    const preEnv = await bindEnv();
    preEnv.live = null;
    const pre = await preEnv.service.sendTurn({
      sessionUid: "sess-1", requestId: "pre-1", text: "派发前不可读", expectedGeneration: 1,
    });
    expect(pre).toMatchObject({ status: "rejected", reason: "IDENTITY_UNVERIFIED", generation: 1 });
    expect(preEnv.driver.sendCalls).toBe(0);
    expect(requestRow(preEnv, "pre-1")).toBeUndefined();

    // Public generation CAS still rejects a stale page without delivery.
    const casEnv = await bindEnv();
    expect(casEnv.service.clear("sess-1", 1)).toBe(true);
    expect(casEnv.service.getBinding("sess-1")?.generation).toBe(2);
    const stale = await casEnv.service.sendTurn({
      sessionUid: "sess-1", requestId: "cas-stale", text: "旧代次", expectedGeneration: 1,
    });
    expect(stale).toMatchObject({ status: "rejected", reason: "STALE_BINDING", generation: 2 });
    expect(casEnv.driver.sendCalls).toBe(0);
    expect(requestRow(casEnv, "cas-stale")).toBeUndefined();
    expect(await casEnv.service.sendTurn({
      sessionUid: "sess-1", requestId: "cas-fresh", text: "新代次", expectedGeneration: 2,
    })).toMatchObject({ status: "completed", reply: "reply:新代次", generation: 2 });
    expect(casEnv.driver.sendCalls).toBe(1);
  });
});

describe("额度耗尽规范原因码（共享纯函数与绑定状态归类）", () => {
  it("isQuotaLimitText 只认可明确的配额/用量上限耗尽，不把普通限流 429 或普通失败当成额度耗尽", () => {
    const positives = [
      "You have hit your usage limit for the 5-hour window. Try again after reset.",
      "usage limit reached",
      "insufficient_quota",
      "insufficient quota",
      "insufficient-quota",
      "You exceeded your current quota, please check your plan",
      "exceeded quota",
      "quota exceeded",
      "quota exhausted",
      "quota limit reached",
      "额度已用尽",
      "额度用尽",
      "额度不足",
      "额度耗尽",
      "额度上限",
      "用量上限",
      "配额已用尽",
      "配额不足",
      "配额耗尽",
    ];
    for (const text of positives) expect(isQuotaLimitText(text), text).toBe(true);
    const negatives: unknown[] = [
      "lab failure",
      "rate limit exceeded, retry in 1s",
      "429 Too Many Requests",
      "RATE_LIMITED",
      "temporary throttle, retry later",
      "auth failed",
      "network down",
      "",
      "   ",
      "\n",
      null,
      undefined,
      429,
      { message: "usage limit" },
    ];
    for (const value of negatives) expect(isQuotaLimitText(value), String(value)).toBe(false);
  });

  it("isQuotaExceededReason 精确识别规范码（含冒号详情）并兼容历史原文，普通 turn-failed 不误判", () => {
    expect(QUOTA_EXCEEDED_REASON).toBe("quota-exceeded");
    expect(QUOTA_EXCEEDED_LABEL).toBe("额度已用尽");
    for (const reason of [
      "quota-exceeded",
      "  QUOTA-EXCEEDED  ",
      "quota-exceeded: detail",
      "quota-exceeded：详情",
      "turn-failed: You have hit your usage limit for the 5-hour window.",
      "额度已用尽",
    ]) {
      expect(isQuotaExceededReason(reason), reason).toBe(true);
    }
    for (const reason of [
      "turn-failed: lab failure",
      "rate limit exceeded, retry in 1s",
      "429 Too Many Requests",
      "busy",
      "RESULT_UNKNOWN",
      "",
      null,
      undefined,
      42,
    ]) {
      expect(isQuotaExceededReason(reason), String(reason)).toBe(false);
    }
  });

  it("quotaExceededMessage 三个场景文案明确提示不自动重试/改投，不含「您」或「Owner」", () => {
    expect(quotaExceededMessage("command-rejected")).toBe(
      "目标应用额度已用尽，本次消息未执行成功。请等额度重置后再发送，不要自动重试或改投其它目标。",
    );
    expect(quotaExceededMessage("command-uncertain")).toBe(
      "检测到额度不足或配额耗尽迹象，且本次发送结果未确认。请勿自动重试或改投，请先核实目标会话是否已接收及额度重置时间。",
    );
    expect(quotaExceededMessage("forward")).toBe(
      "目标应用额度已用尽，请等额度重置后再试；系统不会自动重发或改投。",
    );
    for (const variant of ["command-rejected", "command-uncertain", "forward"] as const) {
      const text = quotaExceededMessage(variant);
      expect(text).not.toContain("您");
      expect(text).not.toContain("Owner");
      expect(text).toMatch(/重试|重发/);
      expect(text).toMatch(/改投/);
    }
  });

  it("service 归类：reason=quota-exceeded 的 rejected 结果保留规范码，绑定落入非破坏的 unknown 而非 auth/offline/archived", async () => {
    const env = await bindEnv();
    env.driver.sendImpl = () => ({ status: "rejected", reason: "quota-exceeded", eventId: "evt-quota" });
    const result = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "quota-rejected-1", text: "额度耗尽原文", expectedGeneration: 1,
    });
    expect(result).toMatchObject({ status: "rejected", reason: "quota-exceeded", generation: 1 });
    expect(env.driver.sendCalls).toBe(1);
    expect(requestRow(env, "quota-rejected-1")).toMatchObject({ status: "rejected" });
    expect(requestRow(env, "quota-rejected-1")!.resultJson).toContain("quota-exceeded");
    const binding = env.service.getBinding("sess-1");
    expect(binding?.status).toBe("unknown");
    for (const destructive of ["auth", "offline", "archived", "busy", "revoked", "cleared", "unbound"]) {
      expect(binding?.status).not.toBe(destructive);
    }
    // The binding generation is not revoked or consumed by a quota rejection: an explicit later
    // request after the quota resets can still complete on the same generation.
    env.driver.sendImpl = null;
    const later = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "quota-rejected-2", text: "额度重置后再发", expectedGeneration: 1,
    });
    expect(later).toMatchObject({ status: "completed", reply: "reply:额度重置后再发", generation: 1 });
    expect(env.driver.sendCalls).toBe(2);
  });

  it("service 归类：reason=quota-exceeded 的 uncertain 结果仍为 uncertain（fail-closed）、保留规范码且同 requestId 不重投", async () => {
    const env = await bindEnv();
    env.driver.sendImpl = () => ({ status: "uncertain", reason: "quota-exceeded" });
    const first = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "quota-uncertain-1", text: "额度未知原文", expectedGeneration: 1,
    });
    expect(first).toMatchObject({ status: "uncertain", reason: "quota-exceeded", generation: 1 });
    expect(first).not.toHaveProperty("reply");
    expect(env.driver.sendCalls).toBe(1);
    expect(requestRow(env, "quota-uncertain-1")).toMatchObject({ status: "uncertain" });
    expect(requestRow(env, "quota-uncertain-1")!.resultJson).toContain("quota-exceeded");
    const replay = await env.service.sendTurn({
      sessionUid: "sess-1", requestId: "quota-uncertain-1", text: "额度未知原文", expectedGeneration: 1,
    });
    expect(replay).toMatchObject({ status: "uncertain", reason: "quota-exceeded" });
    expect(env.driver.sendCalls).toBe(1);
  });
});
