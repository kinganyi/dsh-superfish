import { policyVeto } from "../domain/executors-policy.ts";
import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { extname } from "node:path";
import { libraryKinds, type LibraryInput, type LibraryItem, type LibraryMutation, type LibraryReader, type LibrarySnapshot } from "../domain/library.ts";
import { isAbsolutePathString, hasPathTraversal } from "../domain/path-utils.ts";
import { redactMetaString } from "../domain/redact.ts";
import { matchActiveSessionMembership } from "../domain/session-membership.ts";
import type { StoragePort } from "../domain/storage-port.ts";
import type { LibraryStore, LibraryRecord } from "../storage/library-store.ts";

type CryptoPort = {
  seal(scope: string, id: string, plaintext: string): Promise<string>;
  open(scope: string, id: string, sealed: string): Promise<string>;
  supported(): boolean;
  warm?(): Promise<void>;
};
type Principal = { projectKey: string; streamId: string | null; membershipId: string; projectId: string; sessionId: string; botId: string; uid: string };
type Source = LibrarySnapshot["sources"][number] & { revision: string; docId?: string };
type Project = ReturnType<LibraryStore["projects"]>[number];
type Submission = { status: "pending" | "saved" | "duplicate" | "ignored"; id?: string };

export type LibraryErrorCode =
  | "LIBRARY_INVALID"
  | "LIBRARY_PROJECT_REQUIRED"
  | "LIBRARY_PROJECT_FORBIDDEN"
  | "LIBRARY_NOT_FOUND"
  | "LIBRARY_STALE"
  | "LIBRARY_STATE_CONFLICT"
  | "LIBRARY_DUPLICATE"
  | "LIBRARY_SOURCE_INVALID";

/** Service-level error code/status. The route may map them; existing message-only callers stay compatible. */
export class LibraryError extends Error {
  readonly code: LibraryErrorCode;
  readonly status: number;
  constructor(message: string, code: LibraryErrorCode = "LIBRARY_INVALID", status = 400) {
    super(message);
    this.name = "LibraryError";
    this.code = code;
    this.status = status;
  }
}
function check(value: unknown, message = "资料不存在或当前无权操作。"): asserts value {
  if (!value) throw new LibraryError(message);
}
function clean(value: unknown, max: number, multiline = false): string {
  if (value === undefined) return "";
  check(typeof value === "string" && value.length <= max && value.isWellFormed()
    && !(multiline ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/).test(value), "字段过长或包含无效字符。");
  check(redactMetaString(value, 0) === value && !/[\w+.-]+:\/\/[^/\s]*@|[?&](?:token|key|secret|signature|password|auth|sig|api_key)=/i.test(value),
    "这里不能填写密码或密钥，请保存到凭据库。");
  return value.trim();
}
function fields(input: LibraryInput) {
  check(input && libraryKinds.includes(input.kind), "请选择资料类型。");
  const title = clean(input.title, 120);
  const location = clean(input.location, 1500);
  const note = clean(input.note, 2000, true);
  const account = clean(input.account, 240);
  const environment = clean(input.environment, 80);
  check(title && (location || input.kind === "credential" || input.kind === "note"), "请填写名称与位置。");
  check(!/^(?:javascript|vbscript|data|blob):/i.test(location), "请填写正常路径、主机或链接。");
  check(input.kind === "credential" || (!input.secret && !account), "账号和密钥请保存到凭据库。");
  if (input.secret !== undefined) {
    check(typeof input.secret === "string" && input.secret.isWellFormed() && Buffer.byteLength(input.secret) <= 16384,
      "密码或密钥过长，无法保存。");
    if (input.secret.length >= 4) check(![title, location, note, account, environment].some(v => v.includes(input.secret!)),
      "请从其他字段移除密钥或密码。");
  }
  return { kind: input.kind, title, location, note, account, environment };
}
function normalize(location: string): string {
  if (/^(?:[a-z]:[\\/]|\\\\)/i.test(location)) return location.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (/^[a-z]+:\/\//i.test(location)) {
    try { return new URL(location).href.replace(/\/$/, ""); } catch { /* logical endpoint */ }
  }
  if (location.includes("/")) return location.replace(/\/+$/, "");
  return location.toLowerCase();
}
function key(data: ReturnType<typeof fields>) {
  return JSON.stringify([data.kind, normalize(data.location) || data.title.toLowerCase(), data.account, data.environment.toLowerCase()]);
}
function matches(item: LibraryItem, q: string) {
  const all = [item.title, item.environment, item.account, item.location, item.note, item.id].join(" ").toLowerCase();
  return q.trim().toLowerCase().split(/\s+/).every(s => all.includes(s));
}
function stamp(source: Source) { return JSON.stringify([source.title, source.location, source.revision]); }
function revisionLabel(s: Source) {
  if (s.kind === "vault" || s.kind === "project") return "v" + s.revision;
  if (s.kind === "memory") return s.revision.slice(0, 10);
  return undefined;
}
function sameReader(a: LibraryReader, b: LibraryReader) {
  return a.sessionUid === b.sessionUid && a.botId === b.botId && a.membershipId === b.membershipId;
}
function sameActor(a: Principal, b: Principal | null) {
  return !!b && a.membershipId === b.membershipId && a.projectId === b.projectId && a.uid === b.uid && a.botId === b.botId && a.sessionId === b.sessionId;
}
const stale = "资料已更新，请刷新后重试。";
const duplicate = "已有相同位置、账号和环境的资料，请编辑原记录或更换环境。";
const guarded = "本机凭据保护不可用，请检查 Windows 账户与运行环境。";
const projectRequired = "缺少当前项目，请刷新项目资料后重试。";
const projectForbidden = "这份资料不在当前项目，当前项目无权处理它。";
const notFound = "这份资料已不存在或已被删除，请刷新资料列表。";

function stateConflictMessage(state: LibraryItem["state"]): string {
  if (state === "archived") return "该资料已归档，不能直接收录或忽略。";
  if (state === "active") return "该资料已收录，不能直接忽略。";
  if (state === "ignored") return "该资料已忽略，如需重新收录请先在资料管理中移回待确认。";
  return "该资料当前状态不可执行此操作。";
}

export class LibraryService {
  private readonly store: LibraryStore;
  private readonly storage: StoragePort;
  private readonly crypto: CryptoPort;
  constructor(store: LibraryStore, storage: StoragePort, crypto: CryptoPort) {
    this.store = store;
    this.storage = storage;
    this.crypto = crypto;
  }
  private project(id: string) {
    const project = this.store.projects().find(p => p.projectId === id);
    check(project, "找不到该项目。");
    return project;
  }
  private sources(p: Project): Source[] {
    // knowledge() also returns personal vault rows without a project scope. Only an
    // existing project document link can authorize resolving such a reference.
    const linked = new Set(this.store.list(p.projectId).flatMap(({ item }) =>
      item.kind === "document" && item.state !== "ignored" && item.ref?.kind === "vault"
        && item.links.some(link => link?.projectId === p.projectId) ? [item.ref.id] : []));
    const sources: Source[] = this.store.knowledge(p.projectId, p.key)
      .filter(s => s.kind !== "vault" || linked.has(s.id));
    const roots = this.storage.listProjectRoots(p.projectId);
    for (const root of roots) {
      sources.push({ kind: root.purpose === "artifacts" ? "artifact" : "workspace", id: root.rootId,
        title: root.label || p.name, location: root.path, visible: true, revision: root.createdAt });
    }
    const seen = new Set(roots.map(r => normalize(r.path)));
    for (const path of [p.rootPath, ...this.storage.listProjectSessionWorkspaceCwds(p.projectId)]) {
      if (!path || seen.has(normalize(path))) continue;
      seen.add(normalize(path));
      sources.push({ kind: "workspace", id: "cwd:" + path, title: path === p.rootPath ? p.name : "会话工作目录",
        location: path, visible: true, revision: path });
    }
    for (const d of this.storage.listKrDeliveriesByProject(p.projectId)) {
      if (d.lifecycle !== "accepted" && d.lifecycle !== "submitted") continue;
      sources.push({ kind: "artifact", id: d.deliveryId, title: d.relPath || d.targetText || "项目交付物",
        location: d.absPath || d.targetUrl || d.targetText, revision: JSON.stringify([d.sha256, d.lifecycle, d.evidenceChanged]), visible: true });
    }
    return sources.filter(s => {
      if (/sfcred:\/\//i.test(`${s.title} ${s.location}`)) return false;
      try { return !!clean(s.title, 120) && !!clean(s.location, 1500); } catch { return false; }
    });
  }
  private view(record: LibraryRecord, sources: Source[], projects: readonly Project[], ai = false): LibraryItem | null {
    const { item } = record;
    const links = item.links.map(l => ({ ...l, name: projects.find(p => p.projectId === l.projectId)?.name ?? l.name }));
    if (!item.ref) return { ...item, links };
    const source = sources.find(s => s.kind === item.ref!.kind && s.id === item.ref!.id);
    const refState = !source ? "missing" : record.stamp !== stamp(source) ? "changed" : "current";
    if (ai && (!source?.visible || refState !== "current")) return null;
    return { ...item, links, refState, currentLocation: source?.location, sourceHidden: !source?.visible,
      currentRevision: source && revisionLabel(source) };
  }

  private members(projectId: string): LibrarySnapshot["members"] {
    return this.storage.listProjectMemberships(projectId).flatMap(m => {
      if (!m.sessionUid || m.projectId !== projectId || m.status !== "active") return [];
      const s = this.storage.getSessionByUid(m.sessionUid);
      if (!s || s.host !== "dsh" || s.projectId !== projectId || s.hostArchived || s.parentSessionUid
        || s.botId !== m.botId || (s.status !== "active" && s.status !== "idle")) return [];
      return [{ projectId, sessionUid: s.sessionUid, botId: m.botId, membershipId: m.membershipId,
        name: [m.botName, s.title ? redactMetaString(s.title, 80) : m.title].filter(Boolean).join(" · ") }];
    });
  }

  snapshot(projectId?: string): LibrarySnapshot {
    const projects = this.store.projects();
    const sources = projectId ? this.sources(this.project(projectId)) : [];
    const records = this.store.list(projectId);
    const items = records.map(record => {
      const item = this.view(record, sources, projects)!;
      if (item.kind === "credential" && item.state === "pending") {
        const target = records.find(r => r.item.state === "active" && r.identity === record.identity
          && r.item.links.some(l => item.links.some(x => x.projectId === l.projectId)))?.item;
        if (target) item.conflict = { id: target.id, title: target.title, version: target.version, projects: target.links.length };
      }
      return item;
    });
    const projectIds = new Set(projectId ? [projectId] : items.flatMap(item => item.links.map(link => link.projectId)));
    return {
      items: items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
      projects: projects.map(({ projectId, name }) => ({ projectId, name })),
      members: [...projectIds].flatMap(id => this.members(id)),
      supported: this.crypto.supported(),
      sources: sources.map(({ kind, id, title, location, visible }) => ({ kind, id, title, location, visible })),
    };
  }

  /** Resolve the current body by trusted source id, never by a client-supplied file path. */
  sourceText(id: string, options?: { forBotDelivery?: boolean; targetSessionUid?: string }) {
    const record = this.store.get(id);
    if (record && !record.item.ref) return this.pathSourceText(record, options);
    check(record?.item.ref && record.item.links.length === 1);
    const ref = record.item.ref;
    const projectId = record.item.links[0].projectId;
    const delivery = options?.forBotDelivery === true;
    let who: Principal | null = null;
    if (delivery) {
      check(typeof options?.targetSessionUid === "string" && options.targetSessionUid.length > 0, "缺少目标会话。");
      const session = this.storage.getSessionByUid(options.targetSessionUid);
      who = session ? this.forSession(session.sessionId) : null;
      check(who && who.projectId === projectId && who.uid === options.targetSessionUid, "目标会话没有该项目的有效成员身份。");
      check(this.allowed(record, who) && !this.blocked(who, "read", record.item.kind === "credential"), "该会话无权读取这份资料。");
    }
    const resolveSource = () => {
      const found = this.sources(this.project(projectId)).find(s => s.kind === ref.kind && s.id === ref.id);
      if (delivery) {
        check(found && found.visible === true, "资料来源已对 AI 隐藏，不能投递给会话。");
        check(record.stamp !== null && record.stamp === stamp(found), "资料来源已变更，请刷新后重试。");
      }
      return found;
    };
    let source = resolveSource();
    if (!source) throw new LibraryError("来源已移除，请刷新资料。", "LIBRARY_SOURCE_INVALID", 409);
    let text: string | undefined;
    try {
      text = ref.kind === "vault" ? this.storage.getVaultDocDetail(ref.id)?.body
        : ref.kind === "memory" ? this.storage.getMemoryDetail(ref.id)?.body
        : ref.kind === "project" && source.docId ? this.storage.readDocContent(source.docId)?.content : undefined;
    } catch { text = undefined; }
    check(text !== undefined, "无法读取来源。");
    if (delivery) {
      const fresh = this.store.get(id);
      check(fresh && fresh.item.version === record.item.version && fresh.stamp === record.stamp
        && fresh.item.ref?.kind === ref.kind && fresh.item.ref?.id === ref.id, "资料来源已变更，请刷新后重试。");
      const again = resolveSource();
      check(again && again.visible === true && record.stamp === stamp(again), "资料来源已变更，请刷新后重试。");
      source = again;
    }
    return { title: source.title, text: text.slice(0, 64000), truncated: text.length > 64000 };
  }

  /**
   * 纯路径登记型资料（无内部 ref）在 active 状态下仅允许安全预览本地文本文件头；
   * 凭据与 forBotDelivery 自动投递不走本地文件读取。
   */
  private pathSourceText(record: LibraryRecord, options?: { forBotDelivery?: boolean }) {
    const item = record.item;
    if (options?.forBotDelivery === true) {
      throw new LibraryError("该资料仅登记了文件路径，不支持正文自动投递，请按路径查看。");
    }
    check(item.state === "active", "该资料当前不可预览正文。");
    check(item.kind !== "credential", "凭据资料仅展示元信息，不支持正文预览。");
    check(item.links.length >= 1, "该资料尚未关联项目，暂不能预览正文。");
    const loc = typeof item.location === "string" ? item.location.trim() : "";
    const notLocal = "该资料登记的位置不是本地文件路径，暂不支持正文预览，可复制上方路径查看。";
    check(isAbsolutePathString(loc), notLocal);
    check(!/^(?:\\\\|\/\/)/.test(loc), "不支持预览网络共享路径，可复制上方路径查看。");
    check(/^[A-Za-z]:[\\/]/.test(loc) || !/^[a-z][a-z0-9+.-]*:\/\//i.test(loc), notLocal);
    check(!hasPathTraversal(loc), "文件路径无效（包含上级目录跳转），不能预览正文。");
    const previewable = new Set([
      ".md", ".markdown", ".txt", ".text", ".json", ".jsonl", ".csv", ".tsv", ".log",
      ".yaml", ".yml", ".xml", ".html", ".htm", ".css", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
      ".py", ".sql", ".kml",
    ]);
    check(previewable.has(extname(loc).toLowerCase()), "该文件类型暂不支持正文预览，可复制上方路径查看。");
    const maxBytes = 256 * 1024;
    let fd: number;
    try { fd = openSync(loc, "r"); } catch { throw new LibraryError("文件不存在或当前无法读取，请确认路径仍可访问。"); }
    let text = "";
    let truncated = false;
    try {
      const stat = fstatSync(fd);
      check(stat.isFile(), "路径不是可读取的文件。");
      const buf = Buffer.alloc(maxBytes);
      const bytesRead = readSync(fd, buf, 0, buf.length, 0);
      check(!buf.subarray(0, Math.min(bytesRead, 8192)).includes(0), "二进制文件不支持正文预览，可复制上方路径查看。");
      let raw = buf.subarray(0, bytesRead).toString("utf-8");
      if (raw.endsWith("\uFFFD")) raw = raw.slice(0, -1);
      text = raw.slice(0, 64000);
      truncated = bytesRead >= maxBytes || raw.length > 64000 || stat.size > maxBytes;
    } catch (error) {
      if (error instanceof LibraryError) throw error;
      throw new LibraryError("文件不存在或当前无法读取，请确认路径仍可访问。");
    } finally {
      closeSync(fd);
    }
    return { title: item.title, text, truncated };
  }

  /**
   * Append one valid member to the credential readers without rebuilding the list.
   * Existing readers (including offline members and author marks) stay byte-identical, and a
   * project-shared link is never narrowed back to a reader list.
   */
  async grantForSessionAdditive(projectId: string, id: string, version: number,
    member: { sessionUid: string; botId: string; membershipId: string }): Promise<{ saved: true; id: string }> {
    check(typeof projectId === "string" && !!projectId && typeof id === "string" && !!id);
    check(Number.isInteger(version) && version >= 1, stale);
    check(member && typeof member === "object" && typeof member.sessionUid === "string" && !!member.sessionUid
      && typeof member.botId === "string" && !!member.botId && typeof member.membershipId === "string" && !!member.membershipId);
    return this.store.transaction(() => {
      const record = this.store.get(id);
      check(record && record.item.version === version, stale);
      const p = this.project(projectId);
      const link = record.item.links.find(l => l.projectId === p.projectId);
      check(link && record.item.state === "active", "该资料当前不可授权。");
      check(record.item.kind === "credential", "只有凭据可以指定可访问的会话。");
      const session = this.storage.getSessionByUid(member.sessionUid);
      const active = session ? this.forSession(session.sessionId) : null;
      check(active && active.projectId === p.projectId && active.uid === member.sessionUid
        && active.botId === member.botId && active.membershipId === member.membershipId,
        "成员或会话已变更，请刷新后重新选择。");
      check(!this.blocked(active, "read", true), "拒绝策略拦截了该会话读取此凭据。");
      if (link.shared === true || link.readers.some(r => sameReader(r, member))) return { saved: true as const, id };
      link.readers = [...link.readers, { sessionUid: member.sessionUid, botId: member.botId, membershipId: member.membershipId }];
      record.item.version++;
      record.item.updatedAt = new Date().toISOString();
      this.store.save(record, "grant", "owner");
      return { saved: true as const, id };
    });
  }

  pending(projectId: string) {
    try { return this.store.pending(projectId); } catch { return undefined; }
  }
  history(id: string) {
    check(this.store.get(id));
    return this.store.history(id);
  }
  find(q: string) {
    if (!q.trim() || q.length > 160) return [];
    const projects = this.store.projects();
    return this.store.list(undefined, "resources").flatMap(({ item }) => {
      if (item.state !== "active" || !matches(item, q)) return [];
      const p = projects.find(p => p.projectId === item.links[0]?.projectId);
      return p ? [{ id: item.id, projectKey: p.key, title: item.title, location: item.location, projectName: p.name }] : [];
    }).slice(0, 12);
  }

  forSession(sessionId: string): Principal | null {
    const s = this.storage.getSessionByHostId("dsh", sessionId);
    if (!s || s.host !== "dsh" || !s.botId || s.sessionId !== sessionId || !s.projectId || s.hostArchived || s.parentSessionUid
      || (s.status !== "active" && s.status !== "idle")) return null;
    // Same pure exact-membership rule as the steering speech gate: no same-BOT / default-BOT fallback.
    const member = matchActiveSessionMembership(this.storage.findMembershipsBySessionUid(s.sessionUid), {
      sessionUid: s.sessionUid,
      hostSessionId: sessionId,
      projectId: s.projectId,
      botId: s.botId,
    });
    const project = this.store.projects().find(p => p.projectId === s.projectId && p.status === "active");
    if (!member || !project) return null;
    return { projectKey: project.key, streamId: member.streamId, projectId: s.projectId, botId: s.botId, sessionId, uid: s.sessionUid, membershipId: member.membershipId };
  }

  /** Existing deny rules narrow record grants. A wildcard allow never replaces a link or membership. */
  private blocked(who: Principal, operation: "read" | "write", credential: boolean) {
    const policies = this.storage.listPolicies();
    const scopes = [
      ["project", who.projectId], ["project", who.projectKey],
      ["session", who.uid], ["session", who.sessionId], ["stream", who.streamId],
    ] as const;
    return (credential ? ["project", "library", "credential"] : ["project", "library"]).some(area =>
      scopes.some(([scopeKind, scopeId]) => scopeId && policyVeto(policies, {
        actorKind: "bot", actorId: who.botId, scopeKind, scopeId, capability: area + "." + operation,
      })));
  }

  private allowed(r: LibraryRecord, who: Principal) {
    const link = r.item.links.find(l => l.projectId === who.projectId);
    return r.item.state === "active" && !!link && (link.shared || link.readers.some(r =>
      sameReader(r, { sessionUid: who.uid, botId: who.botId, membershipId: who.membershipId })));
  }
  search(sid: string, q: string) {
    const who = this.forSession(sid);
    check(who);
    check(!this.blocked(who, "read", false));
    const hideCredentials = this.blocked(who, "read", true);
    const records = this.store.list(who.projectId).filter(r => this.allowed(r, who)
      && (!hideCredentials || r.item.kind !== "credential") && matches(r.item, q));
    const sources = records.some(r => r.item.ref) ? this.sources(this.project(who.projectId)) : [];
    return records.flatMap(r => {
      const item = this.view(r, sources, [], true);
      return item ? [{ ...item, links: item.links.filter(l => l.projectId === who.projectId) }] : [];
    }).slice(0, 30);
  }

  private async seal(id: string, value: string) {
    check(this.crypto.supported(), guarded);
    try { return await this.crypto.seal("library", id, value); } catch { throw new LibraryError(guarded); }
  }
  /** Start the platform helper without touching any credential; internal errors stay inside the guarded message. */
  async warmOwner(): Promise<void> {
    check(this.crypto.supported(), guarded);
    try { await this.crypto.warm?.(); } catch { throw new LibraryError(guarded); }
  }
  recentReads(id: string) {
    check(this.store.get(id)?.item.kind === "credential");
    return this.store.recentReads(id).map(({ actor, at }) => {
      if (actor === "owner") return { actor: "本人 · 面板", at };
      const s = this.storage.getSessionByUid(actor);
      const label = s ? [s.botName, s.title].filter(Boolean).join(" · ") : "";
      return { actor: (label ? redactMetaString(label, 100) + " · " : "会话 ") + actor, at };
    });
  }

  private async reveal(id: string, version: number, who?: Principal, action: "reveal" | "compare" | "rekey" = "reveal") {
    const authorize = () => {
      const r = this.store.get(id);
      check(r && r.item.kind === "credential" && r.sealed && r.item.version === version
        && (r.item.state === "active" || (!who && r.item.state === "pending")));
      if (who) {
        const active = this.forSession(who.sessionId);
        check(active && sameActor(who, active) && this.allowed(r, active) && !this.blocked(active, "read", true));
      }
      return r.sealed;
    };
    const envelope = authorize();
    let secret: string;
    try { secret = await this.crypto.open("library", id, envelope); } catch { throw new LibraryError(guarded); }
    // Permissions, links, session assignment and version may have changed during DPAPI.
    check(authorize() === envelope);
    this.store.audit(id, action, who?.uid ?? "owner");
    return secret;
  }
  revealOwner(id: string, version: number) { return this.reveal(id, version); }
  revealForSession(sid: string, ref: string) {
    const who = this.forSession(sid);
    const id = ref.replace(/^sfcred:\/\//, "");
    const r = this.store.get(id);
    check(who && r && this.allowed(r, who));
    return this.reveal(id, r.item.version, who);
  }

  async propose(sid: string, input: LibraryInput, fromUser: boolean, sourceProjectId?: string): Promise<Submission> {
    const who = this.forSession(sid);
    check(who);
    if (sourceProjectId !== undefined) check(who.projectId === sourceProjectId, "来源项目与当前会话不一致。");
    const data = fields(input);
    const credential = data.kind === "credential";
    check(!this.blocked(who, "write", credential) && !this.blocked(who, "read", credential));
    check(!input.ref && data.kind !== "note" && (!credential || (fromUser && !!input.secret)));
    const id = randomUUID();
    const identity = key(data);
    const p = this.project(who.projectId);
    if (!credential) {
      const loc = data.location;
      const fixed = (isAbsolutePathString(loc) && !hasPathTraversal(loc))
        || /^(?:ssh|https?):\/\/[^\s?#]+$/i.test(loc)
        || (data.kind === "machine" && /^[\w.-]+(?::\d+)?$/.test(loc));
      if (!fixed || /[?#\x60<>|]|(?:^|[\\/])(?:temp|tmp|cache|\.cache|\.env|logs?)(?:[\\/._-]|$)/i.test(loc)
        || /临时|示例|过期|占位|演示|example\.(?:org|com|net)/i.test(data.title + " " + loc)) return { status: "ignored" };
    }
    // Dedupe only within this project. A hit must never confer access to another writer's secret.
    const existing = this.store.list(p.projectId);
    const matched = existing.find(r => r.identity === identity && r.item.state === "active");
    if (!matched && existing.some(r => r.identity === identity)) return { status: "ignored" };
    if (matched) {
      if (!this.allowed(matched, who)) return { status: "ignored" };
      if (!credential || await this.reveal(matched.item.id, matched.item.version, who, "compare") === input.secret) {
        return { status: "duplicate", id: matched.item.id };
      }
    }
    // Use a real source reference whenever an explicitly supplied location is already known.
    const source = !credential && ["workspace", "document", "artifact"].includes(data.kind)
      ? this.sources(p).find(s => normalize(s.location) === normalize(data.location)
        && (s.kind === data.kind || (data.kind === "document" && ["memory", "project", "vault"].includes(s.kind))))
      : undefined;
    if (source && (!source.visible || existing.some(r => r.item.ref?.kind === source.kind && r.item.ref.id === source.id))) {
      return { status: "ignored" };
    }
    const sealed = credential ? await this.seal(id, input.secret!) : null;
    return this.store.transaction(() => {
      const active = this.forSession(sid);
      check(active && sameActor(who, active) && !this.blocked(active, "write", credential)
        && !this.blocked(active, "read", credential));
      check(sourceProjectId === undefined || active.projectId === sourceProjectId, "来源项目已变更，请刷新后重试。");
      const all = this.store.list(p.projectId);
      if (matched && !all.some(r => r.item.id === matched.item.id && r.item.version === matched.item.version)) return { status: "ignored" };
      if (all.some(r => r.identity === identity && r.item.id !== matched?.item.id)
        || all.filter(r => r.item.state === "pending").length >= 40) return { status: "ignored" };
      const pending = !fromUser || !!matched || (credential && !data.account && !data.location
        && !/^(?:DeepSeek|OpenAI|GitHub|GitLab|Anthropic|Gemini|AWS|Azure)\b/i.test(data.title));
      const item: LibraryItem = { ...data, id, version: 1, state: pending ? "pending" : "active",
        source: fromUser ? "session" : "agent", sessionId: sid, botId: who.botId, updatedAt: new Date().toISOString(),
        links: [{ projectId: p.projectId, name: p.name, shared: !credential,
          readers: [{ sessionUid: who.uid, botId: who.botId, membershipId: who.membershipId, author: true }] }] };
      if (source) {
        item.ref = { kind: source.kind, id: source.id };
        item.sourceRevision = revisionLabel(source);
        item.location = source.location;
      }
      this.store.save({ item, sealed, stamp: source ? stamp(source) : null, identity },
        pending ? "propose" : "capture", who.uid);
      return { status: pending ? "pending" : "saved", id };
    });
  }

  /** A new value observed for a known account is never silently applied to other projects. */
  private async rotate(m: LibraryMutation) {
    const checkPair = () => {
      if (typeof m.id !== "string" || typeof m.targetId !== "string") {
        throw new LibraryError("凭据更新参数不完整，请刷新后重试。");
      }
      const candidate = this.store.get(m.id);
      const target = this.store.get(m.targetId);
      if (!candidate || !target) throw new LibraryError(notFound, "LIBRARY_NOT_FOUND", 404);
      if (candidate.item.version !== m.version || target.item.version !== m.targetVersion) {
        throw new LibraryError(stale, "LIBRARY_STALE", 409);
      }
      const eligible = candidate.item.kind === "credential" && candidate.item.state === "pending" && candidate.sealed
        && candidate.item.links.length === 1 && candidate.identity === target.identity
        && target.item.kind === "credential" && target.item.state === "active"
        && target.item.links.some(l => l.projectId === candidate.item.links[0].projectId);
      if (!eligible) throw new LibraryError("凭据更新已失效或目标已变更，请刷新后重试。", "LIBRARY_STATE_CONFLICT", 409);
      return { candidate, target };
    };
    const { candidate, target } = checkPair();
    const sealed = await this.seal(target.item.id, await this.reveal(candidate.item.id, candidate.item.version, undefined, "rekey"));
    return this.store.transaction(() => {
      const pair = checkPair();
      pair.target.sealed = sealed;
      const current = pair.target.item;
      current.version++;
      current.updatedAt = new Date().toISOString();
      for (const link of current.links) {
        link.readers = link.readers.filter(r => !r.author);
        const source = pair.candidate.item.links[0];
        if (link.projectId === source.projectId && !link.shared) {
          for (const grant of source.readers) {
            if (!link.readers.some(r => sameReader(grant, r))) link.readers.push(grant);
          }
        }
      }
      this.store.save(pair.target, "rotate", "owner");
      this.store.remove(pair.candidate.item.id);
      return { saved: true, id: current.id };
    });
  }

  async mutate(m: LibraryMutation) {
    if (!m || typeof m !== "object" || (m.shared !== undefined && typeof m.shared !== "boolean")) {
      throw new LibraryError("资料操作参数无效，请刷新后重试。");
    }
    if (m.action === "rotate") return this.rotate(m);
    const create = m.action === "save" && m.id === undefined;
    const id = create ? randomUUID() : m.id;
    if (typeof id !== "string" || !id) throw new LibraryError("缺少资料标识，请刷新后重试。");
    if (m.projectId !== undefined && (typeof m.projectId !== "string" || !m.projectId)) {
      throw new LibraryError(projectRequired, "LIBRARY_PROJECT_REQUIRED", 400);
    }
    const data = m.action === "save" && m.input ? fields(m.input) : null;
    const replacement = data?.kind === "credential" && m.input?.secret ? await this.seal(id, m.input.secret) : null;
    return this.store.transaction(() => {
      const old = this.store.get(id);
      const intake = m.action === "accept" || m.action === "ignore";
      if (create) {
        if (old) throw new LibraryError(stale, "LIBRARY_STALE", 409);
      } else if (!old) {
        throw new LibraryError(notFound, "LIBRARY_NOT_FOUND", 404);
      } else if (!intake && old.item.version !== m.version) {
        throw new LibraryError(stale, "LIBRARY_STALE", 409);
      }
      const p = m.projectId ? this.project(m.projectId) : null;
      const link = old?.item.links.find(l => l.projectId === p?.projectId);
      const oldCredential = old?.item.kind === "credential";
      if (old && m.action !== "link") {
        if (!oldCredential) {
          if (!p) throw new LibraryError(projectRequired, "LIBRARY_PROJECT_REQUIRED", 400);
          if (!link) throw new LibraryError(projectForbidden, "LIBRARY_PROJECT_FORBIDDEN", 403);
        } else if (p && !link) {
          // Credentials are global, but a caller that names a project still needs that project's link.
          throw new LibraryError(projectForbidden, "LIBRARY_PROJECT_FORBIDDEN", 403);
        }
      }
      if (intake) {
        if (!old) throw new LibraryError(notFound, "LIBRARY_NOT_FOUND", 404);
        const desired = m.action === "accept" ? "active" : "ignored";
        if (old.item.state === desired) {
          // Lost responses and double clicks converge on the same state without another version/event.
          return { saved: true as const, id, state: desired, idempotent: true };
        }
        if (old.item.state !== "pending") {
          throw new LibraryError(stateConflictMessage(old.item.state), "LIBRARY_STATE_CONFLICT", 409);
        }
        if (old.item.version !== m.version) throw new LibraryError(stale, "LIBRARY_STALE", 409);
      }
      const record: LibraryRecord = old ?? {
        item: { id, version: 0, state: "active", source: "owner", sessionId: null, botId: null,
          updatedAt: "", links: [], kind: "note", title: "", environment: "", location: "", note: "", account: "" },
        stamp: null, sealed: null, identity: "",
      };
      const item = record.item;
      const credential = item.kind === "credential";
      switch (m.action) {
        case "save": {
          if (!data) throw new LibraryError("请填写完整的资料内容。");
          if (item.state !== "active") {
            throw new LibraryError("该资料当前状态不可编辑，请刷新后重试。", "LIBRARY_STATE_CONFLICT", 409);
          }
          if (old && item.kind !== data.kind) throw new LibraryError("资料类型不能修改。");
          if (!p && data.kind !== "credential") throw new LibraryError(projectRequired, "LIBRARY_PROJECT_REQUIRED", 400);
          if (create && p) {
            check(data.kind === "credential" || m.shared !== false, "普通资料对项目内全部成员可查阅，不能取消共享。");
            item.links.push({ projectId: p.projectId, name: p.name, readers: [],
              shared: data.kind === "credential" ? (m.shared ?? false) : true });
          } else if (link && m.shared !== undefined) {
            check(credential || m.shared, "普通资料对项目内全部成员可查阅，不能取消共享。");
            link.shared = m.shared;
          }
          if (data.kind === "credential") {
            check(!old || !p, "请在「密码与凭证」中编辑，修改会同步到所有关联项目。");
            check(!m.input?.ref && (replacement || record.sealed), "请输入密码或密钥。");
            if (replacement) {
              record.sealed = replacement;
              for (const l of item.links) l.readers = l.readers.filter(r => !r.author);
            }
          }
          if (m.input?.ref || item.ref) {
            const ref = m.input?.ref;
            if (!p || !ref || (item.ref && (item.ref.kind !== ref.kind || item.ref.id !== ref.id))) {
              throw new LibraryError("资料引用无效，请刷新后重试。");
            }
            const source = this.sources(p).find(s => s.kind === ref.kind && s.id === ref.id);
            if (!source) throw new LibraryError("来源不存在，请刷新或归档该引用。", "LIBRARY_SOURCE_INVALID", 409);
            check(data.kind === (source.kind === "vault" || source.kind === "memory" || source.kind === "project" ? "document" : source.kind));
            check(data.location === source.location, "请先换用来源的最新位置。");
            item.ref = { kind: source.kind, id: source.id };
            record.stamp = stamp(source);
            item.sourceRevision = revisionLabel(source);
          }
          Object.assign(item, data);
          record.identity = key(data);
          break;
        }
        case "accept":
        case "ignore":
          // State and version were validated above; only a real pending -> desired transition reaches here.
          item.state = m.action === "accept" ? "active" : "ignored";
          break;
        case "archive":
          if (item.state !== "active") {
            throw new LibraryError("只有在用资料可以归档。", "LIBRARY_STATE_CONFLICT", 409);
          }
          item.state = "archived";
          break;
        case "restore":
          if (item.state !== "archived" && item.state !== "ignored") {
            throw new LibraryError("只有已归档或已忽略的资料可以恢复。", "LIBRARY_STATE_CONFLICT", 409);
          }
          item.state = item.state === "ignored" ? "pending" : "active";
          break;
        case "share":
          if (!link) throw new LibraryError(projectForbidden, "LIBRARY_PROJECT_FORBIDDEN", 403);
          if (item.state !== "active") {
            throw new LibraryError("只有在用资料可以设置共享。", "LIBRARY_STATE_CONFLICT", 409);
          }
          if (typeof m.shared !== "boolean") throw new LibraryError("请选择是否允许项目内其他会话查阅。");
          check(credential || m.shared, "普通资料对项目内全部成员可查阅，不能取消共享。");
          link.shared = m.shared;
          link.readers = link.readers.filter(r => r.author);
          break;
        case "grant": {
          if (!p) throw new LibraryError(projectRequired, "LIBRARY_PROJECT_REQUIRED", 400);
          if (!link) throw new LibraryError(projectForbidden, "LIBRARY_PROJECT_FORBIDDEN", 403);
          if (item.state !== "active") {
            throw new LibraryError("该资料当前状态不可授权。", "LIBRARY_STATE_CONFLICT", 409);
          }
          if (!Array.isArray(m.readers)) throw new LibraryError("请选择可访问的成员。");
          check(credential, "只有凭据可以指定可访问的会话。");
          const members = this.members(p.projectId);
          if (m.readers.length > members.length) throw new LibraryError("成员列表无效，请刷新后重新选择。");
          const priorReaders = link.readers;
          link.readers = m.readers.map(reader => {
            const member = reader && members.find(x => sameReader(reader, x));
            check(member, "成员或会话已变更，请刷新后重新选择。");
            // The server-stored author mark is the only source of authorship: a client-supplied
            // `author` field is never trusted, and the marker survives a rebuild by full identity.
            const storedAuthor = priorReaders.some(r => r.author === true && sameReader(r, member));
            return { sessionUid: member.sessionUid, membershipId: member.membershipId, botId: member.botId,
              ...(storedAuthor ? { author: true } : {}) };
          });
          link.shared = false;
          break;
        }
        case "link":
          if (!credential) throw new LibraryError("只有凭据可以关联多个项目。");
          if (!p) throw new LibraryError(projectRequired, "LIBRARY_PROJECT_REQUIRED", 400);
          if (link) throw new LibraryError("该凭据已关联当前项目。", "LIBRARY_STATE_CONFLICT", 409);
          if (item.state !== "active") {
            throw new LibraryError("只有在用凭据可以关联项目。", "LIBRARY_STATE_CONFLICT", 409);
          }
          item.links.push({ projectId: p.projectId, name: p.name, readers: [], shared: m.shared ?? false });
          break;
        case "unlink":
          if (!credential) throw new LibraryError("只有凭据可以解除项目关联。");
          if (!p) throw new LibraryError(projectRequired, "LIBRARY_PROJECT_REQUIRED", 400);
          if (!link) throw new LibraryError(projectForbidden, "LIBRARY_PROJECT_FORBIDDEN", 403);
          item.links = item.links.filter(l => l !== link);
          break;
        case "delete":
          if (!credential) throw new LibraryError("只有凭据可以单独删除。");
          if (item.links.length) throw new LibraryError("请先解除全部项目引用。");
          this.store.remove(id);
          return { saved: true, id };
        default: throw new LibraryError("未知资料操作。");
      }
      if (item.state === "active" && ["save", "accept", "restore", "link"].includes(m.action)) {
        const scope = item.links.length ? item.links.map(l => l.projectId) : [undefined];
        for (const project of scope) {
          if (this.store.list(project).some(r => r.item.state === "active" && r.item.id !== id
            && (r.identity === record.identity || (item.ref && item.ref.id === r.item.ref?.id && item.ref.kind === r.item.ref?.kind)))) {
            throw new LibraryError(duplicate, "LIBRARY_DUPLICATE", 409);
          }
        }
      }
      item.version++;
      item.updatedAt = new Date().toISOString();
      this.store.save(record, m.action, "owner");
      if (m.action === "accept" || m.action === "ignore") {
        return { saved: true as const, id, state: item.state, idempotent: false };
      }
      return { saved: true as const, id };
    });
  }
}
