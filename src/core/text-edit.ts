import * as mupdf from "mupdf";
import { transformPoint } from "./geometry";
import type { FontFlags, Point, RGB, TextLine } from "./types";

export interface LineData extends TextLine {
  flags: FontFlags;
}

function toRGB(color: mupdf.Color | number[] | undefined): RGB {
  if (!color || color.length === 0) return [0, 0, 0];
  if (color.length === 1) return [color[0], color[0], color[0]];
  if (color.length === 4) {
    const [c, m, y, k] = color as number[];
    return [(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)];
  }
  return [color[0], color[1], color[2]] as RGB;
}

/**
 * Проверка «символ невидимый» (режим 3 Tr — так пишут распознанный текст сканов).
 * Структурированный текст MuPDF этого не сообщает, поэтому начала невидимых глифов
 * собираются отдельным проходом по странице и сравниваются по координатам.
 */
function hiddenGlyphTest(page: mupdf.PDFPage): (p: Point) => boolean {
  const cells = new Map<string, Point[]>();
  const cell = (x: number, y: number) => `${Math.floor(x)},${Math.floor(y)}`;
  const dev = new mupdf.Device({
    ignoreText(text, ctm) {
      text.walk({
        showGlyph(_font, trm) {
          const p = transformPoint([trm[4], trm[5]], ctm);
          const key = cell(p[0], p[1]);
          const list = cells.get(key);
          if (list) list.push(p);
          else cells.set(key, [p]);
        },
      });
    },
  });
  try {
    page.run(dev, mupdf.Matrix.identity);
    dev.close();
  } finally {
    dev.destroy();
  }
  if (cells.size === 0) return () => false;
  return ([x, y]) => {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const list = cells.get(cell(x + dx, y + dy));
        if (list?.some((p) => Math.abs(p[0] - x) < 0.3 && Math.abs(p[1] - y) < 0.3)) return true;
      }
    }
    return false;
  };
}

/** Строки текста страницы с параметрами первого символа (шрифт, размер, цвет). */
export function extractLines(page: mupdf.PDFPage): LineData[] {
  const isHidden = hiddenGlyphTest(page);
  const stext = page.toStructuredText("preserve-whitespace,preserve-spans");
  const lines: LineData[] = [];
  let cur: Omit<LineData, "id"> | null = null;
  let started = false;
  try {
    stext.walk({
      beginLine(bbox, wmode, dir) {
        started = false;
        cur = {
          text: "",
          bbox,
          origin: [bbox[0], bbox[3]],
          size: 0,
          fontName: "",
          color: [0, 0, 0],
          horizontal: wmode === 0 && Math.abs(dir[1]) < 1e-3 && dir[0] > 0,
          hidden: false,
          flags: { bold: false, italic: false, serif: false, mono: false },
        };
      },
      onChar(c, origin, font, size, _quad, color) {
        if (!cur) return;
        if (!started) {
          started = true;
          cur.origin = origin;
          cur.hidden = isHidden(origin);
          cur.size = size;
          cur.fontName = font.getName();
          cur.color = toRGB(color);
          cur.flags = { bold: font.isBold(), italic: font.isItalic(), serif: font.isSerif(), mono: font.isMono() };
        }
        cur.text += c === " " ? " " : c;
      },
      endLine() {
        if (cur && cur.text.trim() !== "") lines.push({ id: lines.length, ...cur });
        cur = null;
      },
    });
  } finally {
    stext.destroy();
  }
  return lines;
}

/**
 * Удалить глифы строки через redaction без чёрной заливки и без затрагивания
 * картинок и векторной графики. Рамка чуть сжата по вертикали, чтобы не задеть соседние строки.
 */
export function redactLine(page: mupdf.PDFPage, line: TextLine): void {
  const [x0, y0, x1, y1] = line.bbox;
  const inset = (y1 - y0) * 0.15;
  const annot = page.createAnnotation("Redact");
  annot.setRect([x0 - 0.5, y0 + inset, x1 + 0.5, y1 - inset]);
  annot.applyRedaction(
    0,
    mupdf.PDFPage.REDACT_IMAGE_NONE,
    mupdf.PDFPage.REDACT_LINE_ART_NONE,
    mupdf.PDFPage.REDACT_TEXT_REMOVE,
  );
}
