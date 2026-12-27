/**
 * LibraryManagerModal — controlled XL wrapper around the original 2.11.2 LibraryBrowser.
 * Every caller renders it locally with its own open state (no global host, never double dialogs).
 */
import { SfDialog } from "../components/ui/SfDialog.tsx";
import { LibraryBrowser } from "../pages/projects/ProjectLibrary.tsx";
import { getLibraryStore } from "./store.ts";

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
  if (!open || !projectId) return null;
  const close = (): void => {
    // The sidebar reads library-core/store.ts; the modal reads the original /library fetch.
    // Refreshing on close keeps the two views consistent without a second polling path.
    void getLibraryStore(projectId).refresh();
    onClose();
  };
  return (
    <SfDialog
      open
      title="项目资料"
      subtitle={projectName}
      width="min(1180px,94vw)"
      panelStyle={{ maxHeight: "min(860px, 88vh)" }}
      dismissOnBackdrop={false}
      onClose={close}
      className="sf-library-v3-modal"
      panelClassName="sf-library-v3-modal-panel"
    >
      <LibraryBrowser
        projectId={projectId}
        projectName={projectName}
        itemId={itemId}
        autoOpenNew={initialNew}
        onClose={close}
        onCredential={props.onCredential}
        openSession={props.openSession}
      />
    </SfDialog>
  );
}
