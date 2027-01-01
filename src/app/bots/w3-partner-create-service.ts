/**
 * W3 伙伴 BOT 页深化 · 「极简新建伙伴」正式入口。
 *
 * 结论（读码核实）：QuickCreateBotModal 调 /superfish/api/v3/bots/quick-create 的 sample2
 * Sample2BotProvisioningService 是 Gate-Sample 台账（直接 INSERT sf_bots + sf_s2_bot_runtime，
 * 不走 engine.createBot），不是正式建档。本服务走正式 engine.createBot（与 panel-routes
 * buildWaveBProvisioningPorts.profile.createProfile 同一调用形状：kind='agent'、scopeKind='org'、
 * scopeId='org:default'、whenText=一句话职责），失败原样返回真实错误、绝不假成功。
 */
import type { CallAttributionOptions, EngineForPanel } from "../../domain/engine.ts";
import { W3PartnerError } from "./w3-project-personal-memory-service.ts";

export interface W3PartnerCreateInput {
  readonly name: string;
  readonly responsibility: string;
  readonly avatarUrl?: string;
}

export interface W3PartnerCreateResult {
  readonly botId: string;
  readonly name: string;
  readonly tagline: string;
  readonly avatarUrl: string | null;
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

const AVATAR_URL_MAX_LENGTH = 2048;
const AVATAR_DATA_MAX_BYTES = 512 * 1024;
const AVATAR_DATA_URL_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)$/i;

function isValidAvatarUrl(value: string): boolean {
  if (/^data:/i.test(value)) {
    const match = AVATAR_DATA_URL_RE.exec(value);
    if (!match) return false;
    const b64 = match[1]!;
    if (b64.length % 4 === 1) return false;
    const decoded = Buffer.from(b64, "base64");
    // Non-canonical base64 (e.g. "====" garbage) must not pass; buffer round-trip needs to match.
    if (decoded.toString("base64").replace(/=+$/, "") !== b64.replace(/=+$/, "")) return false;
    return decoded.length <= AVATAR_DATA_MAX_BYTES;
  }
  if (value.length > AVATAR_URL_MAX_LENGTH) return false;
  if (/[\s\x00-\x1F\x7F]/.test(value)) return false;
  if (!/^https?:\/\//i.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export class W3PartnerCreateService {
  constructor(private readonly engine: EngineForPanel) {}

  createPartner(input: W3PartnerCreateInput, actorId = "owner", options?: CallAttributionOptions): W3PartnerCreateResult {
    const name = clean(input?.name);
    if (!name) throw new W3PartnerError("INVALID_PARTNER_NAME", "请填写伙伴名字", 400);
    if (Buffer.byteLength(name, "utf8") > 80) throw new W3PartnerError("INVALID_PARTNER_NAME", "伙伴名字过长（最多 80 字节）", 400);
    const responsibility = clean(input?.responsibility);
    if (!responsibility) throw new W3PartnerError("INVALID_PARTNER_RESPONSIBILITY", "请填写一句话职责", 400);
    const avatarUrl = clean(input?.avatarUrl) || null;
    if (avatarUrl && !isValidAvatarUrl(avatarUrl)) {
      throw new W3PartnerError(
        "INVALID_AVATAR_URL",
        "头像地址需为 http(s) 链接（≤2048 字符）或 png/jpeg/webp/gif 的 base64 data URL（≤512KB）",
        400,
      );
    }

    const listed = this.engine.listBots();
    if (listed.ok) {
      const duplicate = listed.data.find((bot) => bot.name === name && bot.scopeKind === "org" && bot.scopeId === "org:default");
      if (duplicate) throw new W3PartnerError("BOT_NAME_CONFLICT", `已经有同名伙伴「${name}」，请换个名字`, 409);
    }

    const created = this.engine.createBot(
      {
        name,
        kind: "agent",
        scopeKind: "org",
        scopeId: "org:default",
        whenText: responsibility,
        ...(avatarUrl ? { personaRef: avatarUrl } : {}),
      },
      actorId,
      options,
    );
    if (!created.ok) {
      const code = created.code || "BOT_CREATE_FAILED";
      throw new W3PartnerError(code, created.message || "伙伴创建失败", code.includes("CONFLICT") ? 409 : 400);
    }
    return {
      botId: created.data.botId,
      name: created.data.name,
      tagline: created.data.currentVersion?.whenText ?? responsibility,
      avatarUrl: created.data.personaRef ?? null,
    };
  }
}
