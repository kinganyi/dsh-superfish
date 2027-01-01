/**
 * ReceiptList — natural-language rows for real partner injection receipts.
 * Loaded from GET /w3/partner/bots/:botId/injection-receipt (memory-level
 * injection ledger); shows an honest empty state when nothing was recorded.
 */
import type { ReactElement } from "react";
import type { ReceiptRow } from "./livePartnersTypes.ts";
import { RECEIPT_STATUS_LABEL } from "./model.ts";

export interface ReceiptListProps {
  readonly receipts: readonly ReceiptRow[];
}

export function ReceiptList(props: ReceiptListProps): ReactElement {
  return (
    <div className="sfp-receipt-list" data-testid="receipt-list">
      <p className="sfp-panel-note">记忆条目注入记录</p>
      {props.receipts.length === 0 ? (
        <div className="sfp-empty sfp-empty-compact" data-testid="receipts-empty">
          还没有注入记录
        </div>
      ) : (
        props.receipts.map((receipt) => (
          <article key={receipt.id} className="sfp-receipt-row" data-status={receipt.status}>
            <div className="sfp-receipt-head">
              <span className="sfp-receipt-session">{receipt.session}</span>
              <span className="sfp-receipt-status" data-status={receipt.status}>
                {RECEIPT_STATUS_LABEL[receipt.status]}
              </span>
            </div>
            <div className="sfp-receipt-time">{receipt.time}</div>
            <p className="sfp-receipt-detail">{receipt.detail}</p>
          </article>
        ))
      )}
    </div>
  );
}
