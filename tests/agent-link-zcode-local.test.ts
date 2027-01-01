import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createZCodeLocalPort, ZCodeLocalError, type ZCodeLocalDependencies } from '../src/host/adapters/agent-link-zcode-local.ts';
import {
  BRIDGE_SOURCE, discoverInstallCandidates, parseUninstallRegistryOutput, resolveZCodeInstallation, ZCODE_REGISTRY_UNINSTALL_KEYS,
  ZCodeProcessError, type ZCodeInstallation, type ZCodePromptRequest, type ZCodePromptResult,
} from '../src/host/adapters/agent-link-zcode-process.ts';
import type { LinkDriver, LinkScope, LinkTarget } from '../src/shared/agent-link.ts';

const SECRET_PLACEHOLDER = 'synthetic-placeholder-not-a-real-key';
const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
  }
});

function tempRoot(): string {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'zcode-local-'));
  created.push(root);
  return root;
}

function makeInstall(root: string, options: { cliContent?: string; expectedOverride?: string } = {}): { install: ZCodeInstallation; builtinConfig: unknown } {
  const installDir = join(root, 'install');
  const glmDir = join(installDir, 'resources', 'glm');
  const configDir = join(installDir, 'resources', 'config', 'provider');
  mkdirSync(glmDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  const cliPath = join(glmDir, 'zcode.cjs');
  writeFileSync(cliPath, options.cliContent ?? '// synthetic zcode cli fixture (not executable)\n', 'utf8');
  const builtinConfig = {
    schemaVersion: 1,
    revision: 1,
    config: {
      providerConfigRules: {
        templateRules: [{ templateId: 'deepseek', config: { builtinModelIds: ['deepseek-flash', 'deepseek-v4-pro'] } }],
        providerRules: [],
      },
      modelConfigRules: {
        templateModelRules: [
          { templateId: 'deepseek', modelId: 'deepseek-v4-pro', config: { enabled: true } },
          { templateId: 'deepseek', modelId: 'deepseek-flash', config: { enabled: true } },
        ],
      },
    },
  };
  const builtinConfigPath = join(configDir, 'zcode-builtin.json');
  writeFileSync(builtinConfigPath, JSON.stringify(builtinConfig), 'utf8');
  const digest = options.expectedOverride ?? createHash('sha256').update(readFileSync(cliPath)).digest('hex');
  return {
    install: { installDir, cliPath, builtinConfigPath, cliSha256: digest, nodePath: process.execPath },
    builtinConfig,
  };
}

function makeProviderConfig(root: string, options: {
  defaultSelection?: { providerId: string; modelId: string };
  withCredentials?: boolean;
  models?: string[];
  extraProviders?: unknown[];
} = {}): string {
  const path = join(root, 'provider_config.json');
  const models = options.models ?? ['deepseek-flash', 'deepseek-v4-pro'];
  const config: Record<string, unknown> = {
    providerOrder: ['deepseek'],
    providerConfigRules: {
      providerRules: [
        {
          providerId: 'deepseek',
          templateId: 'deepseek',
          providerName: 'DeepSeek',
          enabled: true,
          config: {
            group: 'standard-personal',
            access: options.withCredentials === false
              ? { type: 'api-key', apiKey: '' }
              : { type: 'api-key', apiKey: SECRET_PLACEHOLDER },
            api: { type: 'anthropic-messages', baseUrl: 'http://127.0.0.1:9' },
            personalModelIds: models,
            modelOrder: models,
            visibility: 'visible',
          },
        },
        ...(options.extraProviders ?? []),
      ],
    },
    modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
  };
  if (options.defaultSelection !== undefined) config.defaultModelSelection = options.defaultSelection;
  writeFileSync(path, JSON.stringify({ schemaVersion: 1, config }, null, 2), 'utf8');
  return path;
}

interface FakeRunner {
  runner: (request: ZCodePromptRequest) => Promise<ZCodePromptResult>;
  calls: ZCodePromptRequest[];
}

function makeRunner(handler?: (request: ZCodePromptRequest, index: number) => Promise<ZCodePromptResult> | ZCodePromptResult): FakeRunner {
  const calls: ZCodePromptRequest[] = [];
  const runner = async (request: ZCodePromptRequest): Promise<ZCodePromptResult> => {
    calls.push(request);
    if (handler !== undefined) return await handler(request, calls.length);
    return {
      sessionId: request.sessionId ?? `sess_synthetic_${String(calls.length).padStart(4, '0')}`,
      response: `MOCK_REPLY_${calls.length}`,
      turnId: `turn_synthetic_${calls.length}`,
    };
  };
  return { runner, calls };
}

function scopeFor(workspace: string, profileId: string): LinkScope {
  return { app: 'zcode', deviceId: 'local', profileId, workspace };
}

async function setupPort(options: {
  root?: string;
  workspace?: string;
  defaultSelection?: { providerId: string; modelId: string };
  withCredentials?: boolean;
  models?: string[];
  runnerHandler?: (request: ZCodePromptRequest, index: number) => Promise<ZCodePromptResult> | ZCodePromptResult;
} = {}) {
  const root = options.root ?? tempRoot();
  const workspace = options.workspace ?? join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const { install, builtinConfig } = makeInstall(root);
  const providerConfigPath = makeProviderConfig(root, {
    defaultSelection: options.defaultSelection,
    withCredentials: options.withCredentials,
    models: options.models,
  });
  const fake = makeRunner(options.runnerHandler);
  const deps: ZCodeLocalDependencies = {
    installation: install,
    providerConfigPath,
    builtinConfig,
    runner: fake.runner,
    newHandle: (() => { let n = 0; return () => { n += 1; return `zlh_${String(n).padStart(8, '0')}-aaaa-bbbb-cccc-ddddeeeeffff`; }; })(),
  };
  const port = createZCodeLocalPort({ root }, deps);
  return { root, workspace, port, deps, fake, install, providerConfigPath };
}

async function openDriver(port: ReturnType<typeof createZCodeLocalPort>, workspace: string): Promise<{ driver: LinkDriver; entry: NonNullable<Awaited<ReturnType<typeof port.probe>>> }> {
  const entry = await port.probe(workspace);
  expect(entry).not.toBeNull();
  const driver = await port.open(scopeFor(workspace, entry!.profileId), entry!.fingerprint);
  expect(driver).not.toBeNull();
  return { driver: driver!, entry: entry! };
}

describe('ZCode local port probing and scope binding', () => {
  it('probes installation/config metadata, never exposes credentials and rechecks cheaply', async () => {
    const { root, workspace, port, fake } = await setupPort();
    try {
      expect(port.current(workspace)).toBeNull();
      expect(await port.open(scopeFor(workspace, 'zcp_wrong'), 'zcf_wrong')).toBeNull();
      const entry = await port.probe(workspace);
      expect(entry).not.toBeNull();
      expect(entry!.capabilities.tiers).toMatchObject({ sidebar: 'unsupported', background: 'available', task: 'unsupported', connector: 'unsupported' });
      expect(entry!.capabilities.create).toBe(true);
      expect(entry!.capabilities.resume).toBe(true);
      expect(entry!.capabilities.context).toBe(false);
      expect(entry!.capabilities.observe).toBe(false);
      expect(entry!.capabilities.models).toEqual(['deepseek/deepseek-flash', 'deepseek/deepseek-v4-pro']);
      expect(entry!.detail).toContain('不会回退默认额度');
      expect(JSON.stringify(entry)).not.toContain(SECRET_PLACEHOLDER);
      expect(fake.calls).toHaveLength(0);
      expect(port.current(workspace)?.fingerprint).toBe(entry!.fingerprint);

      // Scope matching: local + zcode + exact profile + exact workspace + expected fingerprint.
      const driver = await port.open(scopeFor(workspace, entry!.profileId), entry!.fingerprint);
      expect(driver).not.toBeNull();
      expect(await port.open({ ...scopeFor(workspace, entry!.profileId), app: 'workbuddy' }, entry!.fingerprint)).toBeNull();
      expect(await port.open({ ...scopeFor(workspace, entry!.profileId), deviceId: 'remote' }, entry!.fingerprint)).toBeNull();
      expect(await port.open(scopeFor(workspace, 'zcp_other'), entry!.fingerprint)).toBeNull();
      expect(await port.open(scopeFor(workspace, entry!.profileId), 'zcf_other')).toBeNull();
      expect(await port.open(scopeFor(join(root, 'other-ws'), entry!.profileId), entry!.fingerprint)).toBeNull();

      // Provider config change (mtime/size change) invalidates current/open until a new probe.
      const providerPath = join(root, 'provider_config.json');
      const saved = readFileSync(providerPath, 'utf8');
      writeFileSync(providerPath, saved.replace('deepseek-v4-pro', 'deepseek-v4-pro-changed'), 'utf8');
      expect(port.current(workspace)).toBeNull();
      expect(await port.open(scopeFor(workspace, entry!.profileId), entry!.fingerprint)).toBeNull();
      const reprobed = await port.probe(workspace);
      expect(reprobed!.fingerprint).not.toBe(entry!.fingerprint);
      expect(port.current(workspace)?.fingerprint).toBe(reprobed!.fingerprint);
      const reopened = await port.open(scopeFor(workspace, reprobed!.profileId), reprobed!.fingerprint);
      expect(reopened).not.toBeNull();

      await driver!.close?.();
      await driver!.close?.();
      await reopened?.close?.();
    } finally {
      await port.close();
    }
  });

  it('keeps current() on realpath+size+mtime snapshots while open() forces full SHA-256 verification', async () => {
    const { root, workspace, port, providerConfigPath } = await setupPort();
    try {
      const entry = await port.probe(workspace);
      expect(entry).not.toBeNull();
      const original = readFileSync(providerConfigPath, 'utf8');
      const tampered = original.replace('deepseek-v4-pro', 'deepseek-v4-zzz');
      expect(tampered).not.toBe(original);
      expect(tampered.length).toBe(original.length);
      const before = statSync(providerConfigPath);
      writeFileSync(providerConfigPath, tampered, 'utf8');
      // Restore the exact mtime so realpath+size+mtimeMs snapshot is unchanged.
      utimesSync(providerConfigPath, before.atime, new Date(Math.floor(before.mtimeMs)));
      const after = statSync(providerConfigPath);
      expect(after.size).toBe(before.size);
      expect(Math.floor(after.mtimeMs)).toBe(Math.floor(before.mtimeMs));
      // Snapshot-only current() stays positive (no 16MB hash)...
      expect(port.current(workspace)?.fingerprint).toBe(entry!.fingerprint);
      // ...but open() recomputes full digests and rejects the changed provider config.
      expect(await port.open(scopeFor(workspace, entry!.profileId), entry!.fingerprint)).toBeNull();
      // A fresh probe hashes everything again and yields a new fingerprint; old fingerprint stays rejected.
      const reprobed = await port.probe(workspace);
      expect(reprobed!.fingerprint).not.toBe(entry!.fingerprint);
      expect(await port.open(scopeFor(workspace, entry!.profileId), entry!.fingerprint)).toBeNull();
      const reopened = await port.open(scopeFor(workspace, reprobed!.profileId), reprobed!.fingerprint);
      expect(reopened).not.toBeNull();
      await reopened?.close?.();
    } finally {
      await port.close();
    }
  });

  it('detects CLI file tampering through snapshots and re-hashes on probe()', async () => {
    const { workspace, port, install } = await setupPort();
    try {
      const entry = await port.probe(workspace);
      expect(entry).not.toBeNull();
      writeFileSync(install.cliPath, '// tampered zcode cli fixture\n', 'utf8');
      expect(port.current(workspace)).toBeNull();
      expect(await port.open(scopeFor(workspace, entry!.profileId), entry!.fingerprint)).toBeNull();
      await expect(port.probe(workspace)).rejects.toBeInstanceOf(ZCodeLocalError);
      await expect(port.probe(workspace)).rejects.toThrow('不一致');
    } finally {
      await port.close();
    }
  });

  it('fails closed on missing credentials, version mismatch and corrupt state', async () => {
    const root = tempRoot();
    const workspace = join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const { install, builtinConfig } = makeInstall(root);
    const providerConfigPath = makeProviderConfig(root, { withCredentials: false });
    const port = createZCodeLocalPort({ root }, { installation: install, providerConfigPath, builtinConfig, runner: makeRunner().runner });
    try {
      const entry = await port.probe(workspace);
      expect(entry!.capabilities.tiers.background).toBe('setup');
      expect(entry!.capabilities.create).toBe(false);
      expect(await port.open(scopeFor(workspace, entry!.profileId), entry!.fingerprint)).toBeNull();
    } finally {
      await port.close();
    }

    const root2 = tempRoot();
    const ws2 = join(root2, 'workspace');
    mkdirSync(ws2, { recursive: true });
    const bad = makeInstall(root2, { expectedOverride: '0'.repeat(64) });
    const badPort = createZCodeLocalPort({ root: root2 }, {
      installation: bad.install, providerConfigPath: makeProviderConfig(root2), builtinConfig: bad.builtinConfig, runner: makeRunner().runner,
    });
    try {
      await expect(badPort.probe(ws2)).rejects.toBeInstanceOf(ZCodeLocalError);
      await expect(badPort.probe(ws2)).rejects.toThrow('不一致');
    } finally {
      await badPort.close();
    }

    const root3 = tempRoot();
    mkdirSync(join(root3, 'zcode-local'), { recursive: true });
    writeFileSync(join(root3, 'zcode-local', 'state.json'), '{not-json', 'utf8');
    const ws3 = join(root3, 'workspace');
    mkdirSync(ws3, { recursive: true });
    const fixture = makeInstall(root3);
    const port3 = createZCodeLocalPort({ root: root3 }, {
      installation: fixture.install, providerConfigPath: makeProviderConfig(root3), builtinConfig: fixture.builtinConfig, runner: makeRunner().runner,
    });
    try {
      await expect(port3.probe(ws3)).rejects.toBeInstanceOf(ZCodeLocalError);
      expect(port3.current(ws3)).toBeNull();
      expect(await port3.open(scopeFor(ws3, 'zcp_any'), 'zcf_any')).toBeNull();
    } finally {
      await port3.close();
    }
  });
});

describe('ZCode install discovery through trusted registry metadata', () => {
  it('parses only ZCode DisplayName entries and extracts quoted InstallLocation/DisplayIcon/UninstallString directories', () => {
    const hkcu = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ZCode 4.2.1',
      '    DisplayName    REG_SZ    ZCode 4.2.1',
      '    InstallLocation    REG_SZ    D:\\Apps\\ZCode 4.2.1',
      '    DisplayIcon    REG_SZ    "D:\\Icon Dir\\ZCode.exe",0',
      '    UninstallString    REG_SZ    "D:\\Uninstall Dir\\Uninstall ZCode.exe" /S',
      '',
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\VSCode',
      '    DisplayName    REG_SZ    Visual Studio Code',
      '    InstallLocation    REG_SZ    D:\\Apps\\VSCode',
      '',
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ZCodeHelper',
      '    DisplayName    REG_SZ    ZCodeHelper',
      '    InstallLocation    REG_SZ    D:\\Apps\\ZCodeHelper',
      '',
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\SomeZCode',
      '    DisplayName    REG_SZ    Some ZCode 4.2.1',
      '    InstallLocation    REG_SZ    D:\\Apps\\SomeZCode',
    ].join('\r\n');
    const hklm = [
      'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ZCode',
      '    DisplayName    REG_SZ    ZCode',
      '    InstallLocation    REG_EXPAND_SZ    %ZCODE_ROOT%\\ZCode 4.2.1',
      '    DisplayIcon    REG_SZ    "D:\\Broken',
      '    UninstallString    REG_SZ    "D:\\Quoted\\Uninstall ZCode.exe" /S',
      '',
      'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Other',
      '    DisplayName    REG_SZ    Other Tool',
      '    InstallLocation    REG_SZ    D:\\Apps\\Other',
    ].join('\n');
    const wow = [
      'HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ZCode 4.2.1',
      '    DisplayName    REG_SZ    zcode 4.2.1',
      '    InstallLocation    REG_SZ    ..\\Relative\\ZCode',
      '    DisplayIcon    REG_SZ    D:\\Wow Icon\\ZCode.exe,0',
      '    UninstallString    REG_SZ    MsiExec.exe /X{00000000-0000-0000-0000-000000000000}',
      '',
      'HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ZCode 4.2.1 Dup',
      '    DisplayName    REG_SZ    ZCode 4.2.1',
      '    InstallLocation    REG_SZ    D:\\Apps\\ZCode 4.2.1',
      '    UninstallString    REG_SZ    \\\\server\\share\\Uninstall.exe /S',
    ].join('\n');
    const entries = parseUninstallRegistryOutput(hkcu);
    expect(entries).toHaveLength(4);
    expect(entries[0]).toMatchObject({ displayName: 'ZCode 4.2.1', installLocation: 'D:\\Apps\\ZCode 4.2.1' });

    const queried: string[] = [];
    const env: NodeJS.ProcessEnv = {
      ProgramFiles: 'D:\\Program Files',
      'ProgramFiles(x86)': 'D:\\Program Files (x86)',
      LOCALAPPDATA: 'D:\\LocalData',
      ZCODE_ROOT: 'D:\\Expanded Root',
    };
    const candidates = discoverInstallCandidates(env, (args) => {
      queried.push(args.join(' '));
      if (args[0] !== 'query' || typeof args[1] !== 'string') return null;
      if (args.includes('/f')) {
        if (args[1] === ZCODE_REGISTRY_UNINSTALL_KEYS[0]) return hkcu;
        if (args[1] === ZCODE_REGISTRY_UNINSTALL_KEYS[1]) return hklm;
        if (args[1] === ZCODE_REGISTRY_UNINSTALL_KEYS[2]) return wow;
        return null;
      }
      // Detail query for one matched key: the fixture returns the same listing text,
      // which still contains the exact keyPath the production parser looks up.
      if (args[1].startsWith('HKEY_CURRENT_USER')) return hkcu;
      if (args[1].startsWith('HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node')) return wow;
      if (args[1].startsWith('HKEY_LOCAL_MACHINE')) return hklm;
      return null;
    });
    expect(queried.filter((item) => item.includes('/f ZCode'))).toEqual(
      ZCODE_REGISTRY_UNINSTALL_KEYS.map((key) => `query ${key} /s /f ZCode /d`),
    );
    expect(queried).toHaveLength(7);
    expect(candidates).toEqual([
      'D:\\Apps\\ZCode 4.2.1',
      'D:\\Icon Dir',
      'D:\\Uninstall Dir',
      'D:\\Expanded Root\\ZCode 4.2.1',
      'D:\\Quoted',
      'D:\\Wow Icon',
      'D:\\Program Files\\ZCode',
      'D:\\Program Files (x86)\\ZCode',
      'D:\\LocalData\\Programs\\ZCode',
      'D:\\LocalData\\ZCode',
    ]);
    // Non-ZCode entries and illegal relative/quoted/UNC paths never appear.
    expect(candidates.join('|')).not.toMatch(/VSCode|ZCodeHelper|SomeZCode|Relative|MsiExec|server\\share|Broken|Apps\\Other/);
  });

  it('resolves via injected registry output and rejects illegal-only registry candidates', () => {
    const root = tempRoot();
    const { install } = makeInstall(root);
    const emptyEnv: NodeJS.ProcessEnv = {
      SystemRoot: process.env.SystemRoot,
      ProgramFiles: join(root, 'pf-empty'),
      'ProgramFiles(x86)': join(root, 'pf86-empty'),
      LOCALAPPDATA: join(root, 'local-empty'),
      USERPROFILE: join(root, 'user-empty'),
    };
    const validOutput = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ZCode 4.2.1',
      '    DisplayName    REG_SZ    ZCode 4.2.1',
      `    InstallLocation    REG_SZ    "${install.installDir}"`,
    ].join('\n');
    const resolved = resolveZCodeInstallation({
      expectedCliSha256: install.cliSha256,
      nodePath: process.execPath,
      env: emptyEnv,
      registryQuery: () => validOutput,
    });
    expect(resolved.installDir.toLowerCase()).toBe(realpathSync.native(install.installDir).toLowerCase());
    expect(resolved.cliPath.toLowerCase()).toBe(realpathSync.native(install.cliPath).toLowerCase());
    expect(resolved.cliSha256).toBe(install.cliSha256);

    const illegalOutputs: string[] = [
      [
        'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ZCode 4.2.1',
        '    DisplayName    REG_SZ    ZCode 4.2.1',
        '    InstallLocation    REG_SZ    ..\\Relative\\ZCode',
      ].join('\n'),
      [
        'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ZCode 4.2.1',
        '    DisplayName    REG_SZ    ZCode 4.2.1',
        '    InstallLocation    REG_SZ    \\\\server\\share\\ZCode',
      ].join('\n'),
      [
        'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ZCode 4.2.1',
        '    DisplayName    REG_SZ    ZCode 4.2.1',
        `    InstallLocation    REG_SZ    "${install.installDir}`,
      ].join('\n'),
      [
        'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Other',
        '    DisplayName    REG_SZ    Other Tool',
        `    InstallLocation    REG_SZ    ${install.installDir}`,
      ].join('\n'),
    ];
    for (const output of illegalOutputs) {
      let caught: unknown;
      try {
        resolveZCodeInstallation({
          expectedCliSha256: install.cliSha256,
          nodePath: process.execPath,
          env: emptyEnv,
          registryQuery: () => output,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught, JSON.stringify(output)).toBeInstanceOf(ZCodeProcessError);
      expect((caught as ZCodeProcessError).kind).toBe('not-installed');
    }
  });
});

describe('ZCode local driver selection, mapping and failures', () => {
  it('requires an explicit selection, preserves prompt text, isolates runtime and maps real session ids', async () => {
    const { root, workspace, port, fake, providerConfigPath } = await setupPort();
    try {
      const providerBefore = readFileSync(providerConfigPath);
      const { driver } = await openDriver(port, workspace);
      const target = await driver.create({ title: '  测试会话  ', requestId: 'req-create-1' });
      expect(target.nativeId).toMatch(/^zlh_/);
      expect(target.nativeId).not.toMatch(/^sess_/);
      expect(fake.calls).toHaveLength(0);
      const listed = await driver.list('测试');
      expect(listed.complete).toBe(false);
      expect(listed.targets).toHaveLength(1);
      expect(await driver.list('nomatch')).toEqual({ targets: [], complete: false });
      expect(await driver.inspect(target.nativeId)).toEqual({ status: 'ready', target });
      expect(await driver.inspect('zlh_missing-handle-0000')).toEqual({ status: 'unknown' });

      const noModel = await driver.send({ target, requestId: 'req-1', text: 'hello', history: [], notes: [] });
      expect(noModel.status).toBe('rejected');
      expect(noModel.reason).toContain('不会自动使用默认额度');
      expect(fake.calls).toHaveLength(0);
      expect(await driver.inspect(target.nativeId)).toEqual({ status: 'ready', target });

      const prompt = '  第一行\n第二行 😀\n\n';
      const completed = await driver.send({ target, requestId: 'req-2', text: prompt, history: [], notes: [], model: 'deepseek/deepseek-flash' });
      expect(completed).toMatchObject({ status: 'completed', reply: 'MOCK_REPLY_1' });
      expect(completed.eventId).toMatch(/^zcode:sess_synthetic_0001:/);
      expect(fake.calls).toHaveLength(1);
      const first = fake.calls[0]!;
      expect(first.prompt).toBe(prompt);
      expect(first.selection).toEqual({ providerId: 'deepseek', modelId: 'deepseek-flash' });
      expect(first.sessionId).toBeUndefined();
      expect(first.providerConfigPath).toBe(providerConfigPath);
      const injected = JSON.parse(first.providerConfigJson) as { config: { defaultModelSelection: unknown } };
      expect(injected.config.defaultModelSelection).toEqual({ providerId: 'deepseek', modelId: 'deepseek-flash' });
      // Original provider config was read-only: unchanged bytes, and never copied into the isolated runtime.
      expect(readFileSync(providerConfigPath).equals(providerBefore)).toBe(true);
      expect(existsSync(join(first.runtimeRoot, 'provider_config.json'))).toBe(false);
      // Isolated runtime carries non-sensitive selection and isolated CLI config only.
      const selectionFile = join(first.runtimeRoot, 'data', '.zcode', 'v2', 'model-selection.json');
      expect(JSON.parse(readFileSync(selectionFile, 'utf8'))).toEqual({
        schemaVersion: 1, configuredDefault: { providerId: 'deepseek', modelId: 'deepseek-flash' },
      });
      const cliConfig = JSON.parse(readFileSync(join(first.runtimeRoot, 'home', '.zcode', 'cli', 'config.json'), 'utf8')) as Record<string, unknown>;
      expect(cliConfig.features).toMatchObject({ mcp: false, memory: false, skill: false, subagent: false });
      expect(cliConfig.plugins).toMatchObject({ enabled: false });
      expect(existsSync(join(first.runtimeRoot, 'workspace', '.env'))).toBe(true);
      expect(first.runtimeRoot.startsWith(join(root, 'zcode-local', 'runtime'))).toBe(true);

      // State stores only the handle -> real session id mapping; no prompt or reply body.
      const stateText = readFileSync(join(root, 'zcode-local', 'state.json'), 'utf8');
      expect(stateText).toContain('sess_synthetic_0001');
      expect(stateText).not.toContain('第一行');
      expect(stateText).not.toContain('MOCK_REPLY_1');
      expect(stateText).not.toContain(SECRET_PLACEHOLDER);

      // Resuming without a model reuses the isolated explicit selection and the real session id.
      const resumed = await driver.send({ target, requestId: 'req-3', text: '第二轮', history: [], notes: [] });
      expect(resumed).toMatchObject({ status: 'completed', reply: 'MOCK_REPLY_2' });
      expect(fake.calls).toHaveLength(2);
      expect(fake.calls[1]!.sessionId).toBe('sess_synthetic_0001');
      expect(fake.calls[1]!.prompt).toBe('第二轮');
      expect(fake.calls[1]!.selection).toEqual({ providerId: 'deepseek', modelId: 'deepseek-flash' });

      // Invalid explicit model is rejected before any dispatch.
      const invalid = await driver.send({ target, requestId: 'req-4', text: 'x', history: [], notes: [], model: 'deepseek/not-configured' });
      expect(invalid.status).toBe('rejected');
      expect(fake.calls).toHaveLength(2);
    } finally {
      await port.close();
    }
  });

  it('uses an official defaultModelSelection only when explicit input is absent, and refuses contexts/commands', async () => {
    const { workspace, port, fake } = await setupPort({ defaultSelection: { providerId: 'deepseek', modelId: 'deepseek-flash' } });
    try {
      const { driver } = await openDriver(port, workspace);
      const target = await driver.create({ title: 'official default', requestId: 'req-create' });
      const history = await driver.send({ target, requestId: 'r1', text: 'hi', history: [{ role: 'user', text: 'x', eventId: 'e1' }], notes: [] });
      expect(history.status).toBe('rejected');
      const notes = await driver.send({ target, requestId: 'r2', text: 'hi', history: [], notes: ['n'] });
      expect(notes.status).toBe('rejected');
      const command = await driver.send({ target, requestId: 'r3', text: '/model deepseek/deepseek-v4-pro', history: [], notes: [] });
      expect(command.status).toBe('rejected');
      expect(fake.calls).toHaveLength(0);
      const ok = await driver.send({ target, requestId: 'r4', text: '普通对话', history: [], notes: [] });
      expect(ok.status).toBe('completed');
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]!.selection).toEqual({ providerId: 'deepseek', modelId: 'deepseek-flash' });
      const injected = JSON.parse(fake.calls[0]!.providerConfigJson) as { config: { defaultModelSelection: unknown } };
      expect(injected.config.defaultModelSelection).toEqual({ providerId: 'deepseek', modelId: 'deepseek-flash' });
    } finally {
      await port.close();
    }
  });

  it('honors create/send authorization fences without dispatching, and never retries uncertain sends', async () => {
    const { root, workspace, port, fake } = await setupPort({
      runnerHandler: (request, index) => {
        if (index === 1) return { sessionId: 'sess_synthetic_0001', response: 'first' };
        if (index === 2) throw new ZCodeProcessError('timeout', '模拟超时，结果未知。', true);
        return { sessionId: request.sessionId ?? 'sess_synthetic_0003', response: 'third' };
      },
    });
    try {
      const { driver } = await openDriver(port, workspace);
      let refusal: unknown;
      try {
        await driver.create({ title: 'x', requestId: 'c-refused' }, () => false);
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toMatchObject({ code: 'AUTHORIZATION_UNVERIFIED', preSubmit: true, sent: false });
      expect((await driver.list('')).targets).toHaveLength(0);
      const target = await driver.create({ title: 'fence', requestId: 'c-ok' }, () => true);
      const denied = await driver.send({ target, requestId: 's-denied', text: 'hi', history: [], notes: [], model: 'deepseek/deepseek-flash' }, () => false);
      expect(denied).toMatchObject({ status: 'rejected', reason: 'AUTHORIZATION_UNVERIFIED' });
      expect(fake.calls).toHaveLength(0);
      expect(await driver.inspect(target.nativeId)).toEqual({ status: 'ready', target });
      const ok = await driver.send({ target, requestId: 's-ok', text: 'hi', history: [], notes: [], model: 'deepseek/deepseek-flash' });
      expect(ok.status).toBe('completed');
      const timeout = await driver.send({ target, requestId: 's-timeout', text: 'hi2', history: [], notes: [], model: 'deepseek/deepseek-flash' });
      expect(timeout.status).toBe('uncertain');
      expect(fake.calls).toHaveLength(2);
      expect(await driver.inspect(target.nativeId)).toEqual({ status: 'unknown' });
      const paused = await driver.send({ target, requestId: 's-new', text: 'hi3', history: [], notes: [], model: 'deepseek/deepseek-flash' });
      expect(paused.status).toBe('rejected');
      expect(paused.reason).toContain('不会自动重投');
      expect(fake.calls).toHaveLength(2);
      const state = JSON.parse(readFileSync(join(root, 'zcode-local', 'state.json'), 'utf8')) as { records: Record<string, { status: string; sessionId: string | null }> };
      expect(state.records[target.nativeId]?.status).toBe('uncertain');
      expect(state.records[target.nativeId]?.sessionId).toBe('sess_synthetic_0001');
    } finally {
      await port.close();
    }
  });

  it('treats pre-spawn failures as definite rejections and protocol/identity mismatches as uncertain', async () => {
    let mode = 'spawn-fail';
    const { workspace, port, fake } = await setupPort({
      runnerHandler: (request): Promise<ZCodePromptResult> => {
        if (mode === 'spawn-fail') return Promise.reject(new ZCodeProcessError('spawn', '无法启动 ZCode 无界面会话。', false));
        if (mode === 'bad-id') return Promise.resolve({ sessionId: 'local-fake-id', response: 'nope' });
        if (mode === 'mismatch') return Promise.resolve({ sessionId: 'sess_other_9999', response: 'wrong session' });
        return Promise.resolve({ sessionId: request.sessionId ?? 'sess_good_0001', response: 'ok' });
      },
    });
    try {
      const { driver } = await openDriver(port, workspace);
      const target = await driver.create({ title: 'protocol', requestId: 'c1' });
      const spawnFailed = await driver.send({ target, requestId: 's1', text: 'hi', history: [], notes: [], model: 'deepseek/deepseek-flash' });
      expect(spawnFailed.status).toBe('rejected');
      expect(await driver.inspect(target.nativeId)).toEqual({ status: 'ready', target });
      mode = 'bad-id';
      const badId = await driver.send({ target, requestId: 's2', text: 'hi', history: [], notes: [], model: 'deepseek/deepseek-flash' });
      expect(badId.status).toBe('uncertain');
      expect(fake.calls).toHaveLength(2);
      expect(await driver.inspect(target.nativeId)).toEqual({ status: 'unknown' });
    } finally {
      await port.close();
    }

    const second = await setupPort({
      defaultSelection: { providerId: 'deepseek', modelId: 'deepseek-flash' },
      runnerHandler: (request): Promise<ZCodePromptResult> => {
        if (mode === 'mismatch') return Promise.resolve({ sessionId: 'sess_other_9999', response: 'wrong session' });
        return Promise.resolve({ sessionId: request.sessionId ?? 'sess_good_0001', response: 'ok' });
      },
    });
    try {
      const { driver } = await openDriver(second.port, second.workspace);
      const target = await driver.create({ title: 'mismatch', requestId: 'c2' });
      mode = 'ok';
      const first = await driver.send({ target, requestId: 's3', text: 'hi', history: [], notes: [] });
      expect(first.status).toBe('completed');
      mode = 'mismatch';
      const secondSend = await driver.send({ target, requestId: 's4', text: 'hi2', history: [], notes: [] });
      expect(secondSend.status).toBe('uncertain');
    } finally {
      await second.port.close();
    }
  });

  it('reports busy during an in-flight send and aborts/awaits on close without leaking a retry', async () => {
    let release: (() => void) | null = null;
    let aborted = false;
    const { workspace, port, fake } = await setupPort({
      runnerHandler: (request) => new Promise<ZCodePromptResult>((resolvePromise, rejectPromise) => {
        request.signal?.addEventListener('abort', () => {
          aborted = true;
          rejectPromise(new ZCodeProcessError('cancelled', '已取消，结果未知。', true));
        });
        release = () => resolvePromise({ sessionId: 'sess_slow_0001', response: 'slow reply' });
      }),
    });
    try {
      const { driver } = await openDriver(port, workspace);
      const target = await driver.create({ title: 'slow', requestId: 'c1' });
      const inFlight = driver.send({ target, requestId: 's1', text: 'slow', history: [], notes: [], model: 'deepseek/deepseek-flash' });
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
      expect(await driver.inspect(target.nativeId)).toEqual({ status: 'busy' });
      const concurrent = await driver.send({ target, requestId: 's2', text: 'second', history: [], notes: [], model: 'deepseek/deepseek-flash' });
      expect(concurrent.status).toBe('rejected');
      expect(concurrent.reason).toContain('TARGET_BUSY');
      expect(fake.calls).toHaveLength(1);
      await driver.close?.();
      expect(aborted).toBe(true);
      const outcome = await inFlight;
      expect(outcome.status).toBe('uncertain');
      expect(release).not.toBeNull();
      const after = await driver.send({ target, requestId: 's3', text: 'after close', history: [], notes: [], model: 'deepseek/deepseek-flash' });
      expect(after.status).toBe('rejected');
      expect(await driver.list('')).toEqual({ targets: [], complete: false });
      expect(await driver.inspect(target.nativeId)).toEqual({ status: 'unknown' });
      await port.close();
      await port.close();
      expect(await port.probe(workspace)).toBeNull();
      expect(port.current(workspace)).toBeNull();
      expect(await port.open(scopeFor(workspace, 'zcp_x'), 'zcf_x')).toBeNull();
    } finally {
      await port.close();
    }
  });

  it('isolates workspaces and keeps pending handles per scope', async () => {
    const root = tempRoot();
    const wsA = join(root, 'ws-a');
    const wsB = join(root, 'ws-b');
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });
    const { install, builtinConfig } = makeInstall(root);
    const providerConfigPath = makeProviderConfig(root);
    const fake = makeRunner();
    const port = createZCodeLocalPort({ root }, {
      installation: install, providerConfigPath, builtinConfig, runner: fake.runner,
      newHandle: (() => { let n = 0; return () => { n += 1; return `zlh_workspace_${n}-aaaa-bbbb-cccc-ddddeeeeffff`; }; })(),
    });
    try {
      const a = await openDriver(port, wsA);
      const b = await openDriver(port, wsB);
      expect(a.entry.fingerprint).not.toBe(b.entry.fingerprint);
      const targetA = await a.driver.create({ title: 'A only', requestId: 'ca' });
      const targetB = await b.driver.create({ title: 'B only', requestId: 'cb' });
      expect((await a.driver.list('')).targets.map((item: LinkTarget) => item.nativeId)).toEqual([targetA.nativeId]);
      expect((await b.driver.list('')).targets.map((item: LinkTarget) => item.nativeId)).toEqual([targetB.nativeId]);
      // A driver cannot send to another workspace's handle even with a crafted target.
      const cross = await a.driver.send({ target: targetB, requestId: 'cross', text: 'hi', history: [], notes: [], model: 'deepseek/deepseek-flash' });
      expect(cross.status).toBe('rejected');
      expect(cross.reason).toContain('TARGET_MISMATCH');
      await a.driver.send({ target: targetA, requestId: 'ok-a', text: 'hi', history: [], notes: [], model: 'deepseek/deepseek-flash' });
      const okB = await b.driver.send({ target: targetB, requestId: 'ok-b', text: 'hi', history: [], notes: [], model: 'deepseek/deepseek-flash' });
      expect(okB.status).toBe('completed');
      expect(fake.calls).toHaveLength(2);
      const runtimeA = fake.calls[0]!.runtimeRoot;
      const runtimeB = fake.calls[1]!.runtimeRoot;
      expect(runtimeA).not.toBe(runtimeB);
    } finally {
      await port.close();
    }
  });
});

const FAKE_PROVIDER_REPO_SOURCE = String.raw`'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const url = require('node:url');

async function run(configPath) {
  const provDir = path.dirname(configPath);
  const lockDir = path.join(provDir, path.basename(configPath) + '.lock');
  const originalText = await fsp.readFile(configPath, 'utf8');
  const parsed = JSON.parse(originalText);
  const normalizedText = JSON.stringify({
    schemaVersion: parsed.schemaVersion,
    config: Object.assign({}, parsed.config, { normalizedForBridgeTest: true }),
  }, null, 2);

  // Path normalization must accept file: URLs and Buffers as well as strings.
  const urlReadText = await fsp.readFile(url.pathToFileURL(configPath), 'utf8');
  const syncBufferReadText = fs.readFileSync(Buffer.from(configPath), 'utf8');
  const urlReadOk = urlReadText === originalText;
  const syncBufferReadOk = syncBufferReadText === originalText;

  // Same lock sequence as the official repository: mkdir(dirname(target)) then
  // mkdir(target + '.lock'), owner file with flag wx, stat/readdir ownership checks.
  await fsp.mkdir(provDir, { recursive: true });
  await fsp.mkdir(lockDir);
  const ownerFile = path.join(lockDir, 'owner-' + process.pid + '.json');
  await fsp.writeFile(ownerFile, JSON.stringify({ pid: process.pid, token: 'synthetic' }), { encoding: 'utf-8', flag: 'wx' });
  const lockStatBefore = await fsp.stat(lockDir);
  const syncLockStatIsDirectory = fs.statSync(lockDir).isDirectory();
  const ownerNames = await fsp.readdir(lockDir);
  const lockOwnerSeen = ownerNames.length === 1 && ownerNames[0] === path.basename(ownerFile);

  // Normalized writeback: dot-temp write/chmod/stat/readFile, rename over target, rm temp.
  const tempFile = path.join(provDir, '.' + path.basename(configPath) + '.' + process.pid + '.' + Date.now() + '.tmp');
  await fsp.writeFile(tempFile, normalizedText, { encoding: 'utf-8', mode: 0o600 });
  await fsp.chmod(tempFile, 0o600);
  const tempStat = await fsp.stat(tempFile);
  const tempStatMatches = tempStat.isFile() && tempStat.size === Buffer.byteLength(normalizedText, 'utf8');
  const tempReadBack = await fsp.readFile(tempFile, 'utf8');
  if (tempReadBack !== normalizedText) throw new Error('temp readback mismatch');
  await fsp.rename(tempFile, configPath);
  await fsp.rm(tempFile, { force: true });
  let tempRemoved = false;
  try { await fsp.stat(tempFile); } catch (e) { if (e && e.code === 'ENOENT') tempRemoved = true; }

  // Read target back through the bridge; defaultModelSelection and normalization must persist in memory.
  const afterText = await fsp.readFile(configPath, 'utf8');
  const after = JSON.parse(afterText);
  const normalized = after.config.normalizedForBridgeTest === true;
  const defaultModelSelection = after.config.defaultModelSelection || null;

  // Release lock with real fs semantics through the mirror and verify cleanup.
  await fsp.rm(ownerFile, { force: true });
  await fsp.rmdir(lockDir);
  let lockReleased = false;
  try { await fsp.stat(lockDir); } catch (e) { if (e && e.code === 'ENOENT') lockReleased = true; }

  return {
    defaultModelSelection,
    normalized,
    lockWasDirectory: lockStatBefore.isDirectory(),
    syncLockStatIsDirectory,
    lockOwnerSeen,
    lockReleased,
    tempStatMatches,
    tempRemoved,
    urlReadOk,
    syncBufferReadOk,
  };
}

module.exports = { run };`;

const FAKE_BRIDGE_CLI_SOURCE = String.raw`'use strict';
const repo = require('./fake-repo.cjs');

(async () => {
  const promptIndex = process.argv.indexOf('--prompt');
  const prompt = promptIndex >= 0 ? process.argv[promptIndex + 1] : null;
  const configPath = process.env.FIXTURE_CONFIG_PATH;
  const evidence = await repo.run(configPath);
  evidence.prompt = prompt;
  process.stdout.write(JSON.stringify({
    sessionId: 'sess_fake_bridge_01',
    response: 'FIXTURE_OK',
    turnId: 'turn_fixture',
    evidence: evidence,
  }) + String.fromCharCode(10));
})().catch((e) => {
  process.stderr.write(String(e && e.code) + ' ' + String(e && e.stack ? e.stack : e) + String.fromCharCode(10));
  process.exitCode = 1;
});`;

function makeBridgeFixture() {
  const root = tempRoot();
  const fixtureDir = join(root, 'fixture');
  const provDir = join(root, 'real-provider');
  const runtimeRoot = join(root, 'runtime');
  const lockMirrorDir = join(runtimeRoot, 'lock-mirror');
  for (const dir of [fixtureDir, provDir, runtimeRoot, lockMirrorDir]) mkdirSync(dir, { recursive: true });
  const configPath = join(provDir, 'provider_config.json');
  const originalConfig = {
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [{
          providerId: 'deepseek', templateId: 'deepseek', enabled: true,
          config: {
            access: { type: 'api-key', apiKey: SECRET_PLACEHOLDER },
            api: { type: 'anthropic-messages', baseUrl: 'http://127.0.0.1:9' },
            personalModelIds: ['deepseek-flash'], modelOrder: ['deepseek-flash'],
          },
        }],
      },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    },
  };
  writeFileSync(configPath, JSON.stringify(originalConfig), 'utf8');
  const patched = JSON.parse(JSON.stringify(originalConfig)) as typeof originalConfig & {
    config: { defaultModelSelection: { providerId: string; modelId: string } };
  };
  patched.config.defaultModelSelection = { providerId: 'deepseek', modelId: 'deepseek-flash' };
  const cliPath = join(fixtureDir, 'fake-cli.cjs');
  writeFileSync(join(fixtureDir, 'fake-repo.cjs'), FAKE_PROVIDER_REPO_SOURCE, 'utf8');
  writeFileSync(cliPath, FAKE_BRIDGE_CLI_SOURCE, 'utf8');
  const beforeHash = createHash('sha256').update(readFileSync(configPath)).digest('hex');
  const beforeEntries = readdirSync(provDir).sort();
  const permissionArgs = [
    '--permission', '--no-warnings',
    '--allow-fs-read=' + fixtureDir,
    '--allow-fs-read=' + configPath,
    '--allow-fs-read=' + runtimeRoot,
    '--allow-fs-write=' + runtimeRoot,
  ];
  const env: NodeJS.ProcessEnv = {
    SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec,
    PATHEXT: process.env.PATHEXT, FIXTURE_CONFIG_PATH: configPath,
  };
  return {
    root, fixtureDir, provDir, runtimeRoot, lockMirrorDir, configPath, cliPath,
    patchedJson: JSON.stringify(patched), permissionArgs, env, beforeHash, beforeEntries,
  };
}

describe('ZCode provider bridge under offline Node --permission (no --allow-net)', () => {
  it('runs real lock and normalized writeback through memory/mirror with zero real config writes or residue', () => {
    const fx = makeBridgeFixture();
    const prompt = 'synthetic bridge prompt (not a real model call)';
    const payload = JSON.stringify({
      cli: fx.cliPath,
      args: [],
      prompt,
      patchPath: fx.configPath,
      patchJson: fx.patchedJson,
      lockMirrorDir: fx.lockMirrorDir,
    });
    const child = spawnSync(process.execPath, [...fx.permissionArgs, '-e', BRIDGE_SOURCE], {
      cwd: fx.fixtureDir, env: fx.env, input: payload, encoding: 'utf8', timeout: 30_000, windowsHide: true,
    });
    expect(child.error).toBeUndefined();
    expect(child.status, `stderr=${child.stderr}\nstdout=${child.stdout}`).toBe(0);
    const output = JSON.parse(child.stdout.trim()) as {
      sessionId: string; response: string; evidence: Record<string, unknown>;
    };
    expect(output.sessionId).toBe('sess_fake_bridge_01');
    expect(output.response).toBe('FIXTURE_OK');
    const ev = output.evidence;
    expect(ev.defaultModelSelection).toEqual({ providerId: 'deepseek', modelId: 'deepseek-flash' });
    expect(ev.normalized).toBe(true);
    expect(ev.lockWasDirectory).toBe(true);
    expect(ev.syncLockStatIsDirectory).toBe(true);
    expect(ev.lockOwnerSeen).toBe(true);
    expect(ev.lockReleased).toBe(true);
    expect(ev.tempStatMatches).toBe(true);
    expect(ev.tempRemoved).toBe(true);
    expect(ev.urlReadOk).toBe(true);
    expect(ev.syncBufferReadOk).toBe(true);
    expect(ev.prompt).toBe(prompt);
    // Real provider file bytes are unchanged and its directory has no temp/lock/backup residue.
    expect(createHash('sha256').update(readFileSync(fx.configPath)).digest('hex')).toBe(fx.beforeHash);
    expect(readdirSync(fx.provDir).sort()).toEqual(fx.beforeEntries);
    expect(fx.beforeEntries).toEqual(['provider_config.json']);
    // The mirror ran real fs lock operations and was cleaned up by the fixture.
    expect(existsSync(fx.lockMirrorDir)).toBe(true);
    expect(readdirSync(fx.lockMirrorDir)).toEqual([]);
  });

  it('mutation self-proof: the same fixture without the bridge fails with ERR_ACCESS_DENIED', () => {
    const fx = makeBridgeFixture();
    const child = spawnSync(process.execPath, [...fx.permissionArgs, fx.cliPath], {
      cwd: fx.fixtureDir, env: fx.env, encoding: 'utf8', timeout: 30_000, windowsHide: true,
    });
    expect(child.error).toBeUndefined();
    expect(child.status).not.toBe(0);
    expect(child.stderr).toContain('ERR_ACCESS_DENIED');
    expect(readdirSync(fx.provDir).sort()).toEqual(fx.beforeEntries);
    expect(createHash('sha256').update(readFileSync(fx.configPath)).digest('hex')).toBe(fx.beforeHash);
    expect(readdirSync(fx.lockMirrorDir)).toEqual([]);
  });
});

const realAvailable = (() => {
  try { resolveZCodeInstallation(); return true; } catch { return false; }
})();

describe.runIf(process.env.ZCODE_LOCAL_REAL === '1' && realAvailable)('real bundled ZCode CLI against a loopback mock upstream', () => {
  it('runs in plan mode, injects the explicit selection and resumes by the real session id', async () => {
    const root = tempRoot();
    const workspace = join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const seen: { model: string | null; body: string }[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        let model: string | null = null;
        let stream = false;
        try {
          const parsed = JSON.parse(body) as { model?: string; stream?: boolean };
          model = parsed.model ?? null;
          stream = parsed.stream === true;
        } catch { /* ignore */ }
        seen.push({ model, body });
        if (req.url?.endsWith('/messages')) {
          const reply = `MOCK_REAL_REPLY_${seen.length}`;
          if (stream) {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
            const send = (event: string, payload: unknown): void => {
              res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
            };
            send('message_start', {
              type: 'message_start',
              message: {
                id: `msg_mock_${seen.length}`, type: 'message', role: 'assistant', model: model ?? 'deepseek-flash',
                content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 1 },
              },
            });
            send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
            send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } });
            send('content_block_stop', { type: 'content_block_stop', index: 0 });
            send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } });
            send('message_stop', { type: 'message_stop' });
            res.end();
          } else {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
              id: `msg_mock_${seen.length}`, type: 'message', role: 'assistant', model: model ?? 'deepseek-flash',
              content: [{ type: 'text', text: reply }],
              stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 2 },
            }));
          }
        } else {
          res.writeHead(404, { 'content-type': 'application/json' });
          res.end('{}');
        }
      });
    });
    await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', () => resolvePromise()));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    try {
      const providerConfigPath = join(root, 'provider_config.json');
      writeFileSync(providerConfigPath, JSON.stringify({
        schemaVersion: 1,
        config: {
          providerOrder: ['deepseek'],
          providerConfigRules: {
            providerRules: [{
              providerId: 'deepseek', templateId: 'deepseek', providerName: 'DeepSeek', enabled: true,
              config: {
                group: 'standard-personal',
                access: { type: 'api-key', apiKey: SECRET_PLACEHOLDER },
                api: { type: 'anthropic-messages', baseUrl: `http://127.0.0.1:${port}` },
                personalModelIds: ['deepseek-flash', 'deepseek-v4-pro'],
                modelOrder: ['deepseek-flash', 'deepseek-v4-pro'],
                visibility: 'visible',
              },
            }],
          },
          modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
        },
      }, null, 2), 'utf8');
      const local = createZCodeLocalPort({ root }, { providerConfigPath });
      try {
        const entry = await local.probe(workspace);
        expect(entry).not.toBeNull();
        expect(entry!.capabilities.tiers.background).toBe('available');
        expect(entry!.capabilities.models).toContain('deepseek/deepseek-flash');
        const driver = await local.open(scopeFor(workspace, entry!.profileId), entry!.fingerprint);
        expect(driver).not.toBeNull();
        const target = await driver!.create({ title: 'real loopback', requestId: 'create-real' });
        expect(target.nativeId).toMatch(/^zlh_/);
        const first = await driver!.send({ target, requestId: 'real-1', text: 'Reply with MOCK_REAL_REPLY_1 only.', history: [], notes: [], model: 'deepseek/deepseek-flash' });
        expect(first.status, JSON.stringify(first)).toBe('completed');
        expect(first.reply).toContain('MOCK_REAL_REPLY_1');
        expect(seen).toHaveLength(1);
        // Explicit selection must win over ZCode 0.18.4's registry fallback (deepseek-v4-pro).
        expect(seen[0]!.model).toBe('deepseek-flash');
        const statePath = join(root, 'zcode-local', 'state.json');
        const state = JSON.parse(readFileSync(statePath, 'utf8')) as { records: Record<string, { sessionId: string | null; status: string }> };
        const realSessionId = state.records[target.nativeId]?.sessionId;
        expect(realSessionId).toMatch(/^sess_/);
        const second = await driver!.send({ target, requestId: 'real-2', text: 'Reply with MOCK_REAL_REPLY_2 only.', history: [], notes: [] });
        expect(second.status, JSON.stringify(second)).toBe('completed');
        expect(second.reply).toContain('MOCK_REAL_REPLY_2');
        expect(seen).toHaveLength(2);
        expect(seen[1]!.model).toBe('deepseek-flash');
        expect(readFileSync(providerConfigPath, 'utf8')).not.toContain('defaultModelSelection');
      } finally {
        await local.close();
      }
    } finally {
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    }
  }, 900_000);
});
