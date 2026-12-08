import * as mupdf from "mupdf";
import { describe, expect, it } from "vitest";
import { PdfEditor } from "../src/core/editor";
import { dumpPng, makePdf, nodeFonts } from "./fixtures";

function sample() {
  return makePdf([
    {
      lines: [
        { text: "Первая строка текста", x: 72, y: 100, size: 16 },
        { text: "Вторая строка текста", x: 72, y: 140, size: 16 },
      ],
    },
  ]);
}

function reopen(bytes: Uint8Array) {
  const ed = new PdfEditor(nodeFonts);
  ed.open(bytes);
  return ed;
}

/** Красная картинка 4×2 в PNG. */
function redPng(): Uint8Array {
  const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 4, 2], false);
  pix.clear(0);
  const px = pix.getPixels();
  for (let i = 0; i < px.length; i += 3) px[i] = 255;
  return pix.asPNG().slice();
}

describe("аннотации", () => {
  it("маркер выделяет текст между двумя точками", () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(sample());
    expect(ed.addHighlight(0, [70, 90], [250, 102], [1, 1, 0])).toBe(true);
    expect(ed.addHighlight(0, [300, 500], [400, 600], [1, 1, 0])).toBe(false); // там нет текста
    const annots = reopen(ed.save()).annotations(0);
    expect(annots).toHaveLength(1);
    expect(annots[0].type).toBe("Highlight");
    expect(annots[0].rect[1]).toBeLessThan(100);
  });

  it("карандаш, прямоугольник и заметка сохраняются", () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(sample());
    ed.addInk(0, [[[100, 300], [150, 320], [200, 300]]], [0, 0, 1], 2);
    ed.addRect(0, [100, 400, 300, 500], [1, 0, 0], 3);
    ed.addNote(0, [400, 100], "Проверить сумму");
    const saved = ed.save();
    const annots = reopen(saved).annotations(0);
    expect(annots.map((a) => a.type)).toEqual(["Ink", "Square", "Text"]);
    const doc = new mupdf.PDFDocument(saved);
    const note = doc.loadPage(0).getAnnotations().find((a) => a.getType() === "Text")!;
    expect(note.getContents()).toBe("Проверить сумму");
    doc.destroy();
    dumpPng(saved, 0, "annotations");
  });

  it("удаляет аннотацию и отменяет удаление", () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(sample());
    ed.addRect(0, [100, 400, 300, 500], [1, 0, 0], 3);
    ed.addNote(0, [400, 100], "Заметка");
    ed.deleteAnnotation(0, 0);
    expect(ed.annotations(0).map((a) => a.type)).toEqual(["Text"]);
    ed.undo();
    expect(ed.annotations(0).map((a) => a.type)).toEqual(["Square", "Text"]);
  });
});

describe("картинки", () => {
  it("вставляет картинку с сохранением пропорций", () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(sample());
    ed.addImage(0, [100, 200, 300, 400], redPng()); // 4×2 → 200×100 по центру: y 250..350
    const saved = ed.save();
    const r = reopen(saved).render(0, 1);
    const at = (x: number, y: number) => Array.from(r.pixels.slice((y * r.width + x) * 4, (y * r.width + x) * 4 + 3));
    expect(at(200, 300)).toEqual([255, 0, 0]);
    expect(at(200, 220)).toEqual([255, 255, 255]); // выше вписанной картинки — пусто
    dumpPng(saved, 0, "image");
  });

  it("сообщает о нечитаемой картинке", () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(sample());
    expect(() => ed.addImage(0, [0, 0, 10, 10], new Uint8Array([1, 2, 3]))).toThrow(/картинку/);
    expect(ed.canUndo()).toBe(false);
  });

  it("картинка на повёрнутой странице стоит ровно", () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(makePdf([{ lines: [], rotate: 90 }]));
    ed.addImage(0, [100, 100, 300, 200], redPng()); // ровно 2:1 — заполняет рамку
    const r = reopen(ed.save()).render(0, 1);
    const at = (x: number, y: number) => Array.from(r.pixels.slice((y * r.width + x) * 4, (y * r.width + x) * 4 + 3));
    expect(at(110, 110)).toEqual([255, 0, 0]);
    expect(at(290, 190)).toEqual([255, 0, 0]);
    expect(at(110, 210)).toEqual([255, 255, 255]);
  });
});
