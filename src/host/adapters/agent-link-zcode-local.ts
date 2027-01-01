/**
 * Local ZCode port: bundled headless CLI 0.18.4 as a background-only LinkDriver.
 *
 * Boundary (no false claims):
 *  - Verified only for the official bundled Node CLI run headlessly; it never touches the
 *    ZCode desktop process, its database, or desktop conversation history.
 *  - Capabilities are limited to local headless create/resume. `context` (history/notes),
 *    `observe`, sidebar takeover and task dispatch are not supported and are refused.
 *  - `create` only allocates a local pending handle (`zlh_...`) and persists it; no
 *    external session exists until the first confirmed send returns a real `sess_...`.
 *    That mapping is persisted; every later send resumes by the real external id.
 *  - The real official personal provider config is read-only (never copied or rewritten).
 *    Only non-sensitive model selection is written in the isolated runtime directory.
 *    If no explicit selection exists (driver input, isolated selection state, or the
 *    official config's own defaultModelSelection), dispatch is refused instead of letting
 *    the CLI fall back to a default/registry model and consume default quota.
 *  - History and notes are never merged into the user prompt; non-empty values are refused.
 *  - Any failure after the child could have been spawned is `uncertain`: the handle is
 *    paused and never automatically retried.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type {
  LinkCapabilities, LinkCheck, LinkDriver, LinkResult, LinkScope, LinkTarget,
} from '../../shared/agent-link.ts';
import {
  fileSha256Sync, isValidSelection, prepareZCodeRuntime, resolveZCodeInstallation, runZCodePrompt,
  selectionConfiguredDefault, ZCodeProcessError, type ZCodeInstallation, type ZCodePromptRequest,
  type ZCodePromptResult, type ZCodeSelection,
} from './agent-link-zcode-process.ts';

export interface LocalEntry {
  readonly profileId: string;
  readonly fingerprint: string;
  readonly capabilities: LinkCapabilities;
  readonly detail: string;
}

export interface LocalPort {
  probe(workspace: string): Promise<LocalEntry | null>;
  current(workspace: string): LocalEntry | null;
  open(scope: LinkScope, expectedFingerprint: string): Promise<LinkDriver | null>;
  close(): Promise<void>;
}

export interface ZCodeLocalDependencies {
  readonly installation?: ZCodeInstallation;
  readonly providerConfigPath?: string;
  readonly runner?: (request: ZCodePromptRequest) => Promise<ZCodePromptResult>;
  readonly now?: () => number;
  readonly newHandle?: () => string;
  readonly timeoutMs?: number;
  readonly builtinConfig?: unknown;
}

export class ZCodeLocalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZCodeLocalError';
  }
}

const SESSION_ID_RE = /^sess_[A-Za-z0-9._-]{1,160}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const HANDLE_RE = /^zlh_[A-Za-z0-9_-]{8,64}$/;
const MAX_PROMPT_CHARS = 120_000;
const MAX_CONFIG_BYTES = 8 * 1024 * 1024;
const MAX_TITLE_CHARS = 200;

interface ProviderSummary {
  readonly providerId: string;
  readonly models: readonly string[];
}

interface ConfigSummary {
  readonly raw: string;
  readonly digest: string;
  readonly providers: readonly ProviderSummary[];
  readonly models: readonly string[];
  readonly defaultSelection: ZCodeSelection | null;
}

interface FileSnapshot {
  readonly realPath: string;
  readonly size: number;
  readonly mtimeMs: number;
}

interface ProbeState {
  readonly workspaceKey: string;
  readonly workspace: string;
  readonly entry: LocalEntry;
  readonly install: ZCodeInstallation;
  readonly providerConfigPath: string;
  readonly providerConfigPathKey: string;
  readonly providerSummary: ConfigSummary;
  readonly builtinDigest: string;
  readonly nodePath: string;
  readonly cliSnapshot: FileSnapshot;
  readonly builtinSnapshot: FileSnapshot;
  readonly providerSnapshot: FileSnapshot;
  readonly nodeSnapshot: FileSnapshot;
}

interface StoredRecord {
  handle: string;
  sessionId: string | null;
  profileId: string;
  workspace: string;
  workspaceKey: string;
  title: string;
  status: 'pending' | 'active' | 'uncertain';
  createdAt: number;
  updatedAt: number;
  lastRequestId?: string;
  lastEventId?: string;
}

interface StoreFile {
  version: 1;
  records: Record<string, StoredRecord>;
}

interface DriverInternal {
  readonly scope: LinkScope;
  readonly fingerprint: string;
  readonly profileId: string;
  readonly workspaceKey: string;
  readonly entry: LocalEntry;
  closed: boolean;
  closePromise: Promise<void> | null;
  readonly pending: Set<Promise<unknown>>;
  readonly controllers: Set<AbortController>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function canonicalPathKey(value: string): string {
  let real = value;
  try {
    real = realpathSync.native(value);
  } catch {
    real = resolve(value);
  }
  real = real.replace(/[\\/]+$/, '');
  if (real.length === 0) real = resolve(value);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function pathKey(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function sha(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Cheap file identity snapshot; content digests are only recomputed by probe()/open(). */
function snapshotFile(filePath: string): FileSnapshot | null {
  try {
    const real = realpathSync.native(filePath);
    const stat = statSync(real);
    if (!stat.isFile()) return null;
    return { realPath: pathKey(real), size: stat.size, mtimeMs: Math.floor(stat.mtimeMs) };
  } catch {
    return null;
  }
}

function snapshotMatches(snapshot: FileSnapshot, filePath: string): boolean {
  const current = snapshotFile(filePath);
  return current !== null && current.realPath === snapshot.realPath
    && current.size === snapshot.size && current.mtimeMs === snapshot.mtimeMs;
}

function cloneEntry(entry: LocalEntry): LocalEntry {
  return {
    profileId: entry.profileId,
    fingerprint: entry.fingerprint,
    capabilities: {
      tiers: { ...entry.capabilities.tiers },
      create: entry.capabilities.create,
      resume: entry.capabilities.resume,
      context: entry.capabilities.context,
      observe: entry.capabilities.observe,
      ...(entry.capabilities.models !== undefined ? { models: [...entry.capabilities.models] } : {}),
    },
    detail: entry.detail,
  };
}

function cloneTarget(record: StoredRecord): LinkTarget {
  return {
    app: 'zcode',
    deviceId: 'local',
    profileId: record.profileId,
    workspace: record.workspace,
    nativeId: record.handle,
    title: record.title,
  };
}

function dispatchAuthorized(fence: unknown): boolean {
  if (fence === undefined) return true;
  if (typeof fence !== 'function') return false;
  let verdict: unknown;
  try {
    verdict = (fence as () => unknown)();
  } catch {
    return false;
  }
  if (verdict === true) return true;
  if (verdict !== null && (typeof verdict === 'object' || typeof verdict === 'function')) {
    try {
      void Promise.resolve(verdict).catch(() => {});
    } catch {
      /* ignore hostile thenable */
    }
  }
  return false;
}

function createPreSubmitRefusal(): Error {
  return Object.assign(new Error('AUTHORIZATION_UNVERIFIED'), {
    name: 'LinkCreateRefused',
    code: 'AUTHORIZATION_UNVERIFIED',
    preSubmit: true,
    sent: false,
  });
}

function safeMessage(error: unknown, fallback: string): string {
  if (error instanceof ZCodeLocalError || error instanceof ZCodeProcessError) return error.message;
  return fallback;
}

function safeIdList(value: unknown, limit = 64): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!ID_RE.test(trimmed) || result.includes(trimmed)) continue;
    result.push(trimmed);
    if (result.length >= limit) break;
  }
  return result;
}

function readJsonFilePlain(filePath: string, tooLarge: string, invalid: string): unknown {
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    throw new ZCodeLocalError(invalid);
  }
  if (!stat.isFile()) throw new ZCodeLocalError(invalid);
  if (stat.size > MAX_CONFIG_BYTES) throw new ZCodeLocalError(tooLarge);
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    throw new ZCodeLocalError(invalid);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ZCodeLocalError(invalid);
  }
}

function builtinTemplateModels(builtin: unknown): Map<string, string[]> {
  const map = new Map<string, string[]>();
  if (!isRecord(builtin) || !isRecord(builtin.config)) return map;
  const providerRules = isRecord(builtin.config.providerConfigRules) ? builtin.config.providerConfigRules.templateRules : undefined;
  if (Array.isArray(providerRules)) {
    for (const rule of providerRules) {
      if (!isRecord(rule) || typeof rule.templateId !== 'string' || !isRecord(rule.config)) continue;
      const ids = safeIdList(rule.config.builtinModelIds);
      if (ids.length > 0) map.set(rule.templateId, ids);
    }
  }
  const modelConfigRules = isRecord(builtin.config.modelConfigRules) ? builtin.config.modelConfigRules : undefined;
  if (modelConfigRules !== undefined && Array.isArray(modelConfigRules.templateModelRules)) {
    for (const rule of modelConfigRules.templateModelRules) {
      if (!isRecord(rule) || typeof rule.templateId !== 'string' || typeof rule.modelId !== 'string') continue;
      if (isRecord(rule.config) && rule.config.enabled === false) continue;
      const id = rule.modelId.trim();
      if (!ID_RE.test(id)) continue;
      const current = map.get(rule.templateId) ?? [];
      if (!current.includes(id)) map.set(rule.templateId, [...current, id]);
    }
  }
  return map;
}

/**
 * Parse only metadata from the personal provider config. The raw content never leaves
 * memory and is never included in results, state, details or error messages.
 */
function summarizeProviderConfig(filePath: string, builtin: unknown): { summary: ConfigSummary; stat: { size: number; mtimeMs: number } } {
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    throw new ZCodeLocalError('未找到 ZCode 官方个人模型配置，无法核验可用模型。');
  }
  if (!stat.isFile()) throw new ZCodeLocalError('ZCode 官方个人模型配置不是可读文件。');
  if (stat.size <= 0 || stat.size > MAX_CONFIG_BYTES) throw new ZCodeLocalError('ZCode 官方个人模型配置大小异常，已停止核验。');
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    throw new ZCodeLocalError('ZCode 官方个人模型配置不可读，已停止核验。');
  }
  const digest = sha(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ZCodeLocalError('ZCode 官方个人模型配置格式无效，已停止核验。');
  }
  if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !isRecord(parsed.config)) {
    throw new ZCodeLocalError('ZCode 官方个人模型配置版本不受支持，已停止核验。');
  }
  const config = parsed.config;
  const templates = builtinTemplateModels(builtin);
  const providers: ProviderSummary[] = [];
  const providerRulesContainer = isRecord(config.providerConfigRules) ? config.providerConfigRules : undefined;
  const providerRules = providerRulesContainer !== undefined && Array.isArray(providerRulesContainer.providerRules)
    ? providerRulesContainer.providerRules : [];
  const modelConfigRules = isRecord(config.modelConfigRules) ? config.modelConfigRules : undefined;
  const providerModelRules = modelConfigRules !== undefined && Array.isArray(modelConfigRules.providerModelRules)
    ? modelConfigRules.providerModelRules : [];
  for (const rule of providerRules) {
    if (!isRecord(rule)) continue;
    if (rule.enabled === false) continue;
    const providerId = typeof rule.providerId === 'string' ? rule.providerId.trim() : '';
    if (!ID_RE.test(providerId)) continue;
    const providerConfig = isRecord(rule.config) ? rule.config : {};
    if (providerConfig.visibility === 'hidden') continue;
    const access = providerConfig.access;
    let credentialed = false;
    if (isRecord(access)) {
      if ((access.type === 'api-key' || access.type === 'zhipu-coding-plan-api-key')
        && typeof access.apiKey === 'string' && access.apiKey.trim().length > 0) credentialed = true;
      if (access.type === 'zhipu-account' && access.entitled === true) credentialed = true;
    }
    if (!credentialed) continue;
    const models: string[] = [];
    const addModels = (value: unknown): void => {
      for (const id of safeIdList(value)) if (!models.includes(id)) models.push(id);
    };
    addModels(rule.modelOrder);
    addModels(providerConfig.modelOrder);
    addModels(providerConfig.personalModelIds);
    addModels(providerConfig.builtinModelIds);
    const templateId = typeof rule.templateId === 'string' ? rule.templateId.trim()
      : (typeof providerConfig.templateId === 'string' ? providerConfig.templateId.trim() : '');
    if (templateId.length > 0 && templates.has(templateId)) addModels(templates.get(templateId));
    for (const modelRule of providerModelRules) {
      if (!isRecord(modelRule) || modelRule.providerId !== providerId || typeof modelRule.modelId !== 'string') continue;
      if (isRecord(modelRule.config) && modelRule.config.enabled === false) continue;
      const id = modelRule.modelId.trim();
      if (ID_RE.test(id) && !models.includes(id)) models.push(id);
    }
    if (models.length === 0) continue;
    providers.push({ providerId, models });
  }

  const allModels: string[] = [];
  for (const provider of providers) {
    for (const modelId of provider.models) {
      const key = `${provider.providerId}/${modelId}`;
      if (!allModels.includes(key)) allModels.push(key);
    }
  }

  let defaultSelection: ZCodeSelection | null = null;
  const configured = config.defaultModelSelection;
  if (isValidSelection(configured)) {
    const found = providers.find((provider) => provider.providerId === configured.providerId);
    if (found !== undefined && found.models.includes(configured.modelId)) {
      defaultSelection = configured.options !== undefined
        ? { providerId: configured.providerId, modelId: configured.modelId, options: { ...configured.options } }
        : { providerId: configured.providerId, modelId: configured.modelId };
    }
  }
  return {
    summary: { raw, digest, providers, models: allModels.slice(0, 64), defaultSelection },
    stat: { size: stat.size, mtimeMs: stat.mtimeMs },
  };
}

function discoverProviderConfigPath(deps: ZCodeLocalDependencies | undefined): string {
  if (deps?.providerConfigPath !== undefined) {
    if (typeof deps.providerConfigPath !== 'string' || !isAbsolute(deps.providerConfigPath)) {
      throw new ZCodeLocalError('ZCode 官方个人模型配置路径无效。');
    }
    return deps.providerConfigPath;
  }
  let base = homedir();
  try {
    const settingPath = join(base, '.zcode', 'v2', 'setting.json');
    const setting = JSON.parse(readFileSync(settingPath, 'utf8')) as unknown;
    if (isRecord(setting) && typeof setting.dataBaseDir === 'string') {
      const dir = setting.dataBaseDir.trim();
      if (dir.length > 0 && isAbsolute(dir)) base = dir;
    }
  } catch {
    /* fall back to default dataBaseDir */
  }
  return join(base, '.zcode', 'v2', 'provider_config.json');
}

function providerConfigPathCandidates(providerPath: string): string[] {
  const resolved = resolve(providerPath);
  const candidates = [resolved];
  try {
    candidates.push(realpathSync.native(resolved));
  } catch {
    /* keep lexical path */
  }
  return candidates;
}

function sameProviderPath(candidate: string, providerPath: string, providerPathKey: string): boolean {
  const key = pathKey(resolve(candidate));
  if (key === providerPathKey) return true;
  try {
    return pathKey(realpathSync.native(candidate)) === providerPathKey;
  } catch {
    return false;
  }
}

function injectSelection(raw: string, selection: ZCodeSelection): string {
  const parsed = JSON.parse(raw) as unknown;
  if (!isRecord(parsed) || !isRecord(parsed.config)) {
    throw new ZCodeLocalError('ZCode 官方个人模型配置结构无效，无法注入显式选型。');
  }
  parsed.config.defaultModelSelection = {
    providerId: selection.providerId,
    modelId: selection.modelId,
    ...(selection.options?.reasoningLevel ? { options: { reasoningLevel: selection.options.reasoningLevel } } : {}),
  };
  return JSON.stringify(parsed);
}

function parseSelectionToken(value: string, providers: readonly ProviderSummary[]): ZCodeSelection {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 256 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new ZCodeLocalError('ZCode 模型标识无效。');
  }
  const slash = trimmed.indexOf('/');
  if (slash >= 0) {
    const providerId = trimmed.slice(0, slash).trim();
    const modelId = trimmed.slice(slash + 1).trim();
    if (!ID_RE.test(providerId) || !ID_RE.test(modelId)) throw new ZCodeLocalError('ZCode 模型标识格式无效。');
    const provider = providers.find((item) => item.providerId === providerId);
    if (provider === undefined || !provider.models.includes(modelId)) {
      throw new ZCodeLocalError('所选模型不在 ZCode 已核验配置中，已拒绝发送。');
    }
    return { providerId, modelId };
  }
  if (!ID_RE.test(trimmed)) throw new ZCodeLocalError('ZCode 模型标识格式无效。');
  const matches = providers.filter((provider) => provider.models.includes(trimmed));
  if (matches.length === 1 && matches[0] !== undefined) return { providerId: matches[0].providerId, modelId: trimmed };
  if (matches.length === 0) throw new ZCodeLocalError('所选模型不在 ZCode 已核验配置中，已拒绝发送。');
  throw new ZCodeLocalError('模型名在多个已配置提供方中存在，请使用「提供方/模型」形式指定。');
}

function selectionConfigured(selection: ZCodeSelection, providers: readonly ProviderSummary[]): boolean {
  const provider = providers.find((item) => item.providerId === selection.providerId);
  return provider !== undefined && provider.models.includes(selection.modelId);
}

function sameSelection(left: ZCodeSelection, right: ZCodeSelection): boolean {
  return left.providerId === right.providerId && left.modelId === right.modelId
    && left.options?.reasoningLevel === right.options?.reasoningLevel;
}

function looksLikeReservedCommand(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('/')) return false;
  return /^\/(?:help|login|logout|compact|expert|dwf|fork|mcp|mode|model|new|resume|rewind|skill|goal|effort|init|workflow|target|plugins?|commands?|skills?|status|clear|cost|memory|quit|exit|export|sessions?|agents?|hooks?)(?:\s|$)/i.test(trimmed);
}

function readSelectionFile(filePath: string): ZCodeSelection | null | 'invalid' {
  if (!existsSync(filePath)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
  } catch {
    return 'invalid';
  }
  if (!isRecord(parsed) || !isValidSelection(parsed.configuredDefault)) return 'invalid';
  const selection = parsed.configuredDefault;
  return selection.options !== undefined
    ? { providerId: selection.providerId, modelId: selection.modelId, options: { ...selection.options } }
    : { providerId: selection.providerId, modelId: selection.modelId };
}

function writeJsonAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const temp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, content, 'utf8');
  renameSync(temp, filePath);
}

export function createZCodeLocalPort(options: { root: string }, deps?: ZCodeLocalDependencies): LocalPort {
  if (!isRecord(options) || typeof options.root !== 'string' || !isAbsolute(options.root)) {
    throw new RangeError('createZCodeLocalPort requires an absolute root directory');
  }
  const root = resolve(options.root);
  const baseDir = join(root, 'zcode-local');
  const statePath = join(baseDir, 'state.json');
  const now = deps?.now ?? (() => Date.now());
  const runner = deps?.runner ?? runZCodePrompt;
  const timeoutMs = deps?.timeoutMs;

  let closed = false;
  let closePromise: Promise<void> | null = null;
  let stateError: string | null = null;
  const store: StoreFile = { version: 1, records: {} };
  loadStore();

  function loadStore(): void {
    if (!existsSync(statePath)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(statePath, 'utf8')) as unknown;
    } catch {
      stateError = 'ZCode 本地会话映射文件不可读，已停止所有写入与发送。';
      return;
    }
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.records)) {
      stateError = 'ZCode 本地会话映射文件版本无效，已停止所有写入与发送。';
      return;
    }
    const records: Record<string, StoredRecord> = {};
    for (const [key, raw] of Object.entries(parsed.records)) {
      if (!isRecord(raw)) { stateError = 'ZCode 本地会话映射记录损坏，已停止所有写入与发送。'; return; }
      const handle = raw.handle;
      if (typeof handle !== 'string' || !HANDLE_RE.test(handle) || key !== handle) {
        stateError = 'ZCode 本地会话句柄损坏，已停止所有写入与发送。'; return;
      }
      if (!(raw.sessionId === null || (typeof raw.sessionId === 'string' && SESSION_ID_RE.test(raw.sessionId)))) {
        stateError = 'ZCode 本地会话标识损坏，已停止所有写入与发送。'; return;
      }
      if (typeof raw.profileId !== 'string' || typeof raw.workspace !== 'string' || typeof raw.workspaceKey !== 'string'
        || typeof raw.title !== 'string' || !(raw.status === 'pending' || raw.status === 'active' || raw.status === 'uncertain')
        || typeof raw.createdAt !== 'number' || typeof raw.updatedAt !== 'number'
        || (raw.status === 'active' && raw.sessionId === null)) {
        stateError = 'ZCode 本地会话映射字段损坏，已停止所有写入与发送。'; return;
      }
      const record: StoredRecord = {
        handle, sessionId: raw.sessionId, profileId: raw.profileId, workspace: raw.workspace,
        workspaceKey: raw.workspaceKey, title: raw.title, status: raw.status,
        createdAt: raw.createdAt, updatedAt: raw.updatedAt,
        ...(typeof raw.lastRequestId === 'string' ? { lastRequestId: raw.lastRequestId } : {}),
        ...(typeof raw.lastEventId === 'string' ? { lastEventId: raw.lastEventId } : {}),
      };
      records[handle] = record;
    }
    store.records = records;
  }

  function persistStore(): void {
    if (stateError !== null) throw new ZCodeLocalError(stateError);
    writeJsonAtomic(statePath, `${JSON.stringify(store, null, 2)}\n`);
  }

  const probes = new Map<string, ProbeState>();
  const driverInternals = new Map<LinkDriver, DriverInternal>();
  const busyHandles = new Set<string>();
  const activeSends = new Map<string, { controller: AbortController; driver: DriverInternal }>();

  function workspaceKeyOf(workspace: unknown, mustExist: boolean): { key: string; path: string } {
    if (typeof workspace !== 'string' || workspace.trim().length === 0 || workspace.length > 4096
      || !isAbsolute(workspace) || /[\u0000-\u001f\u007f]/.test(workspace)) {
      throw new ZCodeLocalError('工作区路径无效：需要本机绝对目录。');
    }
    if (mustExist) {
      let stat;
      try {
        stat = statSync(workspace);
      } catch {
        throw new ZCodeLocalError('工作区目录不存在或不可读。');
      }
      if (!stat.isDirectory()) throw new ZCodeLocalError('工作区路径不是目录。');
    }
    let real = resolve(workspace);
    try {
      real = realpathSync.native(workspace);
    } catch {
      if (mustExist) throw new ZCodeLocalError('工作区目录无法解析。');
    }
    const normalized = real.replace(/[\\/]+$/, '') || real;
    return { key: pathKey(normalized), path: normalized };
  }

  function runtimeRootFor(probe: ProbeState): string {
    return join(baseDir, 'runtime', probe.entry.profileId, sha(probe.workspaceKey).slice(0, 24));
  }

  function workspaceSnapshotMatches(probe: ProbeState): boolean {
    try {
      const wsStat = statSync(probe.workspace);
      if (!wsStat.isDirectory()) return false;
      return pathKey((realpathSync.native(probe.workspace)).replace(/[\\/]+$/, '')) === probe.workspaceKey;
    } catch {
      return false;
    }
  }

  /** Synchronous cheap re-check used by current() and send(): realpath + size + mtime only. */
  function checkProbeStillValid(probe: ProbeState): boolean {
    try {
      if (!snapshotMatches(probe.cliSnapshot, probe.install.cliPath)) return false;
      if (!snapshotMatches(probe.builtinSnapshot, probe.install.builtinConfigPath)) return false;
      if (!snapshotMatches(probe.providerSnapshot, probe.providerConfigPath)) return false;
      if (!snapshotMatches(probe.nodeSnapshot, probe.nodePath)) return false;
      return workspaceSnapshotMatches(probe);
    } catch {
      return false;
    }
  }

  /** Full digest verification required by open(); probe() also computes digests itself. */
  function verifyProbeFull(probe: ProbeState): boolean {
    if (!checkProbeStillValid(probe)) return false;
    try {
      if (fileSha256Sync(probe.install.cliPath) !== probe.install.cliSha256) return false;
      if (fileSha256Sync(probe.install.builtinConfigPath) !== probe.builtinDigest) return false;
      if (fileSha256Sync(probe.providerConfigPath) !== probe.providerSummary.digest) return false;
      // Detect a change while the digests were being computed.
      return checkProbeStillValid(probe);
    } catch {
      return false;
    }
  }

  function probeWorkspace(workspace: string): LocalEntry {
    if (stateError !== null) throw new ZCodeLocalError(stateError);
    const ws = workspaceKeyOf(workspace, true);
    let install: ZCodeInstallation;
    try {
      install = deps?.installation ?? resolveZCodeInstallation();
    } catch (error) {
      if (error instanceof ZCodeProcessError) throw new ZCodeLocalError(error.message);
      throw new ZCodeLocalError('无法核验 ZCode 安装。');
    }
    let cliDigest: string;
    let builtinDigest: string;
    let cliSnapshot: FileSnapshot;
    let builtinSnapshot: FileSnapshot;
    let nodeSnapshot: FileSnapshot;
    try {
      const cliBefore = snapshotFile(install.cliPath);
      const nodeBefore = snapshotFile(install.nodePath);
      const builtinBefore = snapshotFile(install.builtinConfigPath);
      if (cliBefore === null || nodeBefore === null || builtinBefore === null) throw new Error('missing');
      cliDigest = fileSha256Sync(install.cliPath);
      if (cliDigest !== install.cliSha256) throw new ZCodeProcessError('version', 'ZCode 随包命令行与已核验版本不一致，尚未重新核验，已停止。', false);
      builtinDigest = fileSha256Sync(install.builtinConfigPath);
      cliSnapshot = snapshotFile(install.cliPath) ?? (() => { throw new Error('missing'); })();
      nodeSnapshot = snapshotFile(install.nodePath) ?? (() => { throw new Error('missing'); })();
      builtinSnapshot = snapshotFile(install.builtinConfigPath) ?? (() => { throw new Error('missing'); })();
      if (!snapshotMatches(cliBefore, install.cliPath) || cliSnapshot.realPath !== cliBefore.realPath
        || cliSnapshot.size !== cliBefore.size || cliSnapshot.mtimeMs !== cliBefore.mtimeMs
        || nodeSnapshot.realPath !== nodeBefore.realPath || nodeSnapshot.size !== nodeBefore.size || nodeSnapshot.mtimeMs !== nodeBefore.mtimeMs
        || builtinSnapshot.realPath !== builtinBefore.realPath || builtinSnapshot.size !== builtinBefore.size || builtinSnapshot.mtimeMs !== builtinBefore.mtimeMs) {
        throw new ZCodeProcessError('version', 'ZCode 已核验安装在核验期间发生变化，已停止。', false);
      }
    } catch (error) {
      if (error instanceof ZCodeProcessError) throw new ZCodeLocalError(error.message);
      throw new ZCodeLocalError('ZCode 已核验安装或受信 Node 运行时缺失。');
    }
    let builtin: unknown = deps?.builtinConfig;
    if (builtin === undefined) {
      try {
        builtin = readJsonFilePlain(install.builtinConfigPath, 'ZCode 内置模型配置大小异常。', 'ZCode 随包内置模型配置不可读。');
      } catch (error) {
        throw new ZCodeLocalError(safeMessage(error, 'ZCode 随包内置模型配置不可读。'));
      }
    }
    const providerPath = discoverProviderConfigPath(deps);
    const providerPathKey = (() => {
      for (const candidate of providerConfigPathCandidates(providerPath)) {
        try {
          if (existsSync(candidate)) return pathKey(realpathSync.native(candidate));
        } catch {
          /* continue */
        }
      }
      return pathKey(resolve(providerPath));
    })();
    let summarized: { summary: ConfigSummary; stat: { size: number; mtimeMs: number } };
    try {
      summarized = summarizeProviderConfig(providerPath, builtin);
    } catch (error) {
      throw new ZCodeLocalError(safeMessage(error, 'ZCode 官方个人模型配置不可读。'));
    }
    const summary = summarized.summary;
    const providerSnapshot = snapshotFile(providerPath);
    if (providerSnapshot === null || providerSnapshot.size !== summarized.stat.size
      || providerSnapshot.mtimeMs !== Math.floor(summarized.stat.mtimeMs)) {
      throw new ZCodeLocalError('ZCode 官方个人模型配置在校验期间发生变化，已停止核验。');
    }
    const profileId = `zcp_${sha([
      'zcode-local-profile/v1', 'zcode', pathKey(install.cliPath), cliDigest, providerPathKey,
    ].join('\0')).slice(0, 40)}`;
    const defaultKey = summary.defaultSelection === null ? 'none'
      : `${summary.defaultSelection.providerId}/${summary.defaultSelection.modelId}`;
    const fingerprint = `zcf_${sha([
      'zcode-local-fingerprint/v1', profileId, ws.key, cliDigest, summary.digest, defaultKey,
    ].join('\0')).slice(0, 40)}`;
    const available = summary.models.length > 0;
    const modelText = summary.models.length === 0 ? ''
      : `已配置模型：${summary.models.slice(0, 4).join('、')}${summary.models.length > 4 ? ` 等 ${summary.models.length} 个` : ''}。`;
    const detail = [
      'ZCode 随包无界面命令行 0.18.4 已核验；仅支持本机无界面会话，不接管桌面历史。',
      available ? '按隔离目录持久化并按真实外部会话号续聊；zlh_ 句柄只是本地待发送标识，不是外部会话号，首次发送确认后才保存真实 sess_ 映射。' : '',
      modelText,
      available
        ? (summary.defaultSelection !== null
          ? '已发现官方显式默认选型；发送前仍会按本次显式选型复核。'
          : '未发现官方默认选型：发送前必须显式指定已配置模型，不会回退默认额度。')
        : '未发现已启用且已配置凭据的 ZCode 个人模型提供方；不会调用默认额度。',
      '尚未进行真实模型调用；仅核验了安装、配置与显式选型能力。',
    ].filter((part) => part.length > 0).join('');
    const entry: LocalEntry = {
      profileId,
      fingerprint,
      capabilities: {
        tiers: {
          sidebar: 'unsupported',
          background: available ? 'available' : 'setup',
          task: 'unsupported',
          connector: 'unsupported',
        },
        create: available,
        resume: available,
        context: false,
        observe: false,
        ...(available ? { models: [...summary.models] } : {}),
      },
      detail,
    };
    const previous = probes.get(ws.key);
    if (previous !== undefined && previous.entry.fingerprint !== fingerprint) {
      // Configuration changed; any driver opened under the previous fingerprint must fail closed.
      for (const internal of driverInternals.values()) {
        if (internal.workspaceKey === ws.key) internal.closed = true;
      }
    }
    probes.set(ws.key, {
      workspaceKey: ws.key,
      workspace: ws.path,
      entry,
      install,
      providerConfigPath: providerPath,
      providerConfigPathKey: providerPathKey,
      providerSummary: summary,
      builtinDigest,
      nodePath: install.nodePath,
      cliSnapshot,
      builtinSnapshot,
      providerSnapshot,
      nodeSnapshot,
    });
    return cloneEntry(entry);
  }

  function currentEntry(workspace: string): LocalEntry | null {
    if (closed || stateError !== null) return null;
    let key: string;
    try {
      key = workspaceKeyOf(workspace, false).key;
    } catch {
      return null;
    }
    const probe = probes.get(key);
    if (probe === undefined) return null;
    if (!checkProbeStillValid(probe)) return null;
    return cloneEntry(probe.entry);
  }

  function resolveExplicitSelection(requestedModel: string | undefined, probe: ProbeState): ZCodeSelection {
    if (typeof requestedModel === 'string' && requestedModel.trim().length > 0) {
      return parseSelectionToken(requestedModel, probe.providerSummary.providers);
    }
    if (requestedModel !== undefined && requestedModel !== null && typeof requestedModel !== 'string') {
      throw new ZCodeLocalError('ZCode 模型标识无效。');
    }
    const runtimeRoot = runtimeRootFor(probe);
    const selectionFile = join(runtimeRoot, 'data', '.zcode', 'v2', 'model-selection.json');
    if (existsSync(selectionFile)) {
      const fromFile = readSelectionFile(selectionFile);
      if (fromFile === 'invalid' || fromFile === null) {
        throw new ZCodeLocalError('ZCode 隔离选型状态无效，请重新显式选择已配置模型；不会回退默认额度。');
      }
      if (!selectionConfigured(fromFile, probe.providerSummary.providers)) {
        throw new ZCodeLocalError('隔离目录中的 ZCode 模型已不在官方配置中，请重新显式选择；不会回退默认额度。');
      }
      return fromFile;
    }
    if (probe.providerSummary.defaultSelection !== null) return probe.providerSummary.defaultSelection;
    throw new ZCodeLocalError('未指定 ZCode 模型：请在绑定或发送时显式选择官方已配置模型；不会自动使用默认额度。');
  }

  function makeDriver(scope: LinkScope, probe: ProbeState): LinkDriver {
    const internal: DriverInternal = {
      scope: { app: 'zcode', deviceId: 'local', profileId: scope.profileId, workspace: scope.workspace },
      fingerprint: probe.entry.fingerprint,
      profileId: probe.entry.profileId,
      workspaceKey: probe.workspaceKey,
      entry: probe.entry,
      closed: false,
      closePromise: null,
      pending: new Set(),
      controllers: new Set(),
    };

    const sameScope = (target: LinkScope): boolean => {
      if (!isRecord(target)) return false;
      if (target.app !== 'zcode' || target.deviceId !== 'local' || target.profileId !== internal.profileId) return false;
      try {
        return workspaceKeyOf(target.workspace, false).key === internal.workspaceKey;
      } catch {
        return false;
      }
    };

    const isClosed = (): boolean => closed || internal.closed;

    const inspectInternal = (nativeId: string): LinkCheck => {
      const record = store.records[nativeId];
      if (record === undefined) return { status: 'unknown' };
      if (record.profileId !== internal.profileId || record.workspaceKey !== internal.workspaceKey) return { status: 'mismatch' };
      if (busyHandles.has(nativeId)) return { status: 'busy' };
      if (record.status === 'uncertain') return { status: 'unknown' };
      const entry = currentEntry(internal.scope.workspace);
      if (entry === null || entry.fingerprint !== internal.fingerprint) return { status: 'unknown' };
      return { status: 'ready', target: cloneTarget(record) };
    };

    const driver: LinkDriver = {
      scope: { ...internal.scope },
      capabilities: cloneEntry(internal.entry).capabilities,
      async list(query: string): Promise<{ targets: LinkTarget[]; complete: boolean }> {
        if (isClosed()) return { targets: [], complete: false };
        const needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
        const targets: LinkTarget[] = [];
        const records = Object.values(store.records)
          .filter((record) => record.profileId === internal.profileId && record.workspaceKey === internal.workspaceKey)
          .sort((a, b) => a.createdAt - b.createdAt || a.handle.localeCompare(b.handle));
        for (const record of records) {
          if (needle.length > 0 && !record.handle.toLowerCase().includes(needle) && !record.title.toLowerCase().includes(needle)) continue;
          targets.push(cloneTarget(record));
          if (targets.length >= 200) break;
        }
        // Only handles created by this driver are listed; pre-existing ZCode sessions are never scanned.
        return { targets, complete: false };
      },
      async inspect(nativeId: string): Promise<LinkCheck> {
        if (isClosed()) return { status: 'unknown' };
        if (typeof nativeId !== 'string' || !HANDLE_RE.test(nativeId)) return { status: 'unknown' };
        return inspectInternal(nativeId);
      },
      async create(input: { title: string; requestId: string; model?: string }, authorizeCreate?: () => boolean): Promise<LinkTarget> {
        if (isClosed()) throw new ZCodeLocalError('ZCode 本地驱动已关闭。');
        if (stateError !== null) throw new ZCodeLocalError(stateError);
        if (!isRecord(input) || typeof input.title !== 'string' || typeof input.requestId !== 'string'
          || input.requestId.length === 0 || input.requestId.length > 256) {
          throw new ZCodeLocalError('ZCode 会话创建参数无效。');
        }
        const entry = currentEntry(internal.scope.workspace);
        if (entry === null || entry.fingerprint !== internal.fingerprint) {
          throw new ZCodeLocalError('ZCode 当前核验已失效，请重新探测后再新建。');
        }
        if (!dispatchAuthorized(authorizeCreate)) throw createPreSubmitRefusal();
        const title = input.title.trim().slice(0, MAX_TITLE_CHARS).length > 0
          ? input.title.trim().slice(0, MAX_TITLE_CHARS) : '新对话';
        let handle = '';
        for (let attempt = 0; attempt < 8; attempt++) {
          const candidate = deps?.newHandle !== undefined ? deps.newHandle() : `zlh_${randomUUID()}`;
          if (typeof candidate === 'string' && HANDLE_RE.test(candidate) && store.records[candidate] === undefined) {
            handle = candidate;
            break;
          }
        }
        if (handle.length === 0) throw new ZCodeLocalError('无法分配 ZCode 本地待发送句柄。');
        const stamp = now();
        const record: StoredRecord = {
          handle, sessionId: null, profileId: internal.profileId, workspace: internal.scope.workspace,
          workspaceKey: internal.workspaceKey, title, status: 'pending', createdAt: stamp, updatedAt: stamp,
        };
        store.records[handle] = record;
        try {
          persistStore();
        } catch {
          delete store.records[handle];
          throw new ZCodeLocalError('无法保存 ZCode 本地待发送句柄。');
        }
        return cloneTarget(record);
      },
      async send(
        input: { target: LinkTarget; requestId: string; text: string; history: import('../../shared/agent-link.ts').LinkTurn[]; notes: string[]; model?: string },
        authorizeDispatch?: () => boolean,
      ): Promise<LinkResult> {
        const reject = (reason: string): LinkResult => ({ status: 'rejected', reason });
        try {
          if (isClosed()) return reject('ZCode 本地驱动已关闭。');
          if (stateError !== null) return reject(stateError);
          if (!isRecord(input) || !isRecord(input.target)) return reject('发送参数无效。');
          if (!sameScope(input.target)) return reject('TARGET_MISMATCH：目标设备、应用、配置域或工作区不一致。');
          const nativeId = input.target.nativeId;
          if (typeof nativeId !== 'string' || !HANDLE_RE.test(nativeId)) return reject('本地待发送句柄无效。');
          if (typeof input.requestId !== 'string' || input.requestId.length === 0 || input.requestId.length > 256) {
            return reject('请求标识无效。');
          }
          if (typeof input.text !== 'string' || input.text.trim().length === 0) return reject('发送内容不能为空。');
          if (input.text.length > MAX_PROMPT_CHARS || input.text.includes('\0')) return reject('发送内容过长或包含不支持的字符。');
          if ((input.history?.length ?? 0) > 0 || (input.notes?.length ?? 0) > 0) {
            return reject('ZCODE_CONTEXT_UNSUPPORTED：ZCode 无界面会话不支持历史或备注与输入隔离，请清空后重试。');
          }
          if (input.model !== undefined && input.model !== null && typeof input.model !== 'string') return reject('ZCode 模型标识无效。');
          if (looksLikeReservedCommand(input.text)) {
            return reject('ZCODE_COMMAND_RESERVED：该内容以 ZCode 保留命令开头，不能作为普通对话发送。');
          }
          const record = store.records[nativeId];
          if (record === undefined || record.profileId !== internal.profileId || record.workspaceKey !== internal.workspaceKey) {
            return reject('本地待发送句柄不存在或不属于当前工作区。');
          }
          if (busyHandles.has(nativeId) || activeSends.has(nativeId)) return reject('TARGET_BUSY：该 ZCode 会话正在发送中。');
          if (record.status === 'uncertain') {
            return reject('ZCODE_UNCERTAIN：上一次发送结果未知，已暂停发送且不会自动重投；请重新探测并新建会话。');
          }
          if (record.lastRequestId !== undefined && record.lastRequestId === input.requestId) {
            return reject('重复请求标识：已忽略，不会重新发送。');
          }
          const entryBefore = currentEntry(internal.scope.workspace);
          if (entryBefore === null || entryBefore.fingerprint !== internal.fingerprint) {
            return reject('ZCODE_STALE：当前核验已变化，请重新探测后再发送。');
          }
          const probe = probes.get(internal.workspaceKey);
          if (probe === undefined) return reject('ZCODE_STALE：当前核验已变化，请重新探测后再发送。');
          let selection: ZCodeSelection;
          try {
            selection = resolveExplicitSelection(input.model, probe);
          } catch (error) {
            return reject(safeMessage(error, 'ZCode 显式模型选型无效，已拒绝发送。'));
          }
          if (!dispatchAuthorized(authorizeDispatch)) return reject('AUTHORIZATION_UNVERIFIED');

          busyHandles.add(nativeId);
          const controller = new AbortController();
          activeSends.set(nativeId, { controller, driver: internal });
          internal.controllers.add(controller);
          let resolveDone!: () => void;
          const done = new Promise<void>((resolvePromise) => { resolveDone = resolvePromise; });
          internal.pending.add(done);
          const previousStatus = record.status;
          const restoreStatus = (): void => {
            record.status = previousStatus;
            record.updatedAt = now();
            try { persistStore(); } catch { /* keep original failure primary */ }
          };
          try {
            const runtimeRoot = runtimeRootFor(probe);
            let patchedConfigJson: string;
            try {
              prepareZCodeRuntime(runtimeRoot, selection);
              patchedConfigJson = injectSelection(probe.providerSummary.raw, selection);
            } catch {
              restoreStatus();
              return reject('无法准备 ZCode 隔离运行环境，未发送。');
            }
            record.status = 'uncertain';
            record.lastRequestId = input.requestId;
            record.updatedAt = now();
            try {
              persistStore();
            } catch {
              restoreStatus();
              return reject('无法持久化 ZCode 发送状态，未发送。');
            }
            if (isClosed()) {
              restoreStatus();
              return reject('ZCode 本地驱动已关闭。');
            }
            if (!dispatchAuthorized(authorizeDispatch)) {
              restoreStatus();
              return reject('AUTHORIZATION_UNVERIFIED');
            }
            const still = currentEntry(internal.scope.workspace);
            if (still === null || still.fingerprint !== internal.fingerprint) {
              restoreStatus();
              return reject('ZCODE_STALE：当前核验已变化，未发送。');
            }
            const request: ZCodePromptRequest = {
              runtimeRoot,
              installDir: probe.install.installDir,
              cliPath: probe.install.cliPath,
              builtinConfigPath: probe.install.builtinConfigPath,
              nodePath: probe.nodePath,
              providerConfigPath: probe.providerConfigPath,
              providerConfigJson: patchedConfigJson,
              selection,
              prompt: input.text,
              ...(record.sessionId !== null ? { sessionId: record.sessionId } : {}),
              ...(timeoutMs !== undefined ? { timeoutMs } : {}),
              signal: controller.signal,
            };
            let result: ZCodePromptResult;
            try {
              result = await runner(request);
            } catch (error) {
              if (error instanceof ZCodeProcessError && !error.uncertain) {
                restoreStatus();
                return reject(error.message);
              }
              record.status = 'uncertain';
              record.updatedAt = now();
              try { persistStore(); } catch { /* state already uncertain in memory */ }
              return {
                status: 'uncertain',
                reason: error instanceof ZCodeProcessError
                  ? error.message : 'ZCode 发送结果未知，已暂停且不会自动重投。',
              };
            }
            if (!isRecord(result) || typeof result.sessionId !== 'string' || !SESSION_ID_RE.test(result.sessionId)
              || typeof result.response !== 'string' || result.response.trim().length === 0) {
              record.status = 'uncertain';
              record.updatedAt = now();
              try { persistStore(); } catch { /* remain uncertain */ }
              return { status: 'uncertain', reason: 'ZCode 返回结果无法核验，发送结果未知，已暂停且不会自动重投。' };
            }
            if (record.sessionId !== null && result.sessionId !== record.sessionId) {
              record.status = 'uncertain';
              record.updatedAt = now();
              try { persistStore(); } catch { /* remain uncertain */ }
              return { status: 'uncertain', reason: 'ZCode 续聊返回了不同的会话标识，已暂停且不会自动重投。' };
            }
            const collision = Object.values(store.records).find((item) => item.handle !== nativeId && item.sessionId === result.sessionId);
            if (collision !== undefined) {
              record.status = 'uncertain';
              record.updatedAt = now();
              try { persistStore(); } catch { /* remain uncertain */ }
              return { status: 'uncertain', reason: 'ZCode 会话标识与另一个本地句柄冲突，已暂停且不会自动重投。' };
            }
            record.sessionId = result.sessionId;
            record.status = 'active';
            record.lastRequestId = input.requestId;
            const turnKey = typeof result.turnId === 'string' && /^[A-Za-z0-9._:-]{1,160}$/.test(result.turnId)
              ? result.turnId : input.requestId;
            const eventId = `zcode:${result.sessionId}:${turnKey}`;
            record.lastEventId = eventId;
            record.updatedAt = now();
            try {
              persistStore();
            } catch {
              record.status = 'uncertain';
              return { status: 'uncertain', reason: 'ZCode 已回复但本地会话映射未能保存，已暂停且不会自动重投。' };
            }
            return { status: 'completed', reply: result.response, eventId };
          } finally {
            internal.pending.delete(done);
            internal.controllers.delete(controller);
            activeSends.delete(nativeId);
            busyHandles.delete(nativeId);
            resolveDone();
          }
        } catch (error) {
          return reject(safeMessage(error, 'ZCode 发送前检查失败，未发送。'));
        }
      },
      async close(): Promise<void> {
        if (internal.closePromise !== null) return await internal.closePromise;
        internal.closed = true;
        driverInternals.delete(driver);
        for (const controller of internal.controllers) {
          try { controller.abort(); } catch { /* ignore */ }
        }
        internal.closePromise = Promise.allSettled([...internal.pending]).then(() => undefined);
        return await internal.closePromise;
      },
    };
    driverInternals.set(driver, internal);
    return driver;
  }

  return {
    async probe(workspace: string): Promise<LocalEntry | null> {
      if (closed) return null;
      return probeWorkspace(workspace);
    },
    current(workspace: string): LocalEntry | null {
      return currentEntry(workspace);
    },
    async open(scope: LinkScope, expectedFingerprint: string): Promise<LinkDriver | null> {
      if (closed || stateError !== null) return null;
      if (!isRecord(scope) || scope.app !== 'zcode' || scope.deviceId !== 'local'
        || typeof scope.profileId !== 'string' || typeof expectedFingerprint !== 'string') return null;
      let key: string;
      try {
        key = workspaceKeyOf(scope.workspace, false).key;
      } catch {
        return null;
      }
      const probe = probes.get(key);
      if (probe === undefined) return null;
      if (probe.entry.capabilities.tiers.background !== 'available') return null;
      if (probe.entry.profileId !== scope.profileId || probe.entry.fingerprint !== expectedFingerprint) return null;
      // open() always forces a full SHA-256 verification of CLI, builtin and provider config.
      if (!verifyProbeFull(probe)) return null;
      return makeDriver(scope, probe);
    },
    async close(): Promise<void> {
      if (closePromise !== null) return await closePromise;
      closed = true;
      const closeAll = async (): Promise<void> => {
        for (const { controller } of activeSends.values()) {
          try { controller.abort(); } catch { /* ignore */ }
        }
        const drivers = [...driverInternals.keys()];
        await Promise.allSettled(drivers.map((driver) => driver.close?.()));
      };
      closePromise = closeAll();
      return await closePromise;
    },
  };
}
