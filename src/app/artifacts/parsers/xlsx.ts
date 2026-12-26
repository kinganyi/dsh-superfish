import { budget, verify, zipDirectory } from "./zip.ts";

// Parse only the spreadsheet subset. No DTD, entity expansion, links, macros or formula evaluation.
function decode(value: string) {
  return value.replace(/&([^;\s&]{1,12});/g, (_, key: string) => {
    if (/^#(?:\d+|x[0-9a-f]+)$/i.test(key)) return String.fromCodePoint(Number(key.slice(1).replace(/^x/i, "0x")));
    const named = new Map([["amp", "&"], ["quot", '"'], ["apos", "'"], ["lt", "<"], ["gt", ">"]]);
    verify(named.has(key));
    return named.get(key)!;
  });
}

type Attrs = Record<string, string>;
function scan(xml: string, root: string, visit: (name: string, attrs: Attrs, text: string, close: boolean) => void) {
  verify(!/<!DOCTYPE|<!ENTITY/i.test(xml));
  const stack: string[] = [];
  let seen = false, end = 0, count = 0;
  for (const token of xml.matchAll(/<!--[^]*?-->|<\?[^]*?\?>|<([^<>]*)>/g)) {
    const text = xml.slice(end, token.index);
    verify(!text.includes("<") && (stack.length || !text.trim()));
    end = token.index + token[0].length;
    const raw = token[1];
    if (!raw) continue;
    budget(++count <= 200000 && stack.length < 100 && raw.length <= 16384);
    const head = /^(\/?)([\w:.-]+)(?=\s|\/|$)/.exec(raw);
    verify(head);
    const name = head[2].split(":").pop()!;
    if (head[1]) {
      verify(stack.pop() === head[2]);
      visit(name, {}, decode(text), true);
      continue;
    }
    if (!stack.length) { verify(!seen && name === root); seen = true; }
    const attrs: Attrs = Object.create(null);
    const attr = /\s+([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
    let p = head[0].length;
    while (p < raw.length) {
      attr.lastIndex = p;
      const a = attr.exec(raw);
      if (!a) { verify(/^\s*\/?$/.test(raw.slice(p))); break; }
      verify(!(a[1] in attrs));
      attrs[a[1]] = decode(a[2] ?? a[3]);
      p = attr.lastIndex;
    }
    visit(name, attrs, "", false);
    if (raw.endsWith("/")) visit(name, attrs, "", true);
    else stack.push(head[2]);
  }
  verify(seen && !stack.length && !xml.slice(end).trim());
}

export function parseXlsx(bytes: Buffer) {
  const { xml, entries } = zipDirectory(bytes);
  const sheets: { name: string; id: string; rid: string }[] = [];
  scan(xml("xl/workbook.xml"), "workbook", (name, a, _, close) => {
    if (name !== "sheet" || close) return;
    verify(a.name && /^\d+$/.test(a.sheetId));
    budget(sheets.length < 64);
    sheets.push({ name: a.name, id: a.sheetId, rid: a["r:id"] });
  });
  verify(sheets.length);
  const targets = new Map<string, string>();
  const rels = "xl/_rels/workbook.xml.rels";
  if (entries.has(rels)) scan(xml(rels), "Relationships", (name, a, _, close) => {
    if (close || name !== "Relationship" || !a.Target || a.TargetMode === "External") return;
    const target = a.Target.startsWith("/") ? a.Target.slice(1) : `xl/${a.Target.replace(/^\.\//, "")}`;
    if (/^xl\/worksheets\/[^/]+\.xml$/.test(target)) targets.set(a.Id, target);
  });
  const shared: string[] = [];
  let current = "";
  if (entries.has("xl/sharedStrings.xml")) scan(xml("xl/sharedStrings.xml"), "sst", (name, _, text, close) => {
    if (name === "si" && !close) current = "";
    if (name === "t" && close) current += text;
    if (name === "si" && close) shared.push(current);
  });
  let total = 0, chars = 0;
  return { sheets: sheets.map(sheet => {
    const target = entries.has(rels) ? targets.get(sheet.rid) : `xl/worksheets/sheet${sheet.id}.xml`;
    verify(target);
    const cells: { ref: string; value: string | number | boolean | null }[] = [];
    let cell: Attrs | undefined, value = "", inData = false, sawData = false;
    scan(xml(target), "worksheet", (name, a, text, close) => {
      if (name === "sheetData") { inData = !close; sawData = true; }
      if (!inData) return;
      if (name === "c" && !close) { verify(!cell && /^[A-Z]{1,3}[1-9]\d{0,6}$/.test(a.r)); cell = a; value = ""; }
      if (cell && close && (name === "v" || name === "t")) value += text;
      if (name !== "c" || !close) return;
      verify(cell);
      let result: string | number | boolean | null = value;
      if (cell.t === "s") {
        verify(/^\d+$/.test(value) && Number(value) < shared.length);
        result = shared[Number(value)];
      } else if (!value) result = null;
      else if (cell.t === "b") { verify(/^[01]$/.test(value)); result = value === "1"; }
      else if (!cell.t || cell.t === "n") { result = Number(value); verify(Number.isFinite(result)); }
      budget(++total <= 4096 && (chars += String(result).length) <= 131072);
      cells.push({ ref: cell.r, value: result });
      cell = undefined;
    });
    verify(sawData && !cell);
    return { name: sheet.name, cells };
  }) };
}
