import * as mupdf from "mupdf";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PdfEditor } from "../src/core/editor";
import type { OcrResult, Rect } from "../src/core/types";
import { jpegQuality, wordsInk, type ScanLook } from "../src/core/scan-edit";
import { diffWords } from "../src/core/word-diff";
import { dumpPng, nodeFonts } from "./fixtures";

// Скан счёта: 200 DPI, перекос 0,7°, шум, JPEG (см. tests/fixtures/make-scan.mjs) и ответ OCR по нему.
// Исходник — tests/fixtures/invoice.pdf: заголовок Arial Bold 16, реквизиты Arial 11, абзацы Times 12.
const SCAN = new Uint8Array(readFileSync("tests/fixtures/scan-invoice.pdf"));
const OCR: OcrResult = JSON.parse(readFileSync("tests/fixtures/scan-invoice.ocr.json", "utf8"));

async function recognized() {
  const ed = new PdfEditor(nodeFonts);
  ed.open(SCAN);
  await ed.applyOcr([{ page: 0, image: { scale: 200 / 72, originX: 0, originY: 0 }, result: OCR }]);
  return ed;
}

function line(ed: PdfEditor, start: string) {
  const found = ed.textLines(0).find((l) => l.text.startsWith(start));
  if (!found) throw new Error(`нет строки «${start}»`);
  return found;
}

/** Картинка скана страницы в серых тонах (пиксели и масштаб: пикселей на пункт). */
function scanImage(bytes: Uint8Array) {
  const doc = new mupdf.PDFDocument(bytes);
  const xo = doc.loadPage(0).getObject().get("Resources").get("XObject");
  let found: { pix: mupdf.Pixmap; filter: string; width: number } | null = null;
  xo.forEach((ref) => {
    const obj = ref.resolve();
    if (obj.get("SMask").isNull() && obj.get("Width").asNumber() > 1000) {
      found = { pix: doc.loadImage(ref).toPixmap(), filter: obj.get("Filter").toString(), width: obj.get("Width").asNumber() };
    }
  });
  if (!found) throw new Error("нет картинки скана");
  return found as { pix: mupdf.Pixmap; filter: string; width: number };
}

/** Тёмных пикселей картинки скана в прямоугольнике страницы. */
function darkPixels(image: { pix: mupdf.Pixmap }, rect: Rect, scale: number): number {
  const px = image.pix.getPixels();
  const w = image.pix.getWidth();
  let n = 0;
  for (let y = Math.floor(rect[1] * scale); y < Math.ceil(rect[3] * scale); y++) {
    for (let x = Math.floor(rect[0] * scale); x < Math.ceil(rect[2] * scale); x++) if (px[y * w + x] < 100) n++;
  }
  return n;
}

/**
 * Прямоугольник (в пунктах), где отрисовки страницы a и b (RGBA) заметно различаются.
 * Мелкие расхождения — ореолы JPEG после пересжатия — не в счёт.
 */
function changedArea(a: Uint8ClampedArray, b: Uint8ClampedArray, width: number, scale: number): Rect | null {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < a.length; i += 4) {
    if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) < 90) continue;
    const p = i / 4;
    const [x, y] = [p % width, Math.floor(p / width)];
    [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x + 1), Math.max(y1, y + 1)];
  }
  return x0 === Infinity ? null : [x0 / scale, y0 / scale, x1 / scale, y1 / scale];
}

function render(ed: PdfEditor) {
  const r = ed.render(0, 2);
  return { pixels: r.pixels, width: r.width };
}

describe("изменения строки по словам", () => {
  it("находит заменённые, вставленные и удалённые слова", () => {
    expect(diffWords(["a", "b", "c"], ["a", "b", "c"])).toEqual([]);
    expect(diffWords(["№", "245", "от"], ["№", "246", "от"])).toEqual([{ from: 1, to: 2, nfrom: 1, nto: 2 }]);
    expect(diffWords(["a", "b"], ["a", "x", "b"])).toEqual([{ from: 1, to: 1, nfrom: 1, nto: 2 }]);
    expect(diffWords(["a", "b", "c"], ["a", "c"])).toEqual([{ from: 1, to: 2, nfrom: 1, nto: 1 }]);
    expect(diffWords(["a", "b"], [])).toEqual([{ from: 0, to: 2, nfrom: 0, nto: 0 }]);
    expect(diffWords(["x", "b", "y"], ["z", "b", "w"])).toEqual([
      { from: 0, to: 1, nfrom: 0, nto: 1 },
      { from: 2, to: 3, nfrom: 2, nto: 3 },
    ]);
  });
});

describe("качество JPEG", () => {
  it("угадывается по таблице квантования", () => {
    const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [0, 0, 64, 64], false);
    const px = pix.getPixels();
    for (let i = 0; i < px.length; i++) px[i] = (i * 37) % 251;
    for (const q of [55, 75, 90]) expect(Math.abs(jpegQuality(pix.asJPEG(q))! - q)).toBeLessThanOrEqual(1);
    pix.destroy();
    expect(jpegQuality(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
  });
});

describe("цвет чернил слова", () => {
  it("берётся по середине штрихов этого слова", () => {
    // Слово 0 — синяя ручка со светлым краем, слово 1 — чёрная печать.
    const n = 200;
    const rgb = new Uint8Array(3 * n);
    const lum = new Uint8Array(n);
    const paint = (i: number, c: [number, number, number]) => {
      rgb.set(c, 3 * i);
      lum[i] = Math.round(0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2]);
    };
    const blue = Array.from({ length: 60 }, (_, i) => i);
    const black = Array.from({ length: 60 }, (_, i) => 100 + i);
    blue.forEach((i) => paint(i, i < 40 ? [30, 50, 170] : [150, 170, 230]));
    black.forEach((i) => paint(i, [20, 20, 20]));
    const look = { raster: { rgb, lum }, pixels: [blue, black, [1, 2]] } as unknown as ScanLook;
    const ink = wordsInk(look, [0])!.map((c) => Math.round(c * 255));
    expect(ink).toEqual([30, 50, 170]);
    expect(wordsInk(look, [1])!.map((c) => Math.round(c * 255))).toEqual([20, 20, 20]);
    expect(wordsInk(look, [2])).toBeNull();
  });
});

describe("строки распознанного слоя", () => {
  it("правятся целиком, а не по слову", async () => {
    const ed = await recognized();
    const title = line(ed, "Счёт на оплату");
    expect(title.text).toBe("Счёт на оплату № 245 от 3 декабря 2026 г.");
    expect(title.hidden).toBe(true);
    expect(title.size).toBeGreaterThan(12);
  });

  it("по скану угадываются кегль, жирность и цвет", async () => {
    const ed = await recognized();
    const look = (start: string) => ed.scanLineLook(0, line(ed, start).id)!;
    const title = look("Счёт на оплату");
    expect(title.size.sans).toBeGreaterThan(15);
    expect(title.size.sans).toBeLessThan(17.5);
    expect(title.bold).toBe(true);
    expect(Math.max(...title.color)).toBeLessThan(0.15);
    expect(title.serif).toBe(false);
    const buyer = look("Покупатель");
    expect(Math.abs(buyer.size.sans - 11)).toBeLessThan(1);
    expect(buyer.serif).toBe(false);
    expect(buyer.bold).toBe(false);
    const paragraph = look("Всего наименований");
    expect(Math.abs(paragraph.size.serif - 12)).toBeLessThan(1);
    expect(paragraph.serif).toBe(true);
    expect(paragraph.bold).toBe(false);
  });
});

describe("правка текста на скане", () => {
  it("меняет только изменённое слово, и старых пикселей в скане не остаётся", async () => {
    const ed = await recognized();
    const before = render(ed);
    const title = line(ed, "Счёт на оплату");
    const beforeImage = scanImage(ed.save());
    const scale = beforeImage.width / ed.pages()[0].width;
    // «245» в заголовке: x ≈ 213…240, базовая линия ≈ 122 (см. распознанный слой).
    const word: Rect = [212, 106, 241, 124];
    expect(darkPixels(beforeImage, word, scale)).toBeGreaterThan(200);

    await ed.replaceLine(0, title.id, "Счёт на оплату № 246 от 3 декабря 2026 г.", { serif: false, bold: true });

    expect(ed.pageText(0)).toContain("Счёт на оплату № 246 от 3 декабря 2026 г.");
    expect(ed.pageText(0)).not.toContain("№ 245");
    const area = changedArea(before.pixels, render(ed).pixels, before.width, 2)!;
    expect(area[0]).toBeGreaterThan(205);
    expect(area[2]).toBeLessThan(248);
    expect(area[1]).toBeGreaterThan(98);
    expect(area[3]).toBeLessThan(130);

    const saved = ed.save();
    const after = scanImage(saved);
    expect(after.filter).toContain("DCTDecode");
    expect(darkPixels(after, word, scale)).toBeLessThan(5);
    expect(saved.length).toBeLessThan(SCAN.length * 1.6);
    dumpPng(saved, 0, "scan-edit");
  });

  it("жирность новых слов — как у заменяемых", async () => {
    // Тёмных точек в изменённой области после правки: у жирного шрифта их заметно больше.
    const ink = async (start: string, text: string, bold: boolean | null) => {
      const ed = await recognized();
      const before = render(ed);
      await ed.replaceLine(0, line(ed, start).id, text, { serif: false, bold });
      const after = render(ed);
      const [x0, y0, x1, y1] = changedArea(before.pixels, after.pixels, before.width, 2)!.map((v) => Math.round(v * 2));
      let n = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (after.pixels[(y * after.width + x) * 4] < 100) n++;
      return n;
    };
    const title = "Счёт на оплату № 246 от 3 декабря 2026 г.";
    const titleAuto = await ink("Счёт на оплату", title, null);
    expect(titleAuto).toBe(await ink("Счёт на оплату", title, true));
    expect(titleAuto).toBeGreaterThan((await ink("Счёт на оплату", title, false)) * 1.15);
    const buyer = "Покупатель: ООО «Берёзка», ИНН 5029876544";
    const buyerAuto = await ink("Покупатель", buyer, null);
    expect(buyerAuto).toBe(await ink("Покупатель", buyer, false));
    expect(buyerAuto * 1.15).toBeLessThan(await ink("Покупатель", buyer, true));
  });

  it("правка только распознанного текста скан не трогает", async () => {
    const ed = await recognized();
    const before = render(ed);
    await ed.replaceLine(0, line(ed, "Покупатель").id, "Покупатель: ООО «Ромашка», ИНН 5029876543", null);
    expect(changedArea(before.pixels, render(ed).pixels, before.width, 2)).toBeNull();
    expect(ed.pageText(0)).toContain("Покупатель: ООО «Ромашка», ИНН 5029876543");
  });

  it("удаление слова стирает его, отмена возвращает скан", async () => {
    const ed = await recognized();
    const before = render(ed);
    const title = line(ed, "Счёт на оплату");
    await ed.replaceLine(0, title.id, "Счёт на оплату № 245 от 3 декабря 2026", { serif: false, bold: true });
    expect(ed.pageText(0)).toContain("декабря 2026\n");
    const area = changedArea(before.pixels, render(ed).pixels, before.width, 2)!;
    expect(area[0]).toBeGreaterThan(385);
    ed.undo();
    expect(changedArea(before.pixels, render(ed).pixels, before.width, 2)).toBeNull();
  });

  it("повторное распознавание после правки скана не удваивает текст", async () => {
    const ed = await recognized();
    await ed.replaceLine(0, line(ed, "Счёт на оплату").id, "Счёт на оплату № 246 от 3 декабря 2026 г.", { serif: false, bold: true });
    await ed.applyOcr([{ page: 0, image: { scale: 200 / 72, originX: 0, originY: 0 }, result: OCR }]);
    expect(ed.pageText(0).split("Поставщик:").length - 1).toBe(1);
  });
});
