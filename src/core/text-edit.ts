import * as mupdf from "mupdf";
import { WORD_HEIGHT_EM, type HiddenWord } from "./content";
import { transformPoint, transformVector } from "./geometry";
import type { FontFlags, Point, Rect, RGB, TextLine } from "./types";

/** Слово строки. У невидимого слова rect — как у слова распознанного слоя (см. insertHiddenText). */
export interface LineWord extends HiddenWord {
  hidden: boolean;
}

export interface LineData extends TextLine {
  flags: FontFlags;
  words: LineWord[];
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
 * Невидимые глифы (режим 3 Tr — так пишут распознанный текст сканов): по началу глифа —
 * его кегль, или null, если глиф видимый. Структурированный текст MuPDF невидимость не сообщает,
 * а кегль сообщает вместе с растяжением Tz, поэтому глифы собираются отдельным проходом по странице.
 */
function hiddenGlyphTest(page: mupdf.PDFPage): (p: Point) => number | null {
  const cells = new Map<string, { p: Point; size: number }[]>();
  const cell = (x: number, y: number) => `${Math.floor(x)},${Math.floor(y)}`;
  const dev = new mupdf.Device({
    ignoreText(text, ctm) {
      text.walk({
        showGlyph(_font, trm) {
          const p = transformPoint([trm[4], trm[5]], ctm);
          // Вертикальный масштаб глифа: растяжение Tz меняет только горизонтальный.
          const up = transformVector([trm[2], trm[3]], ctm);
          const glyph = { p, size: Math.hypot(up[0], up[1]) };
          const key = cell(p[0], p[1]);
          const list = cells.get(key);
          if (list) list.push(glyph);
          else cells.set(key, [glyph]);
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
  if (cells.size === 0) return () => null;
  return ([x, y]) => {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const found = cells.get(cell(x + dx, y + dy))?.find(({ p }) => Math.abs(p[0] - x) < 0.3 && Math.abs(p[1] - y) < 0.3);
        if (found) return found.size;
      }
    }
    return null;
  };
}

/** Строки текста страницы с параметрами первого символа (шрифт, размер, цвет). */
export function extractLines(page: mupdf.PDFPage): LineData[] {
  const hiddenSize = hiddenGlyphTest(page);
  const stext = page.toStructuredText("preserve-whitespace,preserve-spans");
  const lines: LineData[] = [];
  let cur: Omit<LineData, "id"> | null = null;
  let started = false;
  let word: { text: string; x0: number; x1: number; top: number; bottom: number; baseline: number; size: number; hidden: boolean } | null = null;
  const endWord = () => {
    if (cur && word) {
      const rect: Rect = word.hidden
        ? [word.x0, word.baseline - word.size * WORD_HEIGHT_EM, word.x1, word.baseline]
        : [word.x0, word.top, word.x1, word.bottom];
      cur.words.push({ text: word.text, rect, hidden: word.hidden });
    }
    word = null;
  };
  try {
    stext.walk({
      beginLine(bbox, wmode, dir) {
        started = false;
        word = null;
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
          words: [],
        };
      },
      onChar(c, origin, font, size, quad, color) {
        if (!cur) return;
        if (/\s/.test(c)) {
          endWord();
        } else {
          const xs = [quad[0], quad[2], quad[4], quad[6]];
          const ys = [quad[1], quad[3], quad[5], quad[7]];
          const [x0, x1, top, bottom] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
          if (word) {
            word.text += c;
            word.x0 = Math.min(word.x0, x0);
            word.x1 = Math.max(word.x1, x1);
            word.top = Math.min(word.top, top);
            word.bottom = Math.max(word.bottom, bottom);
          } else {
            const glyphSize = hiddenSize(origin);
            word = { text: c, x0, x1, top, bottom, baseline: origin[1], size: glyphSize ?? size, hidden: glyphSize !== null };
          }
        }
        if (!started) {
          started = true;
          cur.origin = origin;
          cur.hidden = hiddenSize(origin) !== null;
          cur.size = size;
          cur.fontName = font.getName();
          cur.color = toRGB(color);
          cur.flags = { bold: font.isBold(), italic: font.isItalic(), serif: font.isSerif(), mono: font.isMono() };
        }
        cur.text += c === " " ? " " : c;
      },
      endLine() {
        endWord();
        if (cur && cur.text.trim() !== "") lines.push({ id: lines.length, ...cur });
        cur = null;
      },
    });
  } finally {
    stext.destroy();
  }
  return mergeRecognizedRows(lines);
}

/**
 * Распознанный слой пишется по слову (у каждого своё растяжение Tz), и MuPDF отдаёт слова
 * отдельными строками. Слова одной строки скана лежат на одной базовой линии одного кегля —
 * собираем их обратно, чтобы строка правилась целиком.
 */
function mergeRecognizedRows(lines: LineData[]): LineData[] {
  const out: LineData[] = [];
  const rows = new Map<string, LineData>();
  for (const line of lines) {
    if (!line.hidden || !line.horizontal || line.words.some((w) => !w.hidden)) {
      out.push(line);
      continue;
    }
    const key = line.origin[1].toFixed(1);
    const row = rows.get(key);
    if (!row) {
      const copy = { ...line, words: [...line.words] };
      rows.set(key, copy);
      out.push(copy);
      continue;
    }
    row.words.push(...line.words);
    row.bbox = [
      Math.min(row.bbox[0], line.bbox[0]),
      Math.min(row.bbox[1], line.bbox[1]),
      Math.max(row.bbox[2], line.bbox[2]),
      Math.max(row.bbox[3], line.bbox[3]),
    ];
  }
  for (const row of rows.values()) {
    row.words.sort((a, b) => a.rect[0] - b.rect[0]);
    row.text = row.words.map((w) => w.text).join(" ");
    row.origin = [row.words[0].rect[0], row.origin[1]];
    const heights = row.words.map((w) => w.rect[3] - w.rect[1]).sort((a, b) => a - b);
    row.size = heights[Math.floor(heights.length / 2)] / WORD_HEIGHT_EM;
  }
  return out.map((line, id) => ({ ...line, id }));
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
