import * as mupdf from "mupdf";
import { insertImage, measureText, ownResources, type HiddenWord } from "./content";
import { nativeScale } from "./ocr";
import { EditorError, type Rect, type RGB } from "./types";

/**
 * Правка текста на скане: строка оценивается по пикселям (цвет чернил и бумаги, базовая линия
 * с перекосом, высота букв, жирность), чернила изменённых слов стираются в самих картинках скана,
 * а новый текст рисуется картинкой в разрешении скана. Страница остаётся сканом с распознанным
 * слоем: старые пиксели не сохраняются, а повторное распознавание прочитает новый текст.
 */

/** Шрифты для правки скана и высота их строчных и прописных букв в долях кегля. */
export const SCAN_FONTS = {
  serif: { regular: "times.ttf", bold: "timesbd.ttf", xHeight: 0.448, capHeight: 0.662 },
  sans: { regular: "arial.ttf", bold: "arialbd.ttf", xHeight: 0.519, capHeight: 0.716 },
} as const;

/** Как писать новый текст на скане. */
export interface ScanStyle {
  /** С засечками (Times New Roman) или без (Arial). */
  serif: boolean;
  /** Жирный; null — как заменяемые слова на скане. */
  bold: boolean | null;
}

export function scanFontFile(serif: boolean, bold: boolean): string {
  const family = serif ? SCAN_FONTS.serif : SCAN_FONTS.sans;
  return bold ? family.bold : family.regular;
}

/** Участок страницы в пикселях: как он выглядит (все слои скана вместе). */
interface Raster {
  x0: number;
  y0: number;
  scale: number;
  w: number;
  h: number;
  rgb: Uint8Array;
  lum: Uint8Array;
}

/** Строка на скане. Координаты — пространство страницы, пункты. */
export interface ScanLook {
  ink: RGB;
  paper: RGB;
  /** Базовая линия: y = baseY + slope · (x − baseX). */
  baseX: number;
  baseY: number;
  slope: number;
  /** Высота строчных и прописных букв; null — таких букв в строке нет. */
  xHeight: number | null;
  capHeight: number | null;
  /** Насколько буквы поднимаются над базовой линией и опускаются под неё. */
  ascent: number;
  descent: number;
  /** Толщина штриха в долях высоты строчной буквы; по ней угадывается жирный. */
  stroke: number;
  bold: boolean;
  /** Отрезки штрихов каждого слова (в тех же долях): жирный угадывается и по отдельным словам. */
  wordStrokes: number[][];
  /** Чернила слов по горизонтали; null — слово на скане не найдено. */
  spans: ([number, number] | null)[];
  /** Пиксели чернил каждого слова в растре оценки — их и стирать. */
  pixels: number[][];
  /** Кегль на случай, когда букв на скане не нашлось. */
  fallbackSize: number;
  raster: Raster;
}

/** Штрих толще этой доли высоты строчной буквы — жирный шрифт. */
const BOLD_STROKE = 0.225;
/** Наклон строки больше 2° — это не перекос скана, а ошибка оценки. */
const MAX_SLOPE = 0.035;

export function baselineAt(look: ScanLook, x: number): number {
  return look.baseY + look.slope * (x - look.baseX);
}

/** Жирные ли слова words (номера в look.spans) — или null, если по ним не понять. */
export function wordsBold(look: ScanLook, words: number[]): boolean | null {
  const runs = words.flatMap((k) => look.wordStrokes[k] ?? []);
  return runs.length >= 8 ? median(runs) > BOLD_STROKE : null;
}

/**
 * Цвет чернил слов words (номера в look.spans) — или null, если чернил у них мало.
 * Берётся середина штрихов: самая тёмная половина пикселей, без светлых краёв букв.
 */
export function wordsInk(look: ScanLook, words: number[]): RGB | null {
  const r = look.raster;
  const pixels = words.flatMap((k) => look.pixels[k] ?? []);
  if (pixels.length < 30) return null;
  const lums = pixels.map((i) => r.lum[i]).sort((a, b) => a - b);
  const limit = lums[Math.floor(lums.length / 2)];
  const hists = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  for (const i of pixels) if (r.lum[i] <= limit) for (let c = 0; c < 3; c++) hists[c][r.rgb[3 * i + c]]++;
  return hists.map((h) => percentile(h, 0.5) / 255) as RGB;
}

/**
 * Шрифт с засечками или без — по отношению высоты прописных к высоте строчных:
 * у Times New Roman 1,48, у Arial 1,38 (на сканах — 1,47–1,49 и 1,32–1,37).
 */
export function looksSerif(look: ScanLook): boolean | null {
  if (!look.capHeight || !look.xHeight) return null;
  return look.capHeight / look.xHeight > 1.42;
}

/** Кегль, при котором буквы шрифта будут той же высоты, что на скане. */
export function scanFontSize(look: ScanLook, serif: boolean): number {
  const family = serif ? SCAN_FONTS.serif : SCAN_FONTS.sans;
  if (look.xHeight) return look.xHeight / family.xHeight;
  if (look.capHeight) return look.capHeight / family.capHeight;
  return look.fallbackSize;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Разрешение для оценки и рисования: родное разрешение скана в разумных пределах. */
function workScale(page: mupdf.PDFPage): number {
  return clamp(nativeScale(page) ?? 300 / 72, 150 / 72, 400 / 72);
}

function renderRegion(page: mupdf.PDFPage, rect: Rect, scale: number): Raster {
  const bbox: Rect = [
    Math.floor(rect[0] * scale),
    Math.floor(rect[1] * scale),
    Math.ceil(rect[2] * scale),
    Math.ceil(rect[3] * scale),
  ];
  const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, bbox, false);
  try {
    pix.clear(255);
    const dev = new mupdf.DrawDevice(mupdf.Matrix.scale(scale, scale), pix);
    try {
      page.runPageContents(dev, mupdf.Matrix.identity);
      dev.close();
    } finally {
      dev.destroy();
    }
    const w = pix.getWidth();
    const h = pix.getHeight();
    const stride = pix.getStride();
    const src = pix.getPixels();
    const rgb = new Uint8Array(w * h * 3);
    for (let y = 0; y < h; y++) rgb.set(src.subarray(y * stride, y * stride + w * 3), y * w * 3);
    const lum = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) lum[i] = (rgb[3 * i] * 77 + rgb[3 * i + 1] * 151 + rgb[3 * i + 2] * 28) >> 8;
    return { x0: pix.getX(), y0: pix.getY(), scale, w, h, rgb, lum };
  } finally {
    pix.destroy();
  }
}

/** Порог Оцу: пиксели не ярче него — чернила. */
function otsu(hist: Uint32Array): number {
  let total = 0;
  let sum = 0;
  for (let i = 0; i < 256; i++) {
    total += hist[i];
    sum += i * hist[i];
  }
  let wB = 0;
  let sumB = 0;
  let best = -1;
  let t = 127;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += i * hist[i];
    const d = sumB / wB - (sum - sumB) / wF;
    const v = wB * wF * d * d;
    if (v > best) {
      best = v;
      t = i;
    }
  }
  return t;
}

/** Значение, ниже которого лежит доля q пикселей гистограммы. */
function percentile(hist: Uint32Array, q: number): number {
  let total = 0;
  for (const n of hist) total += n;
  let acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= q * total) return i;
  }
  return 255;
}

/** Покомпонентная медиана цвета пикселей, для которых pick — истина. */
function medianColor(r: Raster, box: [number, number, number, number], pick: (lum: number) => boolean): RGB | null {
  const hists = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  let n = 0;
  for (let y = box[1]; y < box[3]; y++) {
    for (let x = box[0]; x < box[2]; x++) {
      const i = y * r.w + x;
      if (!pick(r.lum[i])) continue;
      n++;
      for (let c = 0; c < 3; c++) hists[c][r.rgb[3 * i + c]]++;
    }
  }
  if (n === 0) return null;
  return hists.map((h) => percentile(h, 0.5) / 255) as RGB;
}

/** Связная область чернил: буква, часть буквы, точка, линия. Координаты — пиксели растра, x1 и y1 не включаются. */
interface Blob {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  pixels: number[];
  /** Касается края растра — тянется за его пределы (линия таблицы, соседняя строка). */
  edge: boolean;
}

/** Связные области чернил (8 соседей). */
function findBlobs(r: Raster, isInk: (i: number) => boolean): { blobs: Blob[]; labels: Int32Array } {
  const labels = new Int32Array(r.w * r.h).fill(-1);
  const blobs: Blob[] = [];
  const stack: number[] = [];
  for (let start = 0; start < r.w * r.h; start++) {
    if (labels[start] !== -1 || !isInk(start)) continue;
    const id = blobs.length;
    const blob: Blob = { x0: r.w, y0: r.h, x1: 0, y1: 0, pixels: [], edge: false };
    labels[start] = id;
    stack.push(start);
    while (stack.length > 0) {
      const i = stack.pop()!;
      blob.pixels.push(i);
      const x = i % r.w;
      const y = (i - x) / r.w;
      blob.x0 = Math.min(blob.x0, x);
      blob.y0 = Math.min(blob.y0, y);
      blob.x1 = Math.max(blob.x1, x + 1);
      blob.y1 = Math.max(blob.y1, y + 1);
      if (x === 0 || y === 0 || x === r.w - 1 || y === r.h - 1) blob.edge = true;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= r.w || ny >= r.h) continue;
          const j = ny * r.w + nx;
          if (labels[j] === -1 && isInk(j)) {
            labels[j] = id;
            stack.push(j);
          }
        }
      }
    }
    blobs.push(blob);
  }
  return { blobs, labels };
}

/**
 * Наклон строки (dy/dx): сдвиг, при котором профиль чернил по строкам правой трети строки
 * лучше всего совпадает с профилем левой трети. Сдвиг не больше половины высоты строки,
 * чтобы не перепутать строку с соседней.
 */
function profileSlope(r: Raster, isInk: (i: number) => boolean, core: [number, number, number, number], lhPx: number): number {
  const third = (core[2] - core[0]) / 3;
  const dist = 2 * third;
  const maxShift = Math.floor(Math.min(dist * MAX_SLOPE, 0.5 * lhPx));
  if (maxShift < 1) return 0;
  const y0 = Math.max(0, Math.floor(core[1] - 0.5 * lhPx));
  const y1 = Math.min(r.h, Math.ceil(core[3] + 0.5 * lhPx));
  const profile = (xa: number, xb: number) => {
    const p = new Float64Array(y1 - y0);
    for (let y = y0; y < y1; y++) for (let x = Math.floor(xa); x < Math.ceil(xb); x++) if (isInk(y * r.w + x)) p[y - y0]++;
    return p;
  };
  const left = profile(core[0], core[0] + third);
  const right = profile(core[2] - third, core[2]);
  let best = -1;
  let shift = 0;
  for (let d = -maxShift; d <= maxShift; d++) {
    let score = 0;
    for (let y = 0; y < left.length; y++) {
      const z = y + d;
      if (z >= 0 && z < right.length) score += left[y] * right[z];
    }
    if (score > best) [best, shift] = [score, d];
  }
  return shift / dist;
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

/**
 * Оценить строку скана по словам распознанного слоя. null — на месте строки нет различимых
 * чернил (пустое место, очень бледный скан).
 */
export function analyzeScanLine(page: mupdf.PDFPage, words: HiddenWord[]): ScanLook | null {
  if (words.length === 0) return null;
  const line: Rect = [
    Math.min(...words.map((w) => w.rect[0])),
    Math.min(...words.map((w) => w.rect[1])),
    Math.max(...words.map((w) => w.rect[2])),
    Math.max(...words.map((w) => w.rect[3])),
  ];
  const lh = Math.max(1, line[3] - line[1]);
  const [px0, py0, px1, py1] = page.getBounds();
  const region: Rect = [
    Math.max(px0, line[0] - lh),
    Math.max(py0, line[1] - 0.6 * lh),
    Math.min(px1, line[2] + lh),
    Math.min(py1, line[3] + 0.6 * lh),
  ];
  const s = workScale(page);
  const r = renderRegion(page, region, s);
  const X = (x: number) => clamp(Math.round(x * s - r.x0), 0, r.w);
  const Y = (y: number) => clamp(Math.round(y * s - r.y0), 0, r.h);
  const core: [number, number, number, number] = [X(line[0]), Y(line[1]), X(line[2]), Y(line[3])];
  if (core[2] - core[0] < 2 || core[3] - core[1] < 2) return null;

  // Порог чернил по Оцу внутри строки; цвет чернил — по самым тёмным пикселям, бумаги — по светлым.
  const hist = new Uint32Array(256);
  for (let y = core[1]; y < core[3]; y++) for (let x = core[0]; x < core[2]; x++) hist[r.lum[y * r.w + x]]++;
  const t = otsu(hist);
  const inkHist = new Uint32Array(256);
  const paperHist = new Uint32Array(256);
  for (let i = 0; i < 256; i++) (i <= t ? inkHist : paperHist)[i] = hist[i];
  const inkCount = inkHist.reduce((a, b) => a + b, 0);
  const paperL = percentile(paperHist, 0.5);
  const inkL = percentile(inkHist, 0.3);
  if (inkCount < 10 || paperL - inkL < 50) return null;
  const ink = medianColor(r, core, (l) => l <= inkL) ?? [0, 0, 0];
  const paper = medianColor(r, core, (l) => l > t) ?? [1, 1, 1];

  // Перекос: распознанный слой лежит на одной горизонтали на всю строку, а строка скана наклонена.
  // Наклон — по сдвигу профилей чернил левой и правой трети строки.
  const isInk = (i: number) => r.lum[i] <= t;
  const lhPx = lh * s;
  const skew = profileSlope(r, isInk, core, lhPx);
  const xc = (core[0] + core[2]) / 2;

  // Буквы — связные области чернил с серединой в наклонной полосе строки; слово — по середине области.
  const { blobs, labels } = findBlobs(r, isInk);
  const toPage = { x: (x: number) => (x + r.x0) / s, y: (y: number) => (y + r.y0) / s };
  const margin = 0.15 * lhPx;
  const wordBoxes = words.map((w) => [X(w.rect[0]), X(w.rect[2])]);
  const owned = blobs
    .map((blob, id) => ({ blob, id, cx: (blob.x0 + blob.x1) / 2, cy: (blob.y0 + blob.y1) / 2 }))
    .filter(({ blob, cx, cy }) => {
      const shift = skew * (cx - xc);
      return !blob.edge && cy >= core[1] + shift - margin && cy <= core[3] + shift + margin;
    })
    .map((b) => ({ ...b, word: wordBoxes.findIndex(([a, z]) => b.cx >= a && b.cx < z) }))
    .filter((b) => b.word >= 0);
  const tall = owned.map((b) => b.blob.y1 - b.blob.y0).filter((h) => h >= 3);
  if (tall.length === 0) return null;
  const hMed = median(tall);
  // Линии таблиц и подчёркивания — не буквы. Высокая и широкая область — буквы, слипшиеся с соседней строкой.
  const isRule = (b: Blob) =>
    (b.y1 - b.y0 > 2.2 * hMed && b.x1 - b.x0 < 0.5 * hMed) || (b.x1 - b.x0 > 4 * hMed && b.y1 - b.y0 < 0.35 * hMed);
  const isMerged = (b: Blob) => b.y1 - b.y0 > 1.8 * hMed && !isRule(b);
  const letters = owned.filter((b) => !isRule(b.blob) && !isMerged(b.blob) && b.blob.y1 - b.blob.y0 >= 0.45 * hMed);
  if (letters.length === 0) return null;

  // Базовая линия с перекосом — по низу всех букв строки. Начало — наклон по профилям и медиана,
  // затем несколько проходов наименьших квадратов только по буквам у линии: выносные (р, у, д)
  // и запятые лежат ниже и отбрасываются.
  const points = letters.map((b) => ({ x: toPage.x(b.cx), y: toPage.y(b.blob.y1) }));
  const roughUnit = (0.75 * hMed) / s;
  const baseX = points.reduce((acc, q) => acc + q.x, 0) / points.length;
  let base = { baseX, baseY: median(points.map((q) => q.y - skew * (q.x - baseX))), slope: skew };
  for (let pass = 0; pass < 3; pass++) {
    const near = points.filter((q) => Math.abs(q.y - (base.baseY + base.slope * (q.x - baseX))) < 0.15 * hMed / s);
    if (near.length === 0) break;
    const mx = near.reduce((acc, q) => acc + q.x, 0) / near.length;
    const my = near.reduce((acc, q) => acc + q.y, 0) / near.length;
    let sxx = 0;
    let sxy = 0;
    for (const q of near) {
      sxx += (q.x - mx) ** 2;
      sxy += (q.x - mx) * (q.y - my);
    }
    const spread = Math.max(...near.map((q) => q.x)) - Math.min(...near.map((q) => q.x));
    const slope = near.length >= 4 && sxx > 0 && spread > 8 * roughUnit ? clamp(sxy / sxx, -MAX_SLOPE, MAX_SLOPE) : base.slope;
    base = { baseX, baseY: my + slope * (baseX - mx), slope };
  }
  const at = (x: number) => base.baseY + base.slope * (x - base.baseX);

  // Высота строчных и прописных: медиана высоты букв над базовой линией.
  const heightOf = (b: (typeof letters)[number]) => at(toPage.x(b.cx)) - toPage.y(b.blob.y0);
  const lowerWords = new Set(words.flatMap((w, k) => (/\p{Ll}/u.test(w.text) ? [k] : [])));
  const capWords = new Set(words.flatMap((w, k) => (!lowerWords.has(k) && /[\p{Lu}\p{Nd}]/u.test(w.text) ? [k] : [])));
  const lowerHs = letters.filter((b) => lowerWords.has(b.word)).map(heightOf);
  const capHs = letters.filter((b) => capWords.has(b.word)).map(heightOf);
  const xHeight = lowerHs.length >= 3 ? median(lowerHs) : null;
  const capHeight = capHs.length >= 2 ? median(capHs) : null;
  const unit = xHeight ?? (capHeight ? 0.72 * capHeight : roughUnit);
  const top = capHeight ?? 1.45 * unit;

  // Всё, что относится к словам строки: буквы, точки, надстрочные знаки — без линий и соседних строк.
  const kept = owned.filter(({ blob, cx }) => {
    const x = toPage.x(cx);
    return !isRule(blob) && !isMerged(blob) && toPage.y(blob.y1) >= at(x) - 1.3 * top && toPage.y(blob.y0) <= at(x) + 0.2 * unit;
  });
  const ascent = Math.min(1.8 * top, Math.max(top, ...kept.map((b) => at(toPage.x(b.cx)) - toPage.y(b.blob.y0))));
  const descent = Math.min(0.8 * unit, Math.max(0, ...kept.map((b) => toPage.y(b.blob.y1) - at(toPage.x(b.cx)))));
  // Слипшиеся со строкой выше или ниже: стираются только их пиксели в полосе этой строки.
  const merged = owned.filter((b) => isMerged(b.blob));
  const bandPixels = (b: (typeof owned)[number]) => {
    const x = toPage.x(b.cx);
    const y0 = (at(x) - ascent) * s - r.y0;
    const y1 = (at(x) + descent) * s - r.y0;
    return b.blob.pixels.filter((i) => {
      const y = Math.floor(i / r.w);
      return y >= y0 && y < y1;
    });
  };

  // Толщина штриха: длины отрезков чернил по горизонтали в середине строчных (у слов без строчных —
  // прописных и цифр) букв, в долях высоты строчной.
  const wordStrokes = words.map((): number[] => []);
  for (const b of letters) {
    const yBase = at(toPage.x(b.cx)) * s - r.y0;
    const span = (lowerWords.has(b.word) ? unit : top) * s;
    for (let y = Math.max(b.blob.y0, Math.round(yBase - 0.75 * span)); y < Math.min(b.blob.y1, Math.round(yBase - 0.25 * span)); y++) {
      let run = 0;
      for (let x = b.blob.x0; x <= b.blob.x1; x++) {
        if (x < b.blob.x1 && labels[y * r.w + x] === b.id) run++;
        else if (run > 0) {
          wordStrokes[b.word].push(run / s / unit);
          run = 0;
        }
      }
    }
  }
  const strokeWords = lowerWords.size > 0 ? lowerWords : capWords;
  const runs = wordStrokes.flatMap((list, k) => (strokeWords.has(k) ? list : []));
  const stroke = runs.length > 0 ? median(runs) : 0;

  const spans = words.map((_, k): [number, number] | null => {
    const own = [...kept, ...merged].filter((b) => b.word === k);
    if (own.length === 0) return null;
    return [toPage.x(Math.min(...own.map((b) => b.blob.x0))), toPage.x(Math.max(...own.map((b) => b.blob.x1)))];
  });
  const pixels = words.map((_, k) => [
    ...kept.filter((b) => b.word === k).flatMap((b) => b.blob.pixels),
    ...merged.filter((b) => b.word === k).flatMap(bandPixels),
  ]);

  return {
    ink,
    paper,
    ...base,
    xHeight,
    capHeight,
    ascent,
    descent,
    stroke,
    bold: stroke > BOLD_STROKE,
    wordStrokes,
    spans,
    pixels,
    fallbackSize: lh,
    raster: r,
  };
}

/** Где на странице нарисована картинка и где она лежит в ресурсах. */
interface Placement {
  image: mupdf.Image;
  ctm: mupdf.Matrix;
  stencil: boolean;
  /** Словарь XObject, имя и ссылка; null — встроенная картинка (BI … EI), её не заменить. */
  dict: mupdf.PDFObject | null;
  name: string;
  ref: mupdf.PDFObject | null;
}

/** Картинки страницы с местами в ресурсах. Картинки форм XObject тоже. */
function placements(doc: mupdf.PDFDocument, page: mupdf.PDFPage): { list: Placement[]; dispose: () => void } {
  const loaded: mupdf.Image[] = [];
  const index = new Map<unknown, { dict: mupdf.PDFObject; name: string; ref: mupdf.PDFObject }>();
  const visit = (res: mupdf.PDFObject, depth: number) => {
    const xo = res.get("XObject");
    if (!xo.isDictionary()) return;
    xo.forEach((ref, name) => {
      const obj = ref.resolve();
      const subtype = obj.get("Subtype");
      if (subtype.isName() && subtype.asName() === "Image") {
        try {
          const image = doc.loadImage(ref);
          loaded.push(image);
          index.set(image.pointer, { dict: xo, name: String(name), ref });
        } catch {
          // Картинку не прочитать — значит, и не нарисовать: её не будет среди размещений.
        }
      } else if (subtype.isName() && subtype.asName() === "Form" && depth < 4) {
        visit(obj.get("Resources"), depth + 1);
      }
    });
  };
  // Свой словарь XObject у страницы: заменённая картинка не должна попасть на другие страницы.
  const res = ownResources(doc, page.getObject());
  const xo = res.get("XObject");
  if (xo.isDictionary() && xo.isIndirect()) {
    const copy = doc.newDictionary();
    xo.forEach((v, k) => copy.put(k, v));
    res.put("XObject", copy);
  }
  visit(ownResources(doc, page.getObject()), 0);

  const list: Placement[] = [];
  const add = (image: mupdf.Image, ctm: mupdf.Matrix, stencil: boolean) => {
    const at = index.get(image.pointer);
    list.push({ image, ctm, stencil, dict: at?.dict ?? null, name: at?.name ?? "", ref: at?.ref ?? null });
  };
  const dev = new mupdf.Device({
    fillImage: (image, ctm) => add(image, ctm, false),
    fillImageMask: (image, ctm) => add(image, ctm, true),
  });
  try {
    page.runPageContents(dev, mupdf.Matrix.identity);
    dev.close();
  } finally {
    dev.destroy();
  }
  return { list, dispose: () => loaded.forEach((image) => image.destroy()) };
}

const overlaps = (a: Rect, b: Rect) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

/** Записать отредактированную картинку на место старой: тем же способом сжатия, где это возможно. */
/** Таблица квантования яркости из стандарта JPEG (порядок не важен: сравниваются суммы). */
const JPEG_LUMA = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];

/**
 * Качество JPEG (как в libjpeg, 1–100) по первой таблице квантования, или null.
 * Пересжатие с тем же качеством почти не меняет размер файла.
 */
export function jpegQuality(jpeg: Uint8Array): number | null {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;
  for (let i = 2; i + 4 < jpeg.length; ) {
    if (jpeg[i] !== 0xff) return null;
    const marker = jpeg[i + 1];
    const len = (jpeg[i + 2] << 8) | jpeg[i + 3];
    if (marker === 0xdb) {
      const wide = jpeg[i + 4] >> 4 === 1;
      let sum = 0;
      for (let k = 0; k < 64; k++) sum += wide ? (jpeg[i + 5 + 2 * k] << 8) | jpeg[i + 6 + 2 * k] : jpeg[i + 5 + k];
      const scale = (sum * 100) / JPEG_LUMA.reduce((a, b) => a + b, 0);
      const quality = scale <= 100 ? (200 - scale) / 2 : 5000 / scale;
      return clamp(Math.round(quality), 50, 95);
    }
    if (marker === 0xda) return null;
    i += 2 + len;
  }
  return null;
}

/**
 * JPEG с тем же числом компонент, что у картинки, или null (CMYK и прозрачность — без JPEG).
 * MuPDF пишет картинку с цветовым пространством ICC как RGB, поэтому отсчёты сначала
 * переносятся без пересчёта в DeviceGray / DeviceRGB.
 */
function jpegBytes(pix: mupdf.Pixmap, quality: number): Uint8Array | null {
  const n = pix.getNumberOfComponents();
  if (pix.getAlpha() || (n !== 1 && n !== 3)) return null;
  const w = pix.getWidth();
  const h = pix.getHeight();
  const plain = new mupdf.Pixmap(n === 1 ? mupdf.ColorSpace.DeviceGray : mupdf.ColorSpace.DeviceRGB, [0, 0, w, h], false);
  try {
    const src = pix.getPixels();
    const dst = plain.getPixels();
    const stride = pix.getStride();
    const out = plain.getStride();
    for (let y = 0; y < h; y++) dst.set(src.subarray(y * stride, y * stride + w * n), y * out);
    return plain.asJPEG(quality);
  } finally {
    plain.destroy();
  }
}

function storeImage(doc: mupdf.PDFDocument, place: Placement, pix: mupdf.Pixmap, oneBit: boolean): void {
  const old = place.ref!.resolve();
  const w = pix.getWidth();
  const h = pix.getHeight();
  let ref: mupdf.PDFObject;
  if (place.stencil || oneBit) {
    // 1 бит на пиксель. У маски 0 — «закрасить»; у серой картинки 1 — белый.
    const rowBytes = Math.ceil(w / 8);
    const bits = new Uint8Array(rowBytes * h);
    const src = pix.getPixels();
    const stride = pix.getStride();
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const on = src[y * stride + x] >= 128;
        if (on !== place.stencil) bits[y * rowBytes + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
    const dict: Record<string, unknown> = { Type: "XObject", Subtype: "Image", Width: w, Height: h, BitsPerComponent: 1 };
    if (place.stencil) dict.ImageMask = true;
    else dict.ColorSpace = "DeviceGray";
    ref = doc.addStream(bits, dict);
  } else {
    const filter = old.get("Filter");
    const filters: string[] = [];
    if (filter.isName()) filters.push(filter.asName());
    else if (filter.isArray()) filter.forEach((f) => f.isName() && filters.push(f.asName()));
    const lossy = filters.some((f) => f === "DCTDecode" || f === "JPXDecode");
    const quality = filters.length === 1 && filters[0] === "DCTDecode" ? jpegQuality(place.ref!.readRawStream().asUint8Array()) : null;
    const jpeg = lossy ? jpegBytes(pix, quality ?? 90) : null;
    const image = jpeg ? new mupdf.Image(jpeg) : new mupdf.Image(pix);
    try {
      ref = doc.addImage(image);
    } finally {
      image.destroy();
    }
    const cs = old.get("ColorSpace");
    const n = pix.getNumberOfComponents() - pix.getAlpha();
    const csIndexed = cs.isArray() && cs.get(0).isName() && cs.get(0).asName() === "Indexed";
    const csComponents = place.image.getColorSpace()?.getNumberOfComponents();
    if (!cs.isNull() && !csIndexed && csComponents === n) ref.resolve().put("ColorSpace", cs);
  }
  const obj = ref.resolve();
  for (const key of ["SMask", "Mask", "Interpolate", "Intent"]) {
    const v = old.get(key);
    if (!v.isNull() && !(place.stencil && key === "Mask")) obj.put(key, v);
  }
  place.dict!.put(place.name, ref);
}

/**
 * Стереть чернила слов words (номера в look.spans) во всех картинках страницы под ними:
 * пиксели чернил становятся цветом бумаги, у масок — прозрачными. Возвращает, монохромный ли
 * скан в этом месте (тогда и новый текст рисуется без сглаживания).
 */
export function eraseScanWords(doc: mupdf.PDFDocument, page: mupdf.PDFPage, look: ScanLook, words: number[]): boolean {
  const r = look.raster;
  const s = r.scale;
  // Маска стирания в растре оценки: чернила слов, расширенные на край букв и ореолы JPEG.
  const grow = Math.max(1, Math.round(0.5 * s));
  const mask = new Uint8Array(r.w * r.h);
  let x0 = r.w;
  let y0 = r.h;
  let x1 = 0;
  let y1 = 0;
  for (const k of words) {
    for (const i of look.pixels[k] ?? []) {
      mask[i] = 1;
      const x = i % r.w;
      const y = (i - x) / r.w;
      [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x + 1), Math.max(y1, y + 1)];
    }
  }
  if (x1 <= x0) return false;
  const sums = new Int32Array((r.w + 1) * (r.h + 1));
  const W = r.w + 1;
  for (let y = 0; y < r.h; y++) {
    for (let x = 0; x < r.w; x++) {
      sums[(y + 1) * W + x + 1] = mask[y * r.w + x] + sums[y * W + x + 1] + sums[(y + 1) * W + x] - sums[y * W + x];
    }
  }
  /** Есть ли пиксель маски в прямоугольнике растра, расширенном на grow. */
  const marked = (qx0: number, qy0: number, qx1: number, qy1: number) => {
    const a = clamp(Math.floor(qx0) - grow, 0, r.w);
    const b = clamp(Math.floor(qy0) - grow, 0, r.h);
    const c = clamp(Math.ceil(qx1) + grow, 0, r.w);
    const d = clamp(Math.ceil(qy1) + grow, 0, r.h);
    if (c <= a || d <= b) return false;
    return sums[d * W + c] - sums[b * W + c] - sums[d * W + a] + sums[b * W + a] > 0;
  };
  const area: Rect = [(x0 - grow + r.x0) / s, (y0 - grow + r.y0) / s, (x1 + grow + r.x0) / s, (y1 + grow + r.y0) / s];

  const { list, dispose } = placements(doc, page);
  try {
    const touched = list.filter((p) => overlaps(mupdf.Rect.transform([0, 0, 1, 1], p.ctm) as Rect, area));
    if (touched.some((p) => !p.ref)) {
      throw new EditorError("Этот скан нельзя изменить: картинка встроена в страницу особым образом. Выберите «Только текст» — изменится только распознанный текст.");
    }
    let monochrome = touched.length > 0;
    let bestScale = 0;
    for (const place of touched) {
      const w = place.image.getWidth();
      const scale = w / Math.hypot(place.ctm[0], place.ctm[1]);
      const oneBit = place.stencil || place.image.getBitsPerComponent() === 1;
      if (scale > bestScale * 1.01) {
        bestScale = scale;
        monochrome = oneBit;
      } else if (scale > bestScale * 0.99) {
        monochrome &&= oneBit;
      }

      let pix = place.image.toPixmap();
      const components = pix.getNumberOfComponents() - pix.getAlpha();
      if (!place.stencil && components === 4) {
        const rgb = pix.convertToColorSpace(mupdf.ColorSpace.DeviceRGB);
        pix.destroy();
        pix = rgb;
      }
      try {
        const W = pix.getWidth();
        const H = pix.getHeight();
        const n = pix.getNumberOfComponents();
        const stride = pix.getStride();
        const toImage = mupdf.Matrix.concat(mupdf.Matrix.invert(place.ctm), mupdf.Matrix.scale(W, H));
        const [ix0, iy0, ix1, iy1] = mupdf.Rect.transform(area, toImage);
        const fromImage = mupdf.Matrix.concat(mupdf.Matrix.invert(toImage), mupdf.Matrix.scale(s, s));
        const fill = place.stencil
          ? [0]
          : n - pix.getAlpha() === 1
            ? [Math.round(255 * (0.3 * look.paper[0] + 0.59 * look.paper[1] + 0.11 * look.paper[2]))]
            : look.paper.map((c) => Math.round(255 * c));
        const changes: number[] = [];
        for (let iy = clamp(Math.floor(iy0), 0, H); iy < clamp(Math.ceil(iy1), 0, H); iy++) {
          for (let ix = clamp(Math.floor(ix0), 0, W); ix < clamp(Math.ceil(ix1), 0, W); ix++) {
            const [qx0, qy0, qx1, qy1] = mupdf.Rect.transform([ix, iy, ix + 1, iy + 1], fromImage);
            if (marked(qx0 - r.x0, qy0 - r.y0, qx1 - r.x0, qy1 - r.y0)) changes.push(iy * stride + ix * n);
          }
        }
        if (changes.length === 0) continue;
        const px = pix.getPixels();
        for (const at of changes) for (let c = 0; c < fill.length; c++) px[at + c] = fill[c];
        storeImage(doc, place, pix, !place.stencil && place.image.getBitsPerComponent() === 1 && components === 1);
      } finally {
        pix.destroy();
      }
    }
    return monochrome;
  } finally {
    dispose();
  }
}

/** Отрезок нового текста: строка и начало по горизонтали; базовая линия берётся из look. */
export interface ScanRun {
  text: string;
  x: number;
}

/**
 * Нарисовать текст на скане: картинка цвета чернил с маской прозрачности из сглаженных букв,
 * в разрешении скана и с его перекосом. Текстом она не является — текст строки остаётся
 * в распознанном слое, и при копировании ничего не удваивается.
 */
export function drawScanText(
  doc: mupdf.PDFDocument,
  page: mupdf.PDFPage,
  font: mupdf.Font,
  runs: ScanRun[],
  size: number,
  stretch: number,
  look: ScanLook,
  monochrome: boolean,
): void {
  const s = look.raster.scale;
  const angle = Math.atan(look.slope);
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  for (const run of runs) {
    if (run.text.trim() === "") continue;
    const ox = run.x;
    const oy = baselineAt(look, run.x);
    const trm: mupdf.Matrix = [size * stretch * cos, size * stretch * sin, size * sin, -size * cos, ox, oy];
    const width = measureText(font, run.text, size) * stretch;
    // Вверх от базовой линии в пространстве страницы (y вниз) — (sin, −cos).
    const point = (along: number, em: number): [number, number] => [ox + along * cos + em * size * sin, oy + along * sin - em * size * cos];
    const corners = [point(0, -0.4), point(width, -0.4), point(0, 1.1), point(width, 1.1)];
    const box: Rect = [
      Math.floor(Math.min(...corners.map((c) => c[0])) * s) - 2,
      Math.floor(Math.min(...corners.map((c) => c[1])) * s) - 2,
      Math.ceil(Math.max(...corners.map((c) => c[0])) * s) + 2,
      Math.ceil(Math.max(...corners.map((c) => c[1])) * s) + 2,
    ];
    const coverage = new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, box, false);
    const text = new mupdf.Text();
    let alpha: mupdf.Image | null = null;
    let color: mupdf.Image | null = null;
    let solid: mupdf.Pixmap | null = null;
    try {
      coverage.clear(0);
      text.showString(font, trm, run.text);
      const dev = new mupdf.DrawDevice(mupdf.Matrix.scale(s, s), coverage);
      try {
        dev.fillText(text, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, [1], 1);
        dev.close();
      } finally {
        dev.destroy();
      }
      if (monochrome) {
        const px = coverage.getPixels();
        for (let i = 0; i < px.length; i++) px[i] = px[i] >= 128 ? 255 : 0;
      }
      alpha = new mupdf.Image(coverage);
      const gray = Math.abs(look.ink[0] - look.ink[1]) < 0.04 && Math.abs(look.ink[1] - look.ink[2]) < 0.04;
      solid = new mupdf.Pixmap(gray ? mupdf.ColorSpace.DeviceGray : mupdf.ColorSpace.DeviceRGB, box, false);
      if (gray) {
        solid.clear(Math.round(255 * (0.3 * look.ink[0] + 0.59 * look.ink[1] + 0.11 * look.ink[2])));
      } else {
        const px = solid.getPixels();
        const rgb = look.ink.map((c) => Math.round(255 * c));
        for (let i = 0; i < px.length; i += 3) px.set(rgb, i);
      }
      color = new mupdf.Image(solid);
      const ref = doc.addImage(color);
      const obj = ref.resolve();
      obj.put("SMask", doc.addImage(alpha));
      obj.put("PdfEditorScanText", true);
      insertImage(doc, page, ref, [box[0] / s, box[1] / s, box[2] / s, box[3] / s]);
    } finally {
      alpha?.destroy();
      color?.destroy();
      solid?.destroy();
      text.destroy();
      coverage.destroy();
    }
  }
}
