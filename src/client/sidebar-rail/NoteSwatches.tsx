/** 便签八色色块（radiogroup）：可见色块 + 非颜色选中标志（勾选/轮廓）+ 方向键/Home/End 键盘 + 读屏名称。 */
import { useRef, type CSSProperties, type KeyboardEvent } from "react";
import type { RailNoteColor } from "../../shared/sidebar-rail-contract.ts";
import { NOTE_SWATCHES, normalizeNoteColor } from "./noteSwatches.ts";

export interface NoteSwatchesProps {
  value: RailNoteColor | null | undefined;
  onChange: (color: RailNoteColor) => void;
  label: string;
  disabled?: boolean;
}

export function NoteSwatches({ value, onChange, label, disabled = false }: NoteSwatchesProps) {
  const selected = normalizeNoteColor(value);
  const buttonsRef = useRef<Array<HTMLButtonElement | null>>([]);
  const selectedIndex = Math.max(0, NOTE_SWATCHES.findIndex(swatch => swatch.key === selected));

  const selectAt = (index: number): void => {
    const count = NOTE_SWATCHES.length;
    const wrapped = ((index % count) + count) % count;
    const swatch = NOTE_SWATCHES[wrapped]!;
    onChange(swatch.key);
    buttonsRef.current[wrapped]?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    if (event.nativeEvent.isComposing) return;
    const key = event.key;
    if (key === "ArrowRight" || key === "ArrowDown") { event.preventDefault(); selectAt(index + 1); return; }
    if (key === "ArrowLeft" || key === "ArrowUp") { event.preventDefault(); selectAt(index - 1); return; }
    if (key === "Home") { event.preventDefault(); selectAt(0); return; }
    if (key === "End") { event.preventDefault(); selectAt(NOTE_SWATCHES.length - 1); return; }
    if (key === " " || key === "Enter") {
      // 原生 button 也会触发 click；这里显式选中以兼容静态/键盘事件测试，重复选择幂等。
      event.preventDefault();
      onChange(NOTE_SWATCHES[index]!.key);
    }
  };

  return (
    <div className="sfr-note-swatches" role="radiogroup" aria-label={label} aria-orientation="horizontal">
        {NOTE_SWATCHES.map((swatch, index) => {
          const checked = swatch.key === selected;
          return (
            <button
              key={swatch.key}
              ref={node => { buttonsRef.current[index] = node; }}
              type="button"
              role="radio"
              aria-checked={checked}
              aria-label={`${swatch.label}色`}
              title={`${swatch.label}色`}
              tabIndex={checked ? 0 : -1}
              data-color={swatch.key}
              data-selected={checked ? "true" : "false"}
              className={`sfr-note-swatch${checked ? " is-selected" : ""}`}
              disabled={disabled}
              style={{ "--sfr-swatch-state": checked ? "selected" : "idle" } as CSSProperties}
              onClick={() => { if (!disabled) onChange(swatch.key); }}
              onKeyDown={event => handleKeyDown(event, index)}
            >
              <span className="sfr-note-swatch-tile" aria-hidden="true">
                {checked && (
                  <svg className="sfr-note-swatch-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
                    <path d="M5 12.5l4.5 4.5L19 7.5" />
                  </svg>
                )}
              </span>
            </button>
          );
        })}
    </div>
  );
}
