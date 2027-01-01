// @vitest-environment jsdom
/**
 * Roster binding / short session id view regressions (deleted classic ChatMessage,
 * SteeringConsole and speaker tests retired with the classic shell in Phase 3).
 */
import { describe, expect, it } from "vitest";
import type { ProjectMembershipDto } from "../src/client/api.ts";
import {
  deriveRebindCandidateView,
  deriveRosterRowView,
  deriveSessionBinding,
  describeSeatReplacement,
  findOccupiedSeat,
  sessionOptionHint,
  sessionOptionLabel,
} from "../src/client/pages/projects/rosterView.ts";
import { shortHostSessionId } from "../src/domain/session-membership.ts";

const PM_HOST = "session-82ea934e-0000-4000-8000-000000000001";
const LEADER_HOST = "session-f5a28e0e-55a7-4c3b-9a10-0123456789ab";
const LEADER_UID = "ses_leader";
const PM_UID = "ses_pm";
const SHADOW_UID = "ses_shadow";
const SHARED_BOT = "bot_shared";
const ACTOR = "超级肥鱼（本机 lead · 驻点复测）";

function makeMembership(overrides: Partial<ProjectMembershipDto> & Pick<ProjectMembershipDto, "membershipId">): ProjectMembershipDto {
  return {
    membershipId: overrides.membershipId,
    projectId: "prj_1",
    streamId: null,
    streamName: null,
    botId: SHARED_BOT,
    botName: "超级肥鱼",
    role: "worker",
    sessionUid: `ses_${overrides.membershipId}`,
    hostSessionId: `session-${overrides.membershipId}-0000-4000-8000-000000000000`,
    sessionTitle: "同名会话",
    sessionStatus: "active",
    presetId: "standard",
    title: "成员",
    status: "active",
    assignedBy: "owner",
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

function seats(): ProjectMembershipDto[] {
  return [
    makeMembership({
      membershipId: "pm-seat",
      role: "pm",
      sessionUid: PM_UID,
      hostSessionId: PM_HOST,
      sessionTitle: "czhy-外驻",
      presetId: "super-agent-pm",
      title: "项目经理",
    }),
    makeMembership({
      membershipId: "leader-seat",
      role: "leader",
      streamId: "str_rd",
      streamName: "研发线",
      sessionUid: LEADER_UID,
      hostSessionId: LEADER_HOST,
      sessionTitle: "czhy-外驻",
      title: "研发线负责人",
    }),
  ];
}

describe("short session ids & roster binding views", () => {
  it("shortHostSessionId returns 8-char codes and '' for empty input", () => {
    expect(shortHostSessionId(LEADER_HOST)).toBe("f5a28e0e");
    expect(shortHostSessionId("ses_01MA2BJRXYZ")).toBe("A2BJRXYZ");
    expect(shortHostSessionId(null)).toBe("");
    expect(shortHostSessionId("")).toBe("");
  });

  it("deriveRosterRowView adds sessionShortId while keeping the old fields", () => {
    const view = deriveRosterRowView(seats()[1]!);
    expect(view.sessionShortId).toBe("f5a28e0e");
    expect(view.sessionLabel).toBe("czhy-外驻");
    expect(view.roleLabel).toBe("负责人");
    expect(view.streamLabel).toBe("研发线");
    expect(view.sessionBound).toBe(true);
  });

  it("deriveSessionBinding distinguishes a bound seat from an ordinary unbound session", () => {
    expect(deriveSessionBinding(LEADER_UID, seats())).toMatchObject({
      bound: true,
      role: "leader",
      roleLabel: "负责人",
      streamName: "研发线",
      label: "已绑定：负责人 · 研发线",
    });
    expect(deriveSessionBinding(SHADOW_UID, seats())).toMatchObject({
      bound: false,
      label: "普通会话 · 未绑定岗位",
    });
    expect(deriveSessionBinding(null, seats()).label).toBe("普通会话 · 未绑定岗位");
  });

  it("option label carries the short code; hint carries binding state and full session id", () => {
    const session = {
      sessionId: LEADER_HOST,
      sessionUid: SHADOW_UID,
      title: "czhy-外驻",
      status: "idle",
      botName: "超级肥鱼",
      projectKey: "czhy",
    };
    expect(sessionOptionLabel(session)).toBe("czhy-外驻 · idle · #f5a28e0e");
    expect(sessionOptionLabel({ ...session, sessionId: "session-82ea934e-0000-4000-8000-000000000001" })).toContain("#82ea934e");
    const hint = sessionOptionHint(session, seats());
    expect(hint).toContain("普通会话 · 未绑定岗位");
    expect(hint).toContain(LEADER_HOST);
    expect(sessionOptionHint({ ...session, sessionUid: LEADER_UID }, seats())).toContain("已绑定：负责人 · 研发线");
  });

  it("rebind candidates keep the current seat selectable, mark unbound sessions, and block seats of other active roles", () => {
    const [pm, leader] = seats();
    const base = { title: "同名会话", status: "idle", botName: "超级肥鱼", projectKey: "czhy" };
    const current = deriveRebindCandidateView({ ...base, sessionId: LEADER_HOST, sessionUid: LEADER_UID }, leader!, seats());
    expect(current).toMatchObject({ isCurrent: true, blocked: false, disabled: false });
    expect(current.hint).toContain("当前绑定");

    const ordinary = deriveRebindCandidateView({ ...base, sessionId: "session-abcdef12-0000-4000-8000-000000000000", sessionUid: SHADOW_UID }, leader!, seats());
    expect(ordinary).toMatchObject({ isCurrent: false, blocked: false, disabled: false });
    expect(ordinary.hint).toContain("普通会话 · 未绑定岗位");

    const otherSeat = deriveRebindCandidateView({ ...base, sessionId: PM_HOST, sessionUid: PM_UID }, leader!, seats());
    expect(otherSeat).toMatchObject({ isCurrent: false, blocked: true, disabled: true });
    expect(otherSeat.hint).toContain("已绑定其他岗位");
    expect(otherSeat.hint).toContain("项目经理");
    expect(pm).toBeTruthy();
  });

  it("slot occupancy and replacement warning list the old session's short code and the runtime-location semantics", () => {
    const occupied = findOccupiedSeat(seats(), { role: "pm", botId: SHARED_BOT, streamId: "" });
    expect(occupied?.membershipId).toBe("pm-seat");
    expect(findOccupiedSeat(seats(), { role: "leader", botId: SHARED_BOT, streamId: "str_rd" })?.membershipId).toBe("leader-seat");
    expect(findOccupiedSeat(seats(), { role: "leader", botId: SHARED_BOT, streamId: "str_other" })).toBeNull();
    expect(findOccupiedSeat(seats(), { role: "", botId: SHARED_BOT, streamId: "" })).toBeNull();
    expect(findOccupiedSeat(seats(), { role: "worker", botId: SHARED_BOT, streamId: "" })).toBeNull();

    const warning = describeSeatReplacement(seats()[1]!);
    expect(warning).toContain("将替换当前负责人");
    expect(warning).toContain("#f5a28e0e");
    expect(warning).toContain("旧会话将退役并归档");
    expect(warning).toContain("岗位的运行位置保留在该席位");
    expect(warning).toContain("新会话继承该运行位置");
  });
});
