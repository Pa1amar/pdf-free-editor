import * as mupdf from "mupdf";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PdfEditor } from "../src/core/editor";
import { fixWords } from "../src/core/ocr-fix";
import type { OcrResult } from "../src/core/types";
import { dumpPng, makePdf, nodeFonts, pageText } from "./fixtures";

// Скан счёта (200 DPI, перекос 0,7°, шум, JPEG) и настоящий ответ OCR Windows по нему
// (см. tests/fixtures/make-scan.mjs и тест recognizes_russian_scan в src-tauri/src/ocr.rs).
const SCAN = new Uint8Array(readFileSync("tests/fixtures/scan-invoice.pdf"));
const DIGITAL = new Uint8Array(readFileSync("tests/fixtures/invoice.pdf"));
const OCR: OcrResult = JSON.parse(readFileSync("tests/fixtures/scan-invoice.ocr.json", "utf8"));
const SCAN_IMAGE = { scale: 200 / 72, originX: 0, originY: 0 };

async function recognizedScan() {
  const ed = new PdfEditor(nodeFonts);
  ed.open(SCAN);
  await ed.applyOcr([{ page: 0, image: SCAN_IMAGE, result: OCR }]);
  return ed;
}

function render(ed: PdfEditor): Uint8ClampedArray {
  return ed.render(0, 1).pixels;
}

/** Доля слов эталона, найденных в тексте (без учёта порядка). */
function wordRecall(truth: string, text: string): number {
  const words = (s: string) => s.split(/\s+/).filter(Boolean);
  const pool = new Map<string, number>();
  for (const w of words(text)) pool.set(w, (pool.get(w) ?? 0) + 1);
  const expected = words(truth);
  let hit = 0;
  for (const w of expected) {
    const n = pool.get(w) ?? 0;
    if (n > 0) {
      hit++;
      pool.set(w, n - 1);
    }
  }
  return hit / expected.length;
}

describe("исправление ошибок OCR", () => {
  it("правит типичные ошибки в числах, номерах и формах собственности", () => {
    expect(fixWords(["Поставщик:", "000", "«Северный", "ветер»"])).toEqual(["Поставщик:", "ООО", "«Северный", "ветер»"]);
    expect(fixWords(["Счёт", "N2", "245", "от", "З", "декабря"])).toEqual(["Счёт", "№", "245", "от", "3", "декабря"]);
    expect(fixWords(["наименований", "З,", "на"])).toEqual(["наименований", "3,", "на"]);
    expect(fixWords(["Петрова", "З.", "А."])).toEqual(["Петрова", "З.", "А."]);
    expect(fixWords(["18", "ооо,оо"])).toEqual(["18", "000,00"]);
    expect(fixWords(["НДС", "200/0:", "21"])).toEqual(["НДС", "20%:", "21"]);
    expect(fixWords(["1О0,5О"])).toEqual(["100,50"]);
    expect(fixWords(["Kpесло"])).toEqual(["Кресло"]);
    expect(fixWords(["reference:", "lNV-2026/245,"])).toEqual(["reference:", "INV-2026/245,"]);
  });

  it("украинский предлог «з» не превращает в цифру", () => {
    const uk = ["Відповідно", "до", "наказу", "згідно", "з", "положенням"];
    expect(fixWords(uk)).toEqual(uk);
    expect(fixWords(["З", "повагою,"])).toEqual(["З", "повагою,"]);
    expect(fixWords(["працює", "з", "грудня", "2026"])).toEqual(["працює", "з", "грудня", "2026"]);
    expect(fixWords(["Наказ", "від", "з", "грудня"])).toEqual(["Наказ", "від", "3", "грудня"]);
    expect(fixWords(["от", "З", "декабря"])).toEqual(["от", "3", "декабря"]);
  });

  it("не трогает обычные слова", () => {
    const words = ["О", "поставке", "товара", "в", "срок", "Иванов", "И.", "И.", "INV-2026/245", "ООО", "оно"];
    expect(fixWords(words)).toEqual(words);
  });
});

describe("разбор страниц перед распознаванием", () => {
  it("отличает скан, обычный текст и пустую страницу", () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(SCAN);
    expect(ed.ocrPlan([0])).toEqual([{ page: 0, kind: "scan" }]);
    ed.open(DIGITAL);
    expect(ed.ocrPlan([0])[0].kind).toBe("text");
    ed.open(makePdf([{ lines: [] }]));
    expect(ed.ocrPlan([0])[0].kind).toBe("empty");
  });

  it("готовит серую картинку в родном разрешении скана", () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(SCAN);
    const img = ed.ocrImage(0);
    const [w, h] = [ed.pages()[0].width, ed.pages()[0].height];
    expect(img.scale).toBeCloseTo(200 / 72, 3); // скан сделан в 200 DPI
    expect(Math.abs(img.width - w * img.scale)).toBeLessThan(2);
    expect(Math.abs(img.height - h * img.scale)).toBeLessThan(2);
    expect(img.pixels.length).toBe(img.width * img.height);
  });

  it("страницу без картинок рисует в 250 DPI, мелкий скан — не ниже 150 DPI", () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(makePdf([{ lines: [{ text: "Текст", x: 72, y: 100, size: 12 }] }]));
    expect(ed.ocrImage(0).scale).toBeCloseTo(250 / 72, 5);

    const doc = new mupdf.PDFDocument();
    const tiny = new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [0, 0, 600, 840], false); // ~72 DPI на A4
    tiny.clear(255);
    const res = doc.addObject({ XObject: { Im0: doc.addImage(new mupdf.Image(tiny)) } });
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, res, "q 595 0 0 842 0 0 cm /Im0 Do Q"));
    ed.open(doc.saveToBuffer("").asUint8Array().slice());
    expect(ed.ocrImage(0).scale).toBeCloseTo(150 / 72, 5);
  });
});

describe("скан копира со слоями (MRC)", () => {
  it("рисуется в разрешении слоя с текстом, а не фона", () => {
    // Фон — JPEG 150 DPI на всю страницу, текст — маска 300 DPI на её половину, логотип 600 DPI — крошечный.
    const doc = new mupdf.PDFDocument();
    const gray = (w: number, h: number) => {
      const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [0, 0, w, h], false);
      pix.clear(255);
      return doc.addImage(new mupdf.Image(pix));
    };
    const res = doc.addObject({ XObject: { Bg: gray(1240, 1754), Fg: gray(2480, 1754), Logo: gray(100, 100) } });
    const content = "q 595 0 0 842 0 0 cm /Bg Do Q q 595 0 0 421 0 421 cm /Fg Do Q q 12 0 0 12 20 20 cm /Logo Do Q";
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, res, content));
    const ed = new PdfEditor(nodeFonts);
    ed.open(doc.saveToBuffer("").asUint8Array().slice());
    expect(ed.ocrImage(0).scale).toBeCloseTo(2480 / 595, 3);
  });
});

describe("невидимый слой распознанного текста", () => {
  it("текст копируется, исправлен и совпадает с оригиналом", async () => {
    const ed = await recognizedScan();
    const text = ed.pageText(0);
    for (const expected of [
      "ООО «Северный ветер», ИНН 7701234567",
      "Счёт на оплату № 245 от 3 декабря 2026 г.",
      "1 Бумага офисная А4, 500 листов 40 450,00 18 000,00",
      "В том числе НДС 20%: 21 900,00 руб.",
      "Payment reference: INV-2026/245, due 15.12.2026",
      "АО «Пример-Банк»",
      "Всего наименований 3, на сумму",
    ]) {
      expect(text).toContain(expected);
    }
    const truth = pageText(DIGITAL, 0);
    const recall = wordRecall(truth, text);
    console.log(`Слов эталона найдено: ${(recall * 100).toFixed(1)}%`);
    expect(recall).toBeGreaterThan(0.95);
    dumpPng(ed.save(), 0, "ocr-scan");
  });

  it("ответ PP-OCR не «исправляет»: правила написаны под ошибки OCR Windows", async () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(SCAN);
    const word = (text: string, x: number) => ({ text, x, y: 100, w: 40, h: 30 });
    const line = { words: [word("Kpесло", 100), word("з", 160)] };
    await ed.applyOcr([{ page: 0, image: SCAN_IMAGE, result: { angle: null, engine: "PP-OCRv6, процессор", lines: [line] } }]);
    expect(ed.pageText(0)).toContain("Kpесло з");
    ed.open(SCAN);
    await ed.applyOcr([{ page: 0, image: SCAN_IMAGE, result: { angle: null, engine: "Windows", lines: [line] } }]);
    expect(ed.pageText(0)).toContain("Кресло з");
  });

  it("повторное распознавание после правки строки не удваивает текст", async () => {
    const ed = await recognizedScan();
    const line = ed.textLines(0).find((l) => l.text.startsWith("Покупатель"))!;
    await ed.replaceLine(0, line.id, "Покупатель: ООО «Ромашка»");
    await ed.applyOcr([{ page: 0, image: SCAN_IMAGE, result: OCR }]);
    const text = ed.pageText(0);
    expect(text.split("Поставщик:").length - 1).toBe(1);
    expect(text).not.toContain("Ромашка");
  });

  it("слой невидим: картинка страницы не меняется", async () => {
    const plain = new PdfEditor(nodeFonts);
    plain.open(SCAN);
    const ed = await recognizedScan();
    expect(render(ed)).toEqual(render(plain));
  });

  it("слова лежат на своих местах на скане", async () => {
    const ed = await recognizedScan();
    const doc = new mupdf.PDFDocument(ed.save());
    const hits = doc.loadPage(0).search("Покупатель");
    expect(hits.length).toBe(1);
    // В ответе OCR слово «Покупатель:» — x 184, y 382, 200 DPI.
    const word = OCR.lines.flatMap((l) => l.words).find((w) => w.text.startsWith("Покупатель"))!;
    const quad = hits[0][0];
    expect(Math.abs(quad[0] - word.x * (72 / 200))).toBeLessThan(1.5);
    expect(Math.abs(quad[5] - (word.y + word.h) * (72 / 200))).toBeLessThan(4);
  });

  it("повторное распознавание заменяет слой, а не дублирует", async () => {
    const ed = await recognizedScan();
    expect(ed.ocrPlan([0])[0].kind).toBe("ocr");
    await ed.applyOcr([{ page: 0, image: SCAN_IMAGE, result: OCR }]);
    const doc = new mupdf.PDFDocument(ed.save());
    expect(doc.loadPage(0).search("Покупатель").length).toBe(1);
  });

  it("распознавание отменяется одним шагом", async () => {
    const ed = await recognizedScan();
    expect(ed.undoLabel()).toBe("Распознавание текста");
    ed.undo();
    expect(ed.pageText(0)).toBe("");
    expect(ed.ocrPlan([0])[0].kind).toBe("scan");
  });

  it("правка распознанной строки меняет только невидимый текст", async () => {
    const ed = await recognizedScan();
    const before = render(ed);
    const line = ed.textLines(0).find((l) => l.text.startsWith("Итого"))!;
    expect(line.hidden).toBe(true);
    await ed.replaceLine(0, line.id, "Итого: 131 400,00 рублей");
    expect(ed.pageText(0)).toContain("Итого: 131 400,00 рублей");
    expect(ed.undoLabel()).toBe("Исправление распознанного текста");
    expect(render(ed)).toEqual(before);
    expect(ed.textLines(0).find((l) => l.text.startsWith("Итого"))?.hidden).toBe(true);
  });

  it("обычный текст не считается невидимым", () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(DIGITAL);
    expect(ed.textLines(0).every((l) => !l.hidden)).toBe(true);
  });

  it("текст документа — с заголовками страниц", async () => {
    const ed = await recognizedScan();
    ed.appendPdf(DIGITAL);
    const text = ed.documentText();
    expect(text.startsWith("=== Страница 1 ===")).toBe(true);
    expect(text).toContain("=== Страница 2 ===");
  });
});
