import * as mupdf from "mupdf";
import { describe, expect, it } from "vitest";
import { PdfEditor } from "../src/core/editor";
import { makePdf, nodeFonts, pageCount, pageText } from "./fixtures";

/** PDF из n страниц с текстом «Страница N». */
function numbered(n: number) {
  return makePdf(Array.from({ length: n }, (_, i) => ({ lines: [{ text: `Страница ${i + 1}`, x: 72, y: 100, size: 20 }] })));
}

function order(bytes: Uint8Array): string[] {
  return Array.from({ length: pageCount(bytes) }, (_, i) => pageText(bytes, i).trim().replace(/ /g, " "));
}

function rotations(bytes: Uint8Array): number[] {
  const doc = new mupdf.PDFDocument(bytes);
  const r = Array.from({ length: doc.countPages() }, (_, i) => {
    const v = doc.loadPage(i).getObject().getInheritable("Rotate");
    return v.isNull() ? 0 : v.asNumber();
  });
  doc.destroy();
  return r;
}

function encrypted(bytes: Uint8Array, password: string): Uint8Array {
  const doc = new mupdf.PDFDocument(bytes);
  const out = doc.saveToBuffer(`encrypt=aes-256,user-password=${password},owner-password=${password}`).asUint8Array().slice();
  doc.destroy();
  return out;
}

describe("открытие и сохранение", () => {
  it("открывает, сообщает о страницах и сохраняет", () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(numbered(2));
    expect(ed.pages()).toEqual([
      { width: 595, height: 842, rotation: 0 },
      { width: 595, height: 842, rotation: 0 },
    ]);
    expect(ed.modified).toBe(false);
    expect(order(ed.save())).toEqual(["Страница 1", "Страница 2"]);
  });

  it("сообщает о повреждённом файле понятной ошибкой", () => {
    const ed = new PdfEditor(nodeFonts);
    expect(() => ed.open(new TextEncoder().encode("это не pdf"))).toThrow(/повреждён|не PDF/);
  });

  it("требует пароль и проверяет его", () => {
    const bytes = encrypted(numbered(1), "secret");
    const ed = new PdfEditor(nodeFonts);
    expect(() => ed.open(bytes)).toThrow(expect.objectContaining({ name: "PasswordRequiredError" }));
    expect(() => ed.open(bytes, "wrong")).toThrow(expect.objectContaining({ name: "WrongPasswordError" }));
    ed.open(bytes, "secret");
    expect(ed.pages()).toHaveLength(1);
  });

  it("рендерит страницу в RGBA нужного размера", () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(numbered(1));
    const r = ed.render(0, 0.5);
    expect(r.width).toBe(298);
    expect(r.height).toBe(421);
    expect(r.pixels.length).toBe(r.width * r.height * 4);
    expect(r.pixels[3]).toBe(255); // непрозрачный белый фон
    expect(r.pixels.some((v, i) => i % 4 === 0 && v < 128)).toBe(true); // есть тёмный текст
  });
});

describe("страницы", () => {
  it("поворачивает выбранные страницы и отменяет поворот", () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(numbered(3));
    ed.rotatePages([0, 2], 90);
    expect(ed.pages().map((p) => p.rotation)).toEqual([90, 0, 90]);
    expect(ed.pages()[0]).toMatchObject({ width: 842, height: 595 });
    ed.rotatePages([0], -90);
    expect(rotations(ed.save())).toEqual([0, 0, 90]);
    ed.undo();
    expect(ed.pages().map((p) => p.rotation)).toEqual([90, 0, 90]);
    ed.undo();
    expect(ed.pages().map((p) => p.rotation)).toEqual([0, 0, 0]);
    ed.redo();
    expect(ed.pages().map((p) => p.rotation)).toEqual([90, 0, 90]);
  });

  it("удаляет страницы, но не все", () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(numbered(4));
    ed.deletePages([1, 3]);
    expect(order(ed.save())).toEqual(["Страница 1", "Страница 3"]);
    expect(() => ed.deletePages([0, 1])).toThrow(/все страницы/);
    ed.undo();
    expect(order(ed.save())).toEqual(["Страница 1", "Страница 2", "Страница 3", "Страница 4"]);
  });

  it("переставляет страницы", () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(numbered(3));
    ed.movePages([2, 0, 1]);
    expect(order(ed.save())).toEqual(["Страница 3", "Страница 1", "Страница 2"]);
    expect(() => ed.movePages([0, 0, 1])).toThrow(/порядок/);
    ed.undo();
    expect(order(ed.save())).toEqual(["Страница 1", "Страница 2", "Страница 3"]);
  });

  it("добавляет страницы другого PDF в конец", () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(numbered(2));
    ed.appendPdf(makePdf([{ lines: [{ text: "Чужая", x: 72, y: 100, size: 20 }] }]));
    expect(order(ed.save())).toEqual(["Страница 1", "Страница 2", "Чужая"]);
    ed.undo();
    expect(order(ed.save())).toEqual(["Страница 1", "Страница 2"]);
  });

  it("извлекает выбранные страницы в новый PDF, не меняя документ", () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(numbered(4));
    const part = ed.extractPages([3, 1]);
    expect(order(part)).toEqual(["Страница 4", "Страница 2"]);
    expect(ed.pages()).toHaveLength(4);
    expect(ed.modified).toBe(false);
  });

  it("отмечает изменения и сбрасывает отметку при сохранении", () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(numbered(2));
    expect(ed.canUndo()).toBe(false);
    ed.rotatePages([0], 90);
    expect(ed.modified).toBe(true);
    expect(ed.canUndo()).toBe(true);
    ed.save();
    expect(ed.modified).toBe(true); // байты получены, но файл ещё не записан
    ed.markSaved();
    expect(ed.modified).toBe(false);
    ed.undo(); // отмена работает и после сохранения
    expect(ed.pages()[0].rotation).toBe(0);
    expect(ed.modified).toBe(true);
    ed.redo(); // вернулись к сохранённому состоянию
    expect(ed.modified).toBe(false);
    expect(ed.undoLabel()).toBe("Поворот страниц");
  });

  it("неудачная операция не оставляет следов", () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(numbered(2));
    expect(() => ed.deleteAnnotation(0, 5)).toThrow(/не найдена/);
    expect(ed.canUndo()).toBe(false);
    expect(ed.modified).toBe(false);
  });

  it("отмена в защищённом паролем документе", () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(encrypted(numbered(2), "secret"), "secret");
    ed.rotatePages([1], 90);
    ed.undo();
    ed.redo();
    expect(ed.pages()[1].rotation).toBe(90);
  });
});
