import * as mupdf from "mupdf";
import type { TextEncoder } from "./doc-fonts";
import { normalize, num, transformPoint, transformVector } from "./geometry";
import type { Point, Rect, RGB } from "./types";

/**
 * Запись нового содержимого в страницу PDF.
 * Координаты на входе — пространство страницы MuPDF (y вниз, с учётом /Rotate);
 * здесь они переводятся в пространство PDF обратной матрицей страницы.
 */

const WRAP_MARK = "q %pdf-editor\n";

function pageToPdf(page: mupdf.PDFPage): mupdf.Matrix {
  return mupdf.Matrix.invert(page.getTransform());
}

/** Собственный словарь ресурсов страницы (копия унаследованного, если своего нет). */
export function ownResources(doc: mupdf.PDFDocument, pageObj: mupdf.PDFObject): mupdf.PDFObject {
  let res = pageObj.get("Resources");
  if (res.isNull()) {
    const inherited = pageObj.getInheritable("Resources");
    const copy = doc.newDictionary();
    if (!inherited.isNull()) inherited.forEach((v, k) => copy.put(k, v));
    pageObj.put("Resources", copy);
    res = pageObj.get("Resources");
  }
  return res;
}

function subDict(doc: mupdf.PDFDocument, res: mupdf.PDFObject, key: string): mupdf.PDFObject {
  let d = res.get(key);
  if (d.isNull()) {
    res.put(key, doc.newDictionary());
    d = res.get(key);
  }
  return d;
}

/** Имя ресурса для объекта: существующее, если он уже подключён, иначе новое. */
function resourceName(dict: mupdf.PDFObject, ref: mupdf.PDFObject, prefix: string): string {
  let found: string | null = null;
  const target = ref.asIndirect();
  dict.forEach((v, k) => {
    if (found === null && v.isIndirect() && v.asIndirect() === target) found = String(k);
  });
  if (found !== null) return found;
  for (let i = 1; ; i++) {
    const name = prefix + i;
    if (dict.get(name).isNull()) {
      dict.put(name, ref);
      return name;
    }
  }
}

function isWrapMark(obj: mupdf.PDFObject): boolean {
  try {
    return obj.isStream() && obj.readStream().asString() === WRAP_MARK;
  } catch {
    return false;
  }
}

/**
 * Дописать операторы в конец содержимого страницы. Исходное содержимое один раз
 * оборачивается в q … Q, чтобы его графическое состояние не влияло на наше.
 */
function appendToPage(doc: mupdf.PDFDocument, page: mupdf.PDFPage, ops: string): void {
  const pageObj = page.getObject();
  const contents = pageObj.get("Contents");
  const arr = doc.newArray();
  const alreadyWrapped = contents.isArray() && contents.length > 0 && isWrapMark(contents.get(0));
  if (alreadyWrapped) {
    contents.forEach((v) => arr.push(v));
  } else {
    arr.push(doc.addStream(WRAP_MARK, {}));
    if (contents.isArray()) contents.forEach((v) => arr.push(v));
    else if (!contents.isNull()) arr.push(contents);
    arr.push(doc.addStream("\nQ\n", {}));
  }
  arr.push(doc.addStream(ops, {}));
  pageObj.put("Contents", arr);
}

function encodeText(font: mupdf.Font, text: string): string {
  let hex = "";
  for (const ch of text) {
    const gid = font.encodeCharacter(ch.codePointAt(0)!);
    hex += gid.toString(16).padStart(4, "0");
  }
  return hex;
}

/**
 * В шрифтах Windows пробел и неразрывный пробел (а также дефис и мягкий перенос) — один глиф,
 * и MuPDF пишет в ToUnicode «редкий» вариант: U+00A0 и U+00AD. Тогда скопированный из PDF
 * текст содержит не те пробелы и невидимые переносы вместо дефисов. Возвращаем обычные символы.
 */
export function fixSpaceMapping(fontRef: mupdf.PDFObject, font: mupdf.Font): void {
  const toUnicode = fontRef.resolve().get("ToUnicode");
  if (!toUnicode.isStream()) return;
  const cmap = toUnicode.readStream().asString();
  let fixed = cmap;
  for (const [code, rare] of [
    [0x20, "00a0"],
    [0x2d, "00ad"],
  ] as const) {
    const gid = font.encodeCharacter(code).toString(16).padStart(4, "0");
    const want = code.toString(16).padStart(4, "0");
    fixed = fixed
      .replace(new RegExp(`<${gid}>\\s*<${rare}>`, "gi"), `<${gid}> <${want}>`)
      .replace(new RegExp(`<${gid}>\\s*<${gid}>\\s*<${rare}>`, "gi"), `<${gid}> <${gid}> <${want}>`);
  }
  if (fixed !== cmap) toUnicode.writeStream(fixed);
}

/** Ширина строки в точках. */
export function measureText(font: mupdf.Font, text: string, size: number): number {
  let w = 0;
  for (const ch of text) w += font.advanceGlyph(font.encodeCharacter(ch.codePointAt(0)!));
  return w * size;
}

export const LINE_HEIGHT = 1.2;

/** Кодировщик для шрифта Windows из doc.addFont: шрифт CID с Identity-H, коды — номера глифов, кириллица работает. */
export function systemFontEncoder(font: mupdf.Font): TextEncoder {
  return (line) => `[<${encodeText(font, line)}>]`;
}

/**
 * Вписать текст в страницу шрифтом fontRef; encode переводит строку в операнд TJ
 * (systemFontEncoder для шрифта Windows, docFontEncoder для шрифта самого документа).
 * origin — начало базовой линии первой строки; строки разделяются "\n".
 */
export function insertText(
  doc: mupdf.PDFDocument,
  page: mupdf.PDFPage,
  fontRef: mupdf.PDFObject,
  encode: TextEncoder,
  text: string,
  origin: Point,
  size: number,
  color: RGB,
): void {
  const m = pageToPdf(page);
  const fonts = subDict(doc, ownResources(doc, page.getObject()), "Font");
  const name = resourceName(fonts, fontRef, "PEF");

  const x = normalize(transformVector([1, 0], m));
  const up = normalize(transformVector([0, -1], m));
  const body = text
    .split(/\r?\n/)
    .map((line, i) => {
      const o = transformPoint([origin[0], origin[1] + i * size * LINE_HEIGHT], m);
      const tm = [x[0], x[1], up[0], up[1], o[0], o[1]].map(num).join(" ");
      return `${tm} Tm ${encode(line)} TJ`;
    })
    .join("\n");

  const ops = `q\nBT\n/${name} ${num(size)} Tf\n${color.map(num).join(" ")} rg\n${body}\nET\nQ\n`;
  appendToPage(doc, page, ops);
}

/** Начало потока с распознанным текстом: по нему слой находится и заменяется при повторном распознавании. */
const OCR_MARK = "%pdf-editor-ocr\n";

/** Слово невидимого слоя: текст и прямоугольник в пространстве страницы. */
export interface HiddenWord {
  text: string;
  rect: Rect;
}

/** Высота слова на скане в долях кегля (смесь строчных, прописных и букв с выносными элементами). */
export const WORD_HEIGHT_EM = 0.85;

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
}

/**
 * Невидимый текст поверх скана (режим 3 Tr): по нему работают поиск, выделение и копирование.
 * Каждое слово растягивается (Tz) от своего начала до начала следующего, поэтому выделение
 * совпадает со словами на картинке, а пробелы между словами настоящие.
 */
export function insertHiddenText(
  doc: mupdf.PDFDocument,
  page: mupdf.PDFPage,
  font: mupdf.Font,
  fontRef: mupdf.PDFObject,
  lines: HiddenWord[][],
): void {
  const rows = lines.map((words) => words.filter((w) => w.text.trim() !== "")).filter((words) => words.length > 0);
  if (rows.length === 0) return;
  const m = pageToPdf(page);
  const fonts = subDict(doc, ownResources(doc, page.getObject()), "Font");
  const name = resourceName(fonts, fontRef, "PEF");
  const x = normalize(transformVector([1, 0], m));
  const up = normalize(transformVector([0, -1], m));

  const body: string[] = [];
  for (const words of rows) {
    const size = Math.max(1, median(words.map((w) => w.rect[3] - w.rect[1])) / WORD_HEIGHT_EM);
    const baseline = median(words.map((w) => w.rect[3]));
    body.push(`/${name} ${num(size)} Tf`);
    words.forEach((word, i) => {
      const last = i === words.length - 1;
      const text = last ? word.text : word.text + " ";
      const target = last ? word.rect[2] - word.rect[0] : words[i + 1].rect[0] - word.rect[0];
      const natural = measureText(font, text, size);
      const tz = natural > 0 && target > 0 ? Math.min(1000, Math.max(1, (target / natural) * 100)) : 100;
      const o = transformPoint([word.rect[0], baseline], m);
      const tm = [x[0], x[1], up[0], up[1], o[0], o[1]].map(num).join(" ");
      body.push(`${num(tz)} Tz ${tm} Tm <${encodeText(font, text)}> Tj`);
    });
  }
  appendToPage(doc, page, `${OCR_MARK}q\nBT\n3 Tr\n${body.join("\n")}\nET\nQ\n`);
}

function isOcrStream(obj: mupdf.PDFObject): boolean {
  try {
    return obj.isStream() && obj.readStream().asString().startsWith(OCR_MARK);
  } catch {
    return false;
  }
}

/** Есть ли на странице распознанный слой этой программы. */
export function hasOcrLayer(page: mupdf.PDFPage): boolean {
  const contents = page.getObject().get("Contents");
  let found = false;
  if (contents.isArray()) contents.forEach((v) => void (found ||= isOcrStream(v)));
  return found;
}

/**
 * Выполнить fn, пока распознанного слоя нет в содержимом страницы, и вернуть слой обратно.
 * Redaction MuPDF переписывает содержимое страницы одним потоком: без этого слой слился бы
 * с остальным содержимым и повторное распознавание не смогло бы его заменить.
 */
export function withoutOcrLayer<T>(doc: mupdf.PDFDocument, page: mupdf.PDFPage, fn: () => T): T {
  const pageObj = page.getObject();
  const contents = pageObj.get("Contents");
  const layer: mupdf.PDFObject[] = [];
  if (contents.isArray()) contents.forEach((v) => void (isOcrStream(v) && layer.push(v)));
  if (layer.length === 0) return fn();

  // Шрифты слоя: после redaction их может не оказаться в ресурсах страницы или имя займёт другой шрифт.
  const fontsBefore = new Map<string, mupdf.PDFObject>();
  const fontDict = ownResources(doc, pageObj).get("Font");
  if (fontDict.isDictionary()) fontDict.forEach((v, k) => void fontsBefore.set(String(k), v));
  const used = new Set<string>();
  for (const stream of layer) {
    for (const m of stream.readStream().asString().matchAll(/\/(\S+)\s+[\d.]+\s+Tf/g)) used.add(m[1]);
  }

  removeOcrLayer(doc, page);
  const result = fn();

  const fonts = subDict(doc, ownResources(doc, pageObj), "Font");
  const renames = new Map<string, string>();
  for (const name of used) {
    const ref = fontsBefore.get(name);
    if (!ref) continue;
    const now = fonts.get(name);
    if (now.isNull()) fonts.put(name, ref);
    else if (!(now.isIndirect() && ref.isIndirect() && now.asIndirect() === ref.asIndirect())) renames.set(name, resourceName(fonts, ref, "PEF"));
  }
  const after = pageObj.get("Contents");
  const arr = doc.newArray();
  if (after.isArray()) after.forEach((v) => arr.push(v));
  else if (!after.isNull()) arr.push(after);
  for (const stream of layer) {
    if (renames.size > 0) {
      let text = stream.readStream().asString();
      for (const [from, to] of renames) text = text.replaceAll(`/${from} `, `/${to} `);
      stream.writeStream(text);
    }
    arr.push(stream);
  }
  pageObj.put("Contents", arr);
  return result;
}

/**
 * Убрать распознанный слой, добавленный этой программой. Шрифты этой программы, которыми писался
 * только он, уходят из ресурсов страницы: иначе новый слой встроил бы шрифт второй раз, а старый
 * остался бы в файле. Возвращает число удалённых потоков.
 */
export function removeOcrLayer(doc: mupdf.PDFDocument, page: mupdf.PDFPage): number {
  const pageObj = page.getObject();
  const contents = pageObj.get("Contents");
  if (!contents.isArray()) return 0;
  const kept = doc.newArray();
  const names = new Set<string>();
  let removed = 0;
  contents.forEach((v) => {
    if (!isOcrStream(v)) return void kept.push(v);
    removed++;
    for (const m of v.readStream().asString().matchAll(/\/(PEF\d+)\s+[\d.]+\s+Tf/g)) names.add(m[1]);
  });
  if (removed === 0) return 0;
  pageObj.put("Contents", kept);
  const fonts = pageObj.get("Resources").get("Font");
  if (names.size > 0 && fonts.isDictionary()) {
    let rest = "";
    kept.forEach((v) => {
      if (v.isStream()) rest += v.readStream().asString() + " ";
    });
    for (const name of names) if (!new RegExp(`/${name}\\s`).test(rest)) fonts.delete(name);
  }
  return removed;
}

/** Нарисовать картинку (XObject imageRef) в прямоугольнике rect пространства страницы. */
export function insertImage(
  doc: mupdf.PDFDocument,
  page: mupdf.PDFPage,
  imageRef: mupdf.PDFObject,
  rect: Rect,
): void {
  const m = pageToPdf(page);
  const xobjects = subDict(doc, ownResources(doc, page.getObject()), "XObject");
  const name = resourceName(xobjects, imageRef, "PEI");
  // Единичный квадрат картинки: (0,0) — левый нижний угол, (0,1) — левый верхний.
  const p00 = transformPoint([rect[0], rect[3]], m);
  const p10 = transformPoint([rect[2], rect[3]], m);
  const p01 = transformPoint([rect[0], rect[1]], m);
  const cm = [p10[0] - p00[0], p10[1] - p00[1], p01[0] - p00[0], p01[1] - p00[1], p00[0], p00[1]];
  appendToPage(doc, page, `q\n${cm.map(num).join(" ")} cm\n/${name} Do\nQ\n`);
}
