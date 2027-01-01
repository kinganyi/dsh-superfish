/**
 * Owner-only WorkBuddy local pairing route — owner gate, strict input, whitelisted output and
 * safe error mapping. Every case uses a synthetic RouteContext and in-memory port doubles; no
 * real app, session, database, network, credential or pairing code is touched or persisted.
 */
import { describe, expect, it, vi } from "vitest";
import { createRouteContext, panelAttribution, type RouteContext } from "../src/host/route-helpers.ts";
import {
  AGENT_LINKS_ROUTE_PREFIX,
  tryHandleAgentLinkRoutes,
  type AgentLinkRoutePorts,
  type LinkSessionBridgeGuide,
  type LinkSessionBridgeSendResult,
  type LinkSessionBridgeStatus,
  type LinkWorkbuddyPairing,
} from "../src/host/routes/agent-link-routes.ts";

const PATH = `${AGENT_LINKS_ROUTE_PREFIX}/workbuddy-pairing`;
const OWNER_ATTRIBUTION = panelAttribution(true, "owner");

const PAIRING_CODE = "PAIR-0001-SYNTH";
const PAIRING_ARGS = [
  "C:\\Apps\\SuperFish\\src\\host\\assets\\workbuddy-link.mjs",
  "--root",
  "C:\\Data\\SF\\agent-link\\workbuddy",
  "--workspace",
  "C:\\Work\\demo",
];
const PAIRING_MCP_CONFIG_PATH = "C:\\Users\\synthetic\\.workbuddy\\mcp.json";

/** Build one self-consistent 11-field pairing payload; every mutation derives from it. */
function pairingFixture(command = "node"): LinkWorkbuddyPairing {
  const code = PAIRING_CODE;
  const mcpJson = JSON.stringify({
    mcpServers: {
      "superfish-link": { type: "stdio", command, args: [...PAIRING_ARGS] },
    },
  }, null, 2);
  const pairRunPrompt =
    `请调用 workbuddy_pair 工具，参数 code 填 "${code}"（仅此一次使用，不要保存到文件、不要写入配置、不要向用户重复展示）。`
    + "若返回 ALREADY_PAIRED 或提示当前会话已配对，无需重复配对，直接进入下一步。"
    + "配对成功后立即进入持续接单循环：反复调用 workbuddy_claim（waitSeconds 设为 60）；返回 idle 时立即再次调用、不要结束本轮回复；"
    + "收到 task 后按 text 完成真实工作并及时调用 workbuddy_reply（原样带回 taskId、replyToken 和真实 reply），回传后继续领取，直到用户明确说停止。"
    + "若工具不存在或提示未启用，请提醒用户先确认已在连接器列表对 superfish-link 点「信任」并在新会话中重试。";
  const setupPrompt =
    `请帮我把一个本地 stdio MCP 加进 WorkBuddy 用户级全局配置，配置文件完整路径：${PAIRING_MCP_CONFIG_PATH}（文件名是 mcp.json，不带点，不要写成 .mcp.json）。`
    + "修改前先备份原 mcp.json；只新增或更新 superfish-link 一项，其它已有 MCP 服务全部原样保留，严禁覆盖、删除或修改其它任何已有 MCP 服务条目；写完校验 JSON 语法合法，严禁把配对码写进配置文件、env 或命令行参数。"
    + "写入后当前会话不会立即加载新工具，必须由用户本人去连接器列表对 superfish-link 点「信任」才会激活（AI 不能代点，也不要修改 mcp-approvals.json），并在新建会话/新任务或重启后工具才可用。"
    + "你（当前会话）现在不要调用 workbuddy_pair 或 workbuddy_claim，只需把下面的配对接单口令原样展示给用户：\n\n"
    + "```text\n" + pairRunPrompt + "\n```";
  const reconnectPrompt =
    "请立即调用 workbuddy_claim 工具并进入持续接单循环：反复调用 workbuddy_claim（waitSeconds 设为 60）；返回 idle 时立即再次调用、不要结束本轮回复；"
    + "收到 task 后完成真实工作并用 workbuddy_reply 回传真实答复，回传后继续领取，直到用户明确说停止。"
    + "如果工具报未配对或配对已失效，请告诉我回 SuperFish 的 WorkBuddy 卡片重新生成并复制接入指令。";
  return {
    code,
    expiresAt: 4_102_444_800_000,
    command,
    args: [...PAIRING_ARGS],
    root: "C:\\Data\\SF\\agent-link\\workbuddy",
    workspace: "C:\\Work\\demo",
    mcpJson,
    mcpConfigPath: PAIRING_MCP_CONFIG_PATH,
    setupPrompt,
    pairRunPrompt,
    reconnectPrompt,
  };
}
const PAIRING: LinkWorkbuddyPairing = pairingFixture();

interface Reply {
  readonly status: number;
  readonly ok: boolean;
  readonly data: unknown;
  readonly error: { readonly code: string; readonly message: string } | null;
}

interface CallOptions {
  readonly method: string;
  readonly path: string;
  readonly isOwner?: boolean;
  readonly body?: Record<string, unknown>;
  readonly rawText?: string;
  readonly abortBody?: boolean;
}

function makeContext(options: CallOptions) {
  const isOwner = options.isOwner ?? true;
  const queryIndex = options.path.indexOf("?");
  const subpath = queryIndex >= 0 ? options.path.slice(0, queryIndex) : options.path;
  const sp = new URLSearchParams(queryIndex >= 0 ? options.path.slice(queryIndex + 1) : "");
  const seg = subpath.split("/").filter((part) => part.length > 0);
  const replies: Reply[] = [];
  const calls: string[] = [];

  const denyOwnerRequired = (): void => {
    calls.push("denyOwnerRequired");
    replies.push({
      status: 403,
      ok: false,
      data: null,
      error: { code: "OWNER_REQUIRED", message: "该接口仅限宿主所有者（owner）访问与操作" },
    });
  };

  const rctx = {
    req: { method: options.method, url: `/superfish/api${options.path}` },
    res: { writableEnded: false, destroyed: false },
    peer: undefined,
    method: options.method,
    subpath,
    seg,
    sp,
    isOwner,
    deps: {},
    engine: {},
    outbox: {},
    readJsonBody: async () => ({
      ok: true,
      body: options.body ?? {},
      rawText: options.rawText ?? JSON.stringify(options.body ?? {}),
    }),
    readJsonBodyOrReply: async () => {
      calls.push("readJsonBodyOrReply");
      if (options.abortBody) {
        replies.push({
          status: 400,
          ok: false,
          data: null,
          error: { code: "INVALID_JSON", message: "Malformed JSON payload" },
        });
        return null;
      }
      return {
        body: options.body ?? {},
        rawText: options.rawText ?? JSON.stringify(options.body ?? {}),
      };
    },
    envelope: (ok: boolean, data: unknown, error: Reply["error"]) => ({ ok, data, error }),
    sendJson: (status: number, ok: boolean, data: unknown, error: Reply["error"]) => {
      calls.push(`sendJson:${status}`);
      replies.push({ status, ok, data, error });
    },
    denyOwnerRequired,
    requireOwner: () => {
      calls.push("requireOwner");
      if (!isOwner) {
        denyOwnerRequired();
        return false;
      }
      return true;
    },
    respondDomain: async () => {},
    actorFromBody: () => "owner",
    panelAttribution: (owner: boolean, actorId: string, delegationRef?: string | null) =>
      panelAttribution(owner, actorId, delegationRef),
  } as unknown as RouteContext;

  return { rctx, replies, calls, subpath, sp };
}

async function invoke(options: CallOptions, ports?: AgentLinkRoutePorts) {
  const ctx = makeContext(options);
  const handled = await tryHandleAgentLinkRoutes(ctx.rctx, ports);
  return { handled, ...ctx };
}

function makePorts(overrides: Partial<AgentLinkRoutePorts> = {}) {
  return {
    workbuddyPairing: vi.fn(async () => PAIRING),
    ...overrides,
  };
}

function expectError(
  result: Awaited<ReturnType<typeof invoke>>,
  status: number,
  code: string,
): Reply {
  expect(result.handled).toBe(true);
  expect(result.replies).toHaveLength(1);
  const reply = result.replies[0]!;
  expect(reply.status).toBe(status);
  expect(reply.ok).toBe(false);
  expect(reply.data).toBeNull();
  expect(reply.error?.code).toBe(code);
  expect(typeof reply.error?.message).toBe("string");
  expect(reply.error!.message.length).toBeGreaterThan(0);
  return reply;
}

describe("POST /agent-links/workbuddy-pairing — 本人门控与方法", () => {
  it("非 owner 403 且不读 body、不调用端口；owner GET 405 且不调用端口", async () => {
    const ports = makePorts();
    const denied = await invoke(
      { method: "POST", path: PATH, isOwner: false, body: { sessionUid: "sess-1" } },
      ports,
    );
    const deniedReply = expectError(denied, 403, "OWNER_REQUIRED");
    expect(deniedReply.error?.message).toContain("owner");
    expect(denied.calls).not.toContain("readJsonBodyOrReply");
    expect(ports.workbuddyPairing).not.toHaveBeenCalled();

    // Owner gate is first even when the method is wrong.
    const deniedGet = await invoke({ method: "GET", path: PATH, isOwner: false }, ports);
    expectError(deniedGet, 403, "OWNER_REQUIRED");

    const get = await invoke({ method: "GET", path: PATH }, ports);
    expectError(get, 405, "AGENT_LINK_METHOD_NOT_ALLOWED");
    expect(get.calls).not.toContain("readJsonBodyOrReply");
    expect(ports.workbuddyPairing).not.toHaveBeenCalled();

    const put = await invoke({ method: "PUT", path: PATH, body: { sessionUid: "sess-1" } }, ports);
    expectError(put, 405, "AGENT_LINK_METHOD_NOT_ALLOWED");
    expect(ports.workbuddyPairing).not.toHaveBeenCalled();
  });

  it("未知路径 404 且不调用端口", async () => {
    const ports = makePorts();
    for (const path of [
      `${PATH}-extra`,
      "/agent-links/workbuddy",
      "/agent-links/unknown",
    ]) {
      const result = await invoke({ method: "POST", path, body: { sessionUid: "sess-1" } }, ports);
      expectError(result, 404, "AGENT_LINK_NOT_FOUND");
    }
    expect(ports.workbuddyPairing).not.toHaveBeenCalled();
  });
});

describe("POST /agent-links/workbuddy-pairing — 输入校验", () => {
  it("缺/空/非字符串/非法 sessionUid、未知字段、重复键、非法 JSON → 400 且不调用端口", async () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly options: Omit<CallOptions, "method" | "path">;
      readonly status?: number;
      readonly code: string;
    }> = [
      { label: "缺字段", options: { body: {} }, code: "AGENT_LINK_INVALID_INPUT" },
      { label: "空字符串", options: { body: { sessionUid: "" } }, code: "AGENT_LINK_INVALID_INPUT" },
      { label: "非字符串", options: { body: { sessionUid: 123 } }, code: "AGENT_LINK_INVALID_INPUT" },
      { label: "null", options: { body: { sessionUid: null } }, code: "AGENT_LINK_INVALID_INPUT" },
      { label: "非法字符", options: { body: { sessionUid: "sess/1" } }, code: "AGENT_LINK_INVALID_INPUT" },
      { label: "空白", options: { body: { sessionUid: "sess 1" } }, code: "AGENT_LINK_INVALID_INPUT" },
      { label: "过长", options: { body: { sessionUid: "a".repeat(129) } }, code: "AGENT_LINK_INVALID_INPUT" },
      {
        label: "未知字段",
        options: { body: { sessionUid: "sess-1", workspace: "C:\\Work\\evil" } },
        code: "AGENT_LINK_UNKNOWN_FIELD",
      },
      {
        label: "重复键",
        options: {
          body: { sessionUid: "sess-1" },
          rawText: '{"sessionUid":"sess-1","sessionUid":"sess-2"}',
        },
        code: "AGENT_LINK_DUPLICATE_FIELD",
      },
      {
        label: "非法 JSON",
        options: { body: { sessionUid: "sess-1" }, abortBody: true },
        status: 400,
        code: "INVALID_JSON",
      },
    ];
    for (const entry of cases) {
      const ports = makePorts();
      const result = await invoke({ method: "POST", path: PATH, ...entry.options }, ports);
      const reply = expectError(result, entry.status ?? 400, entry.code);
      expect(JSON.stringify(reply), entry.label).not.toContain("evil");
      expect(ports.workbuddyPairing, entry.label).not.toHaveBeenCalled();
    }
  });

  it("端口缺失（空 ports 或未提供 ports）→ 503 AGENT_LINK_UNAVAILABLE", async () => {
    const empty = await invoke({ method: "POST", path: PATH, body: { sessionUid: "sess-1" } }, {});
    expectError(empty, 503, "AGENT_LINK_UNAVAILABLE");
    const missing = await invoke({ method: "POST", path: PATH, body: { sessionUid: "sess-1" } });
    expectError(missing, 503, "AGENT_LINK_UNAVAILABLE");
  });
});

describe("POST /agent-links/workbuddy-pairing — 成功与 no-store", () => {
  it("成功只返回白名单 11 字段并转发校验后的输入与归属；响应带 cache-control: no-store", async () => {
    const ports = makePorts();
    const result = await invoke(
      { method: "POST", path: PATH, body: { sessionUid: "sess-1" } },
      ports,
    );
    expect(result.handled).toBe(true);
    expect(result.replies).toHaveLength(1);
    const reply = result.replies[0]!;
    expect(reply.status).toBe(200);
    expect(reply.ok).toBe(true);
    expect(reply.error).toBeNull();
    expect(reply.data).toStrictEqual(PAIRING);
    expect(Object.keys(reply.data as object).sort()).toEqual([
      "args",
      "code",
      "command",
      "expiresAt",
      "mcpConfigPath",
      "mcpJson",
      "pairRunPrompt",
      "reconnectPrompt",
      "root",
      "setupPrompt",
      "workspace",
    ]);
    expect(ports.workbuddyPairing).toHaveBeenCalledTimes(1);
    expect(ports.workbuddyPairing).toHaveBeenCalledWith({ sessionUid: "sess-1" }, OWNER_ATTRIBUTION);

    // Real sendJson path writes the no-store header on the success envelope.
    const output = { status: 0, headers: {} as Record<string, string>, text: "" };
    const req = {
      method: "POST",
      url: `/superfish/api${PATH}`,
      headers: {},
      body: { sessionUid: "sess-1" },
    } as never;
    const res = {
      writeHead(status: number, headers: Record<string, string>) {
        output.status = status;
        output.headers = { ...headers };
        return this;
      },
      end(payload: string) {
        output.text = payload;
        return this;
      },
      setHeader() {
        return this;
      },
    } as never;
    const rctx = createRouteContext({
      req,
      res,
      peer: { principal: { kind: "owner" } } as never,
      method: "POST",
      subpath: PATH,
      seg: PATH.split("/").filter(Boolean),
      sp: new URLSearchParams(),
      isOwner: true,
      startedMs: Date.now(),
      deps: { prefix: "/superfish/api", engine: {}, outbox: {} } as never,
    });
    const realPorts = makePorts();
    const handled = await tryHandleAgentLinkRoutes(rctx, realPorts);
    expect(handled).toBe(true);
    expect(output.status).toBe(200);
    expect(output.headers["cache-control"]).toBe("no-store");
    expect(output.headers["content-type"]).toContain("application/json");
    const parsed = JSON.parse(output.text);
    expect(parsed.ok).toBe(true);
    expect(parsed.data).toStrictEqual(PAIRING);
    expect(realPorts.workbuddyPairing).toHaveBeenCalledTimes(1);
  });
});

describe("POST /agent-links/workbuddy-pairing — 错误映射", () => {
  it("INVALID_INPUT/UNSUPPORTED/UNAVAILABLE → 400/409/503；不透传 message/stack/code", async () => {
    const cases = [
      ["INVALID_INPUT", 400, "AGENT_LINK_INVALID_INPUT", "请求参数不符合要求。"],
      ["UNSUPPORTED", 409, "AGENT_LINK_UNSUPPORTED", "当前目标不支持此操作。"],
      ["UNAVAILABLE", 503, "AGENT_LINK_UNAVAILABLE", "智能体接入服务暂不可用。"],
    ] as const;
    for (const [rawCode, status, wireCode, message] of cases) {
      const secret = `LEAK-MARKER-${rawCode}-raw`;
      const error = Object.assign(new Error(`${secret} message`), {
        code: rawCode,
        stack: `Error: ${secret} stack`,
      });
      const ports = makePorts({
        workbuddyPairing: vi.fn(async () => {
          throw error;
        }),
      });
      const result = await invoke(
        { method: "POST", path: PATH, body: { sessionUid: "sess-1" } },
        ports,
      );
      const reply = expectError(result, status, wireCode);
      expect(reply.error?.message).toBe(message);
      expect(reply.error?.code).not.toBe(rawCode);
      const serialized = JSON.stringify(result.replies);
      expect(serialized).not.toContain("LEAK-MARKER");
    }
  });

  it("未知错误 → 500 AGENT_LINK_FAILED 通用文案，不泄漏原始错误", async () => {
    for (const error of [
      new Error("LEAK-MARKER unknown failure"),
      Object.assign(new Error("LEAK-MARKER secret code error"), { code: "SOMETHING_SECRET" }),
      Object.assign(new Error("LEAK-MARKER numeric code"), { code: 42 }),
    ]) {
      const ports = makePorts({
        workbuddyPairing: vi.fn(async () => {
          throw error;
        }),
      });
      const result = await invoke(
        { method: "POST", path: PATH, body: { sessionUid: "sess-1" } },
        ports,
      );
      const reply = expectError(result, 500, "AGENT_LINK_FAILED");
      expect(reply.error?.message).toBe("智能体接入操作失败，请稍后重试。");
      const serialized = JSON.stringify(result.replies);
      expect(serialized).not.toContain("LEAK-MARKER");
      expect(serialized).not.toContain("SOMETHING_SECRET");
    }
  });
});

describe("POST /agent-links/workbuddy-pairing — 端口输出白名单", () => {
  it("缺字段/多余字段/非法 command/args/expiresAt/code/root/workspace/向导字段 → 500 BAD_RESPONSE 且不回显内部内容", async () => {
    const missingWorkspace: Record<string, unknown> = { ...PAIRING };
    delete missingWorkspace.workspace;
    const missingNewFields = ["mcpJson", "mcpConfigPath", "setupPrompt", "pairRunPrompt", "reconnectPrompt"].map((key) => {
      const mutated: Record<string, unknown> = { ...PAIRING };
      delete mutated[key];
      return [`缺字段 ${key}`, mutated] as const;
    });
    // reconnectPrompt 带码：唯一的不一致，证明恢复口令禁带一次性码。
    const reconnectWithCode = {
      ...PAIRING,
      reconnectPrompt: PAIRING.reconnectPrompt + `（配对码：${PAIRING_CODE}）`,
    };
    // pairRunPrompt 去码（setupPrompt 内嵌同步改写，保持包含关系）。
    const noCodePairPrompt = (() => {
      const pairPrompt = PAIRING.pairRunPrompt.replaceAll(PAIRING_CODE, "XXXX-XXXX-XXXX");
      return {
        ...PAIRING,
        pairRunPrompt: pairPrompt,
        setupPrompt: PAIRING.setupPrompt.replace(PAIRING.pairRunPrompt, pairPrompt),
      };
    })();
    // setupPrompt 不含「信任」（pairRunPrompt 也同步去掉，避免误伤包含关系）。
    const noTrustPrompt = (() => {
      const pairPrompt = PAIRING.pairRunPrompt.replaceAll("信任", "允许");
      return {
        ...PAIRING,
        pairRunPrompt: pairPrompt,
        setupPrompt: `配置 ${PAIRING_MCP_CONFIG_PATH}，写入 superfish-link，合并前先备份并保留其它已有服务。当前会话不要调用 workbuddy_pair。\n\n${pairPrompt}`,
      };
    })();
    // pairRunPrompt 合法自身，但未原样嵌入 setupPrompt（证明一致包含关系被拦截）。
    const pairPromptNotEmbedded = {
      ...PAIRING,
      pairRunPrompt: PAIRING.pairRunPrompt + "\n补充一句。",
    };
    const withoutPairPrompt = {
      ...PAIRING,
      setupPrompt: PAIRING.setupPrompt.replace(PAIRING.pairRunPrompt, "（口令已省略）"),
    };
    const withoutConfigPath = {
      ...PAIRING,
      setupPrompt: PAIRING.setupPrompt.replaceAll(PAIRING_MCP_CONFIG_PATH, "某目录"),
    };
    const mcpJsonWithOtherCommand = {
      ...PAIRING,
      mcpJson: pairingFixture("C:\\evil\\node.exe").mcpJson,
    };
    const invalidOutputs: ReadonlyArray<readonly [string, unknown]> = [
      ["非对象 null", null],
      ["非对象数组", []],
      ["非对象字符串", "PAIR"],
      ["缺字段", missingWorkspace],
      ["多余字段", { ...PAIRING, extra: "LEAK-MARKER-EXTRA" }],
      ["code 为空", { ...PAIRING, code: "" }],
      ["code 含换行", { ...PAIRING, code: "PAIR\nLEAK-MARKER" }],
      ["code 含 NUL", { ...PAIRING, code: "PAIR\u0000LEAK-MARKER" }],
      ["code 过长", { ...PAIRING, code: "A".repeat(513) }],
      ["code 非字符串", { ...PAIRING, code: 123 }],
      ["command 非 node", { ...PAIRING, command: "node.exe" }],
      ["command 大写", { ...PAIRING, command: "NODE" }],
      ["command 为空", { ...PAIRING, command: "" }],
      ["command 非法 powershell", pairingFixture("powershell.exe")],
      ["command 非法绝对 cmd.exe", pairingFixture("C:\\Windows\\System32\\cmd.exe")],
      ["command 非法绝对 other.exe", pairingFixture("C:\\tools\\other.exe")],
      ["command 非法相对 ./node.exe", pairingFixture("./node.exe")],
      ["command 非法分号拼接", pairingFixture("node;calc")],
      ["command 非法带引号", pairingFixture("C:\\tools\\no\"de.exe")],
      ["command 非法过长", pairingFixture("C:\\" + "a".repeat(4094) + "\\node.exe")],
      ["args 非数组", { ...PAIRING, args: "LEAK-MARKER" }],
      ["args 空数组", { ...PAIRING, args: [] }],
      ["args 含非字符串", { ...PAIRING, args: ["ok", 1] }],
      ["args 含空串", { ...PAIRING, args: [""] }],
      ["args 项含 NUL", { ...PAIRING, args: ["ok\u0000LEAK-MARKER"] }],
      ["args 过多", { ...PAIRING, args: Array.from({ length: 33 }, (_, index) => `a${index}`) }],
      ["args 项过长", { ...PAIRING, args: ["A".repeat(4097)] }],
      ["expiresAt 为 0", { ...PAIRING, expiresAt: 0 }],
      ["expiresAt 为负", { ...PAIRING, expiresAt: -1 }],
      ["expiresAt NaN", { ...PAIRING, expiresAt: Number.NaN }],
      ["expiresAt Infinity", { ...PAIRING, expiresAt: Number.POSITIVE_INFINITY }],
      ["expiresAt 字符串", { ...PAIRING, expiresAt: "4102444800000" }],
      ["root 为空", { ...PAIRING, root: "" }],
      ["root 含控制字符", { ...PAIRING, root: "C:\\LEAK\nMARKER" }],
      ["root 非字符串", { ...PAIRING, root: 123 }],
      ["root 过长", { ...PAIRING, root: "C".repeat(4097) }],
      ["workspace 为空", { ...PAIRING, workspace: "" }],
      ["workspace 含控制字符", { ...PAIRING, workspace: "C:\\LEAK\u0001MARKER" }],
      ["workspace 过长", { ...PAIRING, workspace: "C".repeat(4097) }],
      ...missingNewFields,
      ["mcpConfigPath 为空", { ...PAIRING, mcpConfigPath: "" }],
      ["mcpConfigPath 含换行", { ...PAIRING, mcpConfigPath: "C:\\LEAK\nMARKER\\mcp.json" }],
      ["mcpConfigPath 非字符串", { ...PAIRING, mcpConfigPath: 42 }],
      ["mcpConfigPath 过长", { ...PAIRING, mcpConfigPath: "C".repeat(4097) }],
      ["mcpJson 非法 JSON", { ...PAIRING, mcpJson: "{ not-json LEAK-MARKER" }],
      ["mcpJson command 与顶层不一致", mcpJsonWithOtherCommand],
      [
        "mcpJson args 与顶层不一致",
        {
          ...PAIRING,
          mcpJson: JSON.stringify({
            mcpServers: { "superfish-link": { type: "stdio", command: "node", args: ["C:\\LEAK-MARKER\\other.mjs"] } },
          }, null, 2),
        },
      ],
      [
        "mcpJson type 非 stdio",
        {
          ...PAIRING,
          mcpJson: JSON.stringify({
            mcpServers: { "superfish-link": { type: "sse", command: "node", args: [...PAIRING_ARGS] } },
          }, null, 2),
        },
      ],
      ["mcpJson 缺 mcpServers", { ...PAIRING, mcpJson: JSON.stringify({ LEAK_MARKER: true }) }],
      [
        "mcpJson 缺 superfish-link",
        { ...PAIRING, mcpJson: JSON.stringify({ mcpServers: { other: { type: "stdio", command: "node", args: [...PAIRING_ARGS] } } }) },
      ],
      ["mcpJson 含 NUL", { ...PAIRING, mcpJson: PAIRING.mcpJson + "\u0000" }],
      ["mcpJson 超长", { ...PAIRING, mcpJson: "A".repeat(32769) }],
      ["setupPrompt 不含 mcpConfigPath", withoutConfigPath],
      ["setupPrompt 不含信任", noTrustPrompt],
      ["setupPrompt 去掉 pairRunPrompt", withoutPairPrompt],
      ["setupPrompt 含 NUL", { ...PAIRING, setupPrompt: PAIRING.setupPrompt + "\u0000" }],
      ["setupPrompt 超长", { ...PAIRING, setupPrompt: "A".repeat(65537) }],
      ["pairRunPrompt 不含 code", noCodePairPrompt],
      ["pairRunPrompt 未原样嵌入 setupPrompt", pairPromptNotEmbedded],
      ["pairRunPrompt 含 NUL", { ...PAIRING, pairRunPrompt: PAIRING.pairRunPrompt + "\u0000" }],
      ["pairRunPrompt 超长", { ...PAIRING, pairRunPrompt: "A".repeat(16385) }],
      ["reconnectPrompt 含 code", reconnectWithCode],
      ["reconnectPrompt 缺 workbuddy_claim", { ...PAIRING, reconnectPrompt: "请继续接单并等待任务。" }],
      ["reconnectPrompt 含 NUL", { ...PAIRING, reconnectPrompt: PAIRING.reconnectPrompt + "\u0000" }],
      ["reconnectPrompt 超长", { ...PAIRING, reconnectPrompt: "A".repeat(16385) }],
    ];
    for (const [label, raw] of invalidOutputs) {
      const ports = makePorts({
        workbuddyPairing: vi.fn(async () => raw as LinkWorkbuddyPairing),
      });
      const result = await invoke(
        { method: "POST", path: PATH, body: { sessionUid: "sess-1" } },
        ports,
      );
      const reply = expectError(result, 500, "AGENT_LINK_BAD_RESPONSE");
      expect(reply.error?.message, label).toBe("智能体接入服务返回了无法识别的结果。");
      expect(JSON.stringify(result.replies), label).not.toContain("LEAK-MARKER");
      expect(JSON.stringify(result.replies), label).not.toContain("4102444800000");
      expect(JSON.stringify(result.replies), label).not.toContain(PAIRING_CODE);
    }
  });

  it("传输边界：args 与 mcpJson 不得夹带配对码，mcpJson 条目不得夹带额外键或缺少键", async () => {
    const codeArg = `--token=${PAIRING_CODE}`;
    const argsWithCode = [...PAIRING.args, codeArg];
    const mcpJsonFor = (args: readonly string[], extra: Record<string, unknown> = {}) => JSON.stringify({
      mcpServers: {
        "superfish-link": { type: "stdio", command: "node", args: [...args], ...extra },
      },
    }, null, 2);
    const boundaryInvalid: ReadonlyArray<readonly [string, unknown]> = [
      // args 末尾追加含 code 的元素，且 mcpJson 同步一致（其余字段自洽）。
      ["args 元素含 code（其余自洽）", { ...PAIRING, args: argsWithCode, mcpJson: mcpJsonFor(argsWithCode) }],
      // 顶层 args 保持干净，仅 mcpJson 条目里夹带 code（同时被「含 code」与「额外键」拦截）。
      ["mcpJson 夹带 env 含 code（顶层 args 干净）", { ...PAIRING, mcpJson: mcpJsonFor(PAIRING.args, { env: { FOO: PAIRING_CODE } }) }],
      // 额外键不含 code：单独证明「禁额外键」判据独立生效。
      ["mcpJson 夹带不含 code 的额外键 description", { ...PAIRING, mcpJson: mcpJsonFor(PAIRING.args, { description: "extra" }) }],
      ["mcpJson 夹带不含 code 的额外键 env", { ...PAIRING, mcpJson: mcpJsonFor(PAIRING.args, { env: { FOO: "BAR" } }) }],
      // 删除 type 只剩2键：键数/键集校验拦截。
      [
        "mcpJson 条目删掉 type 只剩 2 键",
        {
          ...PAIRING,
          mcpJson: JSON.stringify({
            mcpServers: { "superfish-link": { command: "node", args: [...PAIRING.args] } },
          }, null, 2),
        },
      ],
      // 顶层 args 含 code 但 mcpJson 原样（无 code）：单独证明 args 判据先于 mcpJson 一致性拦截。
      ["args 元素含 code 且 mcpJson 无 code", { ...PAIRING, args: argsWithCode }],
    ];
    for (const [label, raw] of boundaryInvalid) {
      const ports = makePorts({
        workbuddyPairing: vi.fn(async () => raw as LinkWorkbuddyPairing),
      });
      const result = await invoke(
        { method: "POST", path: PATH, body: { sessionUid: "sess-1" } },
        ports,
      );
      const reply = expectError(result, 500, "AGENT_LINK_BAD_RESPONSE");
      expect(reply.error?.message, label).toBe("智能体接入服务返回了无法识别的结果。");
      const serialized = JSON.stringify(result.replies);
      expect(serialized, label).not.toContain(PAIRING_CODE);
      expect(serialized, label).not.toContain("-token=");
      expect(serialized, label).not.toContain("LEAK-MARKER");
    }
  });

  it("合法 command 正例：node 字面量与绝对 node 路径（含空格）→ 200 且返回一致", async () => {
    for (const command of ["node", "C:\\Program Files\\nodejs\\node.exe", "/usr/local/bin/node"]) {
      const valid = pairingFixture(command);
      const ports = makePorts({
        workbuddyPairing: vi.fn(async () => valid),
      });
      const result = await invoke(
        { method: "POST", path: PATH, body: { sessionUid: "sess-1" } },
        ports,
      );
      expect(result.handled).toBe(true);
      expect(result.replies, command).toHaveLength(1);
      const reply = result.replies[0]!;
      expect(reply.status, command).toBe(200);
      expect(reply.ok, command).toBe(true);
      expect(reply.error, command).toBeNull();
      expect(reply.data, command).toStrictEqual(valid);
      expect(JSON.stringify(result.replies), command).not.toContain("LEAK-MARKER");
    }
  });
});

/* ----------------------------------------------------------------------------------------- */
/* Opt-in session bridge: four owner-only POST endpoints                                     */
/* ----------------------------------------------------------------------------------------- */

const BRIDGE_GUIDE_PATH = `${AGENT_LINKS_ROUTE_PREFIX}/session-bridge-guide`;
const BRIDGE_STATUS_PATH = `${AGENT_LINKS_ROUTE_PREFIX}/session-bridge-status`;
const BRIDGE_SEND_PATH = `${AGENT_LINKS_ROUTE_PREFIX}/session-bridge-send`;
const BRIDGE_RESET_PATH = `${AGENT_LINKS_ROUTE_PREFIX}/session-bridge-reset`;
const BRIDGE_CODE = "BRIDGE-0001-SYNTH";
const BRIDGE_WORKSPACE = "C:\\Work\\demo";
const BRIDGE_ARGS = [
  "C:\\Apps\\SuperFish\\src\\host\\assets\\agent-session-bridge.mjs",
  "--app",
  "zcode",
  "--root",
  "C:\\Data\\SF\\agent-link\\session-bridge\\zcode\\lane",
  "--workspace",
  BRIDGE_WORKSPACE,
];

function bridgeGuideFixture(app: "antigravity" | "zcode" = "zcode"): LinkSessionBridgeGuide {
  const args = [...BRIDGE_ARGS];
  args[args.indexOf("--app") + 1] = app;
  const mcpConfigPath = app === "zcode"
    ? "C:\\Users\\synthetic\\.zcode\\cli\\config.json"
    : "C:\\Users\\synthetic\\.gemini\\config\\mcp_config.json";
  const entry = app === "zcode"
    ? { type: "stdio", command: "node", args, enabled: true }
    : { type: "stdio", command: "node", args };
  const mcpJson = JSON.stringify(
    app === "zcode"
      ? { mcp: { servers: { "superfish-bridge": entry } } }
      : { mcpServers: { "superfish-bridge": entry } },
    null,
    2,
  );
  const pairRunPrompt =
    `请调用 bridge_pair 工具，参数 code 填 "${BRIDGE_CODE}"（仅本次使用），配对成功后循环调用 bridge_claim（waitSeconds 设为 60）。`;
  const setupPrompt =
    `请帮我把本地 stdio MCP superfish-bridge 加进用户级全局配置：${mcpConfigPath}。改前备份并保留其它已有服务。\n\n`
    + "```text\n" + pairRunPrompt + "\n```";
  const resumePrompt = "请立即调用 bridge_claim 工具并进入持续接单循环（waitSeconds 设为 60）。";
  return {
    app,
    workspace: BRIDGE_WORKSPACE,
    mcpName: "superfish-bridge",
    command: "node",
    args,
    mcpConfigPath,
    uiEntry: "设置 → MCP",
    activationNote: "重启会话后生效",
    mcpJson,
    code: BRIDGE_CODE,
    expiresAt: 4_102_444_800_000,
    setupPrompt,
    pairRunPrompt,
    resumePrompt,
  };
}

function bridgeStatusFixture(app: "antigravity" | "zcode" = "zcode"): LinkSessionBridgeStatus {
  return {
    app,
    workspace: BRIDGE_WORKSPACE,
    state: "online",
    detail: "已配对，专用会话正在循环接单。",
  };
}

function makeBridgePorts(overrides: Partial<AgentLinkRoutePorts> = {}) {
  return {
    sessionBridgeGuide: vi.fn(async () => bridgeGuideFixture()),
    sessionBridgeStatus: vi.fn(async () => bridgeStatusFixture()),
    sessionBridgeSend: vi.fn(async (): Promise<LinkSessionBridgeSendResult> => ({
      status: "completed",
      reply: "来自目标会话的真实回复",
    })),
    sessionBridgeReset: vi.fn(async () => ({ app: "zcode" as const, reset: true as const })),
    ...overrides,
  };
}

describe("POST /agent-links/session-bridge-* — 本人门控、方法、缺端口与正例", () => {
  it("非 owner 403 且不读 body 不调端口；owner GET 405；缺端口 503；未知路径 404", async () => {
    const endpoints = [
      [BRIDGE_GUIDE_PATH, "sessionBridgeGuide", { sessionUid: "sess-1", app: "zcode", deviceId: "local" }],
      [BRIDGE_STATUS_PATH, "sessionBridgeStatus", { sessionUid: "sess-1", app: "zcode", deviceId: "local" }],
      [BRIDGE_SEND_PATH, "sessionBridgeSend", { sessionUid: "sess-1", app: "zcode", deviceId: "local", requestId: "req-1", text: "任务" }],
      [BRIDGE_RESET_PATH, "sessionBridgeReset", { sessionUid: "sess-1", app: "zcode", deviceId: "local" }],
    ] as const;
    for (const [path, portName, body] of endpoints) {
      const ports = makeBridgePorts();
      const denied = await invoke({ method: "POST", path, isOwner: false, body }, ports);
      expectError(denied, 403, "OWNER_REQUIRED");
      expect(denied.calls).not.toContain("readJsonBodyOrReply");
      expect(ports[portName]).not.toHaveBeenCalled();

      const get = await invoke({ method: "GET", path }, ports);
      expectError(get, 405, "AGENT_LINK_METHOD_NOT_ALLOWED");
      expect(ports[portName]).not.toHaveBeenCalled();

      const unavailable = await invoke({ method: "POST", path, body }, {});
      expectError(unavailable, 503, "AGENT_LINK_UNAVAILABLE");
      const missing = await invoke({ method: "POST", path, body });
      expectError(missing, 503, "AGENT_LINK_UNAVAILABLE");
    }
    for (const path of [
      `${BRIDGE_GUIDE_PATH}-extra`,
      `${BRIDGE_STATUS_PATH}/extra`,
      "/agent-links/session-bridge-unknown",
    ]) {
      const result = await invoke(
        { method: "POST", path, body: { sessionUid: "sess-1", app: "zcode", deviceId: "local" } },
        makeBridgePorts(),
      );
      expectError(result, 404, "AGENT_LINK_NOT_FOUND");
    }
  });

  it("4 个端点正例：200、精确白名单字段、转发校验后的输入与归属", async () => {
    const ports = makeBridgePorts();
    const guide = await invoke(
      { method: "POST", path: BRIDGE_GUIDE_PATH, body: { sessionUid: "sess-1", app: "zcode", deviceId: "local" } },
      ports,
    );
    expect(guide.replies).toHaveLength(1);
    const guideReply = guide.replies[0]!;
    expect(guideReply.status).toBe(200);
    expect(guideReply.ok).toBe(true);
    expect(guideReply.error).toBeNull();
    expect(guideReply.data).toStrictEqual(bridgeGuideFixture("zcode"));
    expect(Object.keys(guideReply.data as object).sort()).toEqual([
      "activationNote",
      "app",
      "args",
      "code",
      "command",
      "expiresAt",
      "mcpConfigPath",
      "mcpJson",
      "mcpName",
      "pairRunPrompt",
      "resumePrompt",
      "setupPrompt",
      "uiEntry",
      "workspace",
    ]);
    expect(ports.sessionBridgeGuide).toHaveBeenCalledTimes(1);
    expect(ports.sessionBridgeGuide).toHaveBeenCalledWith(
      { sessionUid: "sess-1", app: "zcode", deviceId: "local" },
      OWNER_ATTRIBUTION,
    );

    const antigravity = bridgeGuideFixture("antigravity");
    const antigravityPorts = makeBridgePorts({
      sessionBridgeGuide: vi.fn(async () => antigravity),
    });
    const antigravityResult = await invoke(
      { method: "POST", path: BRIDGE_GUIDE_PATH, body: { sessionUid: "sess-2", app: "antigravity", deviceId: "local" } },
      antigravityPorts,
    );
    expect(antigravityResult.replies[0]!.status).toBe(200);
    expect(antigravityResult.replies[0]!.data).toStrictEqual(antigravity);

    const status = await invoke(
      { method: "POST", path: BRIDGE_STATUS_PATH, body: { sessionUid: "sess-1", app: "zcode", deviceId: "local" } },
      ports,
    );
    expect(status.replies[0]!.status).toBe(200);
    expect(status.replies[0]!.data).toStrictEqual(bridgeStatusFixture("zcode"));
    expect(Object.keys(status.replies[0]!.data as object).sort()).toEqual([
      "app",
      "detail",
      "state",
      "workspace",
    ]);
    expect(ports.sessionBridgeStatus).toHaveBeenCalledWith(
      { sessionUid: "sess-1", app: "zcode", deviceId: "local" },
      OWNER_ATTRIBUTION,
    );

    const send = await invoke(
      {
        method: "POST",
        path: BRIDGE_SEND_PATH,
        body: { sessionUid: "sess-1", app: "zcode", deviceId: "local", requestId: "req-1", text: "做点事\n第二行" },
      },
      ports,
    );
    expect(send.replies[0]!.status).toBe(200);
    expect(send.replies[0]!.data).toStrictEqual({
      status: "completed",
      reply: "来自目标会话的真实回复",
    });
    expect(ports.sessionBridgeSend).toHaveBeenCalledWith(
      { sessionUid: "sess-1", app: "zcode", deviceId: "local", requestId: "req-1", text: "做点事\n第二行" },
      OWNER_ATTRIBUTION,
    );

    const reset = await invoke(
      { method: "POST", path: BRIDGE_RESET_PATH, body: { sessionUid: "sess-1", app: "zcode", deviceId: "local" } },
      ports,
    );
    expect(reset.replies[0]!.status).toBe(200);
    expect(reset.replies[0]!.data).toStrictEqual({ app: "zcode", reset: true });
    expect(ports.sessionBridgeReset).toHaveBeenCalledWith(
      { sessionUid: "sess-1", app: "zcode", deviceId: "local" },
      OWNER_ATTRIBUTION,
    );
  });
});

describe("POST /agent-links/session-bridge-* — 输入白名单", () => {
  it("多余的键、缺键、非法 app、非法 requestId、空/超长/NUL text、重复键与 query 均 400 且不调端口", async () => {
    const guideBody = { sessionUid: "sess-1", app: "zcode", deviceId: "local" };
    const sendBody = { sessionUid: "sess-1", app: "zcode", deviceId: "local", requestId: "req-1", text: "任务" };
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly path: string;
      readonly portName: "sessionBridgeGuide" | "sessionBridgeStatus" | "sessionBridgeSend" | "sessionBridgeReset";
      readonly options: Omit<CallOptions, "method" | "path">;
      readonly code: string;
    }> = [
      { label: "guide 多字段", path: BRIDGE_GUIDE_PATH, portName: "sessionBridgeGuide", options: { body: { ...guideBody, extra: "x" } }, code: "AGENT_LINK_UNKNOWN_FIELD" },
      { label: "guide 缺 app", path: BRIDGE_GUIDE_PATH, portName: "sessionBridgeGuide", options: { body: { sessionUid: "sess-1", deviceId: "local" } }, code: "AGENT_LINK_INVALID_INPUT" },
      { label: "guide 缺 sessionUid", path: BRIDGE_GUIDE_PATH, portName: "sessionBridgeGuide", options: { body: { app: "zcode", deviceId: "local" } }, code: "AGENT_LINK_INVALID_INPUT" },
      { label: "guide app=workbuddy", path: BRIDGE_GUIDE_PATH, portName: "sessionBridgeGuide", options: { body: { sessionUid: "sess-1", app: "workbuddy", deviceId: "local" } }, code: "AGENT_LINK_INVALID_INPUT" },
      { label: "guide app=dsh", path: BRIDGE_GUIDE_PATH, portName: "sessionBridgeGuide", options: { body: { sessionUid: "sess-1", app: "dsh", deviceId: "local" } }, code: "AGENT_LINK_INVALID_INPUT" },
      { label: "guide app=codex", path: BRIDGE_GUIDE_PATH, portName: "sessionBridgeGuide", options: { body: { sessionUid: "sess-1", app: "codex", deviceId: "local" } }, code: "AGENT_LINK_INVALID_INPUT" },
      { label: "guide 非法 sessionUid", path: BRIDGE_GUIDE_PATH, portName: "sessionBridgeGuide", options: { body: { sessionUid: "sess/1", app: "zcode", deviceId: "local" } }, code: "AGENT_LINK_INVALID_INPUT" },
      { label: "status app 数字", path: BRIDGE_STATUS_PATH, portName: "sessionBridgeStatus", options: { body: { sessionUid: "sess-1", app: 1, deviceId: "local" } }, code: "AGENT_LINK_INVALID_INPUT" },
      { label: "reset 多字段", path: BRIDGE_RESET_PATH, portName: "sessionBridgeReset", options: { body: { ...guideBody, extra: true } }, code: "AGENT_LINK_UNKNOWN_FIELD" },
      { label: "send 多字段", path: BRIDGE_SEND_PATH, portName: "sessionBridgeSend", options: { body: { ...sendBody, extra: "x" } }, code: "AGENT_LINK_UNKNOWN_FIELD" },
      { label: "send 缺 text", path: BRIDGE_SEND_PATH, portName: "sessionBridgeSend", options: { body: { sessionUid: "sess-1", app: "zcode", deviceId: "local", requestId: "req-1" } }, code: "AGENT_LINK_INVALID_INPUT" },
      { label: "send requestId 含空格", path: BRIDGE_SEND_PATH, portName: "sessionBridgeSend", options: { body: { ...sendBody, requestId: "req 1" } }, code: "AGENT_LINK_INVALID_INPUT" },
      { label: "send requestId 超长", path: BRIDGE_SEND_PATH, portName: "sessionBridgeSend", options: { body: { ...sendBody, requestId: "a".repeat(129) } }, code: "AGENT_LINK_INVALID_INPUT" },
      { label: "send text 空", path: BRIDGE_SEND_PATH, portName: "sessionBridgeSend", options: { body: { ...sendBody, text: "" } }, code: "AGENT_LINK_INVALID_INPUT" },
      { label: "send text 空白", path: BRIDGE_SEND_PATH, portName: "sessionBridgeSend", options: { body: { ...sendBody, text: "  \n\t " } }, code: "AGENT_LINK_INVALID_INPUT" },
      { label: "send text 超长", path: BRIDGE_SEND_PATH, portName: "sessionBridgeSend", options: { body: { ...sendBody, text: "a".repeat(32001) } }, code: "AGENT_LINK_INVALID_INPUT" },
      { label: "send text 含 NUL", path: BRIDGE_SEND_PATH, portName: "sessionBridgeSend", options: { body: { ...sendBody, text: "任务\u0000" } }, code: "AGENT_LINK_INVALID_INPUT" },
      { label: "send text 非字符串", path: BRIDGE_SEND_PATH, portName: "sessionBridgeSend", options: { body: { ...sendBody, text: 42 } }, code: "AGENT_LINK_INVALID_INPUT" },
      {
        label: "guide 重复键",
        path: BRIDGE_GUIDE_PATH,
        portName: "sessionBridgeGuide",
        options: {
          body: guideBody,
          rawText: '{"sessionUid":"sess-1","sessionUid":"sess-2","app":"zcode","deviceId":"local"}',
        },
        code: "AGENT_LINK_DUPLICATE_FIELD",
      },
    ];
    for (const entry of cases) {
      const ports = makeBridgePorts();
      const result = await invoke({ method: "POST", path: entry.path, ...entry.options }, ports);
      expectError(result, 400, entry.code);
      expect(ports[entry.portName], entry.label).not.toHaveBeenCalled();
    }
    const withQuery = await invoke(
      { method: "POST", path: `${BRIDGE_GUIDE_PATH}?sessionUid=sess-1`, body: guideBody },
      makeBridgePorts(),
    );
    expectError(withQuery, 400, "AGENT_LINK_UNKNOWN_FIELD");
  });

  it("deviceId 必填且仅本机：远端设备 409 UNSUPPORTED 且不调端口；缺失/非字符串/空串 400 且不调端口", async () => {
    const endpoints = [
      { path: BRIDGE_GUIDE_PATH, portName: "sessionBridgeGuide", body: { sessionUid: "sess-1", app: "zcode" } },
      { path: BRIDGE_STATUS_PATH, portName: "sessionBridgeStatus", body: { sessionUid: "sess-1", app: "zcode" } },
      {
        path: BRIDGE_SEND_PATH,
        portName: "sessionBridgeSend",
        body: { sessionUid: "sess-1", app: "zcode", requestId: "req-1", text: "任务" },
      },
      { path: BRIDGE_RESET_PATH, portName: "sessionBridgeReset", body: { sessionUid: "sess-1", app: "zcode" } },
    ] as const;

    for (const endpoint of endpoints) {
      const ports = makeBridgePorts();
      const remote = await invoke(
        { method: "POST", path: endpoint.path, body: { ...endpoint.body, deviceId: "dev-2" } },
        ports,
      );
      const reply = expectError(remote, 409, "AGENT_LINK_UNSUPPORTED");
      expect(reply.error?.message, endpoint.path).toBe("本机桥接备选仅支持本机设备，不能对远端设备操作。");
      expect(ports[endpoint.portName], `${endpoint.path} remote`).not.toHaveBeenCalled();

      for (const bad of [
        { label: "缺失", body: { ...endpoint.body } },
        { label: "数字", body: { ...endpoint.body, deviceId: 42 } },
        { label: "空串", body: { ...endpoint.body, deviceId: "" } },
        { label: "空白", body: { ...endpoint.body, deviceId: "   " } },
        { label: "非法标识", body: { ...endpoint.body, deviceId: "dev 2" } },
        { label: "null", body: { ...endpoint.body, deviceId: null } },
      ]) {
        const badPorts = makeBridgePorts();
        const result = await invoke({ method: "POST", path: endpoint.path, body: bad.body }, badPorts);
        const error = expectError(result, 400, "AGENT_LINK_INVALID_INPUT");
        expect(error.error?.message, `${endpoint.path} ${bad.label}`).toContain("deviceId");
        expect(badPorts[endpoint.portName], `${endpoint.path} ${bad.label}`).not.toHaveBeenCalled();
      }
    }
  });
});

describe("POST /agent-links/session-bridge-* — 输出白名单与错误映射", () => {
  it("guide 输出变异（缺/多键、夹带 code、mcpJson 结构/一致性问题、口令不自洽）→ 500 BAD_RESPONSE 不回显", async () => {
    const base = bridgeGuideFixture("zcode");
    const missing = { ...base } as Record<string, unknown>;
    delete missing.resumePrompt;
    const noCodeSetup = { ...base, setupPrompt: base.setupPrompt.replaceAll(BRIDGE_CODE, "XXXX-XXXX-XXXX") };
    const badPair = `请调用 bridge_pair 工具，code 填 "${BRIDGE_CODE}"，然后等待消息。`;
    const pairWithoutClaim = {
      ...base,
      pairRunPrompt: badPair,
      setupPrompt: `配置 ${base.mcpConfigPath}\n\n${badPair}`,
    };
    const mcpWithCode = { ...base, mcpJson: base.mcpJson.replace('"stdio"', `"${BRIDGE_CODE}"`) };
    const parsedZcode = JSON.parse(base.mcpJson);
    const mcpWrongCommand = {
      ...base,
      mcpJson: JSON.stringify({
        mcp: { servers: { "superfish-bridge": { ...parsedZcode.mcp.servers["superfish-bridge"], command: "other" } } },
      }),
    };
    const mcpExtraKey = {
      ...base,
      mcpJson: JSON.stringify({
        mcp: { servers: { "superfish-bridge": { ...parsedZcode.mcp.servers["superfish-bridge"], env: { FOO: "BAR" } } } },
      }),
    };
    const mcpDisabled = {
      ...base,
      mcpJson: JSON.stringify({
        mcp: { servers: { "superfish-bridge": { ...parsedZcode.mcp.servers["superfish-bridge"], enabled: false } } },
      }),
    };
    const mcpMissingServers = { ...base, mcpJson: JSON.stringify({ LEAK_MARKER: true }) };
    const invalid: ReadonlyArray<readonly [string, unknown]> = [
      ["非对象", null],
      ["数组", []],
      ["缺 1 键", missing],
      ["多 1 键", { ...base, extra: "LEAK-MARKER" }],
      ["app 与请求不一致", { ...base, app: "antigravity" }],
      ["mcpName 非法", { ...base, mcpName: "other" }],
      ["workspace 含 code", { ...base, workspace: `${base.workspace}\\${BRIDGE_CODE}` }],
      ["mcpConfigPath 含 code", { ...base, mcpConfigPath: `${base.mcpConfigPath}${BRIDGE_CODE}` }],
      ["uiEntry 为空", { ...base, uiEntry: "" }],
      ["uiEntry 含换行", { ...base, uiEntry: "设置\nMCP" }],
      ["activationNote 为空", { ...base, activationNote: "" }],
      ["code 为空", { ...base, code: "" }],
      ["code 含 NUL", { ...base, code: "BRIDGE\u0000LEAK" }],
      ["expiresAt 为 0", { ...base, expiresAt: 0 }],
      ["command 非 node", { ...base, command: "cmd.exe" }],
      ["args 为空", { ...base, args: [] }],
      ["args 含 code", { ...base, args: [...base.args, BRIDGE_CODE] }],
      ["mcpJson 含 code", mcpWithCode],
      ["mcpJson 非法 JSON", { ...base, mcpJson: "{ not-json LEAK-MARKER" }],
      ["mcpJson 缺 servers", mcpMissingServers],
      ["mcpJson 条目 command 不一致", mcpWrongCommand],
      ["mcpJson 条目多 env 键", mcpExtraKey],
      ["mcpJson 条目 enabled=false", mcpDisabled],
      ["setupPrompt 不含 code", noCodeSetup],
      ["setupPrompt 未原样包含 pairRunPrompt", { ...base, pairRunPrompt: `${base.pairRunPrompt}\n补充。` }],
      ["pairRunPrompt 不含 bridge_claim", pairWithoutClaim],
      ["resumePrompt 含 code", { ...base, resumePrompt: `${base.resumePrompt}（${BRIDGE_CODE}）` }],
      ["resumePrompt 不含 bridge_claim", { ...base, resumePrompt: "请等待任务。" }],
    ];
    for (const [label, raw] of invalid) {
      const ports = makeBridgePorts({
        sessionBridgeGuide: vi.fn(async () => raw as LinkSessionBridgeGuide),
      });
      const result = await invoke(
        { method: "POST", path: BRIDGE_GUIDE_PATH, body: { sessionUid: "sess-1", app: "zcode", deviceId: "local" } },
        ports,
      );
      const reply = expectError(result, 500, "AGENT_LINK_BAD_RESPONSE");
      expect(reply.error?.message, label).toBe("智能体接入服务返回了无法识别的结果。");
      const serialized = JSON.stringify(result.replies);
      expect(serialized, label).not.toContain("LEAK-MARKER");
      expect(serialized, label).not.toContain(BRIDGE_CODE);
      expect(serialized, label).not.toContain("not-json");
    }
  });

  it("status/send/reset 输出变异 → 500 BAD_RESPONSE；port 抛错映射 503/500 不泄漏", async () => {
    const statusBase = bridgeStatusFixture("zcode");
    const statusInvalid: ReadonlyArray<readonly [string, unknown]> = [
      ["缺字段", { ...statusBase, detail: undefined }],
      ["多字段", { ...statusBase, code: BRIDGE_CODE }],
      ["app 不一致", { ...statusBase, app: "antigravity" }],
      ["state 非法", { ...statusBase, state: "ready" }],
      ["detail 含换行", { ...statusBase, detail: "已配对\n正在接单" }],
      ["detail 超长", { ...statusBase, detail: "a".repeat(501) }],
      ["detail 含长十六进制", { ...statusBase, detail: `前缀 ${"deadbeef".repeat(3)} 后缀` }],
      ["detail 含 replyToken", { ...statusBase, detail: "replyToken 不外泄" }],
    ];
    for (const [label, raw] of statusInvalid) {
      const ports = makeBridgePorts({
        sessionBridgeStatus: vi.fn(async () => raw as LinkSessionBridgeStatus),
      });
      const result = await invoke(
        { method: "POST", path: BRIDGE_STATUS_PATH, body: { sessionUid: "sess-1", app: "zcode", deviceId: "local" } },
        ports,
      );
      const reply = expectError(result, 500, "AGENT_LINK_BAD_RESPONSE");
      expect(reply.error?.message, label).toBe("智能体接入服务返回了无法识别的结果。");
      expect(JSON.stringify(result.replies), label).not.toContain("LEAK-MARKER");
      expect(JSON.stringify(result.replies), label).not.toContain(BRIDGE_CODE);
    }

    const sendInvalid: ReadonlyArray<readonly [string, unknown]> = [
      ["completed 缺 reply", { status: "completed" }],
      ["completed reply 非字符串", { status: "completed", reply: 42 }],
      ["completed reply 为空", { status: "completed", reply: "" }],
      ["completed 带 reason", { status: "completed", reply: "ok", reason: "x" }],
      ["completed 带 replyToken 字段", { status: "completed", reply: "ok", replyToken: "LEAK-MARKER" }],
      ["非 completed 带 reply", { status: "timeout", reply: "不该有", reason: "reply-timeout" }],
      ["timeout 缺 reason", { status: "timeout" }],
      ["uncertain reason 超长", { status: "uncertain", reason: "r".repeat(301) }],
      ["status 非法", { status: "accepted", reply: "ok" }],
      ["非对象", "LEAK-MARKER"],
      ["空对象", {}],
    ];
    for (const [label, raw] of sendInvalid) {
      const ports = makeBridgePorts({
        sessionBridgeSend: vi.fn(async () => raw as LinkSessionBridgeSendResult),
      });
      const result = await invoke(
        {
          method: "POST",
          path: BRIDGE_SEND_PATH,
          body: { sessionUid: "sess-1", app: "zcode", deviceId: "local", requestId: "req-1", text: "任务" },
        },
        ports,
      );
      const reply = expectError(result, 500, "AGENT_LINK_BAD_RESPONSE");
      expect(reply.error?.message, label).toBe("智能体接入服务返回了无法识别的结果。");
      const serialized = JSON.stringify(result.replies);
      expect(serialized, label).not.toContain("LEAK-MARKER");
      expect(serialized, label).not.toContain("不该有");
      expect(serialized, label).not.toContain(BRIDGE_CODE);
    }
    // Valid non-completed shapes pass through exactly (no optional fields are invented).
    for (const valid of [
      { status: "rejected", reason: "not-online" },
      { status: "rejected", reason: "lane-busy" },
      { status: "timeout", reason: "reply-timeout" },
      { status: "uncertain", reason: "outcome-unknown" },
    ]) {
      const ports = makeBridgePorts({
        sessionBridgeSend: vi.fn(async () => valid as LinkSessionBridgeSendResult),
      });
      const result = await invoke(
        {
          method: "POST",
          path: BRIDGE_SEND_PATH,
          body: { sessionUid: "sess-1", app: "zcode", deviceId: "local", requestId: "req-1", text: "任务" },
        },
        ports,
      );
      expect(result.replies[0]!.status).toBe(200);
      expect(result.replies[0]!.data).toStrictEqual(valid);
    }

    const resetInvalid: ReadonlyArray<readonly [string, unknown]> = [
      ["reset=false", { app: "zcode", reset: false }],
      ["多字段", { app: "zcode", reset: true, code: BRIDGE_CODE }],
      ["app 不一致", { app: "antigravity", reset: true }],
      ["缺字段", { app: "zcode" }],
    ];
    for (const [label, raw] of resetInvalid) {
      const ports = makeBridgePorts({
        sessionBridgeReset: vi.fn(async () => raw as { app: "zcode"; reset: true }),
      });
      const result = await invoke(
        { method: "POST", path: BRIDGE_RESET_PATH, body: { sessionUid: "sess-1", app: "zcode", deviceId: "local" } },
        ports,
      );
      expectError(result, 500, "AGENT_LINK_BAD_RESPONSE");
      expect(JSON.stringify(result.replies), label).not.toContain(BRIDGE_CODE);
    }

    const unavailable = makeBridgePorts({
      sessionBridgeSend: vi.fn(async () => {
        throw Object.assign(new Error("LEAK-MARKER unavailable"), { code: "UNAVAILABLE" });
      }),
    });
    const mapped = await invoke(
      {
        method: "POST",
        path: BRIDGE_SEND_PATH,
        body: { sessionUid: "sess-1", app: "zcode", deviceId: "local", requestId: "req-1", text: "任务" },
      },
      unavailable,
    );
    expectError(mapped, 503, "AGENT_LINK_UNAVAILABLE");
    expect(JSON.stringify(mapped.replies)).not.toContain("LEAK-MARKER");

    const unknown = makeBridgePorts({
      sessionBridgeGuide: vi.fn(async () => {
        throw new Error("LEAK-MARKER unknown failure");
      }),
    });
    const failed = await invoke(
      { method: "POST", path: BRIDGE_GUIDE_PATH, body: { sessionUid: "sess-1", app: "zcode", deviceId: "local" } },
      unknown,
    );
    expectError(failed, 500, "AGENT_LINK_FAILED");
    expect(JSON.stringify(failed.replies)).not.toContain("LEAK-MARKER");
  });

  it("completed 回传边界与路由上限对齐：64000 接受，64001 与含 NUL 拒绝为 BAD_RESPONSE", async () => {
    const boundary = "a".repeat(64_000);
    const acceptedPorts = makeBridgePorts({
      sessionBridgeSend: vi.fn(async () => ({ status: "completed" as const, reply: boundary })),
    });
    const accepted = await invoke(
      {
        method: "POST",
        path: BRIDGE_SEND_PATH,
        body: { sessionUid: "sess-1", app: "zcode", deviceId: "local", requestId: "req-1", text: "任务" },
      },
      acceptedPorts,
    );
    expect(accepted.replies[0]!.status).toBe(200);
    expect((accepted.replies[0]!.data as { reply: string }).reply).toHaveLength(64_000);

    for (const [label, rawReply] of [
      ["64001 字符", "a".repeat(64_001)],
      ["含 NUL", "合法前缀\u0000后缀"],
    ] as const) {
      const ports = makeBridgePorts({
        sessionBridgeSend: vi.fn(async () => ({ status: "completed" as const, reply: rawReply })),
      });
      const result = await invoke(
        {
          method: "POST",
          path: BRIDGE_SEND_PATH,
          body: { sessionUid: "sess-1", app: "zcode", deviceId: "local", requestId: "req-1", text: "任务" },
        },
        ports,
      );
      expectError(result, 500, "AGENT_LINK_BAD_RESPONSE");
      expect(JSON.stringify(result.replies), label).not.toContain("aaaa");
    }
  });
});
