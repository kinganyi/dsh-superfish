/**
 * Pure session-membership kernel tests (`tests/session-membership.test.ts`).
 *
 * Locks the single exact-membership rule shared by the steering speech gate and
 * `LibraryService.forSession`:
 *  - exact sessionUid (or host-only when no sessionUid is supplied) + active + project/BOT;
 *  - unique hit only (0 or >1 -> null); NEVER a same-BOT seat fallback;
 *  - short host session display code;
 *  - display-only room message member resolution (system / shadow / legacy rules).
 */
import { describe, expect, it } from "vitest";
import {
  matchActiveSessionMembership,
  resolveRoomMessageMember,
  shortHostSessionId,
  type RoomMessageSpeakerLike,
  type SessionMembershipLike,
} from "../src/domain/session-membership.ts";

type TestStatus = "active" | "inactive" | "paused" | string;

interface TestMembership extends SessionMembershipLike {
  readonly membershipId: string;
  readonly projectId: string;
  readonly botId: string;
  readonly sessionUid: string | null;
  readonly hostSessionId: string | null;
  readonly status: TestStatus;
  readonly role: "pm" | "leader" | "worker";
  readonly streamId: string | null;
  readonly streamName: string | null;
  readonly botName: string;
}

function seat(overrides: Partial<TestMembership> & Pick<TestMembership, "membershipId">): TestMembership {
  return {
    membershipId: overrides.membershipId,
    projectId: overrides.projectId ?? "prj_alpha",
    botId: overrides.botId ?? "bot_shared",
    sessionUid: overrides.sessionUid === undefined ? `ses_${overrides.membershipId}` : overrides.sessionUid,
    hostSessionId: overrides.hostSessionId === undefined ? `session-${overrides.membershipId}-0000` : overrides.hostSessionId,
    status: overrides.status ?? "active",
    role: overrides.role ?? "worker",
    streamId: overrides.streamId ?? "str_alpha",
    streamName: overrides.streamName ?? "研发线",
    botName: overrides.botName ?? "共享 BOT",
  };
}

function sameBotSeats(): TestMembership[] {
  return [
    seat({ membershipId: "pm", role: "pm", sessionUid: "ses_pm", hostSessionId: "session-pm-1111", botName: "共享旗舰 BOT" }),
    seat({ membershipId: "leader", role: "leader", sessionUid: "ses_leader", hostSessionId: "session-leader-2222", botName: "共享旗舰 BOT" }),
    seat({ membershipId: "worker", role: "worker", sessionUid: "ses_worker", hostSessionId: "session-worker-3333", botName: "共享旗舰 BOT" }),
  ];
}

const baseQuery = { projectId: "prj_alpha", botId: "bot_shared" } as const;

describe("matchActiveSessionMembership", () => {
  it("matches the exact active seat when one BOT owns several seats; never guesses a same-BOT seat", () => {
    const memberships = sameBotSeats();
    expect(matchActiveSessionMembership(memberships, { ...baseQuery, sessionUid: "ses_pm" })?.membershipId).toBe("pm");
    expect(matchActiveSessionMembership(memberships, { ...baseQuery, sessionUid: "ses_leader" })?.membershipId).toBe("leader");
    expect(matchActiveSessionMembership(memberships, { ...baseQuery, sessionUid: "ses_worker" })?.membershipId).toBe("worker");

    // Shadow/casual session sharing the same botId: no exact seat, so strictly null.
    expect(matchActiveSessionMembership(memberships, {
      ...baseQuery,
      sessionUid: "ses_shadow",
      hostSessionId: "session-shadow-4444",
    })).toBeNull();
    expect(matchActiveSessionMembership(memberships, { ...baseQuery, sessionUid: "ses_shadow" })).toBeNull();
    // BOT + project alone can never select a seat.
    expect(matchActiveSessionMembership(memberships, baseQuery)).toBeNull();
    expect(matchActiveSessionMembership(memberships, { ...baseQuery, sessionUid: null, hostSessionId: "" })).toBeNull();
  });

  it("requires active status, matching project and matching BOT when supplied", () => {
    const active = seat({ membershipId: "active", sessionUid: "ses_x", hostSessionId: "session-x-1234" });
    expect(matchActiveSessionMembership([active], { ...baseQuery, sessionUid: "ses_x" })?.membershipId).toBe("active");
    // Project and BOT filters are optional individually, but a supplied mismatch always rejects.
    expect(matchActiveSessionMembership([active], { sessionUid: "ses_x" })?.membershipId).toBe("active");
    expect(matchActiveSessionMembership([active], { projectId: "prj_beta", sessionUid: "ses_x" })).toBeNull();
    expect(matchActiveSessionMembership([active], { botId: "bot_other", sessionUid: "ses_x" })).toBeNull();
    expect(matchActiveSessionMembership([active], { ...baseQuery, sessionUid: "ses_x", hostSessionId: "session-other-9999" })).toBeNull();

    for (const status of ["inactive", "paused", "closed", "ACTIVE", ""] as const) {
      const inactive = seat({ membershipId: "inactive", sessionUid: "ses_x", status });
      expect(matchActiveSessionMembership([inactive], { ...baseQuery, sessionUid: "ses_x" })).toBeNull();
    }
  });

  it("allows an exact hostSessionId-only match only when no sessionUid was supplied", () => {
    const memberships = sameBotSeats();
    expect(matchActiveSessionMembership(memberships, {
      ...baseQuery,
      hostSessionId: "session-leader-2222",
    })?.membershipId).toBe("leader");
    expect(matchActiveSessionMembership(memberships, {
      ...baseQuery,
      sessionUid: null,
      hostSessionId: "session-leader-2222",
    })?.membershipId).toBe("leader");
    expect(matchActiveSessionMembership(memberships, {
      ...baseQuery,
      sessionUid: "  ",
      hostSessionId: "session-pm-1111",
    })?.membershipId).toBe("pm");

    // With a supplied sessionUid, a hostSessionId belonging to another seat cannot override it.
    expect(matchActiveSessionMembership(memberships, {
      ...baseQuery,
      sessionUid: "ses_leader",
      hostSessionId: "session-pm-1111",
    })).toBeNull();
    // Host-only mismatch -> null; no botId fallback.
    expect(matchActiveSessionMembership(memberships, {
      ...baseQuery,
      hostSessionId: "session-shadow-4444",
    })).toBeNull();

    // A legacy seat without hostSessionId still matches by exact sessionUid when host id is supplied.
    const legacy = seat({ membershipId: "legacy", sessionUid: "ses_legacy", hostSessionId: null });
    expect(matchActiveSessionMembership([legacy], {
      ...baseQuery,
      sessionUid: "ses_legacy",
      hostSessionId: "session-legacy-new",
    })?.membershipId).toBe("legacy");
  });

  it("returns null for every ambiguous multi-hit case", () => {
    // Dirty data: one session bound to two active seats (e.g. PM + worker) -> ambiguous.
    const duplicateSession = [
      seat({ membershipId: "pm", role: "pm", sessionUid: "ses_dup", hostSessionId: "session-dup-1111" }),
      seat({ membershipId: "worker", role: "worker", sessionUid: "ses_dup", hostSessionId: "session-dup-1111" }),
    ];
    expect(matchActiveSessionMembership(duplicateSession, { ...baseQuery, sessionUid: "ses_dup" })).toBeNull();
    expect(matchActiveSessionMembership(duplicateSession, { ...baseQuery, sessionUid: "ses_dup", hostSessionId: "session-dup-1111" })).toBeNull();
    expect(matchActiveSessionMembership(duplicateSession, { hostSessionId: "session-dup-1111" })).toBeNull();

    // Duplicate host id across seats also stays ambiguous in host-only mode.
    const duplicateHost = [
      seat({ membershipId: "a", sessionUid: "ses_a", hostSessionId: "session-shared-9999" }),
      seat({ membershipId: "b", sessionUid: "ses_b", hostSessionId: "session-shared-9999" }),
    ];
    expect(matchActiveSessionMembership(duplicateHost, { hostSessionId: "session-shared-9999" })).toBeNull();
    // ... but an exact sessionUid disambiguates the matching seat.
    expect(matchActiveSessionMembership(duplicateHost, { sessionUid: "ses_b", hostSessionId: "session-shared-9999" })?.membershipId).toBe("b");

    // Inactive duplicates are ignored; the single active match wins.
    const withInactive = [
      seat({ membershipId: "old", sessionUid: "ses_x", status: "inactive" }),
      seat({ membershipId: "current", sessionUid: "ses_x", status: "active" }),
    ];
    expect(matchActiveSessionMembership(withInactive, { sessionUid: "ses_x" })?.membershipId).toBe("current");
  });
});

describe("shortHostSessionId", () => {
  it("derives a stable short code from host / internal session ids", () => {
    expect(shortHostSessionId("session-f5a28e0e-55a7-4c3b-9a10-0123456789ab")).toBe("f5a28e0e");
    expect(shortHostSessionId("SESSION-F5A28E0E-55A7-4C3B-9A10-0123456789AB")).toBe("f5a28e0e");
    expect(shortHostSessionId("  session-f5a28e0e-55a7-4c3b  ")).toBe("f5a28e0e");
    expect(shortHostSessionId("f5a28e0e-55a7-4c3b-9a10-0123456789ab")).toBe("f5a28e0e");
    expect(shortHostSessionId("ses_01MA6FZB")).toBe("01MA6FZB");
    expect(shortHostSessionId("ses_01M9Q87ABCDEFGH")).toBe("ABCDEFGH");
    expect(shortHostSessionId("session-1")).toBe("1");
    expect(shortHostSessionId(null)).toBe("");
    expect(shortHostSessionId(undefined)).toBe("");
    expect(shortHostSessionId("")).toBe("");
    expect(shortHostSessionId("   ")).toBe("");
  });
});

describe("resolveRoomMessageMember (display-only)", () => {
  const memberships = sameBotSeats();
  const message = (overrides: Partial<RoomMessageSpeakerLike> = {}): RoomMessageSpeakerLike => ({
    sessionUid: "ses_shadow",
    botId: "bot_shared",
    botName: "共享旗舰 BOT",
    actor: "共享旗舰 BOT（驻点复测）",
    ...overrides,
  });

  it("never borrows a same-BOT seat for a shadow sessionUid or a BOT mismatch", () => {
    const shadow = resolveRoomMessageMember(message(), memberships, { projectId: "prj_alpha" });
    expect(shadow.member).toBeNull();
    expect(shadow.basis).toBe("none");

    const mismatch = resolveRoomMessageMember(message({ sessionUid: "ses_leader", botId: "bot_other" }), memberships);
    expect(mismatch.member).toBeNull();
    expect(mismatch.basis).toBe("none");

    const exactLeader = resolveRoomMessageMember(message({ sessionUid: "ses_leader", actor: "真实负责人" }), memberships);
    expect(exactLeader.member?.membershipId).toBe("leader");
    expect(exactLeader.basis).toBe("session_exact");
  });

  it("gives system messages no member badge even when sessionUid matches", () => {
    const system = resolveRoomMessageMember(
      message({ sessionUid: "ses_worker", deliveryDetail: { senderOrigin: "system" } }),
      memberships,
    );
    expect(system.member).toBeNull();
    expect(system.basis).toBe("system");
  });

  it("allows the legacy no-sessionUid fallback only for a unique active same-BOT seat", () => {
    const ambiguous = resolveRoomMessageMember(message({ sessionUid: null }), memberships, { projectId: "prj_alpha" });
    expect(ambiguous.member).toBeNull();
    expect(ambiguous.basis).toBe("none");

    const unique = [
      ...memberships,
      seat({ membershipId: "solo", botId: "bot_solo", sessionUid: "ses_solo", hostSessionId: "session-solo-8888", botName: "独苗 BOT" }),
    ];
    const matched = resolveRoomMessageMember(
      message({ sessionUid: null, botId: "bot_solo", botName: "独苗 BOT" }),
      unique,
      { projectId: "prj_alpha" },
    );
    expect(matched.member?.membershipId).toBe("solo");
    expect(matched.basis).toBe("legacy_bot_unique");

    // A unique seat in ANOTHER project must not be borrowed when a project filter is supplied.
    expect(resolveRoomMessageMember(
      message({ sessionUid: null, botId: "bot_solo" }),
      unique,
      { projectId: "prj_beta" },
    ).member).toBeNull();
    // No sessionUid and no botId -> nothing.
    expect(resolveRoomMessageMember(message({ sessionUid: null, botId: null }), unique).member).toBeNull();
    // Inactive seats never count toward the unique legacy match.
    const inactiveOnly = resolveRoomMessageMember(
      message({ sessionUid: null, botId: "bot_retired" }),
      [seat({ membershipId: "old", botId: "bot_retired", sessionUid: null, status: "inactive" })],
    );
    expect(inactiveOnly.member).toBeNull();
  });
});
