import * as mupdf from "mupdf";

/**
 * Шрифты, уже внедрённые в документ. Правка строки пишет текст тем же шрифтом,
 * если в нём есть все нужные символы — тогда исправление неотличимо от оригинала.
 * Коды символов берутся из обратной таблицы ToUnicode шрифта: в урезанном шрифте
 * она перечисляет ровно те глифы, что в нём есть.
 */

/** Операнд оператора TJ для строки текста, например "[<0012> -278 <0034>]". */
export type TextEncoder = (line: string) => string;

/** Признаки начертания для подбора замены среди шрифтов Windows. */
export interface FontTraits {
  serif: boolean;
  mono: boolean;
}

export interface DocFont {
  /** Ссылка на словарь шрифта (косвенный объект). */
  ref: mupdf.PDFObject;
  traits: FontTraits;
  /** Unicode-символ → код символа в шрифте (hex), если ToUnicode пригоден. */
  codes: Map<string, string> | null;
}

/** Ширина пробела в тысячных кегля — если в урезанном шрифте нет глифа пробела. */
const SPACE_ADVANCE = 278;

const SERIF_NAME =
  /serif|times|georgia|garamond|cambria|minion|baskerville|bodoni|palatino|bookman|antiqua|caslon|didot|merriweather|constantia|centuryschoolbook|liberationserif|tinos|charter|sabon|plantin/;
const SANS_NAME = /sans|grotesk|grotesque/;
const MONO_NAME = /mono|courier|consola|menlo|lucidaconsole|code|typewriter/;

function nameKey(name: string): string {
  return name.replace(/^[A-Z]{6}\+/, "").toLowerCase().replace(/[^a-z]/g, "");
}

/**
 * Признаки шрифта по имени. Флаг «с засечками» от MuPDF для внедрённых шрифтов ненадёжен
 * (по умолчанию «да»), поэтому без явных признаков считаем шрифт рубленым — так выглядит
 * большинство современных документов.
 */
export function traitsFromName(name: string): FontTraits {
  const key = nameKey(name);
  return {
    serif: !SANS_NAME.test(key) && SERIF_NAME.test(key),
    mono: MONO_NAME.test(key),
  };
}

function descendant(font: mupdf.PDFObject): mupdf.PDFObject {
  return font.get("DescendantFonts").get(0);
}

function isType0(font: mupdf.PDFObject): boolean {
  return font.get("Subtype").isName() && font.get("Subtype").asName() === "Type0";
}

function namesOf(font: mupdf.PDFObject): string[] {
  const names: string[] = [];
  const add = (o: mupdf.PDFObject) => {
    if (o.isName()) names.push(o.asName());
  };
  add(font.get("BaseFont"));
  add(font.get("FontDescriptor", "FontName"));
  if (isType0(font)) {
    add(descendant(font).get("BaseFont"));
    add(descendant(font).get("FontDescriptor", "FontName"));
  }
  return names;
}

/** MuPDF хранит имя шрифта в буфере на 32 байта: длинные имена приходят обрезанными. */
function sameName(pdfName: string, mupdfName: string): boolean {
  if (pdfName === mupdfName) return true;
  return mupdfName.length >= 31 && pdfName.startsWith(mupdfName);
}

/** Ширины глифов из /W (CID) или /Widths (простой шрифт). */
function widthsOf(font: mupdf.PDFObject): number[] {
  const out: number[] = [];
  if (isType0(font)) {
    const w = descendant(font).get("W");
    if (!w.isArray()) return out;
    for (let i = 0; i < w.length; ) {
      const next = w.get(i + 1);
      if (next.isArray()) {
        next.forEach((v) => v.isNumber() && out.push(v.asNumber()));
        i += 2;
      } else {
        if (w.get(i + 2).isNumber()) out.push(w.get(i + 2).asNumber());
        i += 3;
      }
    }
  } else {
    const w = font.get("Widths");
    if (w.isArray()) w.forEach((v) => v.isNumber() && out.push(v.asNumber()));
  }
  return out.filter((v) => v > 0);
}

function traitsOf(font: mupdf.PDFObject, name: string): FontTraits {
  const byName = traitsFromName(name);
  const desc = isType0(font) ? descendant(font).get("FontDescriptor") : font.get("FontDescriptor");
  const flags = desc.get("Flags").isNumber() ? desc.get("Flags").asNumber() : 0;
  // Флаг FixedPitch часто стоит по ошибке — моноширинность проверяем по ширинам глифов.
  const widths = widthsOf(font);
  const mono = byName.mono || (widths.length >= 3 && widths.every((w) => w === widths[0]));
  return { serif: !mono && (byName.serif || (flags & 2) !== 0), mono };
}

function hexToString(hex: string): string {
  let s = "";
  for (let i = 0; i + 4 <= hex.length; i += 4) s += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
  return s;
}

/**
 * Разбор ToUnicode (bfchar и bfrange) в обратную таблицу: символ → код.
 * codeBytes — длина кода в байтах (1 у простых шрифтов, 2 у Identity-H).
 * Берутся только отображения в один символ; при нескольких кодах — первый.
 */
export function parseToUnicode(cmap: string, codeBytes: number): Map<string, string> {
  const codes = new Map<string, string>();
  const width = codeBytes * 2;
  const add = (code: number, text: string) => {
    if ([...text].length !== 1 || codes.has(text)) return;
    codes.set(text, code.toString(16).padStart(width, "0"));
  };
  const hex = (s: string) => s.replace(/[<>\s]/g, "");

  for (const block of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F\s]+)>\s*<([0-9a-fA-F\s]*)>/g)) {
      const src = hex(m[1]);
      if (src.length !== width) continue;
      add(parseInt(src, 16), hexToString(hex(m[2])));
    }
  }
  for (const block of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of block[1].matchAll(/<([0-9a-fA-F\s]+)>\s*<([0-9a-fA-F\s]+)>\s*(<[0-9a-fA-F\s]*>|\[[^\]]*\])/g)) {
      const lo = hex(m[1]);
      const hi = hex(m[2]);
      if (lo.length !== width || hi.length !== width) continue;
      const from = parseInt(lo, 16);
      const to = Math.min(parseInt(hi, 16), from + 0xffff);
      if (m[3].startsWith("[")) {
        const items = [...m[3].matchAll(/<([0-9a-fA-F\s]*)>/g)].map((x) => hexToString(hex(x[1])));
        items.forEach((text, i) => from + i <= to && add(from + i, text));
      } else {
        // Растёт последний символ назначения: <0041> → A, B, C…
        const base = hexToString(hex(m[3]));
        if (base.length === 0) continue;
        const head = base.slice(0, -1);
        const last = base.charCodeAt(base.length - 1);
        for (let c = from; c <= to; c++) add(c, head + String.fromCharCode(last + (c - from)));
      }
    }
  }
  // Частые замены: неразрывный пробел вместо пробела, разные дефисы вместо «-».
  const alias = (want: string, ...have: string[]) => {
    if (codes.has(want)) return;
    const found = have.find((h) => codes.has(h));
    if (found) codes.set(want, codes.get(found)!);
  };
  alias(" ", " ");
  alias("-", "‐", "‑", "­");
  return codes;
}

/** Таблица кодов шрифта, если по ней можно писать текст (простой шрифт или Identity-H). */
function codesOf(font: mupdf.PDFObject): Map<string, string> | null {
  const subtype = font.get("Subtype").isName() ? font.get("Subtype").asName() : "";
  let codeBytes: number;
  if (subtype === "Type0") {
    const enc = font.get("Encoding");
    if (!enc.isName() || enc.asName() !== "Identity-H") return null;
    codeBytes = 2;
  } else if (subtype === "Type1" || subtype === "TrueType" || subtype === "MMType1") {
    codeBytes = 1;
  } else {
    return null; // Type3 и прочее — не трогаем
  }
  const toUnicode = font.get("ToUnicode");
  if (!toUnicode.isStream()) return null;
  try {
    const codes = parseToUnicode(toUnicode.readStream().asString(), codeBytes);
    return codes.size > 0 ? codes : null;
  } catch {
    return null;
  }
}

/** Все шрифты страницы, включая шрифты вложенных форм (XObject). */
function pageFonts(page: mupdf.PDFPage): mupdf.PDFObject[] {
  const found: mupdf.PDFObject[] = [];
  const seenFonts = new Set<number>();
  const seenRes = new Set<number>();
  const visit = (res: mupdf.PDFObject, depth: number) => {
    if (res.isNull() || depth > 8) return;
    if (res.isIndirect()) {
      if (seenRes.has(res.asIndirect())) return;
      seenRes.add(res.asIndirect());
    }
    res.get("Font").forEach((f) => {
      if (!f.isIndirect() || seenFonts.has(f.asIndirect())) return;
      seenFonts.add(f.asIndirect());
      found.push(f);
    });
    res.get("XObject").forEach((x) => {
      if (x.get("Subtype").isName() && x.get("Subtype").asName() === "Form") visit(x.get("Resources"), depth + 1);
    });
  };
  visit(page.getObject().getInheritable("Resources"), 0);
  return found;
}

/** Шрифты документа с именем mupdfName (как его сообщает MuPDF для символов строки). */
export function findDocFonts(page: mupdf.PDFPage, mupdfName: string): DocFont[] {
  return pageFonts(page)
    .filter((f) => namesOf(f).some((n) => sameName(n, mupdfName)))
    .map((ref) => ({ ref, traits: traitsOf(ref, mupdfName), codes: codesOf(ref) }));
}

/** Кодировщик строки шрифтом документа или null, если какого-то символа в шрифте нет. */
export function docFontEncoder(codes: Map<string, string>, text: string): TextEncoder | null {
  // Пробел можно написать всегда: глифом шрифта или сдвигом.
  const needed = [...text.replace(/\r?\n/g, "")].filter((ch) => ch !== " ");
  if (needed.some((ch) => !codes.has(ch))) return null;
  return (line) => {
    const parts: string[] = [];
    let run = "";
    for (const ch of line) {
      const code = codes.get(ch);
      if (code !== undefined) {
        run += code;
      } else {
        // Пробела в урезанном шрифте нет — сдвигаем следующий символ, как это делают генераторы PDF.
        if (run) parts.push(`<${run}>`);
        run = "";
        parts.push(`-${SPACE_ADVANCE}`);
      }
    }
    if (run) parts.push(`<${run}>`);
    return `[${parts.join(" ")}]`;
  };
}
