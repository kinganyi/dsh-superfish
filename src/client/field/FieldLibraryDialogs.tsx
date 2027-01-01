/**
 * Real dialogs for the 「项目资料」 lens (`src/client/field/FieldLibraryDialogs.tsx`).
 *
 * - `FieldLibraryEditorDialog`: controlled by a page-level draft (`SpaceLocalState.libraryEditor`)
 *   so an unsaved edit survives lens/space switches and the shared guard can protect it.
 *   Field rules mirror the real backend `library-service.ts`:
 *     · non-credential materials NEVER send `account` (backend: 「账号和密钥请保存到凭据库。」)
 *     · title + location are required unless kind === "note" (backend: 「请填写名称与位置。」)
 *     · referenced materials (`item.ref`) resend `input.ref` verbatim and lock `location`
 *       to the source's current location (backend: 「请先换用来源的最新位置。」)
 *     · only `state === "active"` materials are editable (backend rejects archived/ignored)
 * - `FieldLinkCredentialDialog`: metadata-only list of global credentials (`GET /library`
 *   without projectId) linked into this project via `{action:"link", projectId, id, version, shared:false}`.
 *   Plaintext secrets are never fetched or displayed. Credentials live in the global shelf
 *   only (top 「记忆 → 密码与凭证」); the empty state and guidance point there and expose
 *   `onOpenCredentials` as the single open entry (never the retired settings path).
 */
import { useCallback, useEffect, useState, type ReactElement } from "react";
import { SfButton, SfDialog, SfInput, SfSelect, SfTextarea } from "../components/ui/index.ts";
import { SfLockIcon } from "../components/ui/icons.ts";
import type { LibraryInput, LibraryItem, LibraryMutation } from "../../domain/library.ts";
import { fieldErrorText, getLibrarySnapshot, mutateLibrary } from "./fieldApi.ts";
import { formatDateTime, libraryKindLabel, libraryStateLabel } from "./fieldModel.ts";
import type { FieldLibraryEditorDraft } from "./types.ts";

export interface FieldLibraryEditorDialogProps {
  readonly draft: FieldLibraryEditorDraft;
  readonly sourceItem: LibraryItem | null;
  readonly projectName: string;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onPatch: (patch: Partial<FieldLibraryEditorDraft>) => void;
  readonly onClose: () => void;
  readonly onSubmit: () => void;
}

const NEW_KIND_OPTIONS: readonly { readonly value: string; readonly label: string }[] = [
  { value: "document", label: "文档" },
  { value: "artifact", label: "成果文件" },
  { value: "note", label: "便签" },
  { value: "workspace", label: "工作区" },
  { value: "service", label: "服务" },
  { value: "machine", label: "主机" },
  { value: "dependency", label: "依赖" },
];

export function FieldLibraryEditorDialog(props: FieldLibraryEditorDialogProps): ReactElement {
  const { draft, sourceItem, busy, error } = props;
  const editing = draft.mode === "edit";
  const lockedLocation =
    editing && sourceItem?.ref ? (sourceItem.currentLocation ?? sourceItem.location ?? draft.location) : null;
  const refMissing = Boolean(editing && sourceItem?.ref && sourceItem.refState === "missing");
  const needsLocation = draft.kind !== "note" && draft.kind !== "credential";
  const submitDisabled = busy || refMissing;

  const close = useCallback((): void => {
    if (busy) return;
    props.onClose();
  }, [busy, props]);

  return (
    <SfDialog
      open
      title={editing ? "编辑资料" : "新增项目资料"}
      subtitle={props.projectName}
      width={620}
      layoutKind="editor"
      onClose={close}
      onRequestClose={() => !busy}
      panelStyle={{ maxHeight: "min(860px, 88vh)" }}
      footer={
        <>
          <SfButton variant="secondary" disabled={busy} onClick={close}>
            取消
          </SfButton>
          <SfButton variant="primary" loading={busy} disabled={submitDisabled} onClick={props.onSubmit}>
            {editing ? "保存修改" : "保存资料"}
          </SfButton>
        </>
      }
    >
      <form
        className="sf-field-dialog-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!submitDisabled) props.onSubmit();
        }}
      >
        {editing ? (
          <div className="sf-field-soft-card">
            <span className="sf-field-label">资料类型</span>
            <span>
              {libraryKindLabel(draft.kind)}（类型创建后不可修改，当前第 v{sourceItem?.version ?? "?"} 版）
            </span>
          </div>
        ) : (
          <div className="sf-field-form-field">
            <span className="sf-field-label">资料类型</span>
            <SfSelect
              value={draft.kind}
              options={NEW_KIND_OPTIONS}
              onChange={(value) => props.onPatch({ kind: value })}
              ariaLabel="资料类型"
              disabled={busy}
            />
          </div>
        )}

        <div className="sf-field-form-field">
          <label className="sf-field-label" htmlFor="field-lib-editor-title">
            资料标题（必填）
          </label>
          <SfInput
            id="field-lib-editor-title"
            aria-label="资料标题"
            value={draft.title}
            maxLength={120}
            disabled={busy}
            placeholder="比如：第三集分镜脚本"
            onChange={(event) => props.onPatch({ title: event.target.value })}
          />
        </div>

        <div className="sf-field-form-field">
          <label className="sf-field-label" htmlFor="field-lib-editor-location">
            位置或链接{needsLocation ? "（必填）" : "（便签可留空）"}
          </label>
          <SfInput
            id="field-lib-editor-location"
            aria-label="位置或链接"
            value={lockedLocation ?? draft.location}
            disabled={busy || lockedLocation !== null}
            readOnly={lockedLocation !== null}
            placeholder={needsLocation ? "网址、文件路径或工作区位置" : "便签可以只写标题和内容，位置可留空"}
            onChange={(event) => props.onPatch({ location: event.target.value })}
          />
          {lockedLocation !== null ? (
            <span className="sf-field-hint">
              这是引用来源的资料：位置随来源核对（当前为「{lockedLocation}」），保存时会原样回传来源引用；如需换用来源的新位置，请先在来源页完成核对。
            </span>
          ) : null}
        </div>

        <div className="sf-field-form-field">
          <label className="sf-field-label" htmlFor="field-lib-editor-env">
            环境（可选）
          </label>
          <SfInput
            id="field-lib-editor-env"
            aria-label="环境"
            value={draft.environment}
            disabled={busy}
            placeholder="比如：正式、预发、本机"
            onChange={(event) => props.onPatch({ environment: event.target.value })}
          />
        </div>

        <div className="sf-field-form-field">
          <label className="sf-field-label" htmlFor="field-lib-editor-note">
            说明（可选）
          </label>
          <SfTextarea
            id="field-lib-editor-note"
            aria-label="说明"
            value={draft.note}
            rows={3}
            maxAutoHeight={140}
            disabled={busy}
            placeholder="这份资料是什么、怎么用"
            onChange={(event) => props.onPatch({ note: event.target.value })}
          />
        </div>

        <span className="sf-field-hint">
          这里只保存资料的名称、位置与说明；账号、密码、密钥等凭据请到顶部「记忆 → 密码与凭证」管理，不要填在资料里。
        </span>

        {refMissing ? (
          <div className="sf-field-alert" role="alert">
            这份资料的引用来源已缺失，无法继续保存修改；可以关闭后归档它，或到来源页恢复来源后再编辑。
          </div>
        ) : null}

        {error ? (
          <div className="sf-field-alert" role="alert" data-testid="field-library-editor-error">
            {error}
          </div>
        ) : null}
      </form>
    </SfDialog>
  );
}

export interface FieldLinkCredentialDialogProps {
  readonly projectId: string;
  readonly projectName: string;
  /** 打开全局凭据库（顶部「记忆」→「密码与凭证」）；缺省时仅保留文案指引，绝不跳旧设置。 */
  readonly onOpenCredentials?: () => void;
  readonly onClose: () => void;
  readonly onLinked: (credentialId: string) => void | Promise<void>;
}

export function FieldLinkCredentialDialog(props: FieldLinkCredentialDialogProps): ReactElement {
  const [creds, setCreds] = useState<LibraryItem[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [doneId, setDoneId] = useState<string | null>(null);
  const empty = creds !== null && creds.length === 0;

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setLoadError(null);
    try {
      // No projectId → the global credential shelf (metadata only; never a plaintext secret).
      const snap = await getLibrarySnapshot();
      setCreds(snap.items.filter((item) => item.kind === "credential" && item.state === "active"));
    } catch (cause) {
      setLoadError(fieldErrorText(cause));
      setCreds(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const linkOne = async (item: LibraryItem): Promise<void> => {
    if (busyId) return;
    setBusyId(item.id);
    setActionError(null);
    setDoneId(null);
    try {
      await mutateLibrary({
        action: "link",
        projectId: props.projectId,
        id: item.id,
        version: item.version,
        shared: false,
      });
      setDoneId(item.id);
      await props.onLinked(item.id);
      await load();
    } catch (cause) {
      setActionError(fieldErrorText(cause));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <SfDialog
      open
      title="关联已有凭据"
      subtitle={`把全局凭据关联到「${props.projectName}」现场（只显示名称与元信息，不显示明文）`}
      width={640}
      layoutKind="picker"
      onClose={() => {
        if (!busyId) props.onClose();
      }}
      onRequestClose={() => !busyId}
      panelStyle={{ maxHeight: "min(860px, 88vh)" }}
      footer={
        <>
          {!empty && props.onOpenCredentials ? (
            <SfButton
              variant="secondary"
              disabled={busyId !== null}
              icon={<SfLockIcon size={15} strokeWidth={1.5} />}
              onClick={() => props.onOpenCredentials?.()}
            >
              打开密码与凭证
            </SfButton>
          ) : null}
          <SfButton variant="secondary" disabled={busyId !== null} onClick={props.onClose}>
            完成
          </SfButton>
        </>
      }
    >
      <div className="sf-field-dialog-form">
        {loading && creds === null ? <p className="sf-field-dialog-meta">正在读取全局凭据列表…</p> : null}
        {loadError ? (
          <div className="sf-field-alert" role="alert">
            <span>凭据列表没有读取成功：{loadError}</span>
            <SfButton size="sm" variant="secondary" onClick={() => void load()}>
              重试
            </SfButton>
          </div>
        ) : null}
        {doneId ? (
          <div className="sf-field-ok" role="status">
            已把这个凭据关联到本现场（尚未授权给任何会话）。
          </div>
        ) : null}
        {actionError ? (
          <div className="sf-field-alert" role="alert" data-testid="field-link-credential-error">
            {actionError}
          </div>
        ) : null}
        {creds && creds.length === 0 ? (
          <div className="sf-field-cred-empty" data-testid="field-link-credential-empty">
            <p className="sf-field-dialog-meta">
              全局凭据库里还没有可关联的凭据。请先到顶部「记忆 → 密码与凭证」新建凭据，再回来关联到本现场。
            </p>
            {props.onOpenCredentials ? (
              <SfButton
                size="sm"
                variant="secondary"
                icon={<SfLockIcon size={15} strokeWidth={1.5} />}
                onClick={() => props.onOpenCredentials?.()}
              >
                打开密码与凭证
              </SfButton>
            ) : null}
          </div>
        ) : null}
        {creds && creds.length > 0 ? (
          <div className="sf-field-dialog-list">
            {creds.map((item) => {
              const alreadyLinked = item.links.some((link) => link.projectId === props.projectId);
              return (
                <div key={item.id} className="sf-field-dialog-row">
                  <div className="sf-field-dialog-info">
                    <span className="sf-field-dialog-name">{item.title}</span>
                    <span className="sf-field-dialog-meta">
                      {libraryKindLabel(item.kind)} · {libraryStateLabel(item.state)} · 账号：{item.account || "未填写"} · 更新于{" "}
                      {formatDateTime(item.updatedAt)}
                    </span>
                  </div>
                  <SfButton
                    size="sm"
                    variant="secondary"
                    disabled={alreadyLinked || busyId !== null}
                    loading={busyId === item.id}
                    onClick={() => void linkOne(item)}
                  >
                    {alreadyLinked ? "已关联本现场" : "关联到本现场"}
                  </SfButton>
                </div>
              );
            })}
          </div>
        ) : null}
        <span className="sf-field-hint">
          关联只是把凭据挂到本现场的资料目录里，本现场只登记引用、按会话授权并记录读取审计；要把凭据授权给某个会话使用，请回到「项目资料」打开该凭据后选择授权会话。新建、更换或查看明文请到顶部「记忆 → 密码与凭证」。
        </span>
      </div>
    </SfDialog>
  );
}

/** Build the save payload; exported for unit tests of the backend-aligned field rules. */
export function buildLibrarySavePayload(
  draft: FieldLibraryEditorDraft,
  sourceItem: LibraryItem | null,
): { readonly input: LibraryInput } | { readonly error: string } {
  const title = draft.title.trim();
  if (!title) return { error: "请填写资料标题。" };
  const needsLocation = draft.kind !== "note" && draft.kind !== "credential";
  const referenced = draft.mode === "edit" && sourceItem?.ref ? sourceItem.ref : null;
  const location = referenced ? (sourceItem?.currentLocation ?? sourceItem?.location ?? draft.location).trim() : draft.location.trim();
  if (needsLocation && !location) return { error: "请填写资料的位置或链接（便签可以留空）。" };
  if (referenced && sourceItem?.refState === "missing") {
    return { error: "这份资料的引用来源已缺失，无法继续保存修改。" };
  }
  const input: LibraryInput = {
    kind: draft.kind as LibraryInput["kind"],
    title,
    ...(location ? { location } : {}),
    ...(draft.note.trim() ? { note: draft.note.trim() } : {}),
    ...(draft.environment.trim() ? { environment: draft.environment.trim() } : {}),
    ...(referenced ? { ref: referenced } : {}),
  };
  return { input };
}
