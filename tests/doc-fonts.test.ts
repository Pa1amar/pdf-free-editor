import * as mupdf from "mupdf";
import { describe, expect, it } from "vitest";
import { docFontEncoder, parseToUnicode, traitsFromName } from "../src/core/doc-fonts";
import { PdfEditor } from "../src/core/editor";
import { fontCandidates } from "../src/core/fonts";
import { makePdf, nodeFonts } from "./fixtures";

describe("ToUnicode", () => {
  it("разбирает bfchar и bfrange в обратную таблицу", () => {
    const cmap = `
      2 beginbfchar
      <0003> <0020>
      <0011> <0430>
      endbfchar
      2 beginbfrange
      <0013> <0015> <0031>
      <0020> <0021> [<0041> <D835DC00>]
      endbfrange`;
    const codes = parseToUnicode(cmap, 2);
    expect(codes.get(" ")).toBe("0003");
    expect(codes.get("а")).toBe("0011");
    expect(codes.get("1")).toBe("0013");
    expect(codes.get("3")).toBe("0015");
    expect(codes.get("A")).toBe("0020");
    expect(codes.get("\u{1D400}")).toBe("0021");
  });

  it("однобайтовые коды, неразрывный пробел и мягкий перенос", () => {
    const codes = parseToUnicode("beginbfchar <41> <0041> <A0> <00A0> <AD> <00AD> endbfchar", 1);
    expect(codes.get("A")).toBe("41");
    expect(codes.get(" ")).toBe("a0");
    expect(codes.get("-")).toBe("ad");
  });

  it("пропускает лигатуры и коды не той длины", () => {
    const codes = parseToUnicode("beginbfchar <0005> <00660069> <05> <0042> endbfchar", 2);
    expect(codes.size).toBe(0);
  });
});

describe("кодировщик шрифта документа", () => {
  const codes = new Map([
    ["1", "0013"],
    ["0", "0012"],
    [".", "0010"],
  ]);

  it("пишет коды; пробела нет в шрифте — сдвиг", () => {
    expect(docFontEncoder(codes, "10.0 1")!("10.0 1")).toBe("[<0013001200100012> -278 <0013>]");
  });

  it("нет символа — null", () => {
    expect(docFontEncoder(codes, "15")).toBeNull();
  });
});

describe("признаки шрифта по имени", () => {
  it("рубленые без явных признаков, засечки и моноширинные — по имени", () => {
    expect(traitsFromName("EAAAAA+AvenirLT-Book")).toEqual({ serif: false, mono: false });
    expect(traitsFromName("Avenir-Roman")).toEqual({ serif: false, mono: false });
    expect(traitsFromName("PTSans-Regular")).toEqual({ serif: false, mono: false });
    expect(traitsFromName("ABCDEF+PTSerif-Bold").serif).toBe(true);
    expect(traitsFromName("Garamond").serif).toBe(true);
    expect(traitsFromName("CourierNewPSMT").mono).toBe(true);
  });

  it("незнакомый рубленый шрифт заменяется Arial, а не Times", () => {
    const flags = { bold: false, italic: false, ...traitsFromName("EAAAAB+AvenirLT-Heavy") };
    expect(fontCandidates("EAAAAB+AvenirLT-Heavy", flags)[0]).toBe("arialbd.ttf");
  });
});

/**
 * Как в счетах из генераторов PDF: внедрённый урезанный шрифт незнакомого семейства.
 * MuPDF при урезке оставляет ToUnicode полным, хотя глифов в шрифте уже нет.
 */
function subsetInvoice(): Uint8Array {
  const raw = makePdf([
    {
      lines: [
        { text: "Invoice 088001353190", x: 72, y: 100, size: 14, font: "corbel.ttf" },
        { text: "Total 100.00", x: 72, y: 130, size: 14, font: "corbel.ttf" },
      ],
    },
  ]);
  const doc = new mupdf.PDFDocument(raw);
  doc.subsetFonts();
  const out = doc.saveToBuffer("garbage").asUint8Array().slice();
  doc.destroy();
  return out;
}

function fontsOnPage(bytes: Uint8Array): string[] {
  const doc = new mupdf.PDFDocument(bytes);
  const names: string[] = [];
  const seen = new Set<number>();
  doc
    .loadPage(0)
    .getObject()
    .getInheritable("Resources")
    .get("Font")
    .forEach((f) => {
      if (seen.has(f.asIndirect())) return;
      seen.add(f.asIndirect());
      names.push(f.get("BaseFont").asName());
    });
  doc.destroy();
  return names;
}

describe("правка шрифтом документа", () => {
  it("исправленная строка пишется тем же шрифтом, новый шрифт не добавляется", async () => {
    const src = subsetInvoice();
    const ed = new PdfEditor(nodeFonts);
    ed.open(src);
    const total = ed.textLines(0).find((l) => l.text.startsWith("Total"))!;
    await ed.replaceLine(0, total.id, "Total 150.00");

    const saved = ed.save();
    expect(fontsOnPage(saved)).toEqual(fontsOnPage(src));
    const again = new PdfEditor(nodeFonts);
    again.open(saved);
    const edited = again.textLines(0).find((l) => l.text.startsWith("Total"))!;
    expect(edited.text.trim()).toBe("Total 150.00");
    expect(edited.fontName).toBe(total.fontName);
    expect(edited.origin[1]).toBeCloseTo(total.origin[1], 0);
    expect(edited.size).toBeCloseTo(total.size, 1);
  });

  it("символа нет среди напечатанных этим шрифтом — похожий шрифт Windows без засечек", async () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(subsetInvoice());
    const total = ed.textLines(0).find((l) => l.text.startsWith("Total"))!;
    // «2» и «7» в документе не напечатаны: их глифов в урезанном шрифте нет.
    await ed.replaceLine(0, total.id, "Total 270.00");
    const edited = ed.textLines(0).find((l) => l.text.startsWith("Total"))!;
    expect(edited.text.trim()).toBe("Total 270.00");
    expect(edited.fontName).toMatch(/Arial/);
  });

  it("правку шрифтом документа можно отменить", async () => {
    const ed = new PdfEditor(nodeFonts);
    ed.open(subsetInvoice());
    const total = ed.textLines(0).find((l) => l.text.startsWith("Total"))!;
    await ed.replaceLine(0, total.id, "Total 150.00");
    ed.undo();
    expect(ed.textLines(0).map((l) => l.text.trim())).toContain("Total 100.00");
  });
});
