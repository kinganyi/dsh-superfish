/**
 * Account-copy regression for host/runtime/ACP/remote adapters. Pure source contract:
 * only wording/comments may change; field names and identity reason codes stay intact.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));

function source(path: string): string {
  return readFileSync(join(root, path), "utf8");
}

const sources = {
  runtime: source("src/host/agent-link-runtime.ts"),
  host: source("src/host/agent-link-host.ts"),
  acp: source("src/host/adapters/agent-link-acp.ts"),
  remoteFactory: source("src/host/adapters/agent-link-remote-factory.ts"),
  remoteDsh: source("src/host/adapters/agent-link-remote-dsh-driver.ts"),
};

describe("账号口径短语回归", () => {
  it("五个源文件不得残留把程序/配置域摘要误写成官方账号身份的旧短语", () => {
    const forbidden = [
      "账号身份已变化",
      "无法核实账号身份",
      "账号身份在绑定确认时",
      "原绑定的账号身份",
      "绑定未保存可信身份",
      "应用账号身份在核验后",
      "缺少可信身份",
      "账号配置域",
      "账号配置目录",
      "配置域身份",
      "远端应用身份已变化",
      "远端应用身份",
      "可信身份指纹",
      "远端身份指纹",
      "未返回可信身份指纹",
      "远端 Codex 未返回可信身份指纹",
      "远端隧道驱动缺少可信身份指纹",
      "远端身份指纹缺失",
      "account domain",
      "server-confirmed accountRef",
      "account-domain reference",
      "current account domain",
    ];
    for (const [name, text] of Object.entries(sources)) {
      for (const phrase of forbidden) {
        expect(text, `${name} 不得出现旧账号口径：${phrase}`).not.toContain(phrase);
      }
    }
  });

  it("runtime 的变化类与不可读类文案完整：程序/配置域、不等于换号、不自动重绑/重建、人工确认、无法判断官方账号是否变化", () => {
    const runtime = sources.runtime;
    expect(runtime).toContain("程序/配置域摘要或版本在核验后发生变化，不等于换号；不会自动重绑/重建，请重新探测并人工确认账号后重新绑定");
    expect(runtime).toContain("程序/配置域摘要或版本在绑定确认时发生变化，不等于换号；不会自动重绑/重建，已拒绝；请重新探测并人工确认账号后重新绑定。");
    expect(runtime).toContain("原绑定的程序/配置域摘要已变化（不等于换号；官方账号是否变化可能无法自动判断）；不会自动重绑/重建，请重新探测并人工确认账号后重新绑定，再继续。");
    expect(runtime).toContain("暂时无法复核程序/配置域摘要，无法判断官方账号是否变化，已暂停并拒绝绑定；不会自动重绑/重建。");
    expect(runtime).toContain("暂时无法复核程序/配置域摘要，无法判断官方账号是否变化，已暂停读取。");
    expect(runtime).toContain("原绑定缺少程序/配置域摘要");
    expect(runtime).toContain("绑定未保存匹配的程序/配置域摘要");
  });

  it("host 与远端适配器使用配置域/摘要口径，并保留 agentInfo 与设备身份等非账号措辞", () => {
    expect(sources.host).toContain("程序/配置域信息已变化或暂时无法复核，请重新探测。");
    expect(sources.host).toContain("远端宿主未返回程序/配置域摘要。");
    expect(sources.host).toContain("远端应用未返回程序/配置域摘要。");
    expect(sources.host).toContain("远端宿主未返回配置域标识。");
    expect(sources.host).toContain("远端宿主配置域标识与本机配置不一致。");
    expect(sources.host).toContain("桥接配置域标识不一致。");
    expect(sources.host).toContain("无法确认该应用的配置目录。");
    expect(sources.host).toContain("ACP 握手返回的身份信息不完整（缺少 agentInfo 的名称或版本）。");
    expect(sources.host).toContain("桥接核验范围必须是本机身份。");

    expect(sources.remoteFactory).toContain("远端 Codex 未返回程序/配置域摘要");
    expect(sources.remoteFactory).toContain("远端程序/配置域摘要缺失");
    expect(sources.remoteFactory).toContain("远端 ACP 握手返回的身份信息不完整");
    expect(sources.remoteDsh).toContain("远端隧道驱动缺少程序/配置域摘要");
    expect(sources.remoteDsh).toContain("远端隧道驱动 scope 必须是有效的远端设备身份");
    expect(sources.remoteDsh).toContain("远端目标身份与当前范围不一致");
  });

  it("ACP JSDoc/错误说明明确 accountRef 是配置域派生标签非官方账号证明；accountRef 字段与 identity kind 不变", () => {
    const acp = sources.acp;
    expect((acp.match(/accountRef: string;/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(acp).toContain("configuration-domain tag derived by trusted host code");
    expect(acp).toContain("It is not proof of an official logged-in account");
    expect(acp).toMatch(/cannot confirm an account\s+switch within the same configuration directory/);
    expect(acp).toContain("stable configuration-domain accountRef tag (not official-account proof)");
    expect(acp).toContain("attestation for workspace and configuration-domain tag");
    expect(acp).toContain("missing workspace or configuration-domain tag");
    expect(acp).toContain("does not match trusted workspace or configuration-domain tag");
    expect(acp).toContain("'identity'");
  });

  it("未改身份 reason 码与 accountRef 字段名：只变口径不变行为契约", () => {
    expect(sources.runtime).toContain('rejected("identity_changed")');
    expect(sources.runtime).toContain('rejected("identity_unverified")');
    expect(sources.runtime).toContain("identityFingerprint: driverEntry.fingerprint");
    expect(sources.host).toContain("accountRef,");
    expect(sources.remoteFactory).toContain("accountRef: accountRef");
  });
});
