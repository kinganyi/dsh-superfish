/**
 * LibraryManagerModal — controlled compact manager-dialog wrapper around the original 2.11.2 LibraryBrowser.
 * Every caller renders it locally with its own open state (no global host, never double dialogs).
 *
 * S02: LibraryBrowser owns the single SfDialog (list ↔ editor inline views share its header/footer),
 * so opening "新增资料" no longer stacks a second non-portal modal and the save button stays pinned.
 */
import { LibraryBrowser } from "../pages/projects/ProjectLibrary.tsx";
import { getLibraryStore } from "./store.ts";
import { useSuperfishNavigator } from "../platform/navigator.ts";

export interface LibraryManagerModalProps {
  readonly open: boolean;
  readonly projectId: string;
  readonly projectName?: string;
  /** Pre-select this item in the browser. */
  readonly itemId?: string;
  /** Open the new-item editor as soon as the browser is ready. */
  readonly initialNew?: boolean;
  readonly onClose: () => void;
  readonly onCredential?: (id: string) => void;
  readonly openSession?: (sessionId: string) => void;
}

export function LibraryManagerModal(props: LibraryManagerModalProps) {
  const { open, projectId, projectName, itemId, initialNew, onClose } = props;
  const navigator = useSuperfishNavigator();
  if (!open || !projectId) return null;
  const close = (): void => {
    // The sidebar reads library-core/store.ts; the modal reads the original /library fetch.
    // Refreshing on close keeps the two views consistent without a second polling path.
    void getLibraryStore(projectId).refresh();
    onClose();
  };
  // 项目凭据的管理（改值/归档/明文）只属于「记忆 → 密码与凭证」。调用方未接管时走既有导航映射
  // （settings/storage/credential-library → knowledge/credentials，见 soulNavMapper），不新造路由；
  // LibraryBrowser 在触发 onCredential 前已调用 close()，这里只负责导航。
  const credentialTarget = props.onCredential ?? ((): void => {
    navigator.navigate({ type: "settings", section: "storage", anchor: "credential-library" });
  });
  return (
    <LibraryBrowser
      inModal
      dialog={{
        title: "项目资料",
        width: "min(900px, calc(100vw - 120px))",
        className: "sf-library-v3-modal",
        panelClassName: "sf-library-v3-modal-panel",
        onClose: close,
      }}
      projectId={projectId}
      projectName={projectName}
      itemId={itemId}
      autoOpenNew={initialNew}
      onClose={close}
      onCredential={credentialTarget}
      openSession={props.openSession}
    />
  );
}
