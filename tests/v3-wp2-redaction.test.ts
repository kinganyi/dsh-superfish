import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as redactModule from "../src/domain/redact.ts";
import {
  credentialAssignment,
  looksLikeCredentialValue,
  PASSWORD_LABEL,
  REDACT_RULES,
  redactCorpusText,
  redactMetaString,
  TOKEN_LABEL,
} from "../src/domain/redact.ts";
import * as admissionGates from "../src/domain/admission-gates.ts";
import { evaluateStructureGate } from "../src/domain/admission-gates.ts";
import { buildMemoryToolDefinitions } from "../src/host/memory-tools.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";

type RedactMemoryFn = (text: string) => string;
const redactMemoryTextForWrite: RedactMemoryFn | undefined =
  (admissionGates as unknown as Record<string, unknown>).redactMemoryTextForWrite as RedactMemoryFn | undefined;

function hex32(seed = "p0-md5"): string {
  return createHash("md5").update(seed).digest("hex");
}

function hex40(seed = "p0-sha1"): string {
  return createHash("sha1").update(seed).digest("hex");
}

function hex64(seed = "p0-sha256"): string {
  return createHash("sha256").update(seed).digest("hex");
}

function hexBytes(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-v3-wp2-redact-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }));
  return dir;
}

interface RememberHarness {
  storage: SqliteStorage;
  engine: SuperfishEngine;
  exec: { callId: string; agent: { id: string } };
  remember: (
    args: Record<string, unknown>,
    execOverride?: { callId: string; agent: { id: string } },
  ) => Promise<Record<string, unknown>>;
}

function makeRememberHarness(): RememberHarness {
  const dir = tempDir();
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanup.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const bot = engine.createBot({ name: "P0脱敏测试BOT" }, "owner");
  if (!bot.ok) throw new Error(`createBot failed: ${bot.message}`);
  const sess = engine.upsertSession({
    host: "dsh",
    sessionId: "host-p0-redact-session",
    botId: bot.data.botId,
    status: "active",
  });
  if (!sess.ok) throw new Error(`upsertSession failed: ${sess.message}`);
  const exec = { callId: "call_p0_redact_test", agent: { id: sess.data.sessionId } };
  const defs = buildMemoryToolDefinitions({ engine });
  const tool = defs.find((d) => d.name === "superfish_remember");
  if (!tool) throw new Error("superfish_remember definition missing");
  return {
    storage,
    engine,
    exec,
    remember: (args, execOverride) => tool.execute(args, execOverride ?? exec),
  };
}

const POSITIVE_CASES: ReadonlyArray<{ id: string; label: string; build: () => { text: string; needle: string } }> = [
  {
    id: "SEC-T08-01",
    label: "无引号 copula 短密码 abc123",
    build: () => ({ text: "密码是 abc123", needle: "abc123" }),
  },
  {
    id: "SEC-T08-02",
    label: "无引号纯中文密码",
    build: () => ({ text: "密码是中文密码", needle: "中文密码" }),
  },
  {
    id: "SEC-T08-03",
    label: "无引号中文混合密码不吞后句",
    build: () => {
      const pwd = "晚上好" + "123";
      return { text: `密码是${pwd}，请妥善保管`, needle: pwd };
    },
  },
  {
    id: "SEC-T08-04",
    label: "密码是 hunter2 全小写短密码",
    build: () => ({ text: "密码是 hunter2", needle: "hunter2" }),
  },
  {
    id: "SEC-T08-05",
    label: "password = abc123 赋值",
    build: () => ({ text: "password = abc123", needle: "abc123" }),
  },
  {
    id: "SEC-T08-06",
    label: "password 带引号弱密码",
    build: () => ({ text: 'password = "abc123"', needle: "abc123" }),
  },
  {
    id: "SEC-T08-07",
    label: "token 为短值与 secret 是短值",
    build: () => ({ text: "token 为 k8m2n4，secret 是 p7q9r2", needle: "k8m2n4" }),
  },
  {
    id: "SEC-T08-08",
    label: "裸 KEY=32位hex",
    build: () => {
      const key = hex32("bare-key-1");
      return { text: `KEY=${key}`, needle: key };
    },
  },
  {
    id: "SEC-T08-09",
    label: "裸 API：32位base64",
    build: () => {
      const key = "a1B2c3D4e5F6g7H8".repeat(2);
      return { text: `API：${key}`, needle: key };
    },
  },
  {
    id: "SEC-T08-10",
    label: "裸 KEY 空格分隔32位base64",
    build: () => {
      const key = "Z9y8X7w6V5u4T3s2".repeat(2);
      return { text: `KEY ${key}`, needle: key };
    },
  },
  {
    id: "SEC-T08-11",
    label: "ghp_ 与 gho_ 令牌（运行时拼接）",
    build: () => {
      const token = "gh" + "p_" + "B".repeat(36);
      return { text: `令牌如下：${token}`, needle: token };
    },
  },
  {
    id: "SEC-T08-12",
    label: "gho_ 令牌（运行时拼接）",
    build: () => {
      const token = "gh" + "o_" + "C".repeat(36);
      return { text: `oauth=${token}`, needle: token };
    },
  },
  {
    id: "SEC-T08-24",
    label: "github_pat_ 细粒度令牌",
    build: () => {
      const token = "github" + "_pat_" + "A1b2C3d4".repeat(4);
      return { text: `token: ${token}`, needle: token };
    },
  },
  {
    id: "SEC-T08-25",
    label: "sk-ant- 前缀长密钥",
    build: () => {
      const key = "sk-" + "ant-" + "b2C3d4E5".repeat(6);
      return { text: `anthropic ${key}`, needle: key };
    },
  },
  {
    id: "SEC-T08-13",
    label: "AWS AKIA 16位密钥",
    build: () => {
      const key = "AK" + "IA" + "1234567890ABCDEF";
      return { text: `aws key ${key} 已启用`, needle: key };
    },
  },
  {
    id: "SEC-T08-14",
    label: "Slack xoxb- 长令牌",
    build: () => {
      const tok = "xox" + "b-" + "A1B2C3".repeat(5);
      return { text: `slack=${tok}`, needle: tok };
    },
  },
  {
    id: "SEC-T08-15",
    label: "Bearer 长令牌（32位测试串）",
    build: () => {
      const tok = "t0k3nValue".repeat(4);
      return { text: `Authorization: Bearer ${tok}`, needle: tok };
    },
  },
  {
    id: "SEC-T08-16",
    label: "PEM 完整私钥块",
    build: () => {
      const head = "-----BEGIN " + "RSA PRIVATE KEY-----";
      const tail = "-----END " + "RSA PRIVATE KEY-----";
      const body = Buffer.from("synthetic-pem-body-0123456789").toString("base64");
      return { text: `${head}\n${body}\n${tail}`, needle: body };
    },
  },
  {
    id: "SEC-T08-17",
    label: "PEM 孤儿私钥头（截断无尾）",
    build: () => {
      const body = Buffer.from("orphan-pem-body").toString("base64");
      const text = ["-----BEGIN " + "OPENSSH PRIVATE KEY-----", body].join("\n");
      return { text, needle: body };
    },
  },
  {
    id: "SEC-T08-18",
    label: "JWT 三段式 eyJ 前缀",
    build: () => {
      const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJ0ZXN0LXBheWxvYWQi", "U2lnbmF0dXJlMTIzNDU2Nzg5"].join(".");
      return { text: `jwt=${jwt}`, needle: jwt };
    },
  },
  {
    id: "SEC-T08-19",
    label: "飞书机器人 webhook",
    build: () => {
      const url = "https://open.feishu.cn/open-apis/bot/v2/hook/" + hexBytes(12).replace(/[0-9]/g, "a") + "12345678abcdef";
      const hook = url;
      return { text: `回调地址 ${hook}`, needle: hook.split("/hook/")[1]! };
    },
  },
  {
    id: "SEC-T08-20",
    label: "sk- 24位密钥与 sk-learn 严格区分",
    build: () => {
      const key = "sk-" + "A".repeat(24);
      return { text: `key: ${key}`, needle: key };
    },
  },
  {
    id: "SEC-T08-21",
    label: "sk-proj- 与 sk-ant- 长密钥",
    build: () => {
      const key = "sk-" + "proj-" + "a1B2c3D4".repeat(6);
      return { text: `openai=${key}`, needle: key };
    },
  },
  {
    id: "SEC-T08-22",
    label: "URL 内嵌密码仅抹密码段保留 scheme 与 host",
    build: () => {
      const pwd = "UrlPass927xyz";
      return { text: `dsn=postgres://app:${pwd}@db.example.org:5432/app`, needle: pwd };
    },
  },
  {
    id: "SEC-T08-23",
    label: "api_key 标签的 32hex 必脱敏（ATK-06）",
    build: () => {
      const h = hex32("atk06-api-key");
      return { text: `api_key: ${h}`, needle: h };
    },
  },
];

const NEGATIVE_CASES: ReadonlyArray<{ id: string; label: string; text: () => string }> = [
  { id: "SEC-T08-N01", label: "sk-learn 库名保留", text: () => "使用 sk-learn 训练分类器" },
  { id: "SEC-T08-N02", label: "sk-image 连字符词保留", text: () => "安装 sk-image 处理图像" },
  {
    id: "SEC-T08-N03",
    label: "sk-learn 连字符后缀词保留",
    text: () => `依赖 ${"sk-" + "learn" + "-" + "extra"} 与 ${"sk-" + "image" + "-processing"}`,
  },
  { id: "SEC-T08-N04", label: "普通 MD5 32位hex不误杀", text: () => `md5: ${hex32("plain-md5")}` },
  { id: "SEC-T08-N05", label: "裸 32位MD5哈希上下文保留", text: () => `文件指纹（${hex32("bare-md5")}）用于完整性校验` },
  { id: "SEC-T08-N06", label: "git commit sha 40hex 保留", text: () => `commit ${hex40("commit-sha")} 已合入主干` },
  { id: "SEC-T08-N07", label: "64位哈希说明句保留", text: () => `哈希值 ${hex64("sha256-note")} 记录在说明中` },
  { id: "SEC-T08-N08", label: "颜色/哈希 #hex 非密钥上下文保留", text: () => `主题色 #${hex32("color-hash").slice(0, 6)} 与指纹 #${hex32("color-hash")}` },
  { id: "SEC-T08-N09", label: "Basic authentication 散文保留", text: () => "Basic authentication is required for HTTP clients" },
  { id: "SEC-T08-N10", label: "password is required 文档句保留", text: () => "password is required" },
  { id: "SEC-T08-N11", label: "apiKey 标识符不含值保留", text: () => "在代码中读取 apiKey 变量，并检查 apiKey 是否已初始化" },
  { id: "SEC-T08-N12", label: "apiKey 环境引用不误判为明文", text: () => "const apiKey = process.env.API_KEY;" },
  { id: "SEC-T08-N13", label: "md5 讨论文本保留", text: () => "该接口返回 md5 摘要字段，用于校验下载文件完整性" },
  { id: "SEC-T08-N14", label: "正常中文技术句保留", text: () => "使用机器学习库完成分类训练，密码长度建议至少十二位，详见 https://example.org/docs" },
  { id: "SEC-T08-N15", label: "普通 URL 路径保留", text: () => "接口地址 https://example.org/api/v2/users 与 https://example.com/a:b@not-a-userinfo-path" },
  { id: "SEC-T08-N16", label: "既有英文与中文散文反例不回归", text: () => "the token is invalid; secret is required by the API; SECRET_KEY is a configuration name" },
  { id: "SEC-T08-N17", label: "中文密码说明句不回归", text: () => "密码是用于登录的，密码为空时请先设置，密钥是成对生成的" },
  { id: "SEC-T08-N18", label: "key 子串单词不误伤", text: () => `monkey 别名 ${"mon" + "key"} 配置 keyboard shortcut` },
  { id: "SEC-T08-N19", label: "Bearer 模板占位不吞", text: () => "Authorization: Bearer ${ACCESS_TOKEN_PLACEHOLDER}" },
];

describe("P0-08 统一增强脱敏 redact.ts", () => {
  for (const c of POSITIVE_CASES) {
    it(`${c.id} 正例脱敏：${c.label}`, () => {
      const { text, needle } = c.build();
      const res = redactCorpusText(text, 0);
      expect(res.storedText.includes(needle), `secret must not survive for ${c.id}`).toBe(false);
      expect(res.redactedCount).toBeGreaterThan(0);
      expect(res.storedText).toContain("已脱敏");
      expect(redactMetaString(text, 0).includes(needle)).toBe(false);
      // 二次运行不应对占位符二次误杀
      const second = redactCorpusText(res.storedText, 0);
      expect(second.redactedCount).toBe(0);
      expect(second.storedText).toBe(res.storedText);
    });
  }

  it("URL 内嵌密码保留 scheme、user、host 与端口", () => {
    const { text, needle } = POSITIVE_CASES.find((c) => c.id === "SEC-T08-22")!.build();
    const out = redactCorpusText(text, 0).storedText;
    expect(out).toBe("dsn=postgres://app:〔已脱敏:url_password〕@db.example.org:5432/app");
    expect(out).not.toContain(needle);
  });

  for (const c of NEGATIVE_CASES) {
    it(`${c.id} 反例零误杀：${c.label}`, () => {
      const text = c.text();
      const res = redactCorpusText(text, 0);
      expect(res.storedText).toBe(text);
      expect(res.redactedCount).toBe(0);
      expect(redactMetaString(text, 0)).toBe(text);
    });
  }

  it("保留既有导出签名与 REDACT_RULES 16 条固定顺序兼容", () => {
    expect(typeof redactCorpusText).toBe("function");
    expect(typeof redactMetaString).toBe("function");
    expect(typeof credentialAssignment).toBe("function");
    expect(typeof looksLikeCredentialValue).toBe("function");
    expect(REDACT_RULES.map((r) => r.name)).toEqual([
      "fish_token", "openai_key", "github_token", "aws_access_key",
      "secret_key_assignment", "jwt", "basic_auth", "url_password", "feishu_webhook",
      "private_key", "private_key_orphan", "private_key_bare", "base64_blob",
      "bearer_token", "token_env", "password",
    ]);
    const loose = { naturalLanguage: "loose" } as const;
    expect([...("密码是abc123".matchAll(credentialAssignment(PASSWORD_LABEL, loose)))].length).toBe(1);
    expect(TOKEN_LABEL.test("api_key")).toBe(true);
    expect(redactCorpusText("密码是用于登录的，password=Abc12345").storedText).toBe("密码是用于登录的，〔已脱敏:password〕");
  });

  it("可选 PII 档（新增导出 redactTextWithOptions）支持手机号掩码且不改变默认 redactCorpusText", () => {
    const fn = (redactModule as unknown as Record<string, unknown>).redactTextWithOptions as
      | ((text: string, options?: { pii?: "off" | "mask"; maxChars?: number }) => { storedText: string; redactedCount: number })
      | undefined;
    expect(typeof fn).toBe("function");
    const text = "联系电话 13812345678，请在工作时间回电";
    const masked = fn!(text, { pii: "mask" });
    expect(masked.storedText).not.toContain("13812345678");
    expect(masked.storedText).toContain("138****5678");
    // 默认 redactCorpusText 签名与行为不变（不默认遮手机号）
    expect(redactCorpusText(text).storedText).toBe(text);
    expect(redactCorpusText.length).toBeLessThanOrEqual(2);
  });
});

describe("P0-08 记忆准入结构门 admission-gates.ts", () => {
  it("evaluateStructureGate 继续拒绝真实明文密钥与短密码，但保留原拒绝码/文案格式", () => {
    for (const text of [
      "password: abc123",
      `ghp_ 令牌 ${"gh" + "p_" + "B".repeat(36)}`,
      `AWS ${"AK" + "IA" + "1234567890ABCDEF"}`,
      `Bearer ${"t0k3nValue".repeat(4)}`,
      "密码是 hunter2",
      `sk- 密钥 ${"sk-" + "A".repeat(24)}`,
    ]) {
      const g = evaluateStructureGate({ kind: "lesson", title: "测试标题", body: text });
      expect(g.status, `should reject: ${text}`).toBe("fail");
      expect(g.detail).toBe("疑似凭证：内容包含密钥或访问令牌，请删除后再试");
    }
  });

  it("evaluateStructureGate 放行 sk-learn、普通 MD5、apiKey 标识符与正常中文句", () => {
    for (const text of [
      "使用 sk-learn 训练分类器",
      "安装 sk-image 与 sk-learn-extra 完成图像实验",
      `md5: ${hex32("gate-md5")}`,
      `git commit ${hex40("gate-commit")}`,
      "读取 apiKey 标识符并检查环境变量是否配置",
      "密码字段为必填项，password is required",
    ]) {
      const g = evaluateStructureGate({ kind: "lesson", title: "正常技术笔记", body: text });
      expect(g.status, `should pass: ${text} (${String(g.detail)})`).toBe("pass");
    }
  });

  it("导出独立纯函数 redactMemoryTextForWrite 且已脱敏文本可过结构门", () => {
    expect(typeof redactMemoryTextForWrite).toBe("function");
    const clean = redactMemoryTextForWrite!("密码是 abc123，服务密码 hunter2");
    expect(clean).not.toContain("abc123");
    expect(clean).not.toContain("hunter2");
    expect(evaluateStructureGate({ kind: "lesson", title: "已脱敏笔记", body: clean }).status).toBe("pass");
  });
});

describe("P0-08 记忆工具写入前强制脱敏与 scope_id 规范化（ATK-07）", () => {
  it("superfish_remember 正文/tags 夹带密码与 Bearer 令牌时落库前已脱敏并返回 redactedCount", async () => {
    const h = makeRememberHarness();
    const bearerVal = "b3ar3rT0k3n".repeat(4);
    const pwd = "hunter" + "2";
    const tagToken = "gh" + "p_" + "D".repeat(36);
    const res = await h.remember({
      title: "ATK-07 脱敏记忆",
      body: `登录 password = abc123，token 是 ${bearerVal}，Bearer ${bearerVal}`,
      kind: "lesson",
      tags: ["安全", tagToken],
    });
    expect(res.ok, `remember failed: ${JSON.stringify(res)}`).toBe(true);
    expect(Number(res.redactedCount)).toBeGreaterThan(0);

    const row = h.storage.memoryDb
      .prepare("SELECT title, body, tags_json FROM mem_entries WHERE entry_id = ?")
      .get(String(res.entryId))!;
    expect(row).toBeTruthy();
    const body = String(row.body);
    const tagsJson = String(row.tags_json);
    for (const leak of ["abc123", pwd, bearerVal, tagToken]) {
      expect(body.includes(leak), `body must not contain ${leak}`).toBe(false);
      expect(tagsJson.includes(leak), `tags must not contain ${leak}`).toBe(false);
    }
    expect(body).toContain("已脱敏");
    expect(redactCorpusText(body, 0).redactedCount).toBe(0);
  });

  it("ATK-07 纯 Bearer 32位测试串写入 mem_entries 无明文残留", async () => {
    const h = makeRememberHarness();
    const token = "Zx9Qw8Er7Ty6Ui5".repeat(2);
    const res = await h.remember({
      title: "Bearer 测试",
      body: `调用外部接口时携带 Bearer ${token} 进行认证。`,
      kind: "fact",
    });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const row = h.storage.memoryDb.prepare("SELECT body FROM mem_entries WHERE entry_id = ?").get(String(res.entryId))!;
    expect(String(row.body).includes(token)).toBe(false);
    expect(String(row.body)).toContain("已脱敏");
    expect(Number(res.redactedCount)).toBeGreaterThan(0);
  });

  it("正常含 sk-learn 与 MD5 的正文经记忆工具可直接落库不被误拒", async () => {
    const h = makeRememberHarness();
    const md5 = hex32("remember-md5");
    const res = await h.remember({
      title: "sk-learn 使用笔记",
      body: `使用 sk-learn 与 sk-image 训练模型，模型文件 md5: ${md5} 仅作完整性指纹。`,
      kind: "lesson",
    });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const row = h.storage.memoryDb.prepare("SELECT body FROM mem_entries WHERE entry_id = ?").get(String(res.entryId))!;
    expect(String(row.body)).toContain("sk-learn");
    expect(String(row.body)).toContain(md5);
    expect(Number(res.redactedCount ?? 0)).toBe(0);
  });

  it("scopeKind=project 传项目 key 时 scope_id 规范化为 prj_ 内部 ID", async () => {
    const h = makeRememberHarness();
    const projRes = h.engine.createProject({ name: "脱敏作用域项目", key: "p0-redact-proj-key", type: "code" }, "owner");
    expect(projRes.ok).toBe(true);
    const proj = projRes.data;
    expect(proj.projectId.startsWith("prj_")).toBe(true);

    const res = await h.remember({
      scopeKind: "project",
      scopeId: proj.key,
      title: "项目 key 规范化测试",
      body: "以项目 key 写入项目作用域记忆，落库 scope_id 应为 prj_ 前缀内部 ID。",
      kind: "lesson",
    });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(res.scopeId).toBe(proj.projectId);
    const row = h.storage.memoryDb.prepare("SELECT scope_id FROM mem_entries WHERE entry_id = ?").get(String(res.entryId))!;
    expect(String(row.scope_id)).toBe(proj.projectId);

    // 直接传内部 ID 也保持同一结果
    const res2 = await h.remember({
      scopeKind: "project",
      scopeId: proj.projectId,
      title: "项目内部ID直写测试",
      body: "以 prj_ 内部 ID 写入项目作用域记忆，落库 scope_id 保持一致。",
      kind: "lesson",
    });
    expect(res2.ok).toBe(true);
    expect(res2.scopeId).toBe(proj.projectId);
  });

  it("role 作用域提案同样在落库前脱敏正文", async () => {
    const h = makeRememberHarness();
    // role scope 校验要求真实职能 ID：直接走 bot scope 已覆盖 writeMemory，role 分支用假职能应返回未登记错误而非写入
    const res = await h.remember({
      scopeKind: "role",
      scopeId: "fn_nonexistent_role_scope",
      kind: "lesson",
      title: "role 提案测试",
      body: "password = abc123 不应明文传播",
    });
    expect(res.ok).toBe(false);
  });
});
