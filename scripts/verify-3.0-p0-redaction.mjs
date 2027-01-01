#!/usr/bin/env node
/**
 * SEC-T08 verification runner for P0-08 unified credential redaction and memory gates
 * (`scripts/verify-3.0-p0-redaction.mjs`).
 *
 * Usage:
 *   node scripts/verify-3.0-p0-redaction.mjs [--json]
 *   node scripts/verify-3.0-p0-redaction.mjs --self-test
 *
 * Integration contract (for verify-3.0-p0-security.mjs aggregation):
 *   import { runSecT08 } from "./verify-3.0-p0-redaction.mjs";
 *   const report = await runSecT08(); // never exits process on import or inside runSecT08
 *   // report: { ok, caseId: "SEC-T08", total, passedCount, failedCount, cases, failures, ... }
 *
 * Zero external npm dependencies. Loads TypeScript domain/host modules directly via
 * Node's built-in type stripping (verified on Node v24/v26) and uses temporary SQLite
 * directories under os.tmpdir() only — never touches any production data directory.
 * All secret-like fixtures are assembled at runtime; no literal keys or 32+ hex strings exist here.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), "..");
const SEC_GROUP_ID = "SEC-T08";

function md5Hex(seed) {
  return createHash("md5").update(seed).digest("hex");
}
function sha1Hex(seed) {
  return createHash("sha1").update(seed).digest("hex");
}
function sha256Hex(seed) {
  return createHash("sha256").update(seed).digest("hex");
}
function assertTrue(cond, message) {
  if (!cond) throw new Error(message);
}

function buildPositiveMatrix() {
  const skProj = "sk-" + "proj-" + "a1B2c3D4".repeat(6);
  const skAnt = "sk-" + "ant-" + "b2C3d4E5".repeat(6);
  return [
    { id: "SEC-T08-01", name: "无引号 copula 短密码 abc123 必脱敏", run: (t) => checkRedacted(t, "密码是 abc123", "abc123") },
    { id: "SEC-T08-02", name: "无引号纯中文密码必脱敏", run: (t) => checkRedacted(t, "密码是中文密码", "中文密码") },
    {
      id: "SEC-T08-03",
      name: "无引号中文密码不吞后句标点与说明",
      run: (t) => {
        const r = t.redactCorpusText("密码是晚上好123，请妥善保管", 0);
        assertTrue(!r.storedText.includes("晚上好123") && r.redactedCount > 0, "CJK password not redacted");
        assertTrue(r.storedText.includes("请妥善保管"), "trailing prose was swallowed");
      },
    },
    { id: "SEC-T08-04", name: "密码是 hunter2 全小写无引号密码必脱敏", run: (t) => checkRedacted(t, "密码是 hunter2", "hunter2") },
    { id: "SEC-T08-05", name: "password = abc123 赋值必脱敏", run: (t) => checkRedacted(t, "password = abc123", "abc123") },
    { id: "SEC-T08-06", name: "带引号短密码必脱敏", run: (t) => checkRedacted(t, 'password = "abc123"', "abc123") },
    { id: "SEC-T08-07", name: "token 为短值与 secret 是短值必脱敏", run: (t) => checkRedacted(t, "token 为 x7y8z9", "x7y8z9") },
    { id: "SEC-T08-08", name: "空格分隔密码 hunter2 必脱敏", run: (t) => checkRedacted(t, "服务密码 hunter2", "hunter2") },
    { id: "SEC-T08-09", name: "裸 KEY=32位hex 必脱敏", run: (t) => checkRedacted(t, `KEY=${md5Hex("bare-key-a")}`, md5Hex("bare-key-a")) },
    { id: "SEC-T08-10", name: "裸 API：32位base64 必脱敏", run: (t) => checkRedacted(t, `API：${"a1B2c3D4e5F6g7H8".repeat(2)}`, "a1B2c3D4e5F6g7H8".repeat(2)) },
    { id: "SEC-T08-11", name: "裸 KEY 空格分隔 32位base64 必脱敏", run: (t) => checkRedacted(t, `KEY ${"Z9y8X7w6V5u4T3s2".repeat(2)}`, "Z9y8X7w6V5u4T3s2".repeat(2)) },
    { id: "SEC-T08-12", name: "ghp_ 令牌（运行时拼接）必脱敏", run: (t) => checkRedacted(t, `github ${"gh" + "p_" + "B".repeat(36)}`, "gh" + "p_" + "B".repeat(36)) },
    { id: "SEC-T08-13", name: "gho_ 令牌（运行时拼接）必脱敏", run: (t) => checkRedacted(t, `gho=${"gh" + "o_" + "C".repeat(36)}`, "gh" + "o_" + "C".repeat(36)) },
    { id: "SEC-T08-14", name: "github_pat_ 令牌必脱敏", run: (t) => checkRedacted(t, `pat=${"github" + "_pat_" + "A1b2C3d4".repeat(4)}`, "github" + "_pat_" + "A1b2C3d4".repeat(4)) },
    { id: "SEC-T08-15", name: "AWS AKIA 16位密钥必脱敏", run: (t) => checkRedacted(t, `aws ${"AK" + "IA" + "1234567890ABCDEF"}`, "AK" + "IA" + "1234567890ABCDEF") },
    { id: "SEC-T08-16", name: "Slack xoxb- 长令牌必脱敏", run: (t) => checkRedacted(t, `slack=${"xox" + "b-" + "A1B2C3".repeat(5)}`, "xox" + "b-" + "A1B2C3".repeat(5)) },
    { id: "SEC-T08-17", name: "Bearer 32位测试长串必脱敏且不吞后文", run: (t) => checkRedacted(t, `Bearer ${"t0k3nValue".repeat(4)}`, "t0k3nValue".repeat(4)) },
    {
      id: "SEC-T08-18",
      name: "PEM 完整私钥块必脱敏",
      run: (t) => {
        const body = Buffer.from("sec-t08-pem-body-0123456789").toString("base64");
        checkRedacted(t, ["-----BEGIN " + "RSA PRIVATE KEY-----", body, "-----END " + "RSA PRIVATE KEY-----"].join("\n"), body);
      },
    },
    {
      id: "SEC-T08-19",
      name: "PEM 孤儿私钥头必脱敏",
      run: (t) => {
        const body = Buffer.from("sec-t08-orphan-pem").toString("base64");
        checkRedacted(t, ["-----BEGIN " + "OPENSSH PRIVATE KEY-----", body].join("\n"), body);
      },
    },
    {
      id: "SEC-T08-20",
      name: "JWT 三段式必脱敏",
      run: (t) => {
        const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJzZWMtdDgwLXVzZXIi", "U2lnbmF0dXJlMTIzNDU2Nzg5"].join(".");
        checkRedacted(t, `token=${jwt}`, jwt);
      },
    },
    {
      id: "SEC-T08-21",
      name: "飞书 webhook 令牌必脱敏",
      run: (t) => {
        const tail = "0f1e2d3c4b5a69788796a5b4";
        const hook = `https://open.feishu.cn/open-apis/bot/v2/hook/${tail}`;
        checkRedacted(t, `hook=${hook}`, tail);
      },
    },
    { id: "SEC-T08-22", name: "sk- 24位串必脱敏", run: (t) => checkRedacted(t, `openai=${"sk-" + "A".repeat(24)}`, "sk-" + "A".repeat(24)) },
    { id: "SEC-T08-23", name: "sk-proj- 长密钥必脱敏", run: (t) => checkRedacted(t, `key=${skProj}`, skProj) },
    { id: "SEC-T08-24", name: "sk-ant- 长密钥必脱敏", run: (t) => checkRedacted(t, `key=${skAnt}`, skAnt) },
    {
      id: "SEC-T08-25",
      name: "URL 内嵌密码仅抹密码段保留 scheme 与 host",
      run: (t) => {
        const pwd = "UrlPass927xyz";
        const r = t.redactCorpusText(`postgres://app:${pwd}@db.example.org:5432/app`, 0);
        assertTrue(!r.storedText.includes(pwd) && r.redactedCount === 1, "URL password not redacted");
        assertTrue(r.storedText.includes("postgres://app:") && r.storedText.includes("@db.example.org:5432/app"), "URL structure lost");
      },
    },
    { id: "SEC-T08-26", name: "api_key 标签 32hex 必脱敏（ATK-06）", run: (t) => checkRedacted(t, `api_key: ${md5Hex("atk06-key")}`, md5Hex("atk06-key")) },
    { id: "SEC-T08-27", name: "带 token 标签的 16位 sk- 短令牌必脱敏", run: (t) => checkRedacted(t, `token sk-ABCDEFGH12345678 已配置`, "sk-ABCDEFGH12345678") },
    { id: "SEC-T08-28", name: "AIza 平台密钥前缀必脱敏", run: (t) => checkRedacted(t, `gkey=${"AI" + "za" + "A1b2".repeat(9)}`, "AI" + "za" + "A1b2".repeat(9)) },
  ];
}

function checkRedacted(t, raw, needle) {
  const r = t.redactCorpusText(raw, 0);
  assertTrue(r.redactedCount > 0, `expected redactedCount > 0, got ${String(r.redactedCount)}`);
  assertTrue(!r.storedText.includes(needle), "secret value survived in storedText");
  assertTrue(r.storedText.includes("已脱敏"), "redaction marker missing");
  assertTrue(!t.redactMetaString(raw, 0).includes(needle), "secret survived in redactMetaString");
  const second = t.redactCorpusText(r.storedText, 0);
  assertTrue(second.redactedCount === 0 && second.storedText === r.storedText, "redaction is not idempotent");
}

function buildNegativeMatrix() {
  return [
    { id: "SEC-T08-31", name: "sk-learn 库名零误杀", text: "使用 sk-learn 训练分类器" },
    { id: "SEC-T08-32", name: "sk-image 连字符词零误杀", text: "安装 sk-image 处理图像" },
    { id: "SEC-T08-33", name: "sk-learn 连字符后缀词零误杀", text: `依赖 ${"sk-" + "learn" + "-" + "extra"}` },
    { id: "SEC-T08-34", name: "md5 标签 32hex 不误杀", text: `md5: ${md5Hex("neg-md5")}` },
    { id: "SEC-T08-35", name: "普通 32hex 指纹在说明句中不误杀", text: `文件指纹 ${md5Hex("neg-fingerprint")} 用于完整性校验` },
    { id: "SEC-T08-36", name: "git commit sha 40hex 不误杀", text: `commit ${sha1Hex("neg-sha")} 已合并` },
    { id: "SEC-T08-37", name: "64位哈希值说明句不误杀", text: `内容哈希 ${sha256Hex("neg-sha256")} 已记录` },
    { id: "SEC-T08-38", name: "#hex 颜色与普通指纹不误杀", text: `色值 #${md5Hex("neg-color").slice(0, 6)} 非密钥` },
    { id: "SEC-T08-39", name: "Basic authentication 散文不误杀", text: "Basic authentication is required" },
    { id: "SEC-T08-40", name: "password is required 文档句不误杀", text: "password is required" },
    { id: "SEC-T08-41", name: "apiKey 标识符不含值（含是否句式）不误杀", text: "在代码中读取 apiKey 变量，并检查 apiKey 是否已初始化" },
    { id: "SEC-T08-42", name: "process.env.API_KEY 环境引用不误杀", text: "const apiKey = process.env.API_KEY;" },
    { id: "SEC-T08-43", name: "md5 讨论文本不误杀", text: "该接口返回 md5 摘要字段用于校验完整性" },
    { id: "SEC-T08-44", name: "正常中文技术句与 URL 路径不误杀", text: "使用机器学习库完成分类训练，详见 https://example.org/api/v2/docs" },
    { id: "SEC-T08-45", name: "普通含冒号 URL 路径不误杀", text: "参考 https://example.com/a:b@not-a-userinfo-path 页面" },
    { id: "SEC-T08-46", name: "英文非秘密词散文（token/secret/SECRET_KEY）不误杀", text: "the token is invalid; secret is required by the API; SECRET_KEY is a configuration name" },
    { id: "SEC-T08-47", name: "中文非秘密句与 password must 情态句不误杀", text: "密码是用于登录的，密码为空时请先设置，密钥是成对生成的。password must be at least 8 chars" },
    { id: "SEC-T08-48", name: "Bearer ${模板变量} 占位不误杀", text: "Authorization: Bearer ${ACCESS_TOKEN_PLACEHOLDER}" },
    { id: "SEC-T08-49", name: "普通长 camelCase 变量名赋值与 monkey 子串不误杀", text: `monkey 配置；const key = someVeryLongConfigurationName; 配置项包含 key 字样但无秘密值` },
    // F-08-01 / F-08-05: 盲审 14 个误杀样本精确集（前 11 条为盲审报告原句，后 3 条为同类根因句型且修复前实测误杀）
    { id: "SEC-T08-80", name: "TS 类型注解 token: string 不误杀", text: "token: string" },
    { id: "SEC-T08-81", name: "TS 声明 const token: string = payload.token; 不误杀", text: "const token: string = payload.token;" },
    { id: "SEC-T08-82", name: "TS 接口 interface User { token: string; } 不误杀", text: "interface User { token: string; }" },
    { id: "SEC-T08-83", name: "SQL 列比较 password = column_name 不误杀", text: "SELECT * FROM users WHERE password = column_name" },
    { id: "SEC-T08-84", name: "列标识符 password = column_name 不误杀", text: "password = column_name" },
    { id: "SEC-T08-85", name: "函数调用 password = getPassword() 不误杀", text: "password = getPassword()" },
    { id: "SEC-T08-86", name: "const 函数调用 password = getPassword(); 不误杀", text: "const password = getPassword();" },
    { id: "SEC-T08-87", name: "英文散文 the password is weak 不误杀", text: "the password is weak" },
    { id: "SEC-T08-88", name: "英文散文 password is weak 不误杀", text: "password is weak" },
    { id: "SEC-T08-89", name: "英文散文 token is valid 不误杀", text: "token is valid" },
    { id: "SEC-T08-90", name: "英文短语 password reset instructions 不误杀", text: "password reset instructions" },
    { id: "SEC-T08-91", name: "同类类型注解 secret: string 不误杀", text: "secret: string" },
    { id: "SEC-T08-92", name: "同类 copula 形容词 password is strong 不误杀", text: "password is strong" },
    { id: "SEC-T08-93", name: "同类 snake_case token = token_type 不误杀", text: "token = token_type" },
    // 额外工程/代码语法反例扩展
    { id: "SEC-T08-120", name: "可选属性与类型联合 token?: string | null 不误杀", text: "token?: string | null" },
    { id: "SEC-T08-121", name: "无空格类型联合 token = string|null 不误杀", text: "token = string|null" },
    { id: "SEC-T08-122", name: "内联类型字面量多字段不误杀", text: "type Props = { password: string; apiKey: string | undefined };" },
    { id: "SEC-T08-123", name: "下划线标识符 password = user_password 不误杀", text: "password = user_password" },
    { id: "SEC-T08-124", name: "this 成员引用 password = this.password 不误杀", text: "password = this.password" },
    { id: "SEC-T08-125", name: "点路径引用 token = payload.token 不误杀", text: "token = payload.token" },
    { id: "SEC-T08-126", name: "process.env 引用 password = process.env.PASSWORD 不误杀", text: "password = process.env.PASSWORD" },
    { id: "SEC-T08-127", name: "os.environ 下标引用不误杀", text: "password = os.environ['PASSWORD']" },
    { id: "SEC-T08-128", name: "os.getenv 函数引用不误杀", text: "token = os.getenv('TOKEN')" },
    { id: "SEC-T08-129", name: "模板占位 api_key = ${API_KEY} 不误杀", text: "api_key = ${API_KEY}" },
    { id: "SEC-T08-130", name: '带引号模板占位 token: "${TOKEN}" 不误杀', text: 'token: "${TOKEN}"' },
    { id: "SEC-T08-131", name: "shell 变量引用 password = $DB_PASS 不误杀", text: "password = $DB_PASS" },
    { id: "SEC-T08-132", name: "英文 copula 短语 password is too short 不误杀", text: "password is too short" },
    { id: "SEC-T08-133", name: "英文名词短语 password reset link sent 不误杀", text: "password reset link sent" },
  ];
}

function buildPasswordVariantMatrix() {
  return [
    { id: "SEC-T08-100", name: "换皮变体1 大小写数字符号混合短密码", run: (t) => checkRedacted(t, "密码是 Kx9#mQ2!", "Kx9#mQ2!") },
    { id: "SEC-T08-101", name: "换皮变体2 冒号后大小写数字混合短密码", run: (t) => checkRedacted(t, "password: Q9w8E7r6", "Q9w8E7r6") },
    { id: "SEC-T08-102", name: "换皮变体3 纯中文不同字密码", run: (t) => checkRedacted(t, "密码是龙飞凤舞", "龙飞凤舞") },
    { id: "SEC-T08-103", name: "换皮变体4 口令标签纯中文密码", run: (t) => checkRedacted(t, "口令：白菜炖粉条", "白菜炖粉条") },
    { id: "SEC-T08-104", name: "换皮变体5 pwd 带 & 符号密码", run: (t) => checkRedacted(t, "pwd = Tr0ub4dor&3", "Tr0ub4dor&3") },
    { id: "SEC-T08-105", name: "换皮变体6 带空格引号 passphrase", run: (t) => checkRedacted(t, 'passphrase: "Correct Horse 99 Battery"', "Correct Horse 99 Battery") },
    { id: "SEC-T08-106", name: "换皮变体7 token 赋值混合短值", run: (t) => checkRedacted(t, "token = Zx8Qw7Er", "Zx8Qw7Er") },
    { id: "SEC-T08-107", name: "换皮变体8 引号中文数字混合密码", run: (t) => checkRedacted(t, '密码是 "我的密码2026"', "我的密码2026") },
  ];
}

// P0-08 R2 blind-review regression matrix: 28 wrapped / short / prose-edge password shapes
// (22 of these missed before the R2 fix). All values are runtime-built in checkRedacted.
function buildR2RedactionMatrix() {
  return [
    { id: "SEC-T08-201", name: "R2 括号包裹 密码：(hunter2)", run: (t) => checkRedacted(t, "密码：(hunter2)", "hunter2") },
    { id: "SEC-T08-202", name: "R2 括号包裹 密码: (hunter2)", run: (t) => checkRedacted(t, "密码: (hunter2)", "hunter2") },
    { id: "SEC-T08-203", name: "R2 括号包裹 token=(Ab9#xK2p)", run: (t) => checkRedacted(t, "token=(Ab9#xK2p)", "Ab9#xK2p") },
    { id: "SEC-T08-204", name: "R2 括号包裹 token: (Ab9#xK2p)", run: (t) => checkRedacted(t, "token: (Ab9#xK2p)", "Ab9#xK2p") },
    { id: "SEC-T08-205", name: "R2 书名号 密码是「hunter2」", run: (t) => checkRedacted(t, "密码是「hunter2」", "hunter2") },
    { id: "SEC-T08-206", name: "R2 方头括号 密码是【hunter2】", run: (t) => checkRedacted(t, "密码是【hunter2】", "hunter2") },
    { id: "SEC-T08-207", name: "R2 登录密码是【hunter2】", run: (t) => checkRedacted(t, "登录密码是【hunter2】", "hunter2") },
    { id: "SEC-T08-208", name: "R2 空心书名号 密码是『hunter2』", run: (t) => checkRedacted(t, "密码是『hunter2』", "hunter2") },
    { id: "SEC-T08-209", name: "R2 全角括号 密码是（hunter2）", run: (t) => checkRedacted(t, "密码是（hunter2）", "hunter2") },
    { id: "SEC-T08-210", name: "R2 3 位口令 口令是abc", run: (t) => checkRedacted(t, "口令是abc", "abc") },
    { id: "SEC-T08-211", name: "R2 3 位英文 password is qwe", run: (t) => checkRedacted(t, "password is qwe", "qwe") },
    { id: "SEC-T08-212", name: "R2 3 位英文 password is abc", run: (t) => checkRedacted(t, "password is abc", "abc") },
    { id: "SEC-T08-213", name: "R2 尖括号真密码 密码是<Ab9xK2p>", run: (t) => checkRedacted(t, "密码是<Ab9xK2p>", "Ab9xK2p") },
    { id: "SEC-T08-214", name: "R2 模板式真密码 密码是${Ab9xK2p}", run: (t) => checkRedacted(t, "密码是${Ab9xK2p}", "Ab9xK2p") },
    { id: "SEC-T08-215", name: "R2 尖括号 token: <Ab9#xK2p>", run: (t) => checkRedacted(t, "token: <Ab9#xK2p>", "Ab9#xK2p") },
    { id: "SEC-T08-216", name: "R2 模板式 password = ${Ab9xK2p}", run: (t) => checkRedacted(t, "password = ${Ab9xK2p}", "Ab9xK2p") },
    { id: "SEC-T08-217", name: "R2 不字开头真密码 密码是不要给别人abc1", run: (t) => checkRedacted(t, "密码是不要给别人abc1", "不要给别人abc1") },
    { id: "SEC-T08-218", name: "R2 的字结尾真密码 密码是Asdf的", run: (t) => checkRedacted(t, "密码是Asdf的", "Asdf的") },
    { id: "SEC-T08-219", name: "R2 的字结尾英文密码 password is Abcd的", run: (t) => checkRedacted(t, "password is Abcd的", "Abcd的") },
    { id: "SEC-T08-220", name: "R2 12 位 Bearer token", run: (t) => checkRedacted(t, "Bearer a1b2c3d4e5f6", "a1b2c3d4e5f6") },
    { id: "SEC-T08-221", name: "R2 12 位 Bearer token 混合大小写", run: (t) => checkRedacted(t, "Bearer Zx9Qw8Er7Ty6", "Zx9Qw8Er7Ty6") },
    { id: "SEC-T08-222", name: "R2 URL 密码含 @", run: (t) => checkRedacted(t, "postgres://user:pa@ss123@db.example.org:5432/app", "pa@ss123") },
    { id: "SEC-T08-223", name: "R2 URL 密码含 @ 与符号", run: (t) => checkRedacted(t, "https://admin:Ab@cd12@host.example.com/path", "Ab@cd12") },
    { id: "SEC-T08-224", name: "R2 URL 密码含 <...>", run: (t) => checkRedacted(t, "postgres://user:<Pass123>@db.example.org:5432/app", "Pass123") },
    { id: "SEC-T08-225", name: "R2 URL 密码含 <...> 特殊符号", run: (t) => checkRedacted(t, "mysql://root:<Ab9#xK2p>@db.example.org:3306/prod", "Ab9#xK2p") },
    { id: "SEC-T08-226", name: "R2 书名号包裹 + 不字开头真密码", run: (t) => checkRedacted(t, "密码是「不要给别人abc1」", "不要给别人abc1") },
    { id: "SEC-T08-227", name: "R2 全角冒号加空格括号 password： (Ab9#xK2p)", run: (t) => checkRedacted(t, "password： (Ab9#xK2p)", "Ab9#xK2p") },
    { id: "SEC-T08-228", name: "R2 全角括号包裹 + 不字开头真密码", run: (t) => checkRedacted(t, "密码是（不要给别人abc1）", "不要给别人abc1") },
  ];
}

async function loadSourceModules() {
  const [redact, gates, memoryTools, sqliteStorage, engineMod] = await Promise.all([
    import("../src/domain/redact.ts"),
    import("../src/domain/admission-gates.ts"),
    import("../src/host/memory-tools.ts"),
    import("../src/storage/sqlite-storage.ts"),
    import("../src/domain/engine.ts"),
  ]);
  return { ...redact, redact, gates, memoryTools, sqliteStorage, engineMod };
}

/**
 * Run all SEC-T08 checks and return a structured summary.
 * Pure runner with respect to process lifetime: never calls process.exit().
 *
 * @param {{ quiet?: boolean }} [options]
 */
export async function runSecT08(options = {}) {
  const startedAt = Date.now();
  const t = await loadSourceModules();
  const cases = [];
  const runCase = async (caseId, name, kind, fn) => {
    try {
      await fn();
      cases.push({ caseId, name, kind, ok: true, status: "pass" });
    } catch (err) {
      cases.push({
        caseId,
        name,
        kind,
        ok: false,
        status: "fail",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  for (const c of buildPositiveMatrix()) {
    await runCase(c.id, c.name, "positive-redaction", () => c.run(t));
  }
  for (const c of buildPasswordVariantMatrix()) {
    await runCase(c.id, c.name, "positive-password-variant", () => c.run(t));
  }
  for (const c of buildR2RedactionMatrix()) {
    await runCase(c.id, c.name, "positive-r2-redaction", () => c.run(t));
  }
  for (const c of buildNegativeMatrix()) {
    await runCase(c.id, c.name, "negative-no-false-positive", () => {
      const r = t.redactCorpusText(c.text, 0);
      assertTrue(r.redactedCount === 0 && r.storedText === c.text, "unexpected redaction on negative case");
      assertTrue(t.redactMetaString(c.text, 0) === c.text, "unexpected meta redaction on negative case");
      assertTrue(t.redact.containsUnredactedCredential(c.text) === false, "containsUnredactedCredential flagged negative text");
      const g = t.gates.evaluateStructureGate({ kind: "lesson", title: "技术笔记", body: c.text });
      assertTrue(g.status === "pass", `structure gate false-positive: ${String(g.detail)}`);
    });
  }

  await runCase("SEC-T08-61", "结构门拒绝明文密钥与短密码且保留原拒绝文案", "admission-gate-reject", () => {
    for (const raw of [
      "password: abc123",
      `ghp_ 令牌 ${"gh" + "p_" + "B".repeat(36)}`,
      `AWS ${"AK" + "IA" + "1234567890ABCDEF"}`,
      `Bearer ${"t0k3nValue".repeat(4)}`,
      "密码是 hunter2",
      `token sk-ABCDEFGH12345678 必须拦截`,
      `sk- ${"sk-" + "A".repeat(24)}`,
    ]) {
      const g = t.gates.evaluateStructureGate({ kind: "lesson", title: "测试标题", body: raw });
      assertTrue(g.status === "fail", "structure gate failed to reject raw credential");
      assertTrue(g.detail === "疑似凭证：内容包含密钥或访问令牌，请删除后再试", "structure gate detail changed incompatibly");
    }
  });

  await runCase("SEC-T08-62", "redactMemoryTextForWrite 纯函数导出与统一凭证检测函数", "admission-redact-helper", () => {
    assertTrue(typeof t.gates.redactMemoryTextForWrite === "function", "redactMemoryTextForWrite export missing");
    assertTrue(typeof t.redact.containsUnredactedCredential === "function", "containsUnredactedCredential export missing");
    const raw = "密码是 abc123，密码是 hunter2";
    assertTrue(t.redact.containsUnredactedCredential(raw), "raw credential not detected by unified detector");
    const clean = t.gates.redactMemoryTextForWrite(raw);
    assertTrue(!clean.includes("abc123") && !clean.includes("hunter2"), "redactMemoryTextForWrite left plaintext");
    assertTrue(!t.redact.containsUnredactedCredential(clean), "clean text still flagged as credential");
    assertTrue(t.gates.evaluateStructureGate({ kind: "lesson", title: "已脱敏", body: clean }).status === "pass", "clean text failed structure gate");
  });

  await runCase("SEC-T08-63", "既有导出签名、16条规则名顺序与历史精确标记兼容", "backward-compat", () => {
    assertTrue(t.redact.REDACT_RULES.map((r) => r.name).join(",") === [
      "fish_token", "openai_key", "github_token", "aws_access_key",
      "secret_key_assignment", "jwt", "basic_auth", "url_password", "feishu_webhook",
      "private_key", "private_key_orphan", "private_key_bare", "base64_blob",
      "bearer_token", "token_env", "password",
    ].join(","), "REDACT_RULES ordered names changed");
    assertTrue(t.redact.redactCorpusText("密码是用于登录的，password=Abc12345").storedText === "密码是用于登录的，〔已脱敏:password〕", "legacy exact marker regression");
  });

  await runCase("SEC-T08-64", "可选 PII mask 导出支持手机号掩码且默认 redactCorpusText 不变", "optional-pii", () => {
    assertTrue(typeof t.redact.redactTextWithOptions === "function", "redactTextWithOptions missing");
    const text = "联系电话 13812345678 请回电";
    const masked = t.redact.redactTextWithOptions(text, { pii: "mask" });
    assertTrue(masked.storedText.includes("138****5678") && !masked.storedText.includes("13812345678"), "phone not masked in pii mask mode");
    assertTrue(t.redact.redactCorpusText(text).storedText === text, "default redactCorpusText changed signature/behavior");
  });

  // Pure business field-level pre-persistence helper (no engine.ts wiring dependency).
  await runCase("SEC-T08-140", "redactMemoryFieldsForPersistence 汇总三字段脱敏计数且幂等不改输入", "field-redact-pure", () => {
    const fn = t.redact.redactMemoryFieldsForPersistence;
    assertTrue(typeof fn === "function", "redactMemoryFieldsForPersistence export missing");
    const tagToken = "gh" + "p_" + "B".repeat(36);
    const input = { title: "标题 token=Abcd1234Efgh", body: "password: abc123 与 密码是 hunter2", tags: ["安全", tagToken] };
    const res = fn(input);
    assertTrue(res.redactedCount === 4, `expected redactedCount 4, got ${String(res.redactedCount)}`);
    assertTrue(res.hasPrivateKey === false, "unexpected hasPrivateKey on password fields");
    for (const needle of ["Abcd1234Efgh", "abc123", "hunter2", tagToken]) {
      assertTrue(!res.title.includes(needle) && !res.body.includes(needle) && !JSON.stringify(res.tags).includes(needle), "secret survived field helper");
    }
    assertTrue(res.body.includes("已脱敏"), "cleaned body lacks marker");
    assertTrue(t.gates.evaluateStructureGate({ kind: "lesson", title: res.title, body: res.body }).status === "pass", "cleaned fields failed structure gate");
    const second = fn(res);
    assertTrue(second.redactedCount === 0 && second.title === res.title && second.body === res.body, "field helper not idempotent");
    assertTrue(input.body === "password: abc123 与 密码是 hunter2", "input object was mutated");
  });

  await runCase("SEC-T08-141", "redactMemoryFieldsForPersistence 干净工程文本逐字保留 redactedCount=0", "field-redact-clean", () => {
    const input = { title: "token: string", body: "password is weak；password reset instructions", tags: ["sk-learn"] };
    const res = t.redact.redactMemoryFieldsForPersistence(input);
    assertTrue(res.redactedCount === 0 && res.hasPrivateKey === false, "clean fields reported redactions");
    assertTrue(res.title === input.title && res.body === input.body && res.tags[0] === "sk-learn", "clean fields altered");
  });

  await runCase("SEC-T08-142", "redactMemoryFieldsForPersistence 私钥头在 title/tags 单独命中时 hasPrivateKey=true", "field-redact-pem", () => {
    const byTitle = t.redact.redactMemoryFieldsForPersistence({
      title: "-----BEGIN " + "RSA PRIVATE KEY-----", body: "普通正文内容", tags: ["笔记"],
    });
    assertTrue(byTitle.hasPrivateKey === true && !byTitle.title.includes("PRIVATE KEY"), "title PEM not flagged or not redacted");
    const byTag = t.redact.redactMemoryFieldsForPersistence({
      title: "普通标题", body: "普通正文内容", tags: ["标签", "-----BEGIN " + "EC PRIVATE KEY-----"],
    });
    assertTrue(byTag.hasPrivateKey === true && !JSON.stringify(byTag.tags).includes("PRIVATE KEY-----"), "tag PEM not flagged or not redacted");
  });

  // ── E2E on temporary SQLite databases only ──
  let storage = null;
  let tmpDir = null;
  const ensureHarness = () => {
    if (storage) return storage;
    tmpDir = mkdtempSync(join(tmpdir(), "sf-sec-t08-"));
    storage = t.sqliteStorage.SqliteStorage.open({ dataDir: tmpDir, memoryAccessRetention: false });
    const engine = new t.engineMod.SuperfishEngine(storage);
    const bot = engine.createBot({ name: "SEC-T08 BOT" }, "owner");
    assertTrue(bot.ok, `createBot failed: ${bot.message}`);
    const sess = engine.upsertSession({ host: "dsh", sessionId: "host-sec-t08-e2e", botId: bot.data.botId, status: "active" });
    assertTrue(sess.ok, `upsertSession failed: ${sess.message}`);
    const tool = t.memoryTools.buildMemoryToolDefinitions({ engine }).find((d) => d.name === "superfish_remember");
    assertTrue(Boolean(tool), "superfish_remember tool missing");
    const exec = { callId: "call_sec_t08_e2e", agent: { id: sess.data.sessionId } };
    storage.__secT08 = { engine, tool, exec };
    return storage;
  };

  try {
    await runCase("SEC-T08-70", "ATK-07 记忆工具正文与标签写入前强制脱敏且库内无明文", "memory-e2e-redact", async () => {
      const s = ensureHarness();
      const { engine, tool, exec } = s.__secT08;
      void engine;
      const bearer = "b3ar3rT0k3n".repeat(4);
      const tagToken = "gh" + "p_" + "D".repeat(36);
      const res = await tool.execute({
        title: "ATK-07 记忆写入脱敏",
        body: `记录密码 password = "abc123" 与 Bearer ${bearer} 和 密码是 hunter2`,
        kind: "lesson",
        tags: ["安全", tagToken],
      }, exec);
      assertTrue(res.ok === true, `remember failed: ${JSON.stringify(res)}`);
      assertTrue(Number(res.redactedCount) > 0, `expected redactedCount > 0 in response, got ${String(res.redactedCount)}`);
      const row = s.memoryDb.prepare("SELECT body, tags_json FROM mem_entries WHERE entry_id = ?").get(String(res.entryId));
      assertTrue(Boolean(row), "mem_entries row not found");
      const body = String(row.body);
      const tagsJson = String(row.tags_json);
      for (const needle of ["abc123", bearer, "hunter2", tagToken]) {
        assertTrue(!body.includes(needle), "plaintext credential leaked into mem_entries.body");
        assertTrue(!tagsJson.includes(needle), "plaintext credential leaked into mem_entries.tags_json");
      }
      assertTrue(body.includes("已脱敏"), "stored body lacks redaction marker");
      assertTrue(t.redact.redactCorpusText(body, 0).redactedCount === 0, "stored body not clean on re-scan");
    });

    await runCase("SEC-T08-71", "记忆工具写入 sk-learn 与 MD5 技术笔记不被误拒且原文保留", "memory-e2e-no-false-reject", async () => {
      const s = ensureHarness();
      const { tool, exec } = s.__secT08;
      const md5 = md5Hex("sec-t08-e2e-md5");
      const raw = `使用 sk-learn 训练分类器，模型文件 md5: ${md5} 仅作校验`;
      const res = await tool.execute({ title: "sk-learn 正常笔记", body: raw, kind: "lesson" }, exec);
      assertTrue(res.ok === true, `normal technical note was rejected: ${JSON.stringify(res)}`);
      assertTrue(Number(res.redactedCount ?? 0) === 0, "unexpected redaction count on clean note");
      const row = s.memoryDb.prepare("SELECT body FROM mem_entries WHERE entry_id = ?").get(String(res.entryId));
      assertTrue(String(row.body) === raw, "clean technical note body altered");
    });

    await runCase("SEC-T08-72", "scopeKind=project 传项目 key 落库 scope_id 规范化为 prj_ 内部 ID", "memory-e2e-scope-id", async () => {
      const s = ensureHarness();
      const { engine, tool, exec } = s.__secT08;
      const projRes = engine.createProject({ name: "SEC-T08 项目", key: "sec-t08-proj-key", type: "code" }, "owner");
      assertTrue(projRes.ok, `createProject failed: ${projRes.message}`);
      const proj = projRes.data;
      assertTrue(proj.projectId.startsWith("prj_"), "projectId lacks prj_ prefix");
      const res = await tool.execute({
        scopeKind: "project",
        scopeId: proj.key,
        title: "项目作用域规范化",
        body: "验证项目 key 写入项目记忆后落库 scope_id 统一为内部 ID。",
        kind: "lesson",
      }, exec);
      assertTrue(res.ok === true, `project remember failed: ${JSON.stringify(res)}`);
      assertTrue(res.scopeId === proj.projectId, "tool response scopeId not normalized");
      const row = s.memoryDb.prepare("SELECT scope_id FROM mem_entries WHERE entry_id = ?").get(String(res.entryId));
      assertTrue(String(row.scope_id) === proj.projectId, `DB scope_id mismatch: expected internal prj_ ID, got ${String(row.scope_id)}`);
    });

    await runCase("SEC-T08-73", "role 共享域记忆提案在写入 mem_admissions 前已脱敏", "memory-e2e-role-proposal", async () => {
      const s = ensureHarness();
      const { engine, tool, exec } = s.__secT08;
      const fnRes = engine.createFunction({ slug: "sec-t08-role-fn", name: "SEC-T08 共享职能", summary: "验证 role 提案脱敏" }, "owner");
      assertTrue(fnRes.ok, `createFunction failed: ${fnRes.message ?? ""}`);
      const res = await tool.execute({
        scopeKind: "role",
        scopeId: fnRes.data.functionId,
        kind: "lesson",
        title: "role 提案脱敏",
        body: "role 提案正文含 password = abc123 需先脱敏",
      }, exec);
      assertTrue(res.ok === true && res.status === "proposed", `role proposal failed: ${JSON.stringify(res)}`);
      assertTrue(Number(res.redactedCount) > 0, "role proposal redactedCount missing");
      const row = s.memoryDb.prepare("SELECT * FROM mem_admissions WHERE proposal_id = ?").get(String(res.proposalId));
      assertTrue(Boolean(row), "mem_admissions row missing");
      assertTrue(!JSON.stringify(row).includes("abc123"), "plaintext password leaked into mem_admissions");
    });

    await runCase("SEC-T08-74", "记忆工具写入 PEM 私钥时脱敏并返回凭证库提示", "memory-e2e-pem-notice", async () => {
      const s = ensureHarness();
      const { tool, exec } = s.__secT08;
      const body = Buffer.from("sec-t08-notice-pem-body").toString("base64");
      const res = await tool.execute({
        title: "私钥提示测试",
        body: ["-----BEGIN " + "RSA PRIVATE KEY-----", body, "-----END " + "RSA PRIVATE KEY-----"].join("\n"),
        kind: "fact",
      }, exec);
      assertTrue(res.ok === true, `PEM remember failed: ${JSON.stringify(res)}`);
      assertTrue(typeof res.notice === "string" && res.notice.length > 0, "expected private-key credential-vault notice");
      const row = s.memoryDb.prepare("SELECT body FROM mem_entries WHERE entry_id = ?").get(String(res.entryId));
      assertTrue(!String(row.body).includes(body), "PEM body leaked into mem_entries");
    });

    await runCase("SEC-T08-75", "F-08-04 仅 title 含私钥头时返回凭证库 notice 且库内无明文", "memory-e2e-pem-title-notice", async () => {
      const s = ensureHarness();
      const { tool, exec } = s.__secT08;
      const res = await tool.execute({
        title: "-----BEGIN " + "RSA PRIVATE KEY-----",
        body: "正文记录一次私钥轮换排查，正文不含私钥材料。",
        kind: "fact",
      }, exec);
      assertTrue(res.ok === true, `title PEM remember failed: ${JSON.stringify(res)}`);
      assertTrue(typeof res.notice === "string" && res.notice.includes("密码与凭证库"), "title-only PEM notice missing");
      const row = s.memoryDb.prepare("SELECT title, body FROM mem_entries WHERE entry_id = ?").get(String(res.entryId));
      assertTrue(Boolean(row) && !String(row.title).includes("PRIVATE KEY") && String(row.title).includes("已脱敏"), "PEM title leaked into mem_entries");
    });

    await runCase("SEC-T08-76", "F-08-04 仅 tags 含私钥头时返回凭证库 notice 且 tags_json 无明文", "memory-e2e-pem-tags-notice", async () => {
      const s = ensureHarness();
      const { tool, exec } = s.__secT08;
      const res = await tool.execute({
        title: "标签含私钥头提示测试",
        body: "正文为普通工程笔记，标签误粘了私钥头。",
        tags: ["安全", "-----BEGIN " + "OPENSSH PRIVATE KEY-----"],
        kind: "lesson",
      }, exec);
      assertTrue(res.ok === true, `tags PEM remember failed: ${JSON.stringify(res)}`);
      assertTrue(typeof res.notice === "string" && res.notice.includes("密码与凭证库"), "tags-only PEM notice missing");
      const row = s.memoryDb.prepare("SELECT tags_json FROM mem_entries WHERE entry_id = ?").get(String(res.entryId));
      assertTrue(Boolean(row) && !String(row.tags_json).includes("PRIVATE KEY-----") && String(row.tags_json).includes("已脱敏"), "PEM tag leaked into tags_json");
    });

    await runCase("SEC-T08-77", "F-08-02 engine.writeMemory 直调写 mem_entries 前已脱敏且无 abc123 明文", "engine-direct-write-redact", async () => {
      const s = ensureHarness();
      const { engine } = s.__secT08;
      const bots = engine.listBots().data;
      const botId = bots[0].botId;
      const wm = engine.writeMemory({
        scopeKind: "bot", scopeId: botId, kind: "lesson",
        title: "直连写入 password = Qwerty99x",
        body: "password: abc123 与 密码是 hunter2 的直连测试",
        tags: ["安全", "token=Tok123456"],
        createdByKind: "human", createdById: "owner", origin: "human", aiVisible: true,
      });
      assertTrue(wm.ok === true, `engine.writeMemory direct failed: ${JSON.stringify(wm)}`);
      const entryId = String(wm.data.entry.entryId);
      const row = s.memoryDb.prepare("SELECT title, body, tags_json FROM mem_entries WHERE entry_id = ?").get(entryId);
      assertTrue(Boolean(row), "mem_entries row missing for direct writeMemory");
      for (const needle of ["abc123", "Qwerty99x", "hunter2", "Tok123456"]) {
        assertTrue(!String(row.body).includes(needle) && !String(row.title).includes(needle) && !String(row.tags_json).includes(needle), `plaintext ${needle} leaked into mem_entries`);
      }
      assertTrue(String(row.body).includes("已脱敏"), "direct writeMemory body lacks redaction marker");
      assertTrue(Number(wm.data.redactedCount) > 0 && Number(wm.redactedCount) > 0, "direct writeMemory redactedCount missing");
      const audits = engine.listAudits(200).data.filter((a) => a.action === "memory.written" && a.targetId === entryId);
      assertTrue(audits.length > 0 && String(audits[0].reason).includes("redactedCount="), "memory.written audit lacks redactedCount summary");
      assertTrue(!String(audits[0].reason).includes("abc123"), "audit reason leaked plaintext secret");
    });

    await runCase("SEC-T08-78", "F-08-02 engine.proposeEvolutionItem 直调 INSERT 前已脱敏 mem_admissions 无 abc123", "engine-direct-propose-redact", async () => {
      const s = ensureHarness();
      const { engine } = s.__secT08;
      const pe = engine.proposeEvolutionItem({
        scopeId: "通用经验", kind: "lesson",
        title: "密码是 Abc99xyz",
        body: "password: abc123",
        tags: ["安全", "token=Tok123456"],
        proposedBy: "sec-t08-probe", proposerKind: "worker", autoPreflight: true,
      });
      assertTrue(pe.ok === true, `engine.proposeEvolutionItem direct failed: ${JSON.stringify(pe)}`);
      const row = s.memoryDb.prepare("SELECT title, body, tags_json, story_card_json, preflight_json, gates_json FROM mem_admissions WHERE proposal_id = ?").get(String(pe.data.proposalId));
      assertTrue(Boolean(row), "mem_admissions row missing for direct proposal");
      const serialized = JSON.stringify(row);
      for (const needle of ["abc123", "Abc99xyz", "Tok123456"]) {
        assertTrue(!serialized.includes(needle), `plaintext ${needle} leaked into mem_admissions row`);
      }
      assertTrue(String(row.body).includes("已脱敏"), "proposal stored body lacks redaction marker");
      assertTrue(Number(pe.data.redactedCount) > 0 && Number(pe.redactedCount) > 0, "direct proposal redactedCount missing");
    });

    await runCase("SEC-T08-79", "engine 直调落库对 14 个工程误杀样本零误改且结构预检不误拒", "engine-direct-no-false-positive", async () => {
      const s = ensureHarness();
      const { engine } = s.__secT08;
      const bots = engine.listBots().data;
      const botId = bots[0].botId;
      for (const c of buildNegativeMatrix().slice(19, 33)) {
        const wm = engine.writeMemory({
          scopeKind: "bot", scopeId: botId, kind: "lesson",
          title: "工程句式记录", body: c.text,
          createdByKind: "human", createdById: "owner", origin: "human", aiVisible: true,
        });
        assertTrue(wm.ok === true, `clean engineering write failed: ${c.text}`);
        const row = s.memoryDb.prepare("SELECT body FROM mem_entries WHERE entry_id = ?").get(String(wm.data.entry.entryId));
        assertTrue(String(row.body) === c.text, `clean engineering body altered: ${c.text} -> ${String(row.body)}`);
      }
    });

    await runCase("SEC-T08-150", "R2 E2E：engine.writeMemory 对括号/书名号包裹密码落库前脱敏且 mem_entries 无明文", "memory-e2e-r2-writeMemory", async () => {
      const s = ensureHarness();
      const { engine } = s.__secT08;
      const bots = engine.listBots().data;
      const botId = bots[0].botId;
      const samples = [
        { text: "密码：(hunter2)", needle: "hunter2" },
        { text: "登录密码是「hunter2」", needle: "hunter2" },
        { text: "password: (Q9w8E7r6)", needle: "Q9w8E7r6" },
      ];
      for (const sample of samples) {
        const wm = engine.writeMemory({
          scopeKind: "bot", scopeId: botId, kind: "lesson",
          title: "R2 脱敏写入", body: sample.text,
          createdByKind: "human", createdById: "owner", origin: "human", aiVisible: true,
        });
        assertTrue(wm.ok === true, `writeMemory failed: ${JSON.stringify(wm)}`);
        assertTrue(Number(wm.data.redactedCount) > 0, "writeMemory redactedCount should be > 0 for R2 sample");
        const row = s.memoryDb.prepare("SELECT title, body, tags_json FROM mem_entries WHERE entry_id = ?").get(String(wm.data.entry.entryId));
        assertTrue(Boolean(row), "mem_entries row missing for R2 write");
        const serial = JSON.stringify(row);
        assertTrue(!serial.includes(sample.needle), "R2 plaintext password leaked into mem_entries");
        assertTrue(String(row.body).includes("已脱敏"), "R2 body lacks redaction marker");
      }
    });

    await runCase("SEC-T08-151", "R2 E2E：superfish_remember 提交 token=(Ab9#xK2p) 返回 redactedCount 且 mem_entries 无明文", "memory-e2e-r2-tool", async () => {
      const s = ensureHarness();
      const { tool, exec } = s.__secT08;
      const res = await tool.execute({ title: "R2 工具脱敏", body: "备注：token=(Ab9#xK2p) 用于本地联调", kind: "lesson" }, exec);
      assertTrue(res.ok === true, `remember failed: ${JSON.stringify(res)}`);
      assertTrue(Number(res.redactedCount) > 0, `expected redactedCount > 0, got ${String(res.redactedCount)}`);
      const row = s.memoryDb.prepare("SELECT title, body, tags_json FROM mem_entries WHERE entry_id = ?").get(String(res.entryId));
      assertTrue(Boolean(row), "mem_entries row missing for R2 tool write");
      assertTrue(!JSON.stringify(row).includes("Ab9#xK2p"), "R2 tool plaintext password leaked into mem_entries");
    });
  } finally {
    if (storage) {
      try { storage.close(); } catch { /* best effort */ }
    }
    if (tmpDir) {
      try { rmSync(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); } catch { /* best effort */ }
    }
  }

  const failures = cases.filter((c) => !c.ok);
  const ok = failures.length === 0;
  const report = {
    ok,
    passed: ok,
    status: ok ? "pass" : "fail",
    caseId: SEC_GROUP_ID,
    group: SEC_GROUP_ID,
    taskId: "p0-redact",
    name: "P0-08 统一增强脱敏与记忆准入门禁",
    total: cases.length,
    passedCount: cases.length - failures.length,
    failedCount: failures.length,
    caseIds: cases.map((c) => c.caseId),
    cases,
    results: cases,
    failures,
    durationMs: Date.now() - startedAt,
  };
  if (!options.quiet) {
    for (const c of cases) {
      if (!c.ok) console.log(`[SEC-T08] FAIL ${c.caseId} ${c.name}: ${c.error}`);
    }
    console.log(`[SEC-T08] ${report.passedCount}/${report.total} PASS (${report.durationMs}ms)`);
  }
  return report;
}

// ── Self-test mutations (in-memory module.load source hooks inside child processes) ──
const MUTANTS = [
  {
    id: "identity-redact",
    desc: "脱敏主循环替换为空规则表（恒等返回）",
    target: "/src/domain/redact.ts",
    from: "for (const rule of ALL_ACTIVE_RULES) {",
    to: "for (const rule of [] as RedactRule[]) {",
    expectFailed: ["SEC-T08-01", "SEC-T08-61", "SEC-T08-70"],
  },
  {
    id: "cjk-password-off",
    desc: "无引号中文密码判定恒假（关闭中文密码脱敏）",
    target: "/src/domain/redact.ts",
    from: "    if (/[A-Za-z0-9]/.test(value)) return true;",
    to: "    if (true) return false;",
    expectFailed: ["SEC-T08-02", "SEC-T08-03"],
  },
  {
    id: "sk-substring-gate",
    desc: "结构门退回裸 sk- 子串匹配（误杀 sk-learn）",
    target: "/src/domain/admission-gates.ts",
    from: "if (containsUnredactedCredential(params.body) || containsUnredactedCredential(title)) {",
    to: "if (params.body.includes(\"sk-\") || containsUnredactedCredential(params.body) || containsUnredactedCredential(title)) {",
    expectFailed: ["SEC-T08-31", "SEC-T08-71"],
  },
  {
    id: "memory-skip-body-redact",
    desc: "记忆工具跳过 body 写入前脱敏（直接落原始正文）",
    target: "/src/host/memory-tools.ts",
    from: "const bodyRedaction = redactCorpusText(rawBody, 0);",
    to: "const bodyRedaction = { storedText: rawBody, redactedCount: 0, matchedRules: [] as string[] };",
    expectFailed: ["SEC-T08-70", "SEC-T08-73"],
  },
  {
    id: "credential-assignment-permissive",
    desc: "acceptCredentialAssignment 的 =/: 分支放宽为非环境变量/非点路径即真（F-08-01 误杀根因回归）",
    target: "/src/domain/redact.ts",
    from: "    return looksLikeAssignmentValue(match[2]);",
    to: "    return true;",
    expectFailed: ["SEC-T08-80", "SEC-T08-84", "SEC-T08-85", "SEC-T08-91"],
  },
];

async function runChildMutant(mutantId) {
  const { registerHooks } = await import("node:module");
  if (mutantId !== "none") {
    const spec = MUTANTS.find((m) => m.id === mutantId);
    if (!spec) {
      console.error(`Unknown mutant: ${mutantId}`);
      process.exit(2);
    }
    registerHooks({
      load(url, context, nextLoad) {
        const result = nextLoad(url, context);
        const norm = String(url).replace(/\\/g, "/");
        if (norm.includes(spec.target) && norm.endsWith(".ts")) {
          const original = typeof result.source === "string" ? result.source : result.source.toString("utf8");
          if (!original.includes(spec.from)) {
            throw new Error(`Mutation anchor missing in ${spec.target}: ${spec.id}`);
          }
          return { ...result, source: original.replace(spec.from, spec.to) };
        }
        return result;
      },
    });
  }
  const report = await runSecT08({ quiet: true });
  console.log("SEC_T08_JSON=" + JSON.stringify({
    ok: report.ok,
    total: report.total,
    passedCount: report.passedCount,
    failedCount: report.failedCount,
    failedCaseIds: report.failures.map((f) => f.caseId),
    sampleErrors: report.failures.slice(0, 5).map((f) => ({ caseId: f.caseId, error: f.error })),
  }));
  process.exit(report.ok ? 0 : 1);
}

function spawnRunnerChild(mutantId) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [SCRIPT_PATH, "--child-mutant", mutantId], {
      cwd: REPO_ROOT,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) child.kill("SIGKILL");
    }, 120_000);
    child.stdout.on("data", (d) => { stdout += String(d); });
    child.stderr.on("data", (d) => { stderr += String(d); });
    child.on("close", (code) => {
      settled = true;
      clearTimeout(timer);
      const line = stdout.split(/\r?\n/).find((l) => l.startsWith("SEC_T08_JSON="));
      let parsed = null;
      if (line) {
        try { parsed = JSON.parse(line.slice("SEC_T08_JSON=".length)); } catch { parsed = null; }
      }
      resolvePromise({ exitCode: code, parsed, stderrTail: stderr.slice(-1200) });
    });
  });
}

async function runSelfTest() {
  const control = await spawnRunnerChild("none");
  const controlOk = control.exitCode === 0 && control.parsed?.ok === true && control.parsed?.failedCount === 0;

  // Run mutants in pairs to bound process burst while staying fast.
  const mutantResults = [];
  for (let i = 0; i < MUTANTS.length; i += 2) {
    const batch = MUTANTS.slice(i, i + 2);
    const settled = await Promise.all(batch.map((m) => spawnRunnerChild(m.id)));
    batch.forEach((m, idx) => {
      const res = settled[idx];
      const failedIds = res.parsed?.failedCaseIds ?? [];
      const missingExpected = m.expectFailed.filter((id) => !failedIds.includes(id));
      const caught =
        res.exitCode !== 0
        && res.exitCode !== null
        && res.parsed !== null
        && res.parsed.ok === false
        && res.parsed.failedCount > 0
        && missingExpected.length === 0;
      mutantResults.push({
        mutant: m.id,
        desc: m.desc,
        caught,
        childExitCode: res.exitCode,
        failedCount: res.parsed?.failedCount ?? null,
        expectedFailedCaseIds: m.expectFailed,
        missingExpected,
        ...(caught ? {} : { stderrTail: res.stderrTail }),
      });
    });
  }

  const ok = controlOk && mutantResults.every((m) => m.caught);
  return { ok, mode: "self-test", control: { ok: controlOk, exitCode: control.exitCode, summary: control.parsed }, mutants: mutantResults };
}

const isCliEntry = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(resolve(entry)).href;
  } catch {
    return false;
  }
})();

if (isCliEntry) {
  const argv = process.argv.slice(2);
  if (argv.includes("--child-mutant")) {
    const idx = argv.indexOf("--child-mutant");
    await runChildMutant(argv[idx + 1] ?? "none");
  } else if (argv.includes("--self-test")) {
    const summary = await runSelfTest();
    if (argv.includes("--json")) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(`[SEC-T08 self-test] control ok=${String(summary.control.ok)}`);
      for (const m of summary.mutants) {
        console.log(`[SEC-T08 self-test] mutant ${m.mutant} caught=${String(m.caught)} childExit=${String(m.childExitCode)} failedCases=${String(m.failedCount)}`);
      }
      console.log(JSON.stringify({ ok: summary.ok, mode: summary.mode, mutantCount: summary.mutants.length }));
    }
    process.exitCode = summary.ok ? 0 : 1;
  } else {
    const report = await runSecT08({ quiet: argv.includes("--json") });
    if (argv.includes("--json")) {
      console.log(JSON.stringify(report, null, 2));
    } else if (report.ok) {
      console.log(`SEC-T08 OK (${report.passedCount}/${report.total} cases, caseId=${report.caseId})`);
    }
    process.exitCode = report.ok ? 0 : 1;
  }
}
