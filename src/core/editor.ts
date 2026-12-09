import * as mupdf from "mupdf";
import {
  fixSpaceMapping,
  hasOcrLayer,
  insertHiddenText,
  insertImage,
  insertText,
  measureText,
  removeOcrLayer,
  systemFontEncoder,
  withoutOcrLayer,
  WORD_HEIGHT_EM,
  type HiddenWord,
} from "./content";
import { docFontEncoder, findDocFonts, traitsFromName, type TextEncoder } from "./doc-fonts";
import { DEFAULT_TEXT_FONT, fontCandidates, type FontProvider } from "./fonts";
import { fitRect } from "./geometry";
import { analyzePage, renderForOcr, toHiddenLines } from "./ocr";
import {
  analyzeScanLine,
  baselineAt,
  drawScanText,
  eraseScanWords,
  layoutLine,
  scanFontFile,
  scanFontSize,
  wordsBold,
  wordsInk,
  type LineAnchor,
  type ScanRun,
  type ScanStyle,
  FLATE_JPEG,
} from "./scan-edit";
import { extractLines, redactLine, type LineData, type LineWord } from "./text-edit";
import { diffWords, type WordChange } from "./word-diff";
import {
  EditorError,
  PasswordRequiredError,
  WrongPasswordError,
  type AnnotInfo,
  type OcrImage,
  type OcrResult,
  type PageInfo,
  type PageKind,
  type Point,
  type Rect,
  type RenderResult,
  type RGB,
  type Rotation,
  type ScanLineLook,
  type TextLine,
} from "./types";

const SAVE_OPTIONS = "garbage=compact,compress";

const hiddenWord = ({ text, rect }: HiddenWord): HiddenWord => ({ text, rect });

/** Левый и правый край текста страницы: по ним видно, как прижата строка. */
function textBlock(lines: LineData[]): [number, number] {
  return [Math.min(...lines.map((l) => l.bbox[0])), Math.max(...lines.map((l) => l.bbox[2]))];
}

/**
 * Слова распознанной строки после правки только распознанного текста: неизменённые остаются
 * на месте, новые делят место заменённых пропорционально ширине (вставленные — после соседа).
 */
function recognizedWords(font: mupdf.Font, old: LineWord[], next: string[], changes: WordChange[]): HiddenWord[] {
  const [, y0, , y1] = old[0].rect;
  const size = (y1 - y0) / WORD_HEIGHT_EM;
  const space = measureText(font, " ", size);
  const words: HiddenWord[] = [];
  let k = 0;
  for (const c of changes) {
    for (; k < c.from; k++) words.push(hiddenWord(old[k]));
    const tokens = next.slice(c.nfrom, c.nto);
    if (tokens.length > 0) {
      const widths = tokens.map((t) => measureText(font, t, size));
      const natural = widths.reduce((a, b) => a + b, 0) + space * (tokens.length - 1);
      let from: number;
      let scale = 1;
      if (c.from < c.to) {
        from = old[c.from].rect[0];
        scale = (old[c.to - 1].rect[2] - from) / natural;
      } else {
        from = c.from > 0 ? old[c.from - 1].rect[2] + space : old[0].rect[0] - space - natural;
      }
      let x = from;
      tokens.forEach((text, i) => {
        words.push({ text, rect: [x, y0, x + widths[i] * scale, y1] });
        x += (widths[i] + space) * scale;
      });
    }
    k = c.to;
  }
  for (; k < old.length; k++) words.push(hiddenWord(old[k]));
  return words;
}

function toBytes(buf: mupdf.Buffer): Uint8Array {
  const out = buf.asUint8Array().slice();
  buf.destroy();
  return out;
}

/**
 * Картинки страниц (и вложенных форм) с ключом key в словаре. Только через ресурсы страниц:
 * перебор всех объектов файла после subsetFonts ломает в MuPDF запись потоков при сохранении.
 */
function markedStreams(doc: mupdf.PDFDocument, key: string): mupdf.PDFObject[] {
  const found = new Map<number, mupdf.PDFObject>();
  const seen = new Set<number>();
  const walk = (resources: mupdf.PDFObject) => {
    const xobjects = resources.get("XObject");
    if (!xobjects.isDictionary()) return;
    xobjects.forEach((ref) => {
      if (!ref.isIndirect() || seen.has(ref.asIndirect())) return;
      seen.add(ref.asIndirect());
      if (!ref.isStream()) return;
      if (!ref.get(key).isNull()) found.set(ref.asIndirect(), ref);
      if (ref.get("Subtype").isName() && ref.get("Subtype").asName() === "Form") walk(ref.get("Resources"));
    });
  };
  for (let i = 0; i < doc.countPages(); i++) walk(doc.findPage(i).getInheritable("Resources"));
  return [...found.values()];
}

/** Сохранённые без фильтров JPEG (сжатые при сохранении во FlateDecode) снова объявить JPEG. */
function rewrapJpeg(bytes: Uint8Array): Uint8Array {
  const doc = new mupdf.PDFDocument(bytes);
  try {
    for (const ref of markedStreams(doc, FLATE_JPEG)) {
      const obj = ref;
      const filters = doc.newArray();
      if (obj.get("Filter").isName()) filters.push(obj.get("Filter"));
      filters.push(doc.newName("DCTDecode"));
      obj.put("Filter", filters);
      obj.delete(FLATE_JPEG);
    }
    return toBytes(doc.saveToBuffer(SAVE_OPTIONS));
  } finally {
    doc.destroy();
  }
}

/**
 * Чистка в отдельной копии: сборка мусора и сжатие, при необходимости — урезка
 * внедрённых шрифтов до использованных глифов. В открытом документе garbage-сборка
 * перенумеровывает объекты и ломает журнал отмены, поэтому — только в копии.
 * При сбое возвращает исходные байты.
 */
function optimize(bytes: Uint8Array, subset: boolean): Uint8Array {
  let doc: mupdf.PDFDocument | null = null;
  try {
    doc = new mupdf.PDFDocument(bytes);
    if (subset) doc.subsetFonts();
    const wrap = markedStreams(doc, FLATE_JPEG);
    // JPEG без фильтров MuPDF при сохранении сожмёт во FlateDecode; вторым проходом ему
    // возвращается и DCTDecode.
    for (const ref of wrap) ref.writeStream(ref.readRawStream());
    let out = toBytes(doc.saveToBuffer(SAVE_OPTIONS));
    if (wrap.length > 0) out = rewrapJpeg(out);
    new mupdf.PDFDocument(out).destroy(); // проверка, что результат открывается
    return out;
  } catch {
    return bytes;
  } finally {
    doc?.destroy();
  }
}

function parsePdf(bytes: Uint8Array, password?: string): mupdf.PDFDocument {
  let doc: mupdf.Document;
  try {
    doc = mupdf.Document.openDocument(bytes, "application/pdf");
  } catch {
    throw new EditorError("Не удалось открыть файл: он повреждён или это не PDF.");
  }
  if (doc.needsPassword()) {
    if (!password) {
      doc.destroy();
      throw new PasswordRequiredError();
    }
    if (!doc.authenticatePassword(password)) {
      doc.destroy();
      throw new WrongPasswordError();
    }
  }
  const pdf = doc.asPDF();
  if (!pdf) {
    doc.destroy();
    throw new EditorError("Это не PDF-файл.");
  }
  return pdf;
}

interface Snapshot {
  bytes: Uint8Array;
  /** Номер состояния документа — для отметки «изменён». */
  id: number;
  label: string;
}

const MAX_UNDO_STEPS = 50;
const MAX_HISTORY_BYTES = 256 * 1024 * 1024;

/**
 * Отмена — на снимках: перед каждой операцией документ сохраняется в память.
 * Журнал MuPDF не подходит: любое сохранение открытого документа портит его историю.
 */
export class PdfEditor {
  private doc: mupdf.PDFDocument | null = null;
  private password: string | undefined;
  private undoStack: Snapshot[] = [];
  private redoStack: Snapshot[] = [];
  private stateId = 0;
  private savedId = 0;
  private nextId = 1;
  private addedFonts = false;
  private fontObjects = new Map<string, mupdf.Font>();
  private fontRefs = new Map<string, { ref: mupdf.PDFObject; baseFont: string }>();

  constructor(private readonly fonts: FontProvider) {}

  // ---------- документ ----------

  get isOpen(): boolean {
    return this.doc !== null;
  }

  get modified(): boolean {
    return this.stateId !== this.savedId;
  }

  open(bytes: Uint8Array, password?: string): void {
    const pdf = parsePdf(bytes, password);
    if (pdf.countPages() === 0) {
      pdf.destroy();
      throw new EditorError("В файле нет страниц.");
    }
    this.close();
    this.doc = pdf;
    this.password = password;
  }

  close(): void {
    this.doc?.destroy();
    this.doc = null;
    this.password = undefined;
    this.undoStack = [];
    this.redoStack = [];
    this.stateId = this.savedId = 0;
    this.addedFonts = false;
    this.fontRefs.clear();
  }

  /** Байты документа для записи в файл. Отметку «изменён» снимает markSaved() — после успешной записи. */
  save(): Uint8Array {
    return optimize(this.snapshot(), this.addedFonts);
  }

  markSaved(): void {
    this.savedId = this.stateId;
  }

  pages(): PageInfo[] {
    const doc = this.requireDoc();
    const result: PageInfo[] = [];
    for (let i = 0; i < doc.countPages(); i++) {
      const page = doc.loadPage(i);
      const [x0, y0, x1, y1] = page.getBounds();
      result.push({ width: x1 - x0, height: y1 - y0, rotation: this.rotationOf(page) });
      page.destroy();
    }
    return result;
  }

  render(pageIndex: number, scale: number): RenderResult {
    const page = this.loadPage(pageIndex);
    try {
      const m = mupdf.Matrix.scale(scale, scale);
      const b = mupdf.Rect.transform(page.getBounds(), m);
      const bbox: Rect = [Math.floor(b[0]), Math.floor(b[1]), Math.ceil(b[2]), Math.ceil(b[3])];
      const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, bbox, true);
      pix.clear(255);
      const dev = new mupdf.DrawDevice(m, pix);
      page.run(dev, mupdf.Matrix.identity);
      dev.close();
      dev.destroy();
      const result = { width: pix.getWidth(), height: pix.getHeight(), pixels: pix.getPixels().slice() };
      pix.destroy();
      return result;
    } finally {
      page.destroy();
    }
  }

  // ---------- отмена ----------

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  /** Название операции, которую отменит undo() (для подсказки). */
  undoLabel(): string | null {
    return this.undoStack.at(-1)?.label ?? null;
  }

  redoLabel(): string | null {
    return this.redoStack.at(-1)?.label ?? null;
  }

  undo(): void {
    const prev = this.undoStack.pop();
    if (!prev) return;
    this.redoStack.push({ bytes: this.snapshot(), id: this.stateId, label: prev.label });
    this.restore(prev);
  }

  redo(): void {
    const next = this.redoStack.pop();
    if (!next) return;
    this.undoStack.push({ bytes: this.snapshot(), id: this.stateId, label: next.label });
    this.restore(next);
  }

  // ---------- страницы ----------

  rotatePages(pages: number[], delta: 90 | -90): void {
    this.op("Поворот страниц", (doc) => {
      for (const i of this.checkPages(pages)) {
        const page = doc.loadPage(i);
        const rotation = (this.rotationOf(page) + delta + 360) % 360;
        page.getObject().put("Rotate", rotation);
        page.destroy();
      }
    });
  }

  deletePages(pages: number[]): void {
    const list = [...new Set(this.checkPages(pages))].sort((a, b) => b - a);
    if (list.length >= this.requireDoc().countPages()) {
      throw new EditorError("Нельзя удалить все страницы документа.");
    }
    this.op("Удаление страниц", (doc) => {
      for (const i of list) doc.deletePage(i);
    });
  }

  /** order — новый порядок старых индексов (перестановка всех страниц). */
  movePages(order: number[]): void {
    const count = this.requireDoc().countPages();
    const sorted = [...order].sort((a, b) => a - b);
    if (order.length !== count || sorted.some((v, i) => v !== i)) {
      throw new EditorError("Неверный порядок страниц.");
    }
    if (order.every((v, i) => v === i)) return;
    this.op("Перестановка страниц", (doc) => doc.rearrangePages(order));
  }

  appendPdf(bytes: Uint8Array): void {
    let src: mupdf.PDFDocument;
    try {
      src = new mupdf.PDFDocument(bytes);
    } catch {
      throw new EditorError("Не удалось открыть добавляемый файл: он повреждён или это не PDF.");
    }
    try {
      if (src.needsPassword()) throw new EditorError("Добавляемый файл защищён паролем.");
      this.op("Объединение", (doc) => {
        const map = doc.newGraftMap();
        for (let i = 0; i < src.countPages(); i++) map.graftPage(-1, src, i);
        map.destroy();
      });
    } finally {
      src.destroy();
    }
  }

  extractPages(pages: number[]): Uint8Array {
    const doc = this.requireDoc();
    const list = this.checkPages(pages);
    if (list.length === 0) throw new EditorError("Не выбраны страницы.");
    const out = new mupdf.PDFDocument();
    try {
      const map = out.newGraftMap();
      for (const i of list) map.graftPage(-1, doc, i);
      map.destroy();
      return optimize(toBytes(out.saveToBuffer("")), this.addedFonts);
    } finally {
      out.destroy();
    }
  }

  // ---------- аннотации ----------

  annotations(pageIndex: number): AnnotInfo[] {
    const page = this.loadPage(pageIndex);
    try {
      return page
        .getAnnotations()
        .map((a, index) => ({ index, type: a.getType(), rect: a.getBounds() }))
        .filter((a) => a.type !== "Popup");
    } finally {
      page.destroy();
    }
  }

  deleteAnnotation(pageIndex: number, index: number): void {
    this.op("Удаление аннотации", () => {
      const page = this.loadPage(pageIndex);
      const annot = page.getAnnotations()[index];
      if (!annot) throw new EditorError("Аннотация не найдена.");
      page.deleteAnnotation(annot);
      page.update();
    });
  }

  /** Маркер по тексту между двумя точками (как выделение мышью). false — текста там нет. */
  addHighlight(pageIndex: number, from: Point, to: Point, color: RGB): boolean {
    const page = this.loadPage(pageIndex);
    const stext = page.toStructuredText("preserve-whitespace");
    const quads = stext.highlight(from, to);
    stext.destroy();
    if (quads.length === 0) {
      page.destroy();
      return false;
    }
    this.op("Маркер", () => {
      const annot = page.createAnnotation("Highlight");
      annot.setColor(color);
      annot.setQuadPoints(quads);
      annot.update();
    });
    page.destroy();
    return true;
  }

  addInk(pageIndex: number, strokes: Point[][], color: RGB, width: number): void {
    const valid = strokes.filter((s) => s.length > 1);
    if (valid.length === 0) return;
    this.op("Рисование", () => {
      const page = this.loadPage(pageIndex);
      const annot = page.createAnnotation("Ink");
      annot.setInkList(valid);
      annot.setColor(color);
      annot.setBorderWidth(width);
      annot.update();
      page.destroy();
    });
  }

  addRect(pageIndex: number, rect: Rect, color: RGB, width: number): void {
    this.op("Прямоугольник", () => {
      const page = this.loadPage(pageIndex);
      const annot = page.createAnnotation("Square");
      annot.setRect(rect);
      annot.setColor(color);
      annot.setBorderWidth(width);
      annot.update();
      page.destroy();
    });
  }

  addNote(pageIndex: number, at: Point, text: string): void {
    this.op("Заметка", () => {
      const page = this.loadPage(pageIndex);
      const annot = page.createAnnotation("Text");
      annot.setRect([at[0], at[1], at[0] + 20, at[1] + 20]);
      annot.setContents(text);
      annot.setIcon("Comment");
      annot.setColor([1, 0.8, 0]);
      annot.update();
      page.destroy();
    });
  }

  // ---------- текст и картинки ----------

  /** Новый текст; at — начало базовой линии первой строки. */
  async addText(pageIndex: number, at: Point, text: string, size: number, color: RGB): Promise<void> {
    if (text.trim() === "") return;
    const font = await this.loadFont([DEFAULT_TEXT_FONT]);
    this.op("Текст", (doc) => {
      const page = this.loadPage(pageIndex);
      insertText(doc, page, this.fontRef(doc, font.file, font.font), systemFontEncoder(font.font), text, at, size, color);
      page.destroy();
    });
  }

  addImage(pageIndex: number, rect: Rect, imageBytes: Uint8Array): void {
    let image: mupdf.Image;
    try {
      image = new mupdf.Image(imageBytes);
    } catch {
      throw new EditorError("Не удалось прочитать картинку. Поддерживаются PNG и JPEG.");
    }
    const fitted = fitRect(rect, image.getWidth(), image.getHeight());
    this.op("Картинка", (doc) => {
      const page = this.loadPage(pageIndex);
      insertImage(doc, page, doc.addImage(image), fitted);
      page.destroy();
    });
    image.destroy();
  }

  textLines(pageIndex: number): TextLine[] {
    const page = this.loadPage(pageIndex);
    try {
      return extractLines(page).map(({ flags: _flags, words: _words, ...line }) => line);
    } finally {
      page.destroy();
    }
  }

  /**
   * Заменить строку lineId (из последнего textLines) новым текстом; пустой текст удаляет строку.
   * Текст пишется шрифтом самого документа, если в нём есть все символы; иначе — похожим шрифтом Windows.
   * Строку распознанного слоя скана: со scan — меняется и сам скан, без него — только распознанный текст.
   */
  async replaceLine(pageIndex: number, lineId: number, newText: string, scan: ScanStyle | null = null): Promise<void> {
    const before = this.findLine(pageIndex, lineId);
    if (!before.horizontal) {
      throw new EditorError("Эту строку нельзя изменить: текст повёрнут или вертикальный.");
    }
    if (before.hidden) return this.replaceRecognizedLine(pageIndex, before, newText, scan);
    const wanted = newText.trim() !== "";
    const own = wanted && this.withPage(pageIndex, (page) => this.ownFont(page, pageIndex, before, newText) !== null);
    const system = wanted && !own ? await this.loadFont(this.replacementFonts(pageIndex, before)) : null;

    this.op("Правка текста", (doc) => {
      const line = this.findLine(pageIndex, lineId);
      if (line.text !== before.text) throw new EditorError("Строка изменилась, попробуйте ещё раз.");
      const page = this.loadPage(pageIndex);
      try {
        // Шрифт ищется до удаления строки: удаление может убрать его из ресурсов страницы.
        const docFont = own ? this.ownFont(page, pageIndex, line, newText) : null;
        if (own && !docFont) throw new EditorError("Строка изменилась, попробуйте ещё раз.");
        withoutOcrLayer(doc, page, () => {
          redactLine(page, line);
          if (docFont) {
            insertText(doc, page, docFont.ref, docFont.encode, newText, line.origin, line.size, line.color);
          } else if (system) {
            const ref = this.fontRef(doc, system.file, system.font);
            insertText(doc, page, ref, systemFontEncoder(system.font), newText, line.origin, line.size, line.color);
          }
        });
      } finally {
        page.destroy();
      }
    });
  }

  /** Как распознанная строка выглядит на скане — для поля правки; null — на скане она не найдена. */
  scanLineLook(pageIndex: number, lineId: number): ScanLineLook | null {
    return this.withPage(pageIndex, (page) => {
      const line = extractLines(page)[lineId];
      if (!line?.hidden) return null;
      const words = line.words.filter((w) => w.hidden);
      const look = analyzeScanLine(page, words);
      if (!look) return null;
      const left = look.spans.find((span) => span !== null)?.[0] ?? line.bbox[0];
      return {
        size: { serif: scanFontSize(look, true), sans: scanFontSize(look, false) },
        serif: look.serif,
        bold: look.bold,
        color: look.ink,
        left,
        baseline: baselineAt(look, left),
      };
    });
  }

  /**
   * Правка строки распознанного слоя. Меняются только изменённые слова: остальные остаются
   * на своих местах и в слое, и на скане.
   */
  private async replaceRecognizedLine(pageIndex: number, before: LineData, newText: string, scan: ScanStyle | null): Promise<void> {
    const hiddenFont = await this.loadFont([DEFAULT_TEXT_FONT]);
    // Жирный или нет, может решиться только по скану — загружаются оба начертания.
    const scanFonts = scan
      ? {
          regular: (await this.loadFont([scanFontFile(scan.serif, false)])).font,
          bold: (await this.loadFont([scanFontFile(scan.serif, true)])).font,
        }
      : null;
    this.op(scan ? "Правка скана" : "Исправление распознанного текста", (doc) => {
      const page = this.loadPage(pageIndex);
      try {
        const lines = extractLines(page);
        const line = lines[before.id];
        if (!line || line.text !== before.text) throw new EditorError("Строка изменилась, попробуйте ещё раз.");
        const old = line.words.filter((w) => w.hidden);
        const next = newText.trim().split(/\s+/).filter(Boolean);
        const changes = diffWords(
          old.map((w) => w.text),
          next,
        );
        if (changes.length === 0) return;
        const words =
          scan && scanFonts
            ? this.editScanWords(doc, page, scanFonts, scan, old, next, changes, textBlock(lines))
            : recognizedWords(hiddenFont.font, old, next, changes);
        const ref = this.fontRef(doc, hiddenFont.file, hiddenFont.font);
        if (hasOcrLayer(page)) {
          // Слой этой программы пишется заново целиком: redaction слил бы его с остальным содержимым.
          const rows = lines.map((l) => (l === line ? words : l.words.filter((w) => w.hidden).map(hiddenWord)));
          removeOcrLayer(doc, page);
          insertHiddenText(doc, page, hiddenFont.font, ref, rows);
        } else {
          // Слой распознан другой программой — строку из него убираем точечно.
          redactLine(page, line);
          insertHiddenText(doc, page, hiddenFont.font, ref, [words]);
        }
      } finally {
        page.destroy();
      }
    });
  }

  /** Стереть изменённые слова на скане и нарисовать новые. Возвращает слова строки для распознанного слоя. */
  private editScanWords(
    doc: mupdf.PDFDocument,
    page: mupdf.PDFPage,
    fonts: { regular: mupdf.Font; bold: mupdf.Font },
    style: ScanStyle,
    old: LineWord[],
    next: string[],
    changes: WordChange[],
    block: [number, number],
  ): HiddenWord[] {
    const analyzed = analyzeScanLine(page, old);
    if (!analyzed) {
      throw new EditorError("Не удалось найти эту строку на скане. Выберите «Только текст» — изменится только распознанный текст.");
    }
    // Новые слова — цветом и жирностью заменяемых (у вставки — соседних): в строке бывают
    // жирная дата или номер, вписанный от руки синей ручкой.
    const erased = changes.flatMap((c) => Array.from({ length: c.to - c.from }, (_, i) => c.from + i));
    const nearby = erased.length > 0 ? erased : changes.flatMap((c) => [c.from - 1, c.from]).filter((k) => k >= 0 && k < old.length);
    const look = { ...analyzed, ink: wordsInk(analyzed, nearby) ?? analyzed.ink };
    const font = (style.bold ?? wordsBold(look, nearby) ?? look.bold) ? fonts.bold : fonts.regular;
    const size = scanFontSize(look, style.serif);
    // Насколько шрифт скана шире или уже выбранного — по словам, найденным на скане.
    let inkWidth = 0;
    let fontWidth = 0;
    old.forEach((word, k) => {
      const span = look.spans[k];
      if (!span) return;
      inkWidth += span[1] - span[0];
      fontWidth += measureText(font, word.text, size);
    });
    const stretch = fontWidth > 0 ? Math.min(1.2, Math.max(0.8, inkWidth / fontWidth)) : 1;
    const space = measureText(font, " ", size) * stretch;
    const left = (k: number) => look.spans[k]?.[0] ?? old[k].rect[0];
    const right = (k: number) => look.spans[k]?.[1] ?? old[k].rect[2];
    const [, y0, , y1] = old[0].rect;

    // Как строка прижата — по краям текста страницы: от этого зависит, куда растёт правка.
    const lineL = left(0);
    const lineR = right(old.length - 1);
    const near = 2 * space;
    const anchor: LineAnchor =
      lineL - block[0] < near
        ? "left"
        : block[1] - lineR < near && lineL > block[0] + 0.25 * (block[1] - block[0])
          ? "right"
          : lineL - block[0] > 4 * space && Math.abs(lineL + lineR - block[0] - block[1]) / 2 < near
            ? "center"
            : "left";
    const texts = changes.map((c) => next.slice(c.nfrom, c.nto).join(" "));
    const layout = layoutLine(
      old.map((_, k) => ({ left: left(k), right: right(k), fixed: look.fused[k] })),
      changes.map((c, ci) => ({ from: c.from, to: c.to, width: texts[ci] ? measureText(font, texts[ci], size) * stretch : 0 })),
      space,
      anchor,
      [Math.min(block[0], lineL), Math.max(block[1], lineR)],
    );
    const shifts = new Map(layout.shifts.flatMap((dx, k): [number, number][] => (dx !== 0 ? [[k, dx]] : [])));

    const monochrome = eraseScanWords(doc, page, look, erased, shifts);
    const runs: ScanRun[] = [];
    const words: HiddenWord[] = [];
    const keep = (k: number) => {
      const word = hiddenWord(old[k]);
      const dx = layout.shifts[k];
      words.push(dx === 0 ? word : { ...word, rect: [word.rect[0] + dx, word.rect[1], word.rect[2] + dx, word.rect[3]] });
    };
    let k = 0;
    changes.forEach((c, ci) => {
      for (; k < c.from; k++) keep(k);
      const run = layout.runs[ci];
      if (run) {
        runs.push({ text: texts[ci], x: run.x, scale: run.scale });
        let cx = run.x;
        for (const token of next.slice(c.nfrom, c.nto)) {
          const w = measureText(font, token, size) * stretch * run.scale;
          words.push({ text: token, rect: [cx, y0, cx + w, y1] });
          cx += w + space * run.scale;
        }
      }
      k = c.to;
    });
    for (; k < old.length; k++) keep(k);
    drawScanText(doc, page, font, runs, size, stretch, look, monochrome);
    return words;
  }

  /**
   * Шрифт документа, которым строку можно написать текстом text целиком. Годятся только символы,
   * которые этим шрифтом уже напечатаны в документе: в урезанном шрифте таблица ToUnicode
   * может перечислять и выброшенные глифы, а напечатанные глифы в нём точно есть.
   */
  private ownFont(
    page: mupdf.PDFPage,
    pageIndex: number,
    line: TextLine,
    text: string,
  ): { ref: mupdf.PDFObject; encode: TextEncoder } | null {
    const fonts = findDocFonts(page, line.fontName).filter((f) => f.codes);
    if (fonts.length === 0) return null;
    const used = this.printedChars(pageIndex, line.fontName, new Set([...text].filter((ch) => !/\s/.test(ch))));
    for (const font of fonts) {
      const codes = new Map([...font.codes!].filter(([ch]) => used.has(ch)));
      const encode = docFontEncoder(codes, text);
      if (encode) return { ref: font.ref, encode };
    }
    return null;
  }

  /** Символы, напечатанные шрифтом fontName: сначала на странице pageIndex, затем на остальных, пока не найдены все needed. */
  private printedChars(pageIndex: number, fontName: string, needed: Set<string>): Set<string> {
    const found = new Set<string>();
    const count = this.requireDoc().countPages();
    const order = [pageIndex, ...Array.from({ length: count }, (_, i) => i).filter((i) => i !== pageIndex)];
    for (const i of order) {
      this.withPage(i, (page) => {
        const stext = page.toStructuredText("preserve-whitespace");
        try {
          stext.walk({
            onChar(c, _origin, font) {
              if (font.getName() === fontName) found.add(c);
            },
          });
        } finally {
          stext.destroy();
        }
      });
      if ([...needed].every((ch) => found.has(ch))) break;
    }
    return found;
  }

  /** Шрифты Windows на замену шрифту строки, по похожести. */
  private replacementFonts(pageIndex: number, line: LineData): string[] {
    if (line.hidden) return [DEFAULT_TEXT_FONT];
    const traits = this.withPage(pageIndex, (page) => findDocFonts(page, line.fontName)[0]?.traits);
    const { serif, mono } = traits ?? traitsFromName(line.fontName);
    return fontCandidates(line.fontName, { bold: line.flags.bold, italic: line.flags.italic, serif, mono });
  }

  /** Текст страницы (видимый и распознанный) для копирования. */
  pageText(pageIndex: number): string {
    const page = this.loadPage(pageIndex);
    const stext = page.toStructuredText("preserve-whitespace");
    try {
      return stext.asText().replace(/ /g, " ").trimEnd();
    } finally {
      stext.destroy();
      page.destroy();
    }
  }

  /** Текст всего документа; страницы отделены заголовками, если их больше одной. */
  documentText(): string {
    const count = this.requireDoc().countPages();
    const parts: string[] = [];
    for (let i = 0; i < count; i++) {
      const text = this.pageText(i);
      parts.push(count > 1 ? `=== Страница ${i + 1} ===\n\n${text}` : text);
    }
    return parts.join("\n\n") + "\n";
  }

  // ---------- распознавание ----------

  /** Что на страницах: обычный текст, уже распознанный текст, скан или пусто. */
  ocrPlan(pages: number[]): { page: number; kind: PageKind }[] {
    return this.checkPages(pages).map((i) => {
      const page = this.loadPage(i);
      try {
        return { page: i, kind: analyzePage(page).kind };
      } finally {
        page.destroy();
      }
    });
  }

  /** Картинка страницы для распознавания. */
  ocrImage(pageIndex: number): OcrImage {
    const page = this.loadPage(pageIndex);
    try {
      return renderForOcr(page);
    } finally {
      page.destroy();
    }
  }

  /**
   * Записать результаты распознавания одной отменяемой операцией. Прежний распознанный слой
   * этой программы на странице заменяется. Возвращает число страниц, где найден текст.
   */
  async applyOcr(
    results: { page: number; image: Pick<OcrImage, "scale" | "originX" | "originY">; result: OcrResult }[],
  ): Promise<number> {
    if (results.length === 0) return 0;
    this.checkPages(results.map((r) => r.page));
    const font = await this.loadFont([DEFAULT_TEXT_FONT]);
    return this.op("Распознавание текста", (doc) => {
      let found = 0;
      for (const r of results) {
        const page = this.loadPage(r.page);
        removeOcrLayer(doc, page);
        const lines = toHiddenLines(r.result, r.image);
        if (lines.length > 0) {
          insertHiddenText(doc, page, font.font, this.fontRef(doc, font.file, font.font), lines);
          found++;
        }
        page.destroy();
      }
      return found;
    });
  }

  // ---------- внутреннее ----------

  private requireDoc(): mupdf.PDFDocument {
    if (!this.doc) throw new EditorError("Документ не открыт.");
    return this.doc;
  }

  private loadPage(index: number): mupdf.PDFPage {
    const doc = this.requireDoc();
    if (!Number.isInteger(index) || index < 0 || index >= doc.countPages()) {
      throw new EditorError(`Нет страницы ${index + 1}.`);
    }
    return doc.loadPage(index);
  }

  private withPage<T>(index: number, fn: (page: mupdf.PDFPage) => T): T {
    const page = this.loadPage(index);
    try {
      return fn(page);
    } finally {
      page.destroy();
    }
  }

  private checkPages(pages: number[]): number[] {
    const count = this.requireDoc().countPages();
    for (const i of pages) {
      if (!Number.isInteger(i) || i < 0 || i >= count) throw new EditorError(`Нет страницы ${i + 1}.`);
    }
    return pages;
  }

  private rotationOf(page: mupdf.PDFPage): Rotation {
    const r = page.getObject().getInheritable("Rotate");
    const v = r.isNull() ? 0 : r.asNumber();
    return ((((Math.round(v / 90) * 90) % 360) + 360) % 360) as Rotation;
  }

  private findLine(pageIndex: number, lineId: number) {
    const page = this.loadPage(pageIndex);
    try {
      const line = extractLines(page)[lineId];
      if (!line) throw new EditorError("Строка не найдена.");
      return line;
    } finally {
      page.destroy();
    }
  }

  private snapshot(): Uint8Array {
    return toBytes(this.requireDoc().saveToBuffer(""));
  }

  /** Заменить открытый документ состоянием из снимка. */
  private replaceDoc(bytes: Uint8Array): void {
    const pdf = parsePdf(bytes, this.password);
    this.doc?.destroy();
    this.doc = pdf;
    this.fontRefs.clear();
  }

  private restore(s: Snapshot): void {
    this.replaceDoc(s.bytes);
    this.stateId = s.id;
  }

  /** Одна отменяемая операция: всё или ничего. */
  private op<T>(label: string, fn: (doc: mupdf.PDFDocument) => T): T {
    const before = this.snapshot();
    let result: T;
    try {
      result = fn(this.requireDoc());
    } catch (e) {
      this.replaceDoc(before);
      throw e;
    }
    this.undoStack.push({ bytes: before, id: this.stateId, label });
    this.redoStack = [];
    this.stateId = this.nextId++;
    let total = this.undoStack.reduce((sum, s) => sum + s.bytes.length, 0);
    while (this.undoStack.length > MAX_UNDO_STEPS || (total > MAX_HISTORY_BYTES && this.undoStack.length > 1)) {
      total -= this.undoStack.shift()!.bytes.length;
    }
    return result;
  }

  private async loadFont(candidates: string[]): Promise<{ file: string; font: mupdf.Font }> {
    for (const file of candidates) {
      const cached = this.fontObjects.get(file);
      if (cached) return { file, font: cached };
      const bytes = await this.fonts.load(file);
      if (bytes) {
        const font = new mupdf.Font(file.replace(/\.\w+$/, ""), bytes);
        this.fontObjects.set(file, font);
        return { file, font };
      }
    }
    throw new EditorError("Не найден подходящий шрифт в C:\\Windows\\Fonts.");
  }

  /** Внедрённый в документ шрифт; переиспользуется, пока объект жив (после undo — добавляется заново). */
  private fontRef(doc: mupdf.PDFDocument, file: string, font: mupdf.Font): mupdf.PDFObject {
    const cached = this.fontRefs.get(file);
    if (cached) {
      try {
        const obj = cached.ref.resolve();
        if (obj.isDictionary() && obj.get("BaseFont").asName() === cached.baseFont) return cached.ref;
      } catch {
        // объект удалён отменой — добавим заново
      }
    }
    const ref = doc.addFont(font);
    fixSpaceMapping(ref, font);
    this.fontRefs.set(file, { ref, baseFont: ref.resolve().get("BaseFont").asName() });
    this.addedFonts = true;
    return ref;
  }
}
