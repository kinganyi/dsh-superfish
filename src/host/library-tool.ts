import { extractHostSessionId, isSubagentExecContext } from "../app/host-session-identity.ts";
import type { LibraryService } from "../app/library-service.ts";
import { libraryKinds, type LibraryInput } from "../domain/library.ts";
import { redactMetaString } from "../domain/redact.ts";
import { DEFAULT_TOOL_OUTPUT, toolErrorResponse, toLosslessJsonObject, type DshToolDefinitionLike } from "./tool-primitives.ts";

const TOOL = "superfish_project_resource";
const kinds = libraryKinds.filter((kind) => kind !== "credential" && kind !== "note");

// Do not trust the schema alone. A direct caller must never supply identity, source,
// sharing, opaque refs, arbitrary fields, or a credential in place of a location.
function validArgs(args: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.entries(args).every(([key, value]) =>
    allowed.includes(key) && typeof value === "string" && value.length <= 2048
    && !/[\u0000-\u001f\u007f]/.test(value) && redactMetaString(value, 0) === value);
}

export function buildLibraryTool(
  library: Pick<LibraryService, "forSession" | "search" | "propose" | "revealForSession">,
): DshToolDefinitionLike {
  const invalid = () => toolErrorResponse(TOOL, "INVALID_ARGUMENTS", "请仅传当前操作需要的参数。禁止传递密码、密钥和临时链接。");
  const denied = () => toolErrorResponse(TOOL, "ACCESS_DENIED", "当前会话无权访问该项目资料，或资料已失效。");
  return {
    name: TOOL,
    description: "仅操作当前宿主会话所属项目的资料。先 search 查重，缺少时 propose 长期有用、已核实的非敏感位置，交给用户审核。绝不在参数中传密码、密钥。仅执行用户授权的具体任务确需凭据时，以已知凭据 id 单条 reveal，不向用户或其他工具复述明文。",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["search", "propose", "reveal"] },
        q: { type: "string", description: "search：资料名、地址或环境关键词，不含秘密。" },
        id: { type: "string", description: "reveal：search 返回的单一凭据 ID 或 sfcred:// 引用。" },
        kind: { type: "string", enum: kinds, description: "propose：主机、工作区、依赖、文档、产物或服务。" },
        title: { type: "string", description: "propose：有辨识度的用途名称。" },
        location: { type: "string", description: "propose：已确认的绝对路径、主机或固定 URL。" },
        environment: { type: "string", description: "propose：可选环境，例如预发布。" },
        note: { type: "string", description: "propose：简述可复用的依据，不要粘贴聊天记录。" },
      },
      required: ["action"],
      additionalProperties: false,
    },
    output: DEFAULT_TOOL_OUTPUT,
    async execute(args, exec) {
      try {
        const sid = extractHostSessionId(exec?.agent);
        if (!sid || isSubagentExecContext(exec) || !library.forSession(sid)) return denied();
        switch (args.action) {
          case "search": {
            if (!validArgs(args, ["action", "q"])) return invalid();
            const q = typeof args.q === "string" ? args.q.trim() : "";
            const results = library.search(sid, q).map((item) => ({
              id: item.id, kind: item.kind, title: item.title, location: item.location,
              credentialRef: item.kind === "credential" ? "sfcred://" + item.id : undefined,
              account: item.account, environment: item.environment, note: item.note,
              state: item.state, version: item.version, ref: item.ref, refState: item.refState,
              currentLocation: item.currentLocation,
            }));
            return toLosslessJsonObject({ ok: true, results });
          }
          case "propose": {
            if (!validArgs(args, ["action", "kind", "title", "location", "environment", "note"])) return invalid();
            const kind = kinds.find((value) => value === args.kind);
            if (!kind || typeof args.title !== "string" || typeof args.location !== "string") return invalid();
            const title = args.title.trim();
            const location = args.location.trim();
            if (!title || !location || /[?#]/.test(location) || /:\/\/[^/]*@/.test(location)) return invalid();
            const input: LibraryInput = {
              kind, title, location,
              environment: typeof args.environment === "string" ? args.environment.trim() : undefined,
              note: typeof args.note === "string" ? args.note.trim() : undefined,
            };
            // LibraryService re-checks normalized targets inside the write path.
            const { status, id } = await library.propose(sid, input, false);
            return toLosslessJsonObject({ ok: true, status, id });
          }
          case "reveal": {
            if (!validArgs(args, ["action", "id"]) || typeof args.id !== "string"
              || !/^(?:sfcred:\/\/)?[A-Za-z0-9_-]{1,128}$/.test(args.id)) return invalid();
            const secret = await library.revealForSession(sid, args.id);
            if (!secret) return denied();
            return { ok: true, secret };
          }
          default: return invalid();
        }
      } catch {
        // Neither a storage exception nor its input belongs in a model-visible response.
        return toolErrorResponse(TOOL, "LIBRARY_UNAVAILABLE", "无法访问此资料，请检查权限、资料状态及本机凭据保护服务。");
      }
    },
  };
}
