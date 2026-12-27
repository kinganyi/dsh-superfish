import { useState } from "react";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import type { W3PartnerClient, W3PartnerCreateResult } from "./w3-partner-client.ts";

export function W3PartnerCreateDialog({ open, client, onClose, onCreated }: {
  open: boolean;
  client: W3PartnerClient;
  onClose: () => void;
  onCreated: (result: W3PartnerCreateResult) => void;
}) {
  const [name, setName] = useState("");
  const [responsibility, setResponsibility] = useState("");
  const [avatarUrl, setAvatarUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    if (busy) return;
    if (!name.trim() || !responsibility.trim()) { setError("请填写伙伴名字和一句话职责"); return; }
    setBusy(true);
    setError(null);
    try {
      const created = await client.createPartner({
        name: name.trim(),
        responsibility: responsibility.trim(),
        ...(avatarUrl.trim() ? { avatarUrl: avatarUrl.trim() } : {}),
      });
      onCreated(created);
      setName("");
      setResponsibility("");
      setAvatarUrl("");
      onClose();
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : "创建失败，请重试");
    } finally {
      setBusy(false);
    }
  }

  return <SfDialog open={open} title="新建伙伴" width={860} onClose={onClose}
    footer={<div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
      <button type="button" onClick={onClose} disabled={busy}>取消</button>
      <button type="button" className="n1e-primary" data-testid="w3-partner-create-submit" onClick={() => void submit()} disabled={busy}>
        {busy ? "正在创建…" : "创建伙伴"}
      </button>
    </div>}>
    <div style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: 15 }}>
      <p style={{ fontSize: 15, margin: 0 }}>只填名字和一句话职责，就能建好一位伙伴；建好后可以在它的资料里继续补简介与头像。</p>
      <label style={{ fontSize: 15 }} htmlFor="w3-partner-new-name">伙伴名字</label>
      <input id="w3-partner-new-name" aria-label="伙伴名字" value={name} placeholder="例如：封面设计师阿蓝"
        onChange={(event) => setName(event.target.value)}
        style={{ fontSize: 15, border: "1px solid var(--sf-border,#cbd5e1)", borderRadius: 6, padding: "8px 10px" }} />
      <label style={{ fontSize: 15 }} htmlFor="w3-partner-new-responsibility">一句话职责</label>
      <input id="w3-partner-new-responsibility" aria-label="一句话职责" value={responsibility} placeholder="例如：负责第 3 集宣传海报与封面图设计"
        onChange={(event) => setResponsibility(event.target.value)}
        style={{ fontSize: 15, border: "1px solid var(--sf-border,#cbd5e1)", borderRadius: 6, padding: "8px 10px" }} />
      <label style={{ fontSize: 15 }} htmlFor="w3-partner-new-avatar">头像地址（可选）</label>
      <input id="w3-partner-new-avatar" aria-label="头像地址（可选）" value={avatarUrl} placeholder="https://… 或 data:image/…"
        onChange={(event) => setAvatarUrl(event.target.value)}
        style={{ fontSize: 15, border: "1px solid var(--sf-border,#cbd5e1)", borderRadius: 6, padding: "8px 10px" }} />
      {error && <p role="alert" style={{ fontSize: 15, color: "var(--n1b-danger,#b91c1c)" }}>{error}</p>}
    </div>
  </SfDialog>;
}
