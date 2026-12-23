/**
 * Steering Room -> Remote Avatar v2 routing regressions.
 *
 * Uses the real host runtime (applyForTest) on an isolated temp dataDir. No real SSH, model or
 * production database is touched: station transport is replaced with a recording blocker and
 * promptSession is stubbed like in tests/delegations.test.ts.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";
import { buildStationTaskPrompt } from "../src/app/station-prompt.ts";
import { decideAvatarEndpointUsability } from "../src/domain/avatar.ts";
import {
  MAX_STEERING_HOPS,
  resolveSteeringRecipients,
  type ProjectMembershipView,
} from "../src/domain/project-governance.ts";
import type { StreamView } from "../src/domain/projects.ts";
import type { TargetDispatchReceipt } from "../src/app/steering-receipts.ts";
import type { StationTaskView } from "../src/domain/runtime-stations.ts";

const OWNER = { actorId: "owner", humanApprovalVerified: true } as const;
const V2_CAPS = {
  workerVersion: "2.1.0",
  protocolVersion: 2,
  capabilities: ["avatarJobs", "persistentSession", "sessionResume", "aclProbe", "mcpBridge", "deferredOnly", "bridgeProfileR2", "answerSignatureVerify"],
  aclSafe: true,
  allowedSids: ["S-1-5-18", "S-1-5-32-544", "S-1-5-21-1-2-3-1001"],
  mcpClientAvailable: true,
  bridgeTool: true,
  bridgeHook: "deferred-only",
  deferredOnly: true,
  inlineBrokerEnabled: false,
} as const;

type Listener = (...args: unknown[]) => unknown;

/** Same minimal fake host ctx as tests/delegations.test.ts: no real host session events. */
function createFakeHostContext() {
  return {
    on(_event: string, _listener: Listener, _options?: unknown): () => void {
      return () => {};
    },
    get(_name: string): unknown {
      return undefined;
    },
    webServer: { register: () => () => {} },
    logger: { info() {}, warn() {}, error() {} },
  };
}

interface PromptCall {
  hostSessionId: string;
  text: string;
  requestId?: string;
  mode?: string;
}

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    try {
      await cleanup.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function expectOk<T>(res: { ok: boolean; data?: T; code?: string; message?: string }, label: string): T {
  if (!res.ok) throw new Error(`${label}: expected ok, got ${String(res.code)} ${String(res.message)}`);
  return res.data as T;
}

interface Seat {
  readonly botId: string;
  readonly membershipId: string;
  readonly sessionUid: string;
  readonly hostSessionId: string;
}

interface Rig {
  readonly handle: SuperfishRuntimeHandle;
  readonly e: SuperfishRuntimeHandle["engine"];
  readonly prompts: PromptCall[];
  readonly stationCalls: unknown[];
  readonly project: { readonly projectId: string; readonly key: string; readonly name: string };
  readonly roomId: string;
  readonly nodeId: string;
  readonly nodeName: string;
  readonly pm: Seat;
  readonly leader: Seat;
}

async function createRig(tag: string): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), `sf-steering-v2-${tag}-`));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }));
  const handle = applyForTest(createFakeHostContext() as never, { dataDir: dir, aiWorkerEnabled: false });
  cleanup.push(() => handle.dispose());
  const e = handle.engine;
  const prompts: PromptCall[] = [];
  (handle.steeringDispatcher as unknown as { promptSession: (p: PromptCall) => Promise<unknown> }).promptSession = async (p) => {
    prompts.push(p);
    return { ok: true, status: "queued", requestId: p.requestId ?? "test-request", hostSessionId: p.hostSessionId };
  };
  // Belt-and-braces: even if a relay path were woken, no test can ever reach a real SSH host.
  const stationCalls: unknown[] = [];
  handle.stationRelay.setTransport({
    async call(call) {
      stationCalls.push(call);
      return { ok: false as const, op: call.op, code: "TEST_TRANSPORT_BLOCKED", message: "tests never touch real SSH" };
    },
  });

  const project = expectOk<{ projectId: string; key: string; name: string }>(
    e.createProject({ name: `V2 路由测试项目-${tag}`, type: "code" }, "owner"), "createProject",
  );
  const stream = expectOk<{ streamId: string }>(
    e.createStream({ projectKey: project.key, name: "实施线", weight: 50, actorId: "owner" }), "createStream",
  );
  const pmBot = expectOk<{ botId: string }>(e.createBot({ name: `路由PM-${tag}`, whenText: "项目统筹" }, "owner"), "pm bot");
  const leaderBot = expectOk<{ botId: string }>(e.createBot({ name: `路由Leader-${tag}`, whenText: "工作线负责" }, "owner"), "leader bot");
  const mkSeat = (
    botId: string,
    hostSessionId: string,
    title: string,
    role: "pm" | "leader",
    streamId?: string,
  ): Seat => {
    const sess = expectOk<{ sessionUid: string }>(
      e.upsertSession({
        host: "dsh",
        sessionId: hostSessionId,
        botId,
        projectId: project.projectId,
        title,
        status: "active",
        skipAutoMatch: true,
      }),
      `upsertSession ${title}`,
    );
    const mem = expectOk<{ membershipId: string }>(
      e.assignProjectRole({
        projectKey: project.key,
        botId,
        role,
        ...(streamId ? { streamId } : {}),
        sessionTitle: title,
        sessionUid: sess.sessionUid,
        assignedBy: "owner",
      }),
      `assignProjectRole ${title}`,
    );
    return { botId, membershipId: mem.membershipId, sessionUid: sess.sessionUid, hostSessionId };
  };
  const pm = mkSeat(pmBot.botId, `host-pm-${tag}`, `PM 会话-${tag}`, "pm");
  const leader = mkSeat(leaderBot.botId, `host-leader-${tag}`, `Leader 会话-${tag}`, "leader", stream.streamId);
  const detail = expectOk<{ steeringRoom?: { roomId: string } | null }>(
    e.getProjectDetail(project.projectId), "getProjectDetail",
  );
  const room = detail.steeringRoom
    ?? expectOk<{ roomId: string }>(e.createRoom(project.projectId, `路由房间-${tag}`, "", "owner"), "createRoom");
  const node = expectOk<{ nodeId: string; name: string }>(
    e.createRuntimeNode({ name: `路由驻点-${tag}`, host: "203.0.113.10", sshUser: "owner" }, "owner"),
    "createRuntimeNode",
  );
  return {
    handle,
    e,
    prompts,
    stationCalls,
    project,
    roomId: room.roomId,
    nodeId: node.nodeId,
    nodeName: node.name,
    pm,
    leader,
  };
}

function roomMessage(rig: Rig, messageId: string) {
  const res = rig.e.getRoomMessage(messageId);
  if (!res.ok || !res.data) throw new Error(`room message missing: ${messageId}`);
  return res.data;
}

function targetsOf(message: { readonly deliveryDetail?: unknown }): TargetDispatchReceipt[] {
  const detail = (message.deliveryDetail ?? {}) as { targets?: unknown };
  return Array.isArray(detail.targets) ? (detail.targets as TargetDispatchReceipt[]) : [];
}

function stationTasksFor(rig: Rig, messageId: string): StationTaskView[] {
  const res = rig.e.listStationTasks({ limit: 500 });
  if (!res.ok) throw new Error(`listStationTasks failed: ${res.code} ${res.message}`);
  return res.data.filter((task) => task.roomMessageId === messageId);
}

async function postAndDispatch(rig: Rig, input: { body: string; mentions?: string[] }) {
  const raw = rig.e.postRoomMessage({
    roomId: rig.roomId,
    actor: "owner",
    kind: "broadcast",
    body: input.body,
    mentions: input.mentions ?? [],
    deliveryStatus: "pending",
    deliveryDetail: { senderOrigin: "human_owner" },
  });
  const data = expectOk<{ messageId: string }>(raw, "postRoomMessage");
  await rig.handle.outbox.flush(raw.effects ?? []);
  return { messageId: data.messageId, message: roomMessage(rig, data.messageId) };
}

async function bindUsableEndpoint(rig: Rig) {
  const bound = rig.handle.avatar.bindEndpoint(OWNER, {
    membershipId: rig.leader.membershipId,
    nodeId: rig.nodeId,
    protocolVersion: 2,
    enabled: true,
    capabilities: V2_CAPS,
  });
  if (!bound.ok) throw new Error(`${bound.code}: ${bound.message}`);
  return bound.data.endpoint;
}

describe("Steering Room remote avatar v2 routing", () => {
  it("usable v2 endpoint: @Leader reaches the local host session with a routing hint and creates no station task", async () => {
    const rig = await createRig("usable");
    const endpoint = await bindUsableEndpoint(rig);
    expect(endpoint.nodeId).toBe(rig.nodeId);
    expect(rig.e.getMembershipRuntimeNode(rig.leader.membershipId)).toBe(rig.nodeId);

    const { messageId, message } = await postAndDispatch(rig, {
      body: "请确认这条推进组消息由本机前台会话处理",
      mentions: [`member:${rig.leader.membershipId}`],
    });

    expect(rig.prompts).toHaveLength(1);
    expect(rig.prompts[0]!.hostSessionId).toBe(rig.leader.hostSessionId);
    const text = rig.prompts[0]!.text;
    expect(text).toContain("推进组路由提示");
    expect(text).toContain(rig.nodeName);
    expect(text).toContain("superfish_remote_avatar");
    expect(text).toContain('action:"dispatch"');
    expect(text).toContain("本机");
    expect(text).toContain("最终可见回复");
    expect(text).toContain("请确认这条推进组消息由本机前台会话处理");

    expect(stationTasksFor(rig, messageId)).toHaveLength(0);
    expect(rig.stationCalls).toHaveLength(0);
    const targets = targetsOf(message);
    expect(targets).toHaveLength(1);
    expect(targets[0]!.membershipId).toBe(rig.leader.membershipId);
    expect(targets[0]!.hostSessionId).toBe(rig.leader.hostSessionId);
    expect(targets[0]!.status).toBe("queued");
    expect(targets[0]!.taskId).toBeUndefined();
    expect(targets[0]!.nodeId).toBeUndefined();
    expect(targets[0]!.remoteState).toBeUndefined();
    expect(message.deliveryStatus).toBe("queued");
  });

  it("legacy v1: runtimeNodeId with zero avatar endpoint history still creates a station task and never prompts local", async () => {
    const rig = await createRig("legacy");
    expect(rig.e.setMembershipRuntimeNode(rig.leader.membershipId, rig.nodeId, "owner").ok).toBe(true);
    const snapshot = rig.handle.avatar.getEndpointRoutingSnapshot(rig.leader.membershipId);
    expect(snapshot.endpoint).toBeNull();
    expect(snapshot.hasAnyEndpoint).toBe(false);

    const { messageId, message } = await postAndDispatch(rig, {
      body: "旧驻点路径验证：纯文字消息",
      mentions: [`member:${rig.leader.membershipId}`],
    });

    expect(rig.prompts).toHaveLength(0);
    const tasks = stationTasksFor(rig, messageId);
    expect(tasks).toHaveLength(1);
    const task = tasks[0]!;
    expect(task.nodeId).toBe(rig.nodeId);
    expect(task.membershipId).toBe(rig.leader.membershipId);
    expect(task.promptText).toContain("旧驻点路径验证：纯文字消息");
    expect(task.promptText).not.toContain("推进组路由提示");
    // Text-only legacy task must not claim images were dropped (station-prompt unconditional line).
    expect(task.promptText).not.toContain("图片附件");
    expect(task.promptText).not.toContain("未随任务传输");
    const found = rig.e.findStationTaskByRoomMembership(messageId, rig.leader.membershipId);
    expect(found?.taskId).toBe(task.taskId);
    expect(rig.stationCalls).toHaveLength(0);
    const targets = targetsOf(message);
    expect(targets).toHaveLength(1);
    expect(targets[0]!.taskId).toBe(task.taskId);
    expect(targets[0]!.nodeId).toBe(rig.nodeId);
    expect(targets[0]!.remoteState).toBe("queued");
    expect(targets[0]!.status).toBe("queued");
  });

  it("replay guard: an existing legacy task is returned as-is even after binding a usable v2 endpoint", async () => {
    const rig = await createRig("replay");
    expect(rig.e.setMembershipRuntimeNode(rig.leader.membershipId, rig.nodeId, "owner").ok).toBe(true);
    const first = await postAndDispatch(rig, {
      body: "先走旧 v1 的任务",
      mentions: [`member:${rig.leader.membershipId}`],
    });
    const before = stationTasksFor(rig, first.messageId);
    expect(before).toHaveLength(1);
    expect(rig.prompts).toHaveLength(0);
    const originalTaskId = before[0]!.taskId;
    expect(targetsOf(first.message)[0]!.taskId).toBe(originalTaskId);

    await bindUsableEndpoint(rig);
    expect(rig.e.getMembershipRuntimeNode(rig.leader.membershipId)).toBe(rig.nodeId);

    const replay = await rig.handle.steeringDispatcher.dispatchSteeringMessage({
      roomId: rig.roomId,
      messageId: first.messageId,
      projectId: rig.project.projectId,
    });
    expect(replay.messageId).toBe(first.messageId);
    expect(replay.status).toBe("queued");
    expect(replay.targets).toHaveLength(1);
    expect(replay.targets[0]!.taskId).toBe(originalTaskId);
    expect(replay.targets[0]!.nodeId).toBe(rig.nodeId);
    expect(replay.targets[0]!.remoteState).toBe("queued");
    expect(rig.prompts).toHaveLength(0);
    expect(stationTasksFor(rig, first.messageId)).toHaveLength(1);
    expect(targetsOf(roomMessage(rig, first.messageId))[0]!.taskId).toBe(originalTaskId);
    expect(rig.stationCalls).toHaveLength(0);

    // A NEW message after binding takes the v2 local route; only the already-persisted task is replayed.
    const second = await postAndDispatch(rig, {
      body: "绑定 v2 之后的新消息",
      mentions: [`member:${rig.leader.membershipId}`],
    });
    expect(rig.prompts).toHaveLength(1);
    expect(rig.prompts[0]!.hostSessionId).toBe(rig.leader.hostSessionId);
    expect(rig.prompts[0]!.text).toContain("推进组路由提示");
    expect(stationTasksFor(rig, second.messageId)).toHaveLength(0);
    expect(stationTasksFor(rig, first.messageId)).toHaveLength(1);
  });

  it("active but unusable endpoint (paused): stays local with the shared usability reason and creates no station task", async () => {
    const rig = await createRig("paused");
    const endpoint = await bindUsableEndpoint(rig);
    const paused = rig.handle.avatar.pauseEndpoint(OWNER, endpoint.endpointId);
    expect(paused.ok).toBe(true);

    const snapshot = rig.handle.avatar.getEndpointRoutingSnapshot(rig.leader.membershipId);
    expect(snapshot.endpoint).not.toBeNull();
    expect(snapshot.hasAnyEndpoint).toBe(true);
    const usability = decideAvatarEndpointUsability(
      { runtimeNodeId: rig.e.getMembershipRuntimeNode(rig.leader.membershipId) },
      snapshot.endpoint,
    );
    expect(usability.ok).toBe(false);
    if (!usability.ok) expect(usability.error.code).toBe("AVATAR_UNAVAILABLE");

    const { messageId, message } = await postAndDispatch(rig, {
      body: "暂停中的远端分身不应劫持本机会话",
      mentions: [`member:${rig.leader.membershipId}`],
    });

    expect(rig.prompts).toHaveLength(1);
    expect(rig.prompts[0]!.hostSessionId).toBe(rig.leader.hostSessionId);
    const text = rig.prompts[0]!.text;
    expect(text).toContain("推进组路由提示");
    expect(text).toContain("不可用");
    expect(text).toContain("尚未启用（enabled=0）");
    expect(text).toContain("AVATAR_UNAVAILABLE");
    expect(text).toContain("请勿回退旧远程驻点");
    expect(text).toContain("本机");
    expect(text).not.toContain('action:"dispatch"');

    expect(stationTasksFor(rig, messageId)).toHaveLength(0);
    expect(rig.stationCalls).toHaveLength(0);
    const targets = targetsOf(message);
    expect(targets).toHaveLength(1);
    expect(targets[0]!.status).toBe("queued");
    expect(targets[0]!.taskId).toBeUndefined();
    expect(targets[0]!.nodeId).toBeUndefined();
    expect(targets[0]!.remoteState).toBeUndefined();
  });

  it("retired-only endpoint history: runtimeNodeId remains set but routing is local with the retired hint", async () => {
    const rig = await createRig("retired");
    const endpoint = await bindUsableEndpoint(rig);
    const retired = rig.handle.avatar.retireEndpoint(OWNER, endpoint.endpointId);
    expect(retired.ok).toBe(true);
    expect(rig.e.getMembershipRuntimeNode(rig.leader.membershipId)).toBe(rig.nodeId);
    const snapshot = rig.handle.avatar.getEndpointRoutingSnapshot(rig.leader.membershipId);
    expect(snapshot.endpoint).toBeNull();
    expect(snapshot.hasAnyEndpoint).toBe(true);

    const { messageId, message } = await postAndDispatch(rig, {
      body: "退役后的消息必须由本机处理",
      mentions: [`member:${rig.leader.membershipId}`],
    });

    expect(rig.prompts).toHaveLength(1);
    expect(rig.prompts[0]!.hostSessionId).toBe(rig.leader.hostSessionId);
    const text = rig.prompts[0]!.text;
    expect(text).toContain("推进组路由提示");
    expect(text).toContain("退役");
    expect(text).toContain("本机");
    expect(text).toContain("请勿回退旧驻点");
    expect(text).toContain("重新绑定");
    expect(text).not.toContain("superfish_remote_avatar");

    expect(stationTasksFor(rig, messageId)).toHaveLength(0);
    expect(rig.stationCalls).toHaveLength(0);
    const targets = targetsOf(message);
    expect(targets).toHaveLength(1);
    expect(targets[0]!.status).toBe("queued");
    expect(targets[0]!.taskId).toBeUndefined();
    expect(targets[0]!.nodeId).toBeUndefined();
    expect(targets[0]!.remoteState).toBeUndefined();
  });

  it("avatar routing lookup errors fail closed: no station task, no local prompt, explicit failed receipt", async () => {
    const rig = await createRig("lookup-error");
    expect(rig.e.setMembershipRuntimeNode(rig.leader.membershipId, rig.nodeId, "owner").ok).toBe(true);
    const original = rig.handle.avatar.getEndpointRoutingSnapshot.bind(rig.handle.avatar);
    (rig.handle.avatar as unknown as { getEndpointRoutingSnapshot: (membershipId: string) => never }).getEndpointRoutingSnapshot = () => {
      throw new Error("injected snapshot failure");
    };
    try {
      const { messageId, message } = await postAndDispatch(rig, {
        body: "查询失败时不能回落旧站",
        mentions: [`member:${rig.leader.membershipId}`],
      });
      expect(rig.prompts).toHaveLength(0);
      expect(stationTasksFor(rig, messageId)).toHaveLength(0);
      expect(rig.stationCalls).toHaveLength(0);
      const targets = targetsOf(message);
      expect(targets).toHaveLength(1);
      expect(targets[0]!.status).toBe("failed");
      expect(targets[0]!.code).toBe("AVATAR_ROUTE_LOOKUP_FAILED");
      expect(targets[0]!.reason).toContain("读取成员远端分身状态失败");
      expect(targets[0]!.reason).toContain("不会改走旧远程路径");
      expect(targets[0]!.taskId).toBeUndefined();
    } finally {
      (rig.handle.avatar as unknown as { getEndpointRoutingSnapshot: typeof original }).getEndpointRoutingSnapshot = original;
    }
  });

  it("buildStationTaskPrompt only mentions image attachments when attachmentCount > 0", () => {
    const base = {
      bot: null,
      botId: "bot-station-prompt",
      botName: "旧站提示测试BOT",
      role: "leader",
      nodeName: "旧站提示测试驻点",
      project: { projectId: "prj_test", key: "sp-test", name: "旧站提示测试项目" },
      roomId: "rm_test",
      threadId: "msg_test",
      effectiveHop: 0,
      maxHops: 2,
      sender: { actor: "owner", kind: "broadcast", senderKind: "human" },
      body: "这是一条纯文字消息",
    } as const;
    const plain = buildStationTaskPrompt({ ...base, attachmentCount: 0 });
    expect(plain).toContain("这是一条纯文字消息");
    expect(plain).not.toContain("图片");
    expect(plain).not.toContain("图片附件");
    expect(plain).not.toContain("未随任务传输");

    const withImages = buildStationTaskPrompt({ ...base, attachmentCount: 2 });
    expect(withImages).toContain("2 个图片附件");
    expect(withImages).toContain("未随本任务传输");
    expect(withImages).not.toContain("原消息中的图片附件未随任务传输");
  });

  it("recipient semantics: human without @ targets only PM; explicit @member targets the Leader", async () => {
    const rig = await createRig("recipients");
    const memberships = expectOk<readonly ProjectMembershipView[]>(
      rig.e.listProjectMemberships(rig.project.projectId), "listProjectMemberships",
    );
    const detail = expectOk<{ streams: readonly StreamView[] }>(
      rig.e.getProjectDetail(rig.project.projectId), "getProjectDetail",
    );
    expect(memberships.map((m) => m.membershipId).sort()).toEqual([rig.pm.membershipId, rig.leader.membershipId].sort());

    const noMention = resolveSteeringRecipients({
      senderKind: "human",
      explicitMentions: [],
      body: "请汇报项目进度",
      hopCount: 0,
      memberships,
      streams: detail.streams,
      maxHops: MAX_STEERING_HOPS,
    });
    expect(noMention.targets.map((t) => t.membershipId)).toEqual([rig.pm.membershipId]);
    expect(noMention.targets[0]!.matchedBy).toBe("default_pm");

    const atLeader = resolveSteeringRecipients({
      senderKind: "human",
      explicitMentions: [`member:${rig.leader.membershipId}`],
      body: "请负责人确认一下",
      hopCount: 0,
      memberships,
      streams: detail.streams,
      maxHops: MAX_STEERING_HOPS,
    });
    expect(atLeader.targets.map((t) => t.membershipId)).toEqual([rig.leader.membershipId]);
    expect(atLeader.targets[0]!.matchedBy).toBe(`member:${rig.leader.membershipId}`);

    // Plain local path (no runtimeNodeId, no endpoint) is unchanged and carries no avatar hint.
    const local = await postAndDispatch(rig, { body: "无 @ 的本地消息" });
    expect(rig.prompts).toHaveLength(1);
    expect(rig.prompts[0]!.hostSessionId).toBe(rig.pm.hostSessionId);
    expect(rig.prompts[0]!.text).not.toContain("推进组路由提示");
    expect(stationTasksFor(rig, local.messageId)).toHaveLength(0);
  });
});
