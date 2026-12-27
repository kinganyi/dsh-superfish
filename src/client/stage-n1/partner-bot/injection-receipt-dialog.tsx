import { useEffect, useState } from "react";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import type { W3InjectionReceipt, W3PartnerClient } from "./w3-partner-client.ts";

export function InjectionReceiptDialog({ open, botId, client, onClose }: {
  open: boolean;
  botId: string;
  client: W3PartnerClient;
  onClose: () => void;
}) {
  const [sessionUid, setSessionUid] = useState("");
  const [data, setData] = useState<W3InjectionReceipt | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setStatus("loading");
    setError(null);
    client.getInjectionReceipt(botId, sessionUid ? { sessionUid } : {})
      .then((next) => { if (!cancelled) { setData(next); setStatus("ready"); } })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setStatus("failed");
          setError(cause instanceof Error && cause.message ? cause.message : "注入回执读取失败，请重试");
        }
      });
    return () => { cancelled = true; };
  }, [open, botId, client, sessionUid, nonce]);

  useEffect(() => { if (!open) { setSessionUid(""); setData(null); setStatus("loading"); } }, [open]);

  return <SfDialog open={open} title="本轮实际注入回执 · 家底来源" width={860} onClose={onClose}
    footer={<div style={{ display: "flex", gap: 8 }}>
      <button type="button" onClick={() => setNonce((n) => n + 1)} disabled={status === "loading"}>刷新注入回执</button>
      <button type="button" onClick={onClose}>关闭</button>
    </div>}>
    <div style={{ display: "flex", flexDirection: "column", gap: 12, fontSize: 15 }}>
      <p style={{ fontSize: 15, margin: 0 }}>
        数据分两块，请分开看：上方「真实注入记录」是发生过的流水；下方「当前生效注入配置」是实时读取的当前配置来源，不是上一轮实测快照。
      </p>
      <label style={{ fontSize: 15, display: "flex", gap: 8, alignItems: "center" }} htmlFor="w3-ir-session">
        按会话筛选
        <select id="w3-ir-session" aria-label="按会话筛选" value={sessionUid} onChange={(e) => setSessionUid(e.currentTarget.value)}
          style={{ fontSize: 15 }}>
          <option value="">全部会话</option>
          {(data?.sessions ?? []).map((session) =>
            <option key={session.sessionUid} value={session.sessionUid}>
              {session.title}{session.projectName ? ` · ${session.projectName}` : ""}
            </option>)}
        </select>
      </label>
      {status === "loading" && <p role="status" style={{ fontSize: 15 }}>正在读取注入回执…</p>}
      {status === "failed" && <div role="alert" className="n1e-error" style={{ fontSize: 15 }}>
        {error ?? "注入回执读取失败"}
        <button type="button" onClick={() => setNonce((n) => n + 1)}>重试读取注入回执</button>
      </div>}
      {status === "ready" && data && <>
        <section aria-label="真实注入记录" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <h4 style={{ fontSize: 18, margin: 0 }}>{data.ledger.label}</h4>
          <p className="n1e-note" style={{ fontSize: 15, margin: 0 }}>{data.ledger.note}</p>
          <p style={{ fontSize: 15, margin: 0 }}>共 {data.ledger.totalRows} 条记录 · {data.ledger.totalBatches} 次装配{data.ledger.truncated ? "（仅显示最近一部分）" : ""}</p>
          {data.ledger.batches.length === 0
            ? <p className="n1e-empty" style={{ fontSize: 15 }}>还没有记忆注入流水记录。</p>
            : data.ledger.batches.map((batch) =>
              <article key={batch.traceId} className="n1e-item" style={{ fontSize: 15 }}>
                <div className="n1e-item-head">
                  <strong>{batch.ts}</strong>
                  <span className="n1e-kind">会话 {batch.sessionUid ?? "未记录"} · 记忆 {batch.entries.length} 条</span>
                </div>
                <ul style={{ margin: "4px 0", paddingLeft: 20, fontSize: 15 }}>
                  {batch.entries.map((entry) => <li key={entry.entryId}>
                    {entry.title}（{entry.kindLabel}） {entry.excerpt}
                  </li>)}
                </ul>
              </article>)}
        </section>
        <section aria-label="当前生效注入配置" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <h4 style={{ fontSize: 18, margin: 0 }}>{data.configured.label}</h4>
          <p className="n1e-note" style={{ fontSize: 15, margin: 0 }}>{data.configured.note}</p>
          {data.configured.sources.map((source) =>
            <div key={source.key} className="n1e-draft" style={{ fontSize: 15 }}>
              <p className="n1e-draft-line" style={{ fontSize: 15, fontWeight: 600 }}>{source.label}：{source.detail}</p>
              {source.items.length > 0 && <ul style={{ margin: "4px 0", paddingLeft: 20, fontSize: 15 }}>
                {source.items.map((item, index) => <li key={index}>{item}</li>)}
              </ul>}
            </div>)}
          {data.configured.notes.map((note, index) => <p key={index} className="n1e-note" style={{ fontSize: 15, margin: 0 }}>{note}</p>)}
        </section>
        <p className="n1e-note" style={{ fontSize: 15, margin: 0 }}>读取时间：{data.generatedAt}</p>
      </>}
    </div>
  </SfDialog>;
}
