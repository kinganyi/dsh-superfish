import type { CSSProperties, ReactNode } from 'react';

export interface SpectateMarkdownProps {
  readonly text: string;
  readonly tone?: 'primary' | 'secondary';
  readonly maxLines?: number;
}

const FONT_SIZE = 15;
const PRIMARY_COLOR = '#EDF1F7';
const SECONDARY_COLOR = '#B9C4D0';
const HEADING_COLOR = '#F8FAFD';
const STRONG_PRIMARY_COLOR = '#FFFFFF';
const STRONG_SECONDARY_COLOR = '#F0F4FA';

const rootStyle: CSSProperties = {
  fontSize: FONT_SIZE,
  lineHeight: 1.68,
  overflowWrap: 'anywhere',
  minWidth: 0,
};

function inlineRegex(): RegExp {
  return /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|\[([^\]]+)\]\(([^)]+)\)|`([^`]+)`|\[\[([^\]|]+)(?:\|([^\]]+))?\]\]|(\*\*|__)(.+?)\8|~~([^~]+)~~|(?<![A-Za-z0-9_*])\*([^*\n]+)\*(?![A-Za-z0-9_*])|(?<![A-Za-z0-9_*])_([^_\n]+)_(?![A-Za-z0-9_*])/g;
}

function renderInline(source: string, keyPrefix: string, strongColor: string): ReactNode[] {
  const output: ReactNode[] = [];
  const regex = inlineRegex();
  let cursor = 0;
  let index = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(source)) !== null) {
    if (match.index > cursor) output.push(source.slice(cursor, match.index));
    const key = `${keyPrefix}-${index++}`;
    if (match[1] !== undefined) {
      const alt = match[1].trim();
      output.push(
        <span key={key} style={{ color: SECONDARY_COLOR, fontSize: FONT_SIZE }}>
          {alt ? `[图片：${alt}]` : '[图片]'}
        </span>,
      );
    } else if (match[3] !== undefined) {
      output.push(
        <span key={key} style={{ color: '#8CC8FF', fontSize: FONT_SIZE }}>
          {renderInline(match[3], `${key}-link`, strongColor)}
        </span>,
      );
    } else if (match[5] !== undefined) {
      output.push(
        <code
          key={key}
          style={{
            fontFamily: "Consolas, 'Cascadia Mono', monospace",
            background: 'rgba(255,255,255,0.13)',
            borderRadius: 4,
            padding: '0 5px',
            fontSize: FONT_SIZE,
            color: '#E8F4FF',
          }}
        >
          {match[5]}
        </code>,
      );
    } else if (match[6] !== undefined) {
      output.push(
        <span key={key} style={{ fontSize: FONT_SIZE }}>
          {match[7] ?? match[6]}
        </span>,
      );
    } else if (match[8] !== undefined) {
      output.push(
        <strong key={key} style={{ fontSize: FONT_SIZE, fontWeight: 700, color: strongColor }}>
          {renderInline(match[9] ?? '', `${key}-strong`, strongColor)}
        </strong>,
      );
    } else if (match[10] !== undefined) {
      output.push(
        <del key={key} style={{ fontSize: FONT_SIZE }}>
          {renderInline(match[10], `${key}-del`, strongColor)}
        </del>,
      );
    } else if (match[11] !== undefined) {
      output.push(
        <em key={key} style={{ fontSize: FONT_SIZE }}>
          {renderInline(match[11], `${key}-italic`, strongColor)}
        </em>,
      );
    } else if (match[12] !== undefined) {
      output.push(
        <em key={key} style={{ fontSize: FONT_SIZE }}>
          {renderInline(match[12], `${key}-italic`, strongColor)}
        </em>,
      );
    }
    cursor = regex.lastIndex;
  }
  if (cursor < source.length) output.push(source.slice(cursor));
  return output;
}

function isTableSeparator(line: string): boolean {
  const value = line.trim();
  return /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?$/.test(value);
}

function isTableRow(line: string): boolean {
  const value = line.trim();
  return value.startsWith('|') && value.endsWith('|') && value.length > 1;
}

function splitTableRow(line: string): string[] {
  const value = line.trim().slice(1, -1);
  return value.split('|').map((cell) => cell.trim());
}

function isHeading(line: string): RegExpMatchArray | null {
  return line.match(/^#{1,6}\s+(.+)$/);
}

function isOrderedItem(line: string): RegExpMatchArray | null {
  return line.match(/^\s*(\d+)[.)]\s+(.+)$/);
}

function isUnorderedItem(line: string): RegExpMatchArray | null {
  return line.match(/^\s*[-*+]\s+(.+)$/);
}

function isDivider(line: string): boolean {
  return /^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line);
}

function isQuote(line: string): RegExpMatchArray | null {
  return line.match(/^\s*>\s?(.*)$/);
}

function isSpecialLine(lines: readonly string[], index: number): boolean {
  const line = lines[index] ?? '';
  if (!line.trim()) return true;
  if (/^\s*```/.test(line)) return true;
  if (isHeading(line)) return true;
  if (isOrderedItem(line) || isUnorderedItem(line)) return true;
  if (isDivider(line) || isQuote(line)) return true;
  return isTableRow(line) && index + 1 < lines.length && isTableSeparator(lines[index + 1] ?? '');
}

function taskText(value: string): string {
  const match = value.match(/^\[([ xX])\]\s+(.*)$/);
  if (!match) return value;
  return `${match[1].toLowerCase() === 'x' ? '■' : '□'} ${match[2]}`;
}

function renderCodeBlock(lines: readonly string[], key: string): ReactNode {
  const style: CSSProperties = {
    margin: '0 0 7px 0',
    padding: '8px 10px',
    border: '1px solid rgba(255,255,255,0.10)',
    borderRadius: 6,
    background: 'rgba(255,255,255,0.08)',
    fontFamily: "Consolas, 'Cascadia Mono', monospace",
    fontSize: FONT_SIZE,
    lineHeight: 1.55,
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  };
  return <div key={key} style={style}>{lines.join('\n')}</div>;
}

function renderTable(lines: readonly string[], key: string, strongColor: string): ReactNode {
  const rows = lines.map(splitTableRow);
  const head = rows[0] ?? [];
  const body = rows.slice(2);
  const cellStyle: CSSProperties = {
    fontSize: FONT_SIZE,
    padding: '4px 8px',
    borderBottom: '1px solid rgba(255,255,255,0.14)',
    textAlign: 'left',
    verticalAlign: 'top',
  };
  return (
    <div key={key} style={{ overflowX: 'auto', margin: '0 0 7px 0' }}>
      <table style={{ borderCollapse: 'collapse', fontSize: FONT_SIZE, minWidth: '100%' }}>
        <thead>
          <tr>
            {head.map((cell, index) => (
              <th key={`${key}-h-${index}`} style={{ ...cellStyle, fontWeight: 700, color: strongColor }}>
                {renderInline(cell, `${key}-h-${index}`, strongColor)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {body.map((row, rowIndex) => (
            <tr key={`${key}-r-${rowIndex}`}>
              {row.map((cell, cellIndex) => (
                <td key={`${key}-r-${rowIndex}-${cellIndex}`} style={cellStyle}>
                  {renderInline(cell, `${key}-c-${rowIndex}-${cellIndex}`, strongColor)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function renderList(
  lines: readonly string[],
  key: string,
  ordered: boolean,
  strongColor: string,
): ReactNode {
  return (
    <div key={key} style={{ margin: '0 0 7px 0' }}>
      {lines.map((line, index) => {
        const match = ordered ? isOrderedItem(line) : isUnorderedItem(line);
        if (!match) return null;
        const content = ordered ? match[2] : taskText(match[1]);
        return (
          <div key={`${key}-${index}`} style={{ display: 'flex', alignItems: 'flex-start', marginBottom: 6, fontSize: FONT_SIZE, lineHeight: 1.62 }}>
            <span
              style={{
                width: ordered ? 26 : 18,
                flexShrink: 0,
                color: ordered ? '#F2C97D' : '#8CC8FF',
                fontWeight: ordered ? 600 : 400,
                fontSize: FONT_SIZE,
              }}
            >
              {ordered ? `${match[1]}.` : '•'}
            </span>
            <div style={{ flex: 1, minWidth: 0, fontSize: FONT_SIZE, lineHeight: 1.62 }}>
              {renderInline(content, `${key}-${index}-body`, strongColor)}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function renderBlocks(source: string, tone: 'primary' | 'secondary'): ReactNode[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const output: ReactNode[] = [];
  const strongColor = tone === 'secondary' ? STRONG_SECONDARY_COLOR : STRONG_PRIMARY_COLOR;
  let index = 0;
  let key = 0;
  const nextKey = (kind: string): string => `${kind}-${key++}`;

  while (index < lines.length) {
    const line = lines[index] ?? '';
    const trimmed = line.trim();
    if (!trimmed) {
      index += 1;
      continue;
    }

    if (/^\s*```/.test(line)) {
      index += 1;
      const codeLines: string[] = [];
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index] ?? '')) {
        codeLines.push(lines[index] ?? '');
        index += 1;
      }
      if (index < lines.length) index += 1;
      output.push(renderCodeBlock(codeLines, nextKey('code')));
      continue;
    }

    if (isTableRow(line) && index + 1 < lines.length && isTableSeparator(lines[index + 1] ?? '')) {
      const tableLines = [line, lines[index + 1] ?? ''];
      index += 2;
      while (index < lines.length && isTableRow(lines[index] ?? '') && !isTableSeparator(lines[index] ?? '')) {
        tableLines.push(lines[index] ?? '');
        index += 1;
      }
      output.push(renderTable(tableLines, nextKey('table'), strongColor));
      continue;
    }

    const heading = isHeading(line);
    if (heading) {
      const level = Math.min(6, (line.match(/^#+/)?.[0].length ?? 1));
      output.push(
        <div
          key={nextKey('heading')}
          style={{
            margin: '10px 0 4px 0',
            fontSize: level <= 2 ? 17 : level === 3 ? 16 : 15,
            fontWeight: 700,
            color: HEADING_COLOR,
            lineHeight: 1.45,
          }}
        >
          {renderInline(heading[1] ?? '', `heading-${key}`, strongColor)}
        </div>,
      );
      index += 1;
      continue;
    }

    if (isOrderedItem(line)) {
      const listLines: string[] = [];
      while (index < lines.length && isOrderedItem(lines[index] ?? '')) {
        listLines.push(lines[index] ?? '');
        index += 1;
      }
      output.push(renderList(listLines, nextKey('ordered'), true, strongColor));
      continue;
    }

    if (isUnorderedItem(line)) {
      const listLines: string[] = [];
      while (index < lines.length && isUnorderedItem(lines[index] ?? '')) {
        listLines.push(lines[index] ?? '');
        index += 1;
      }
      output.push(renderList(listLines, nextKey('unordered'), false, strongColor));
      continue;
    }

    if (isDivider(line)) {
      output.push(
        <div
          key={nextKey('divider')}
          style={{ height: 1, background: 'rgba(255,255,255,0.14)', margin: '10px 0' }}
        />,
      );
      index += 1;
      continue;
    }

    if (isQuote(line)) {
      const quoteLines: string[] = [];
      while (index < lines.length) {
        const quote = isQuote(lines[index] ?? '');
        if (!quote) break;
        quoteLines.push(quote[1] ?? '');
        index += 1;
      }
      output.push(
        <div
          key={nextKey('quote')}
          style={{
            borderLeft: '3px solid rgba(140,200,255,0.45)',
            paddingLeft: 10,
            margin: '0 0 7px 0',
            color: '#CFD8E3',
            fontSize: FONT_SIZE,
            lineHeight: 1.68,
          }}
        >
          {quoteLines.map((quoteLine, quoteIndex) => (
            <div key={`quote-${quoteIndex}`} style={{ fontSize: FONT_SIZE }}>
              {renderInline(quoteLine, `quote-${quoteIndex}`, strongColor)}
            </div>
          ))}
        </div>,
      );
      continue;
    }

    const paragraphLines: string[] = [line];
    index += 1;
    while (index < lines.length && !isSpecialLine(lines, index)) {
      paragraphLines.push(lines[index] ?? '');
      index += 1;
    }
    output.push(
      <p key={nextKey('paragraph')} style={{ margin: '0 0 7px 0', fontSize: FONT_SIZE, lineHeight: 1.68 }}>
        {paragraphLines.map((paragraphLine, paragraphIndex) => (
          <span key={`paragraph-${paragraphIndex}`} style={{ fontSize: FONT_SIZE }}>
            {paragraphIndex > 0 ? <br /> : null}
            {renderInline(paragraphLine, `paragraph-${paragraphIndex}`, strongColor)}
          </span>
        ))}
      </p>,
    );
  }

  return output;
}

export function SpectateMarkdown({ text, tone = 'primary', maxLines }: SpectateMarkdownProps): ReactNode {
  const clamped = Number.isInteger(maxLines) && (maxLines ?? 0) > 0;
  return (
    <div
      style={{
        ...rootStyle,
        color: tone === 'secondary' ? SECONDARY_COLOR : PRIMARY_COLOR,
        ...(clamped
          ? {
              display: '-webkit-box',
              WebkitLineClamp: maxLines,
              WebkitBoxOrient: 'vertical',
              overflow: 'hidden',
            }
          : {}),
      }}
    >
      {renderBlocks(text, tone)}
    </div>
  );
}
