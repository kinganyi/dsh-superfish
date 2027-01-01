/**
 * Offline fixtures for the Codex link driver tests.
 *
 * Everything here is test-only: a fresh temporary sandbox, a 127.0.0.1 fixed
 * Responses stub for the real Codex app-server, and a local JSON-RPC fake for
 * deterministic fault scenarios. No real account, model or chat is used.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";

export interface LabSandbox {
  root: string;
  homeDir: string;
  codexHome: string;
  tempDir: string;
  appDataDir: string;
  localAppDataDir: string;
  workspace: string;
  cleanup(): void;
}

export function createLabSandbox(prefix = "sf-agent-link-codex-"): LabSandbox {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const homeDir = join(root, "home");
  const codexHome = join(root, "codex-home");
  const tempDir = join(root, "tmp");
  const appDataDir = join(root, "appdata");
  const localAppDataDir = join(root, "localappdata");
  const workspace = join(root, "workspace");
  for (const dir of [homeDir, codexHome, tempDir, appDataDir, localAppDataDir, workspace]) {
    mkdirSync(dir, { recursive: true });
  }
  let cleaned = false;
  return {
    root,
    homeDir,
    codexHome,
    tempDir,
    appDataDir,
    localAppDataDir,
    workspace,
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      // Only ever remove the dedicated temp directory this fixture created.
      const target = resolve(root);
      const base = resolve(tmpdir());
      if (!target.startsWith(base + sep) || !basename(target).startsWith(prefix)) {
        throw new Error(`refusing to remove unexpected fixture path: ${target}`);
      }
      let lastError: unknown;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
          rmSync(target, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
        } catch (error) {
          lastError = error;
        }
        if (!existsSync(target)) return;
        // Windows may briefly hold the directory handle after the child exits.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
      }
      if (lastError) throw lastError;
    },
  };
}

export function readJsonLines(path: string): any[] {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

export interface FixedReply {
  userText: string;
  reply: string;
}

export interface FixedModelRequest {
  body: any;
  userTexts: string[];
  lastUserText: string | null;
  contextValues: string[];
  contextNames: string[];
  developerTexts: string[];
}

export interface FixedModelServer {
  port: number;
  baseUrl: string;
  requests: FixedModelRequest[];
  close(): Promise<void>;
}

/**
 * 127.0.0.1-only Responses API stub. It only answers when the outbound model is
 * the fixed `test-fixed` and the current user text matches one of the replies.
 */
export async function startFixedModelServer(
  replies: FixedReply[],
  expectedModel = "test-fixed",
): Promise<FixedModelServer> {
  const pending = replies.map((entry) => ({ ...entry, used: false }));
  const requests: FixedModelRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== "POST" || !req.url || !req.url.endsWith("/v1/responses")) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on("end", () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (body.model !== expectedModel) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: { message: "unexpected model" } }));
          return;
        }
        const input = Array.isArray(body.input) ? body.input : [];
        const userTexts: string[] = [];
        const contextValues: string[] = [];
        const contextNames: string[] = [];
        const developerTexts: string[] = [];
        for (const item of input) {
          if (!item || typeof item !== "object") continue;
          if (item.role === "user") {
            const parts = Array.isArray(item.content) ? item.content : [];
            const text = parts
              .filter((part: any) => part && (part.type === "input_text" || part.type === "text") && typeof part.text === "string")
              .map((part: any) => part.text)
              .join("");
            if (text.length > 0) userTexts.push(text);
          }
          if (item.role === "developer") {
            const parts = Array.isArray(item.content) ? item.content : [];
            for (const part of parts) {
              if (part && typeof part.text === "string") developerTexts.push(part.text);
            }
          }
          if (item.type === "function_call_output") {
            if (typeof item.output === "string") contextValues.push(item.output);
            if (typeof item.name === "string") contextNames.push(item.name);
          }
        }
        const lastUserText = userTexts.length > 0 ? userTexts[userTexts.length - 1] : null;
        const matched = pending.find((entry) => !entry.used && entry.userText === lastUserText);
        const requestRecord: FixedModelRequest = {
          body,
          userTexts,
          lastUserText,
          contextValues,
          contextNames,
          developerTexts,
        };
        requests.push(requestRecord);
        if (!matched) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: { message: "no fixed reply for user text" } }));
          return;
        }
        matched.used = true;
        const reply = matched.reply;
        const assistantItem = {
          id: `msg_fixed_${requests.length}`,
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: reply, annotations: [] }],
        };
        const response = { id: `resp_fixed_${requests.length}`, status: "completed", output: [assistantItem] };
        const events = [
          { type: "response.created", response: { id: response.id, status: "in_progress", output: [] } },
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...assistantItem, content: [], status: "in_progress" },
          },
          {
            type: "response.output_text.delta",
            output_index: 0,
            content_index: 0,
            item_id: assistantItem.id,
            delta: reply,
          },
          { type: "response.output_item.done", output_index: 0, item: assistantItem },
          { type: "response.completed", response },
        ];
        const data = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Content-Length", String(Buffer.byteLength(data)));
        res.end(data);
      } catch (error) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: { message: error instanceof Error ? error.message : String(error) } }));
      }
    });
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    async close() {
      await new Promise<void>((resolvePromise) => {
        try {
          server.close(() => resolvePromise());
          (server as any).closeAllConnections?.();
        } catch {
          resolvePromise();
        }
      });
    },
  };
}

export type FakeCodexScenario =
  | "basic"
  | "filter"
  | "busy"
  | "archived"
  | "deleted"
  | "timeout-send"
  | "timeout-completion"
  | "wrong-receipt"
  | "identity-change"
  | "api-key-anonymous"
  | "wrong-home"
  | "workspace-mismatch"
  | "list-absence"
  | "turn-failed"
  | "turn-failed-quota"
  | "turn-failed-rate-limit"
  | "quota-rpc";

export interface FakeCodexFixture {
  sandbox: LabSandbox;
  executable: string;
  argsPrefix: string[];
  logPath: string;
  flipFile: string;
  readLog(): any[];
  flipIdentity(): void;
  cleanup(): void;
}

const FAKE_SERVER_SOURCE = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
function arg(name, fallback) {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : fallback;
}
const scenario = arg("--scenario", "basic");
const logPath = arg("--log", "");
const flipFile = arg("--flip-file", "");
const otherHome = arg("--home-other", "");
const stateFile = arg("--state-file", "");
const threads = new Map();
const archived = new Set();
let counter = 0;
let turnCounter = 0;

// Optional durable state (used only by the quota replay scenario so a fresh fake process can
// observe the previous process's native history without changing any other scenario).
if (stateFile && existsSync(stateFile)) {
  try {
    const saved = JSON.parse(readFileSync(stateFile, "utf8"));
    for (const entry of saved.threads || []) threads.set(entry[0], entry[1]);
    for (const id of saved.archived || []) archived.add(id);
    counter = saved.counter || 0;
    turnCounter = saved.turnCounter || 0;
  } catch {}
}
function persist() {
  if (!stateFile) return;
  try {
    writeFileSync(stateFile, JSON.stringify({
      threads: Array.from(threads.entries()),
      archived: Array.from(archived),
      counter,
      turnCounter,
    }));
  } catch {}
}

function nowSec() { return Math.floor(Date.now() / 1000); }
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
function log(method, params) {
  if (logPath) appendFileSync(logPath, JSON.stringify({ method, params }) + "\\n");
}
function makeThread(id, params) {
  const cwd = params.cwd || process.cwd();
  const modelProvider = params.modelProvider || "lab";
  const model = params.model || "test-fixed";
  return {
    id,
    environments: null,
    extra: null,
    sessionId: id,
    forkedFromId: null,
    attachedToThreadId: null,
    parentThreadId: null,
    preview: "",
    ephemeral: false,
    section: null,
    sectionEnteredAt: null,
    projectId: null,
    historyMode: "paginated",
    modelProvider,
    model,
    reasoningEffort: null,
    createdAt: nowSec(),
    updatedAt: nowSec(),
    recencyAt: nowSec(),
    status: { type: "idle" },
    path: null,
    cwd,
    cliVersion: "fake-codex",
    originator: "fake",
    source: "vscode",
    canAcceptDirectInput: true,
    threadSource: null,
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: null,
    daybreakEnabled: null,
    daybreakProgramPropagationEnrolled: false,
    turns: [],
  };
}
function startResponse(thread, params) {
  return {
    isolatedDynamicTools: false,
    thread,
    model: thread.model,
    modelProvider: thread.modelProvider,
    serviceTier: null,
    disabledPluginIds: [],
    cwd: thread.cwd,
    runtimeWorkspaceRoots: [thread.cwd],
    instructionSources: [],
    approvalPolicy: params.approvalPolicy || "never",
    approvalsReviewer: "user",
    sandbox: { type: "readOnly", networkAccess: false },
    activePermissionProfile: null,
    reasoningEffort: null,
    multiAgentMode: "explicitRequestOnly",
  };
}
function resumeResponse(thread, params) {
  return {
    ...startResponse(thread, params),
    collaborationMode: null,
    initialTurnsPage: null,
    turnsBackwardsCursor: null,
    itemsBackwardsCursor: null,
    itemsRevision: null,
  };
}
function accountRead() {
  if (scenario === "api-key-anonymous") {
    return { account: { type: "apiKey" }, userId: null, requiresOpenaiAuth: false, workspaceRouting: null };
  }
  const flipped = scenario === "identity-change" && flipFile && existsSync(flipFile);
  if (flipped) {
    return {
      account: { type: "chatgpt", email: "other@example.invalid", planType: "plus", workspaceName: "other" },
      userId: "user-2",
      requiresOpenaiAuth: true,
      workspaceRouting: { chatgptAccountId: "acct-2", backendOrigin: "https://other.invalid" },
    };
  }
  return { account: null, userId: null, requiresOpenaiAuth: false, workspaceRouting: null };
}
function clone(value) { return JSON.parse(JSON.stringify(value)); }

if (scenario === "workspace-mismatch") {
  const foreign = makeThread("foreign-thread", { cwd: "/foreign/workspace", modelProvider: "lab", model: "test-fixed" });
  foreign.name = "foreign";
  threads.set(foreign.id, foreign);
}

function handle(msg) {
  const method = msg && msg.method;
  const id = msg && msg.id;
  const params = (msg && msg.params) || {};
  if (!method) return;
  if (method === "initialized") return;
  log(method, params);
  if (id === undefined) return;
  function reply(result) { send({ id, result }); }
  function fail(message, code) { send({ id, error: { code: code || -32600, message } }); }

  if (method === "initialize") {
    reply({
      userAgent: "fake-codex/0.0.1 (offline test)",
      codexHome: scenario === "wrong-home" ? otherHome : process.env.CODEX_HOME,
      platformFamily: process.platform === "win32" ? "windows" : "unix",
      platformOs: process.platform,
    });
    return;
  }
  if (method === "account/read") { reply(accountRead()); return; }
  if (method === "thread/start") {
    counter += 1;
    const thread = makeThread("fake-thread-" + counter, params);
    if (scenario === "busy") thread.status = { type: "active", activeFlags: [] };
    if (scenario === "archived") archived.add(thread.id);
    threads.set(thread.id, thread);
    persist();
    reply(startResponse(thread, params));
    if (scenario === "deleted") {
      setTimeout(() => send({ method: "thread/deleted", params: { threadId: thread.id } }), 5);
    }
    return;
  }
  if (method === "thread/name/set") {
    const thread = threads.get(params.threadId);
    if (!thread) { fail("thread not loaded: " + params.threadId); return; }
    thread.name = params.name;
    persist();
    reply({});
    send({ method: "thread/name/updated", params: { threadId: "not-the-target", threadName: "干扰标题" } });
    send({ method: "thread/name/updated", params: { threadId: thread.id, threadName: params.name } });
    return;
  }
  if (method === "thread/archive") {
    if (!threads.has(params.threadId)) { fail("thread not loaded: " + params.threadId); return; }
    archived.add(params.threadId);
    persist();
    reply({});
    send({ method: "thread/archived", params: { threadId: params.threadId } });
    return;
  }
  if (method === "thread/unarchive") {
    if (!threads.has(params.threadId)) { fail("thread not loaded: " + params.threadId); return; }
    archived.delete(params.threadId);
    persist();
    reply({});
    send({ method: "thread/unarchived", params: { threadId: params.threadId } });
    return;
  }
  if (method === "thread/read") {
    const thread = threads.get(params.threadId);
    if (!thread) { fail("thread not loaded: " + params.threadId); return; }
    reply({ thread: clone(thread), readState: null });
    return;
  }
  if (method === "thread/resume") {
    const thread = threads.get(params.threadId);
    if (!thread) { fail("no rollout found for thread id " + params.threadId); return; }
    if (archived.has(thread.id)) {
      fail("session " + thread.id + " is archived. Run codex unarchive " + thread.id + " to unarchive it first.");
      return;
    }
    if (scenario === "busy") thread.status = { type: "active", activeFlags: [] };
    reply(resumeResponse(clone(thread), params));
    return;
  }
  if (method === "thread/list") {
    let all = Array.from(threads.values());
    if (scenario === "filter") {
      const other = makeThread("other-workspace-thread", { cwd: "/other/workspace", modelProvider: "lab", model: "test-fixed" });
      other.name = "其他工作区";
      all.push(other);
    }
    if (Array.isArray(params.includedThreadIds)) {
      all = all.filter((thread) => params.includedThreadIds.includes(thread.id));
    }
    if (params.archived === true) all = all.filter((thread) => archived.has(thread.id));
    else all = all.filter((thread) => !archived.has(thread.id));
    if (typeof params.cwd === "string" && scenario !== "filter") {
      all = all.filter((thread) => thread.cwd === params.cwd);
    }
    if (typeof params.searchTerm === "string" && params.searchTerm) {
      const needle = params.searchTerm.toLowerCase();
      all = all.filter((thread) => ((thread.name || thread.preview || "").toLowerCase().includes(needle)));
    }
    const pageSize = 2;
    let start = Number(params.cursor || 0);
    if (!Number.isFinite(start) || start < 0) start = 0;
    const page = all.slice(start, start + pageSize);
    const nextCursor = start + pageSize < all.length ? String(start + pageSize) : null;
    reply({ data: clone(page), readStates: {}, nextCursor, backwardsCursor: null });
    return;
  }
  if (method === "turn/start") {
    const thread = threads.get(params.threadId);
    if (!thread) { fail("no rollout found for thread id " + params.threadId); return; }
    if (archived.has(thread.id)) {
      fail("session " + thread.id + " is archived. Run codex unarchive " + thread.id + " to unarchive it first.");
      return;
    }
    if (scenario === "busy") { fail("thread is already active"); return; }
    if (scenario === "timeout-send") return;
    if (scenario === "quota-rpc") {
      fail("You have exceeded your current quota. Please try again later.", -32000);
      return;
    }
    turnCounter += 1;
    const text = Array.isArray(params.input) && params.input[0] && typeof params.input[0].text === "string"
      ? params.input[0].text
      : "";
    const turnId = "fake-turn-" + turnCounter;
    const replyText = "FAKE_REPLY_" + turnCounter + "  甲\\n🙂";
    const userItem = {
      type: "userMessage",
      id: "fake-user-" + turnCounter,
      clientId: params.clientUserMessageId || null,
      content: [{ type: "text", text, text_elements: [] }],
    };
    const agentItem = {
      type: "agentMessage",
      id: "fake-agent-" + turnCounter,
      text: replyText,
      phase: null,
      moderation: null,
      memoryCitation: null,
      delivery: null,
      questions: null,
      fileEnvironment: null,
    };
    const isQuotaFailed = scenario === "turn-failed-quota";
    const isFailed = scenario === "turn-failed" || isQuotaFailed || scenario === "turn-failed-rate-limit";
    const failureMessage = isQuotaFailed
      ? "You have hit your usage limit for the 5-hour window. Try again after reset."
      : scenario === "turn-failed-rate-limit"
        ? "rate limit exceeded, retry in 1s"
        : "lab failure";
    const completedStatus = isFailed ? "failed" : "completed";
    const completionTurn = {
      id: turnId,
      clientTurnId: null,
      rootTurnId: turnId,
      items: isFailed ? [] : [agentItem],
      itemsView: "loaded",
      status: completedStatus,
      error: isFailed ? { message: failureMessage, codexErrorInfo: null, additionalDetails: null, misalignment: null } : null,
      startedAt: nowSec(),
      completedAt: nowSec(),
      durationMs: 1,
    };
    thread.turns.push({
      id: turnId,
      clientTurnId: null,
      rootTurnId: turnId,
      items: isFailed ? [userItem] : [userItem, agentItem],
      itemsView: "loaded",
      status: completedStatus,
      error: completionTurn.error,
      startedAt: nowSec(),
      completedAt: nowSec(),
      durationMs: 1,
    });
    persist();
    const started = {
      id: turnId,
      clientTurnId: null,
      rootTurnId: turnId,
      items: [],
      itemsView: "notLoaded",
      status: "inProgress",
      error: null,
      startedAt: null,
      completedAt: null,
      durationMs: null,
    };
    if (scenario === "wrong-receipt") {
      setTimeout(() => send({ id: 424242, result: { turn: { id: "wrong-turn", status: "inProgress" } } }), 5);
      setTimeout(() => send({ id, result: { turn: started } }), 10);
      setTimeout(() => send({ method: "turn/completed", params: { threadId: "wrong-thread", turn: completionTurn } }), 15);
      setTimeout(() => send({ method: "turn/completed", params: { threadId: thread.id, turn: { ...completionTurn, id: "wrong-turn" } } }), 20);
      setTimeout(() => send({ method: "turn/completed", params: { threadId: thread.id, turn: completionTurn } }), 35);
      return;
    }
    reply({ turn: started });
    if (scenario === "timeout-completion") {
      setTimeout(() => send({ method: "turn/completed", params: { threadId: thread.id, turn: completionTurn } }), 5000);
      return;
    }
    setTimeout(() => send({ method: "turn/completed", params: { threadId: thread.id, turn: completionTurn } }), 15);
    return;
  }
  fail("unknown method " + method, -32601);
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  handle(msg);
});
`;

export function createFakeCodexFixture(scenario: FakeCodexScenario): FakeCodexFixture {
  const sandbox = createLabSandbox("sf-agent-link-codex-fake-");
  const scriptPath = join(sandbox.root, "fake-codex-server.mjs");
  writeFileSync(scriptPath, FAKE_SERVER_SOURCE, "utf8");
  const logPath = join(sandbox.root, "requests.jsonl");
  const flipFile = join(sandbox.root, "identity.flipped");
  const otherHome = join(sandbox.root, "other-home");
  mkdirSync(otherHome, { recursive: true });
  writeFileSync(logPath, "", "utf8");
  return {
    sandbox,
    executable: process.execPath,
    argsPrefix: [
      scriptPath,
      "--scenario",
      scenario,
      "--log",
      logPath,
      "--flip-file",
      flipFile,
      "--home-other",
      otherHome,
      ...(scenario === "turn-failed-quota" ? ["--state-file", join(sandbox.root, "fake-codex-state.json")] : []),
    ],
    logPath,
    flipFile,
    readLog() {
      return readJsonLines(logPath);
    },
    flipIdentity() {
      writeFileSync(flipFile, "changed", "utf8");
    },
    cleanup() {
      sandbox.cleanup();
    },
  };
}
