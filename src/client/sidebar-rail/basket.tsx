/** Reference basket: hidden when empty; a compact sticky sentence when it has items; expandable. */
import { useState } from "react";
import type { SidebarRailStore } from "./store-types.ts";
import type { SidebarRailState } from "./state.ts";

const KIND_LABEL: Record<string, string> = { material: "资料", note: "便签", outcome: "成果", text: "文字" };

export interface BasketBarProps {
  store: SidebarRailStore;
  state: SidebarRailState;
}

export function BasketBar({ store, state }: BasketBarProps) {
  const basket = state.basket;
  const [target, setTarget] = useState<"current" | "seat">("current");
  const [targetUid, setTargetUid] = useState("");
  const [instruction, setInstruction] = useState("");
  const count = basket.items.length;
  if (count === 0) return null;

  const submit = (): void => {
    void store.deliverBasket({ target, ...(target === "seat" ? { targetSessionUid: targetUid } : {}), instruction });
  };
  const targetName = target === "seat"
    ? (basket.seatOptions.find(option => option.sessionUid === targetUid)?.name ?? (targetUid || "未选择目标会话"))
    : (state.context?.sessionTitle ?? "当前查看会话");

  return (
    <section className="sfr-basket" aria-label="引用篮">
      <div className="sfr-row">
        <button type="button" className="sfr-grow sfr-basket-toggle" aria-expanded={basket.open}
          onClick={() => store.setBasketOpen(!basket.open)}>已选 {count} 项 · 查看并投递</button>
        <button type="button" onClick={() => store.clearBasket()}>清空</button>
      </div>
      {basket.notice && <p className="sfr-notice">{basket.notice}</p>}
      {basket.open && (
        <div className="sfr-card">
          <div className="sfr-basket-list">
            {basket.items.map(item => (
              <div className="sfr-basket-item" key={item.key}>
                <span className="sfr-chip">{KIND_LABEL[item.kind] ?? item.kind}</span>
                <span className="sfr-grow">{item.label}</span>
                {item.deliveryId && <span className="sfr-muted">{item.deliveryId}</span>}
                <input aria-label={`引用备注-${item.key}`} placeholder="给这项加一句备注（可选）"
                  value={item.note ?? ""} onChange={event => store.updateBasketItemNote(item.key, event.target.value)} />
                <button type="button" onClick={() => store.removeFromBasket(item.key)}>移除</button>
              </div>
            ))}
          </div>
          <div className="sfr-actions">
            <button type="button" aria-pressed={target === "current"} onClick={() => setTarget("current")}>发给当前查看会话</button>
            <button type="button" aria-pressed={target === "seat"} onClick={() => { setTarget("seat"); void store.loadSeatOptions(); }}>转给其他席位</button>
          </div>
          {target === "seat" && (
            <div className="sfr-row">
              {basket.seatOptions.length > 0 && (
                <select aria-label="目标席位" value={targetUid} onChange={event => setTargetUid(event.target.value)}>
                  <option value="">请选择目标席位</option>
                  {basket.seatOptions.map(option => (
                    <option key={option.sessionUid} value={option.sessionUid}>
                      {option.name ?? option.hostSessionId ?? option.sessionUid}
                    </option>
                  ))}
                </select>
              )}
              <input aria-label="目标会话标识" placeholder="填同项目另一个会话的标识" value={targetUid}
                onChange={event => setTargetUid(event.target.value)} />
            </div>
          )}
          <p className="sfr-muted">将发给：{targetName}</p>
          <input aria-label="投递说明" placeholder="投递说明（可选）" value={instruction}
            onChange={event => setInstruction(event.target.value)} />
          <button type="button" disabled={basket.sending} onClick={submit}>
            {basket.sending ? "正在投递…" : "确认投递"}
          </button>
          {basket.error && <p className="sfr-error">{basket.error}</p>}
          {basket.lastResult && (
            <p className="sfr-notice">
              {basket.lastResult.state === "queued" ? "已加入对方队列" : basket.lastResult.message}
              （{basket.lastResult.itemCount} 项）{basket.lastResult.deduplicated ? "（已去重）" : ""}
            </p>
          )}
          {basket.lastResult?.skipped?.length ? (
            <p className="sfr-warn">已跳过 {basket.lastResult.skipped.length} 项：
              {basket.lastResult.skipped.map(item => `${item.index}. ${item.label}（${item.reason}）`).join("；")}</p>
          ) : null}
        </div>
      )}
    </section>
  );
}
