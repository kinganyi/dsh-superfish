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
  const p = await browser.newPage({ viewport: { width: 1059, height: 871 } });
  p.setDefaultTimeout(40000);
  const errors = [];
  p.on("pageerror", err => errors.push(err.message));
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
  await button("仅授权 1 个会话");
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
  await p.keyboard.press("Escape");
  await p.goto(url + "?theme=dark");
  await p.locator(".sf-finder").click();
  await p.getByLabel("联合检索关键词").fill("tools-kit");
  await wait("构建工具链");
  await p.keyboard.press("Enter");
  await p.locator(".sfl-detail h2").filter({hasText:"构建工具链"}).waitFor();
  await p.setViewportSize({ width: 515, height: 710 });
  await button("返回列表");
  await p.locator(".sfl-entry").filter({hasText:"测试服务器 · 登录账号"}).click();
  await button("管理凭据");
  await p.locator('.sf-library[data-global=true] .sfl-detail h2').filter({hasText:"测试服务器 · 登录账号"}).waitFor();
  assert.deepEqual(errors,[]);
  console.log("PASS real browser: multiline secret masking, cancel/resume, save, reveal, away+15s hide, project link, individual grant, edit without rotation, project navigation, source link+read, add/archive/restore");
} finally {
  await browser?.close();
  if (proc.exitCode === null) proc.kill();
  await exit;
  rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
