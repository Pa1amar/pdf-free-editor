import * as mupdf from "mupdf";
import type { HiddenWord } from "./content";
import { fixWords } from "./ocr-fix";
import type { OcrImage, OcrResult, PageKind, Rect } from "./types";

/**
 * Распознавание сканов: подготовка картинки страницы для OCR, разбор того, что на странице,
 * и перевод результата OCR в строки невидимого слоя. Сам OCR выполняется снаружи (в Windows).
 */

/**
 * Разрешение для распознавания. Замеры на сканах 200 и 300 DPI: лучше всего — родное разрешение
 * скана; увеличение (200 → 300 DPI) ухудшает распознавание Windows на 2–3 % слов.
 * Поэтому скан распознаётся в своём разрешении (в пределах MIN…MAX), страница без картинок — в DEFAULT.
 */
export const OCR_DPI_DEFAULT = 250;
export const OCR_DPI_MIN = 150;
export const OCR_DPI_MAX = 400;
/** Предел по длинной стороне: больше — медленнее и без выигрыша в качестве. */
export const OCR_MAX_SIDE = 4200;

/** Сколько видимого текста считать «обычным текстом страницы», а не надписью поверх скана. */
const TEXT_PAGE_CHARS = 50;

export interface PageAnalysis {
  kind: PageKind;
  visibleChars: number;
  hiddenChars: number;
  /** Доля страницы, закрытая картинками (0..1). */
  imageCoverage: number;
}

export function analyzePage(page: mupdf.PDFPage): PageAnalysis {
  let visible = 0;
  let hidden = 0;
  let imageArea = 0;
  let paths = 0;
  const glyphs = (text: mupdf.Text) => {
    let n = 0;
    text.walk({ showGlyph: () => void n++ });
    return n;
  };
  const area = (m: mupdf.Matrix) => Math.abs(m[0] * m[3] - m[1] * m[2]);
  const dev = new mupdf.Device({
    fillText: (text) => void (visible += glyphs(text)),
    strokeText: (text) => void (visible += glyphs(text)),
    ignoreText: (text) => void (hidden += glyphs(text)),
    fillImage: (_image, ctm) => void (imageArea += area(ctm)),
    fillImageMask: (_image, ctm) => void (imageArea += area(ctm)),
    fillPath: () => void paths++,
    strokePath: () => void paths++,
  });
  try {
    page.runPageContents(dev, mupdf.Matrix.identity);
    dev.close();
  } finally {
    dev.destroy();
  }
  const [x0, y0, x1, y1] = page.getBounds();
  const imageCoverage = Math.min(1, imageArea / Math.max(1, (x1 - x0) * (y1 - y0)));
  let kind: PageKind;
  if (visible >= TEXT_PAGE_CHARS) kind = "text";
  else if (hidden > 0) kind = "ocr";
  else if (imageCoverage >= 0.3 || paths >= 200) kind = "scan";
  else kind = "empty";
  return { kind, visibleChars: visible, hiddenChars: hidden, imageCoverage };
}

/** Картинка меньше этой доли страницы (логотип, подпись, печать) не задаёт разрешение скана. */
const MIN_IMAGE_SHARE = 0.05;

/**
 * Родное разрешение скана, пикселей на пункт; null — картинок нет.
 * Копиры сохраняют скан слоями (MRC): фон — JPEG 150 DPI, текст — маски 300 DPI. Поэтому берём
 * наибольшее разрешение среди заметных картинок, а не разрешение самой большой.
 */
export function nativeScale(page: mupdf.PDFPage): number | null {
  const [x0, y0, x1, y1] = page.getBounds();
  const pageArea = Math.max(1, (x1 - x0) * (y1 - y0));
  let best: { area: number; scale: number } | null = null;
  let largest: { area: number; scale: number } | null = null;
  const consider = (image: mupdf.Image, m: mupdf.Matrix) => {
    const area = Math.abs(m[0] * m[3] - m[1] * m[2]);
    const width = Math.hypot(m[0], m[1]);
    if (width <= 0) return;
    const scale = image.getWidth() / width;
    if (!largest || area > largest.area) largest = { area, scale };
    if (area >= MIN_IMAGE_SHARE * pageArea && (!best || scale > best.scale)) best = { area, scale };
  };
  const dev = new mupdf.Device({ fillImage: consider, fillImageMask: (image, m) => consider(image, m) });
  try {
    page.runPageContents(dev, mupdf.Matrix.identity);
    dev.close();
  } finally {
    dev.destroy();
  }
  return (best as { scale: number } | null)?.scale ?? (largest as { scale: number } | null)?.scale ?? null;
}

/** Страница в оттенках серого в разрешении скана (см. OCR_DPI_*), без аннотаций. */
export function renderForOcr(page: mupdf.PDFPage): OcrImage {
  const [x0, y0, x1, y1] = page.getBounds();
  const native = nativeScale(page) ?? OCR_DPI_DEFAULT / 72;
  const dpiScale = Math.min(OCR_DPI_MAX / 72, Math.max(OCR_DPI_MIN / 72, native));
  const scale = Math.min(dpiScale, OCR_MAX_SIDE / Math.max(x1 - x0, y1 - y0));
  const pix = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceGray, false, false);
  try {
    const width = pix.getWidth();
    const height = pix.getHeight();
    const stride = pix.getStride();
    const src = pix.getPixels();
    const pixels = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) pixels.set(src.subarray(y * stride, y * stride + width), y * width);
    return { width, height, scale, originX: pix.getX(), originY: pix.getY(), pixels };
  } finally {
    pix.destroy();
  }
}

interface Row {
  words: HiddenWord[];
  top: number;
  bottom: number;
}

const center = (r: { top: number; bottom: number }) => (r.top + r.bottom) / 2;

/**
 * Результат OCR → строки невидимого слоя в координатах страницы, в порядке чтения.
 * Строки OCR на одной высоте (ячейки таблицы, «Руководитель … Бухгалтер …») собираются
 * в одну строку слева направо — так таблица копируется по строкам, а не по столбцам.
 */
export function toHiddenLines(result: OcrResult, image: Pick<OcrImage, "scale" | "originX" | "originY">): HiddenWord[][] {
  const toPage = (x: number, y: number) => [(x + image.originX) / image.scale, (y + image.originY) / image.scale];
  // Правила исправлений написаны под ошибки OCR Windows; PP-OCR их почти не делает,
  // а на украинском тексте правила могут навредить.
  const fix = !result.engine?.startsWith("PP-OCR");
  const rows: Row[] = [];
  const lines = result.lines
    .map((line) =>
      line.words.map((w) => {
        const [a, b] = toPage(w.x, w.y);
        const [c, d] = toPage(w.x + w.w, w.y + w.h);
        // Строка из одной «з» — номер в ячейке таблицы: предлог отдельной строкой не бывает.
        const text = fix && line.words.length === 1 && /^[Зз]$/.test(w.text) ? "3" : w.text;
        return { text, rect: [a, b, c, d] as Rect };
      }),
    )
    .filter((words) => words.length > 0)
    .map((words) => ({
      words,
      top: Math.min(...words.map((w) => w.rect[1])),
      bottom: Math.max(...words.map((w) => w.rect[3])),
    }))
    .sort((a, b) => center(a) - center(b));

  for (const line of lines) {
    const height = line.bottom - line.top;
    const row = rows.find((r) => {
      const overlapsHorizontally = r.words.some((w) =>
        line.words.some((v) => v.rect[0] < w.rect[2] && w.rect[0] < v.rect[2]),
      );
      return !overlapsHorizontally && Math.abs(center(r) - center(line)) < 0.4 * Math.min(height, r.bottom - r.top);
    });
    if (row) {
      row.words.push(...line.words);
      row.top = Math.min(row.top, line.top);
      row.bottom = Math.max(row.bottom, line.bottom);
    } else {
      rows.push({ ...line, words: [...line.words] });
    }
  }

  return rows
    .sort((a, b) => center(a) - center(b))
    .map((row) => {
      const words = [...row.words].sort((a, b) => a.rect[0] - b.rect[0]);
      if (!fix) return words;
      const fixed = fixWords(words.map((w) => w.text));
      return words.map((w, i) => ({ ...w, text: fixed[i] }));
    });
}
