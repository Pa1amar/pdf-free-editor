import * as mupdf from "mupdf";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FontProvider } from "../src/core/fonts";

const WIN_FONTS = "C:/Windows/Fonts/";

export const nodeFonts: FontProvider = {
  async load(file) {
    try {
      return new Uint8Array(readFileSync(WIN_FONTS + file));
    } catch {
      return null;
    }
  },
};

export interface FixtureLine {
  text: string;
  x: number;
  /** Базовая линия, от верха страницы. */
  y: number;
  size: number;
  font?: string;
}

/**
 * PDF A4 с текстом, записанным самим MuPDF (DocumentWriter + fillText) —
 * независимо от кода записи редактора.
 */
export function makePdf(pages: Array<{ lines: FixtureLine[]; rotate?: number }>): Uint8Array {
  const buf = new mupdf.Buffer();
  const writer = new mupdf.DocumentWriter(buf, "pdf", "");
  for (const p of pages) {
    const dev = writer.beginPage([0, 0, 595, 842]);
    for (const l of p.lines) {
      const font = new mupdf.Font("F", readFileSync(WIN_FONTS + (l.font ?? "arial.ttf")));
      const text = new mupdf.Text();
      text.showString(font, [l.size, 0, 0, -l.size, l.x, l.y], l.text);
      dev.fillText(text, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, [0, 0, 0], 1);
    }
    writer.endPage();
  }
  writer.close();
  let bytes = buf.asUint8Array().slice();
  if (pages.some((p) => p.rotate)) {
    const doc = new mupdf.PDFDocument(bytes);
    pages.forEach((p, i) => {
      if (p.rotate) doc.loadPage(i).getObject().put("Rotate", p.rotate);
    });
    bytes = doc.saveToBuffer("").asUint8Array().slice();
  }
  return bytes;
}

export function pageText(bytes: Uint8Array, index: number): string {
  const doc = new mupdf.PDFDocument(bytes);
  const text = doc.loadPage(index).toStructuredText("").asText();
  doc.destroy();
  return text;
}

export function pageCount(bytes: Uint8Array): number {
  const doc = new mupdf.PDFDocument(bytes);
  const n = doc.countPages();
  doc.destroy();
  return n;
}

/** Сохранить PNG страницы в test-output/ для ручного просмотра. */
export function dumpPng(bytes: Uint8Array, index: number, name: string): string {
  const dir = join(process.cwd(), "test-output");
  if (!existsSync(dir)) mkdirSync(dir);
  const doc = new mupdf.PDFDocument(bytes);
  const pix = doc.loadPage(index).toPixmap(mupdf.Matrix.scale(1.5, 1.5), mupdf.ColorSpace.DeviceRGB, false, true);
  const file = join(dir, name + ".png");
  writeFileSync(file, pix.asPNG());
  doc.destroy();
  return file;
}
