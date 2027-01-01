/**
 * Production wrapper for the `conversation.session.panel.section` slot entry.
 *
 * The host gives us its own `sessionId`; the context card API needs a SuperFish session uid.
 * The wrapper resolves the host id through the real n1 project session bindings first and
 * shows a neutral "not bound" state when there is no binding — it never renders the sample
 * context card defaults. State is reset (and stale promises ignored) on every session switch.
 */
import { useEffect, useState, type ReactElement } from "react";
import { SfLoading } from "../components/SfLoading.tsx";
import { ContextCard } from "../surface-dsh/ContextCard.tsx";
import { loadNativeContextCard, type NativeSessionLink } from "./sessionLink.ts";

export interface SessionContextCardSlotProps {
  readonly sessionId?: string;
  readonly className?: string;
}

type SlotState =
  | { readonly kind: "loading" }
  | { readonly kind: "unbound" }
  | { readonly kind: "error" }
  | { readonly kind: "ready"; readonly link: NativeSessionLink };

const CARD_STYLE = { fontSize: 15 } as const;

export function SessionContextCardSlot(props: SessionContextCardSlotProps): ReactElement {
  const hostSessionId = typeof props.sessionId === "string" ? props.sessionId : "";
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<SlotState>({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    setState({ kind: "loading" });
    if (!hostSessionId) {
      setState({ kind: "unbound" });
      return;
    }
    loadNativeContextCard(hostSessionId)
      .then((link) => {
        if (cancelled) return;
        setState(link ? { kind: "ready", link } : { kind: "unbound" });
      })
      .catch(() => {
        if (!cancelled) setState({ kind: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [hostSessionId, attempt]);

  const retry = (): void => setAttempt((n) => n + 1);

  if (state.kind === "loading") {
    return (
      <section data-testid="session-context-card-slot" className={props.className} style={CARD_STYLE}>
        <p data-testid="session-context-card-loading" style={{ margin: 0, fontSize: 15 }}>
          <SfLoading label="正在读取会话上下文…" variant="inline" />
        </p>
      </section>
    );
  }

  if (state.kind === "unbound") {
    return (
      <section data-testid="session-context-card-slot" className={props.className} style={CARD_STYLE}>
        <p data-testid="session-context-card-unbound" style={{ margin: 0, fontSize: 15 }}>
          当前会话尚未绑定项目伙伴信息
        </p>
        <p style={{ margin: "4px 0", fontSize: 15, color: "var(--dsw-alias-label-secondary)" }}>
           绑定项目后，这里会显示所属项目、分组与同项目伙伴。
        </p>
        <button type="button" data-testid="session-context-card-retry" onClick={retry} style={{ fontSize: 15 }}>
          重新检查
        </button>
      </section>
    );
  }

  if (state.kind === "error") {
    return (
      <section data-testid="session-context-card-slot" className={props.className} style={CARD_STYLE}>
        <p data-testid="session-context-card-error" style={{ margin: 0, fontSize: 15 }}>
          会话上下文读取失败，请稍后再试
        </p>
        <button type="button" data-testid="session-context-card-retry" onClick={retry} style={{ fontSize: 15 }}>
          重新读取
        </button>
      </section>
    );
  }

  return (
    <div data-testid="session-context-card-slot" className={props.className} style={CARD_STYLE}>
      <ContextCard
        sessionUid={state.link.sessionUid}
        sessionTitle={state.link.data.sessionTitle ?? ""}
        initialData={state.link.data}
      />
    </div>
  );
}
