/** Plain-text previews shared by the graph and the node detail dialog. */
export function cleanSummary(raw: string, title = ''): string {
  let text = (raw || '').replace(/\r?\n/g, ' ').trim();
  text = text
    .replace(/^---\s*(?:tags\s*:[^\n]*?\]\s*)?---\s*/i, '')
    .replace(/<\/?[a-zA-Z][^>]*>/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/!\[([^\]]*)$/g, '$1')
    .replace(/!\[/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\\([~*_[\]#()!-])/g, '$1')
    .replace(/(?:^|\s+)#{1,6}\s+/g, ' ')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (title && text.startsWith(title + ' ')) text = text.slice(title.length + 1).trim();
  return text;
}
