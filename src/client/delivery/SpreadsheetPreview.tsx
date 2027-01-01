/**
 * XLSX 多 sheet 表格预览：分镜表/台词表切换、冻结首行、列宽拖拽手柄、单元格批注。
 */
import { useEffect, useRef, useState, type ReactElement } from "react";
import { columnLetter } from "../delivery-logic/format.ts";
import { Feedback, useFeedback } from "../components/Feedback.tsx";
import type { Annotation, SheetData } from "./types.ts";

export interface SheetCellAnnotationInput {
  readonly kind: "point";
  readonly sheet: string;
  readonly cell: string;
  readonly body: string;
}

export interface SpreadsheetPreviewProps {
  readonly sheets: readonly SheetData[];
  readonly annotations?: readonly Annotation[];
  readonly onCreateAnnotation?: (input: SheetCellAnnotationInput) => Promise<unknown> | unknown;
  readonly compact?: boolean;
  readonly activeSheetName?: string;
  readonly onActiveSheetChange?: (name: string) => void;
}

export function SpreadsheetPreview(props: SpreadsheetPreviewProps): ReactElement {
  const sheets = props.sheets;
  const [internalActiveName, setInternalActiveName] = useState(sheets[0]?.name ?? "");
  const activeName = props.activeSheetName ?? internalActiveName;
  const changeSheet = (name: string): void => {
    setInternalActiveName(name);
    props.onActiveSheetChange?.(name);
  };
  const [widths, setWidths] = useState<Record<string, number>>({});
  const [selectedCell, setSelectedCell] = useState<{ r: number; c: number; ref: string } | null>(null);
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState<string | null>(null);
  const { notice, setNotice, error, setError } = useFeedback();

  const resizeRef = useRef<{ key: string; startX: number; startWidth: number } | null>(null);

  useEffect(() => {
    if (!sheets.some((s) => s.name === activeName)) {
      changeSheet(sheets[0]?.name ?? "");
      setSelectedCell(null);
    }
  }, [sheets, activeName]);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onMove = (e: MouseEvent): void => {
      const r = resizeRef.current;
      if (!r) return;
      const nextW = Math.max(80, Math.min(560, Math.round(r.startWidth + (e.clientX - r.startX))));
      setWidths((prev) => ({ ...prev, [r.key]: nextW }));
    };
    const onUp = (): void => {
      resizeRef.current = null;
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);

  const current: SheetData | undefined = sheets.find((s) => s.name === activeName) ?? sheets[0];
  if (!current) {
    return <div className="sf-dl-muted" style={{ padding: 16 }}>暂无表格数据</div>;
  }

  const widthFor = (colIdx: number): number => widths[`${current.name}:${colIdx}`] ?? 152;
  const annotatedCellRefs = new Set(
    (props.annotations ?? [])
      .filter((a) => a.sheet === current.name && a.cell)
      .map((a) => a.cell as string),
  );

  const handleSaveCell = async (): Promise<void> => {
    if (!selectedCell || !props.onCreateAnnotation || busy) return;
    const text = body.trim();
    if (!text) {
      setInvalid("请填写单元格修改意见");
      return;
    }
    setBusy(true);
    setInvalid(null);
    setError(null);
    setNotice(null);
    try {
      await props.onCreateAnnotation({
        kind: "point",
        sheet: current.name,
        cell: selectedCell.ref,
        body: text,
      });
      setBody("");
      setSelectedCell(null);
      setNotice("批注已保存");
    } catch (err) {
      setError({
        code: "ANNOTATION_SAVE_FAILED",
        message: err instanceof Error ? err.message : "单元格批注保存失败",
      });
    } finally {
      setBusy(false);
    }
  };

  const frozen = current.freezeFirstRow !== false;

  return (
    <div className="sf-dl-sheet-preview" data-testid="xlsx-preview" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div role="tablist" aria-label="表格工作表切换" style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {sheets.map((s) => {
          const active = s.name === current.name;
          return (
            <button
              key={s.name}
              type="button"
              role="tab"
              aria-selected={active}
              className="sf-btn sf-btn-sm"
              style={active ? { background: "var(--dl-accent-soft)", borderColor: "var(--sf-btn-primary-bg, var(--dl-accent))" } : undefined}
              data-testid={`sheet-tab-${s.name}`}
              onClick={() => {
                changeSheet(s.name);
                setSelectedCell(null);
                setInvalid(null);
                setError(null);
              }}
            >
              {s.name}
            </button>
          );
        })}
      </div>

      <div className="sf-dl-table-wrap" style={{ maxHeight: props.compact ? 260 : 430 }}>
        <table className="sf-dl-table" data-testid="xlsx-table" data-sheet={current.name}>
          <colgroup>
            {current.columns.map((col, c) => (
              <col key={`${col}-${c}`} data-testid={`col-width-${c}`} style={{ width: widthFor(c) }} />
            ))}
          </colgroup>
          <thead>
            <tr
              data-frozen={frozen ? "true" : "false"}
              data-testid="xlsx-header-row"
              style={frozen ? { position: "sticky", top: 0, zIndex: 3 } : undefined}
            >
              {current.columns.map((col, c) => (
                <th
                  key={`${col}-${c}`}
                  data-frozen={frozen ? "true" : "false"}
                  style={{ width: widthFor(c), minWidth: widthFor(c), maxWidth: widthFor(c), ...(frozen ? { position: "sticky", top: 0 } : {}) }}
                >
                  <span style={{ display: "inline-block", maxWidth: "calc(100% - 8px)", overflow: "hidden", textOverflow: "ellipsis", verticalAlign: "middle" }}>
                    {col}
                  </span>
                  <span
                    role="separator"
                    aria-label={`调整列宽 ${col}`}
                    data-testid={`col-resize-${c}`}
                    style={{
                      position: "absolute",
                      right: 0,
                      top: 0,
                      bottom: 0,
                      width: 8,
                      cursor: "col-resize",
                      userSelect: "none",
                    }}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      resizeRef.current = { key: `${current.name}:${c}`, startX: e.clientX, startWidth: widthFor(c) };
                    }}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                    }}
                  />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {current.rows.map((row, r) => (
              <tr key={`row-${r}`}>
                {current.columns.map((_col, c) => {
                  const ref = `${columnLetter(c)}${r + 2}`;
                  const isSelected = selectedCell?.r === r && selectedCell.c === c;
                  const hasNote = annotatedCellRefs.has(ref);
                  return (
                    <td
                      key={`cell-${r}-${c}`}
                      data-testid={`sheet-cell-${r}-${c}`}
                      data-cell-ref={ref}
                      data-has-annotation={hasNote ? "true" : "false"}
                      style={{
                        width: widthFor(c),
                        cursor: "pointer",
                        outline: isSelected ? "2px solid var(--dl-accent)" : undefined,
                        background: isSelected ? "var(--dl-accent-soft)" : hasNote ? "var(--dl-ok-soft)" : undefined,
                      }}
                      onClick={() => {
                        setSelectedCell({ r, c, ref });
                        setInvalid(null);
                        setError(null);
                      }}
                    >
                      {row[c] ?? ""}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {selectedCell ? (
        <div className="sf-dl-subpanel" data-testid="cell-annotation-form" style={{ padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontSize: 15, fontWeight: 600 }}>
            单元格批注：<span className="sf-dl-mono">{current.name} · {selectedCell.ref}</span>
            <span className="sf-dl-muted" style={{ marginLeft: 8, fontWeight: 400 }}>
              （原值：{current.rows[selectedCell.r]?.[selectedCell.c] ?? ""}）
            </span>
          </div>
          <textarea
            className="sf-dl-textarea"
            aria-label="单元格批注"
            placeholder="例如：这句台词语气再克制一些"
            value={body}
            onChange={(e) => setBody(e.target.value)}
            style={{ minHeight: 72, outline: "none" }}
          />
          {invalid ? <div className="sf-dl-notice-err" role="alert">{invalid}</div> : null}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <button type="button" className="sf-btn" onClick={() => setSelectedCell(null)}>
              取消
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              data-testid="save-cell-annotation"
              disabled={busy}
              onClick={() => void handleSaveCell()}
            >
              保存批注
            </button>
          </div>
        </div>
      ) : (
        <div className="sf-dl-muted">点击任意单元格即可针对该格留下批注；拖动表头右侧分隔条可调整列宽。</div>
      )}
      {notice ? <Feedback key={notice.id} tone="ok" message={notice.message} onDismiss={() => setNotice(null)} /> : null}
      {error ? (
        <Feedback
          key={error.code + error.message}
          tone="danger"
          code={error.code}
          message={error.message}
          onDismiss={() => setError(null)}
        />
      ) : null}
    </div>
  );
}
