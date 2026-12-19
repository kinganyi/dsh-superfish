#!/usr/bin/env node
/** Optional Playwright exercise. Use a newly seeded server and throwaway credentials only.
 * SF_PLAYWRIGHT may point at a local playwright/index.mjs. No package installation required. */
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { resolve, dirname } from "node:path";
import { rmSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { PLUGIN_DIR } from "./toolchain.mjs";

const { chromium } = await import(process.env.SF_PLAYWRIGHT
  ? pathToFileURL(resolve(process.env.SF_PLAYWRIGHT)).href : "playwright");
const seed = execFileSync(process.execPath, ["scripts/seed-companion-preview.mjs", "--library"], {
  cwd: PLUGIN_DIR, encoding: "utf8", windowsHide: true,
});
const target = resolve(/Synthetic preview only: (.+)/.exec(seed)[1]);
assert.equal(dirname(target), resolve(PLUGIN_DIR, ".tmp"));
assert.ok(target.startsWith(resolve(PLUGIN_DIR, ".tmp", "project-library-")));
const proc = spawn(process.execPath, ["scripts/preview-server.mjs", "--port", process.env.SF_QA_PORT || "41998",
  "--data-dir", target], { cwd: PLUGIN_DIR, windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
const exit = once(proc, "exit");
let browser;
try {
  const [msg] = await Promise.race([once(proc.stdout, "data"), exit.then(() => { throw Error("Preview failed"); })]);
  const { url, dataDir } = JSON.parse(msg);
  assert.equal(resolve(dataDir), target);
  browser = await chromium.launch({ channel: process.env.SF_BROWSER_CHANNEL || "msedge", headless: true });
  const context = await browser.newContext({
    viewport: { width: 1059, height: 871 },
    permissions: ["clipboard-read", "clipboard-write"],
  });
  const p = await context.newPage();
  p.setDefaultTimeout(40000);
  const errors = [];
  const consoleLines = [];
  p.on("pageerror", err => errors.push(err.message));
  p.on("console", message => consoleLines.push(message.text()));
  const click = async text => p.getByText(text, { exact: true }).first().click();
  const button = async name => p.getByRole("button", { name, exact: true }).first().click();
  const wait = async text => p.getByText(text, { exact: true }).first().waitFor({ timeout: 40000 });
  await p.goto(url);
  await click("知识记忆");
  await click("密码与凭证");
  await button("新增凭据");
  await p.getByPlaceholder("如发布服务器登录").fill("外部测试账号");
  await p.getByPlaceholder("用户名或邮箱（选填）").fill("deploy");
  await p.getByPlaceholder("仅在这里填写明文").fill("  fake-preview-" + randomUUID()+"\nsecond line ");
  const secret=await p.locator(".sfl-secret").inputValue();
  assert.equal(await p.locator(".sfl-secret").evaluate(el=>getComputedStyle(el).webkitTextSecurity),"disc");

  await p.keyboard.press("Escape");await button("继续编辑");
  assert.equal(await p.locator(".sfl-secret").inputValue(),secret);
  await button("保存");
  await wait("关联项目");
  const top=async ()=>(await p.getByRole("button",{name:"关联项目",exact:true}).boundingBox()).y;
  const y=await top();
  await click("查看明文");
  await wait("复制明文");
  assert.ok((await p.locator(".sfl-value code").filter({hasText:"fake-preview-"}).textContent()) === secret);
  assert.equal(await top(),y,"Revealing a multiline secret must keep the next button stationary");
  await click("关联项目");
  assert.ok(!(await p.locator(".sf-library").textContent()).includes(secret));
  await p.getByLabel("选择引用项目",{exact:true}).click();
  await p.getByRole("option").first().click();
  await button("确认关联");
  await wait("指定会话");
  await button("指定会话");
  await p.locator(".sfl-stack input[type=checkbox]").first().check();
  await button("授权所选会话");
  await p.locator(".sfl-link").filter({hasText:"本人和"}).waitFor();
  await button("编辑");
  await p.getByPlaceholder("用户名或邮箱（选填）").fill("renamed");
  await button("保存");
  await wait("renamed");
  await click("查看明文");
  await wait("复制明文");
  assert.ok((await p.locator(".sf-library").textContent()).includes(secret));
  await p.getByText("复制明文", { exact: true }).waitFor({ state: "hidden", timeout: 18000 });
  assert.ok(!(await p.locator(".sf-library").textContent()).includes(secret));
  await click("项目跟进");await button("项目资料");
  await p.locator(".sfl-entry").filter({hasText:"外部测试账号"}).click();
  await wait("renamed");
  await button("引用已有");
  await p.locator(".sfl-picker .sfl-entry").filter({hasText:"验收标准"}).click();
  await p.locator("form.sfl-stack button[type=submit]").click();
  await p.locator(".sfl-detail h2").filter({hasText:"验收标准"}).waitFor();
  await click("查看来源");await wait("当前来源 · 只读");
  await p.keyboard.press("Escape");await button("新增资料");
  await p.getByPlaceholder("写一个容易找到的名字").fill("独立环境");
  await p.getByPlaceholder("本地目录或远程文件路径").fill("/srv/handbook");
  await p.locator("form.sfl-stack button[type=submit]").click();
  await p.locator(".sfl-detail h2").filter({hasText:"独立环境"}).waitFor();
  await button("归档");await button("确认归档");
  await p.locator(".sfl-toolbar button").filter({hasText:"已归档"}).click();
  await button("恢复使用");
  await p.locator(".sfl-detail h2").filter({hasText:"独立环境"}).waitFor();
  // O-01: ordinary resources are visibly whole-project and cannot be narrowed from the editor.
  const ordinaryDetail = p.locator(".sfl-detail");
  assert.ok((await ordinaryDetail.innerText()).includes("项目内全员可查阅"), "ordinary detail shows whole-project visibility");
  assert.ok((await ordinaryDetail.innerText()).includes("本项目内全部成员会话和 BOT 均可查阅，无需逐个授权。"), "ordinary detail explains whole-project access");
  assert.equal(await ordinaryDetail.getByRole("button", { name: "指定会话", exact: true }).count(), 0, "ordinary resource has no per-session grants");
  assert.equal(await ordinaryDetail.getByRole("button", { name: "停止共享", exact: true }).count(), 0, "ordinary resource has no stop-sharing control");
  await button("编辑");
  const ordinaryForm = p.locator("form.sfl-stack");
  assert.equal(await ordinaryForm.locator("input[type=checkbox]").count(), 0, "ordinary resource editor has no sharing checkbox");
  assert.ok((await ordinaryForm.innerText()).includes("项目内全员可查阅"), "ordinary editor displays the fixed policy");
  await button("保存");
  await p.locator(".sfl-detail h2").filter({hasText:"独立环境"}).waitFor();
  assert.ok((await p.locator(".sfl-detail").innerText()).includes("项目内全员可查阅"), "saving an ordinary edit keeps whole-project visibility");

  // O-01: a legacy unshared ordinary item must be described honestly and can be restored to whole-project access.
  await p.getByLabel("搜索名称、位置、环境或说明").fill("历史单独授权");
  await p.locator(".sfl-entry").filter({hasText:"历史单独授权资料"}).click();
  await p.locator(".sfl-detail h2").filter({hasText:"历史单独授权资料"}).waitFor();
  const legacyDetail = p.locator(".sfl-detail");
  const legacyText = await legacyDetail.innerText();
  assert.ok(legacyText.includes("仅本人"), "legacy unshared ordinary resource shows its actual limited readers");
  assert.ok(!legacyText.includes("本项目内全部成员会话和 BOT 均可查阅"), "legacy unshared ordinary resource does not claim whole-project access");
  assert.ok(legacyText.includes("尚未设为全员可查阅；设置后项目内全员可查阅。"), "legacy unshared ordinary resource explains how to restore access");
  assert.equal(await legacyDetail.getByRole("button", { name: "指定会话", exact: true }).count(), 0);
  assert.equal(await legacyDetail.getByRole("button", { name: "停止共享", exact: true }).count(), 0);
  await button("设为全员可查阅");
  await button("确认全员可查阅");
  await legacyDetail.getByText("项目内全员可查阅", { exact: true }).first().waitFor();
  await legacyDetail.getByText("本项目内全部成员会话和 BOT 均可查阅，无需逐个授权。", { exact: true }).first().waitFor();
  await p.getByLabel("搜索名称、位置、环境或说明").fill("");
  await p.keyboard.press("Escape");
  await p.goto(url + "?theme=dark");
  await p.locator(".sf-finder").click();
  await p.getByLabel("搜索关键词").fill("tools-kit");
  await wait("构建工具链");
  await p.keyboard.press("Enter");
  await p.locator(".sfl-detail h2").filter({hasText:"构建工具链"}).waitFor();
  await p.setViewportSize({ width: 515, height: 710 });
  await button("返回列表");
  await p.locator(".sfl-entry").filter({hasText:"测试服务器 · 登录账号"}).click();
  await button("管理凭据");
  await p.locator('.sf-library[data-global=true] .sfl-detail h2').filter({hasText:"测试服务器 · 登录账号"}).waitFor();

  // ── O-01: one-time corpus token display is short-lived and absent from lists/logs/storage. ──
  await p.setViewportSize({ width: 1059, height: 871 });
  await click("设置");
  await click("存储与语料");
  await click("令牌与日志");
  const tokenName = p.getByPlaceholder("令牌名称（如 飞书桥接）");
  await tokenName.waitFor();
  const htmlCount = (secret) => p.evaluate((value) => (document.documentElement.innerHTML.match(new RegExp(value, "g")) || []).length, secret);
  const createToken = async (name) => {
    const response = p.waitForResponse((r) => r.request().method() === "POST" && r.url().endsWith("/superfish/api/corpus/tokens"));
    await tokenName.fill(name);
    await p.getByRole("button", { name: "新建接入令牌", exact: true }).click();
    const payload = await (await response).json();
    assert.ok(payload.ok === true, "token creation API succeeds");
    return payload.data;
  };
  const tokenVisible = "令牌仅显示一次，15 秒后或离开时自动隐藏。";
  const tokenHidden = "令牌已隐藏。如未保存，请吊销后重新创建。";

  const token1 = await createToken("O-01 浏览器令牌一");
  assert.ok(token1.plainToken.startsWith("sfct_"), "server returns a one-time token");
  await wait(tokenVisible);
  await p.getByText(/已创建令牌（1）/).first().waitFor();
  assert.equal(await htmlCount(token1.plainToken), 1, "one-time token renders in exactly one DOM node");
  assert.ok(await p.evaluate((value) => document.body.innerText.includes(value), token1.plainToken), "created token is readable while active");
  const tokenList1 = await p.locator("div.sf-pane-scroll").filter({ hasText: "O-01 浏览器令牌一" }).first().innerText();
  assert.ok(tokenList1.includes(token1.tokenPrefix), "token list shows the short prefix");
  assert.ok(!tokenList1.includes(token1.plainToken), "token list never contains the plaintext token");
  const webStorage = await p.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  assert.ok(!webStorage.includes(token1.plainToken), "plaintext token is absent from web storage");
  const listedTokens = await p.evaluate(async () => (await (await fetch("/superfish/api/corpus/tokens")).json()).data);
  assert.ok(!JSON.stringify(listedTokens).includes(token1.plainToken), "token listing API returns metadata only");
  assert.ok(listedTokens.every((row) => !("plainToken" in row)), "token listing API has no plaintext field");

  await button("复制令牌");
  await wait(tokenHidden);
  assert.equal(await htmlCount(token1.plainToken), 0, "copying wipes the plaintext from the document");
  assert.ok(await p.evaluate(async () => navigator.clipboard.readText()) === token1.plainToken, "copy writes the displayed token to the clipboard");
  assert.ok(!(await p.evaluate((value) => document.body.innerText.includes(value), token1.plainToken)), "hidden token is absent from visible text");
  assert.equal(await p.getByRole("button", { name: "复制令牌", exact: true }).count(), 0, "copy control disappears once the token is hidden");

  const token2 = await createToken("O-01 浏览器令牌二");
  await wait(tokenVisible);
  assert.equal(await htmlCount(token2.plainToken), 1);
  await click("外部接入令牌与访问日志");
  await p.waitForFunction((value) => !document.documentElement.innerHTML.includes(value), token2.plainToken);
  assert.equal(await htmlCount(token2.plainToken), 0, "pointer/focus outside the token panel wipes it");
  await wait(tokenHidden);

  const token3 = await createToken("O-01 浏览器令牌三");
  await wait(tokenVisible);
  await click("目录与迁移");
  await p.waitForFunction((value) => !document.documentElement.innerHTML.includes(value), token3.plainToken);
  assert.equal(await htmlCount(token3.plainToken), 0, "switching storage sub-tab wipes the token from the kept-alive DOM");
  await click("令牌与日志");
  assert.equal(await htmlCount(token3.plainToken), 0, "token stays wiped after returning to the token tab");

  const token4 = await createToken("O-01 浏览器令牌四");
  await wait(tokenVisible);
  await click("项目跟进");
  await p.waitForFunction((value) => !document.documentElement.innerHTML.includes(value), token4.plainToken);
  assert.equal(await htmlCount(token4.plainToken), 0, "leaving the settings page wipes the token");
  await click("设置");
  await tokenName.waitFor({ state: "visible" });
  assert.equal(await htmlCount(token4.plainToken), 0, "returning to settings never restores the plaintext token");

  const token5 = await createToken("O-01 浏览器令牌五");
  await wait(tokenVisible);
  const timerStarted = Date.now();
  await p.waitForFunction((value) => !document.documentElement.innerHTML.includes(value), token5.plainToken, { timeout: 20000 });
  assert.ok(Date.now() - timerStarted < 20000, "token auto-hides on the short timer");
  assert.equal(await htmlCount(token5.plainToken), 0, "timed-out token is gone from the document");
  await wait(tokenHidden);

  for (const token of [token1, token2, token3, token4, token5]) {
    assert.ok(!consoleLines.some((line) => line.includes(token.plainToken)), "console output must never contain a plaintext token");
  }
  assert.deepEqual(errors,[]);
  console.log("PASS real browser: multiline secret masking, cancel/resume, save, reveal, away+15s hide, project link, individual grant, edit without rotation, project navigation, source link+read, add/archive/restore, O-01 ordinary sharing policy and one-time token wipe/copy/hide paths");
} finally {
  await browser?.close();
  if (proc.exitCode === null) proc.kill();
  await exit;
  rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
