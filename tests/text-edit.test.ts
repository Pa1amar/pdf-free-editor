import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PdfEditor } from "../src/core/editor";
import { fontCandidates } from "../src/core/fonts";
import { dumpPng, makePdf, nodeFonts, pageText } from "./fixtures";

const EDGE_PDF = "tests/fixtures/edge-sample.pdf";

function twoLines() {
  return makePdf([
    {
      lines: [
        { text: "Привет, мир", x: 72, y: 100, size: 14 },
        { text: "Вторая строка", x: 72, y: 130, size: 14 },
      ],
    },
  ]);
}

describe("fontCandidates", () => {
  it("сопоставляет имя из PDF с файлом Windows", () => {
    const flags = { bold: false, italic: false, serif: false, mono: false };
    expect(fontCandidates("ABCDEF+TimesNewRomanPS-BoldMT", flags)[0]).toBe("timesbd.ttf");
    expect(fontCandidates("Arial-ItalicMT", flags)[0]).toBe("ariali.ttf");
    expect(fontCandidates("Calibri", flags)[0]).toBe("calibri.ttf");
  });

  it("берёт запасной по признакам, если семейство неизвестно", () => {
    expect(fontCandidates("XYZ", { bold: false, italic: false, serif: true, mono: false })[0]).toBe("times.ttf");
    expect(fontCandidates("XYZ", { bold: false, italic: false, serif: false, mono: true })[0]).toBe("cour.ttf");
    expect(fontCandidates("XYZ", { bold: true, italic: false, serif: false, mono: false })[0]).toBe("arialbd.ttf");
  });
});

describe("правка текста", () => {
  it("находит строки с параметрами", () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(twoLines());
    const lines = ed.textLines(0);
    expect(lines.map((l) => l.text.trim())).toEqual(["Привет, мир", "Вторая строка"]);
    expect(lines[0].size).toBeCloseTo(14, 1);
    expect(lines[0].horizontal).toBe(true);
    expect(lines[0].origin[1]).toBeCloseTo(100, 0);
  });

  it("заменяет строку кириллицей, не трогая соседнюю", async () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(twoLines());
    await ed.replaceLine(0, 0, "Здравствуй, вселенная");
    const saved = ed.save();
    const text = pageText(saved, 0);
    expect(text).toContain("Здравствуй, вселенная");
    expect(text).toContain("Вторая строка");
    expect(text).not.toContain("Привет");

    const again = new PdfEditor(nodeFonts);
    again.open(saved);
    const lines = again.textLines(0);
    const edited = lines.find((l) => l.text.includes("Здравствуй"))!;
    expect(edited.origin[1]).toBeCloseTo(100, 0);
    expect(edited.size).toBeCloseTo(14, 1);
    dumpPng(saved, 0, "replace-line");
  });

  it("пустой текст удаляет строку", async () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(twoLines());
    await ed.replaceLine(0, 1, "");
    const text = pageText(ed.save(), 0);
    expect(text).toContain("Привет, мир");
    expect(text).not.toContain("Вторая");
  });

  it("отмена правки возвращает исходный текст", async () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(twoLines());
    await ed.replaceLine(0, 0, "Новое");
    ed.undo();
    const text = pageText(ed.save(), 0);
    expect(text).toContain("Привет, мир");
    expect(text).not.toContain("Новое");
    ed.redo();
    expect(pageText(ed.save(), 0)).toContain("Новое");
  });

  it("новый текст на повёрнутой странице горизонтален на экране", async () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(makePdf([{ lines: [], rotate: 90 }]));
    await ed.addText(0, [100, 100], "Текст на повёрнутой\nвторая строка", 16, [1, 0, 0]);
    const saved = ed.save();
    const again = new PdfEditor(nodeFonts);
    again.open(saved);
    const lines = again.textLines(0);
    expect(lines.map((l) => l.text.trim())).toEqual(["Текст на повёрнутой", "вторая строка"]);
    expect(lines.every((l) => l.horizontal)).toBe(true);
    expect(lines[0].origin[0]).toBeCloseTo(100, 0);
    expect(lines[0].origin[1]).toBeCloseTo(100, 0);
    expect(lines[0].color[0]).toBeCloseTo(1, 1);
    // пробелы при копировании — обычные, не неразрывные
    expect(pageText(saved, 0)).toContain("Текст на повёрнутой");
    expect(pageText(saved, 0)).not.toContain(" ");
    dumpPng(saved, 0, "rotated-text");
  });

  it.runIf(existsSync(EDGE_PDF))("правит строку в реальном PDF из Edge", async () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(new Uint8Array(readFileSync(EDGE_PDF)));
    const before = ed.textLines(0);
    const target = before.find((l) => l.text.includes("Сумма договора"))!;
    expect(target).toBeDefined();
    await ed.replaceLine(0, target.id, "Сумма договора составляет 150 000 рублей.");
    const saved = ed.save();
    const text = pageText(saved, 0);
    expect(text).toContain("150 000 рублей");
    expect(text).not.toContain("120 000");
    for (const l of before.filter((l) => l.id !== target.id)) {
      expect(text).toContain(l.text.trim());
    }
    dumpPng(saved, 0, "edge-edited");
  });
});
