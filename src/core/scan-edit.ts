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
  /** Шрифт с засечками; null — букв слишком мало или они слишком мелкие, чтобы судить. */
  serif: boolean | null;
  /** Отрезки штрихов каждого слова (в тех же долях): жирный угадывается и по отдельным словам. */
  wordStrokes: number[][];
  /** Чернила слов по горизонтали; null — слово на скане не найдено. */
  spans: ([number, number] | null)[];
  /** Пиксели чернил каждого слова в растре оценки — их и стирать. */
  pixels: number[][];
  /** Слово слито с подписью или печатью: сдвинуть его — значит порвать их. */
  fused: boolean[];
  /** Пиксели растра оценки на длинных горизонтальных линиях (подчёркивание, таблица): их не стирать. */
  rules: Uint8Array;
  /** Кегль на случай, когда букв на скане не нашлось. */
  fallbackSize: number;
  raster: Raster;
}

/** Штрих толще этой доли высоты строчной буквы — жирный шрифт. */
const BOLD_STROKE = 0.225;
/**
 * Горизонтальные штрихи тоньше этой доли вертикальных — шрифт с засечками. На сканах у Times
 * New Roman и Cambria (и жирных) 0,46–0,73, у Arial и рубленых шрифтов служебок (и жирных) 0,80–1,02.
 */
const SERIF_CONTRAST = 0.765;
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

/** Среднее средней половины значений: дробное, в отличие от медианы целых длин отрезков. */
const middleMean = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.slice(Math.floor(sorted.length / 4), Math.ceil((3 * sorted.length) / 4));
  return mid.reduce((sum, v) => sum + v, 0) / mid.length;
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

  // Длинные горизонтальные отрезки чернил — подчёркивания и линии таблиц. Буквами они не считаются
  // и не стираются, а буквы, которые их касаются (выносные р, у, д), остаются отдельными.
  const rule = new Uint8Array(r.w * r.h);
  const ruleRun = Math.max(8, 1.5 * lhPx);
  for (let y = 0; y < r.h; y++) {
    for (let x = 0; x < r.w; ) {
      if (!isInk(y * r.w + x)) {
        x++;
        continue;
      }
      let e = x;
      while (e < r.w && isInk(y * r.w + e)) e++;
      if (e - x >= ruleRun) rule.fill(1, y * r.w + x, y * r.w + e);
      x = e;
    }
  }

  // Буквы — связные области чернил с серединой в наклонной полосе строки.
  const { blobs, labels } = findBlobs(r, (i) => isInk(i) && rule[i] === 0);
  const toPage = { x: (x: number) => (x + r.x0) / s, y: (y: number) => (y + r.y0) / s };
  const margin = 0.15 * lhPx;
  const shiftAt = (x: number) => skew * (x - xc);
  const all = blobs.map((blob, id) => ({ blob, id, cx: (blob.x0 + blob.x1) / 2, cy: (blob.y0 + blob.y1) / 2, word: -1 }));
  const inBand = all.filter(({ blob, cx, cy }) => !blob.edge && cy >= core[1] + shiftAt(cx) - margin && cy <= core[3] + shiftAt(cx) + margin);
  const tall = inBand.filter((b) => b.cx >= core[0] && b.cx < core[2]).map((b) => b.blob.y1 - b.blob.y0).filter((h) => h >= 3);
  if (tall.length === 0) return null;
  const hMed = median(tall);
  // Вертикальные линии таблиц — не буквы. Очень высокая или выходящая за полосу строки область —
  // буквы, слипшиеся с подписью, печатью или соседней строкой: от неё берутся только пиксели
  // в полосе этой строки. Скобки и «ф» тоже высокие, но в полосе строки.
  const isRule = (b: Blob) => b.y1 - b.y0 > 2.2 * hMed && b.x1 - b.x0 < 0.5 * hMed;
  const isMerged = (b: Blob) => {
    if (isRule(b)) return false;
    const cx = (b.x0 + b.x1) / 2;
    const outside = b.y0 < core[1] + shiftAt(cx) - margin || b.y1 > core[3] + shiftAt(cx) + margin;
    return b.edge || b.y1 - b.y0 > 2.4 * hMed || (b.y1 - b.y0 > 1.8 * hMed && outside);
  };

  // Границы слов — по просветам между чернилами у краёв рамок распознавания. Рамки неточны:
  // у точного распознавания они сдвинуты вправо примерно на полбуквы, поэтому просвет ищется
  // от конца рамки слова (без высоты буквы) до начала рамки следующего. Подпись или печать
  // поверх слов тоже учитывается: её штрих в полосе строки — не просвет.
  const wordBoxes = words.map((w) => [X(w.rect[0]), X(w.rect[2])]);
  const owned = inBand.filter((b) => !isRule(b.blob) && !isMerged(b.blob));
  const merged = all.filter((b) => isMerged(b.blob) && b.blob.y1 >= core[1] - margin && b.blob.y0 <= core[3] + margin);
  // Штрихи слипшихся областей — только в середине полосы: края полосы задевают буквы соседних строк.
  const quarter = (core[3] - core[1]) / 4;
  const inBandRow = (i: number) => {
    const x = i % r.w;
    const y = (i - x) / r.w;
    return y >= core[1] + shiftAt(x) + quarter && y <= core[3] + shiftAt(x) - quarter;
  };
  const columns = new Uint32Array(r.w);
  for (const b of owned) {
    // Точки шума не закрывают просвет.
    if (b.blob.y1 - b.blob.y0 < 0.15 * hMed && b.blob.x1 - b.blob.x0 < 0.15 * hMed) continue;
    for (const i of b.blob.pixels) columns[i % r.w]++;
  }
  for (const b of merged) for (const i of b.blob.pixels) if (inBandRow(i)) columns[i % r.w]++;
  const cuts = wordBoxes.slice(1).map(([next], j) => {
    const [a0, a1] = wordBoxes[j];
    const lo = clamp(Math.round(Math.min(a1, next) - hMed), Math.round((a0 + a1) / 2), r.w - 1);
    const hi = clamp(Math.round(next), lo + 1, r.w);
    // Самый широкий участок с наименьшим количеством чернил.
    let least = Infinity;
    for (let x = lo; x < hi; x++) least = Math.min(least, columns[x]);
    let best: [number, number] = [lo, hi];
    let width = 0;
    for (let x = lo, from = -1; x <= hi; x++) {
      if (x < hi && columns[x] === least) {
        if (from < 0) from = x;
      } else if (from >= 0) {
        if (x - from > width) [best, width] = [[from, x], x - from];
        from = -1;
      }
    }
    return (best[0] + best[1]) / 2;
  });
  const first = wordBoxes[0][0] - 0.75 * hMed;
  const last = wordBoxes[words.length - 1][1] + 0.75 * hMed;
  for (const b of owned) {
    if (b.cx < first || b.cx >= last) continue;
    let k = 0;
    while (k < cuts.length && b.cx >= cuts[k]) k++;
    b.word = k;
  }
  const assigned = owned.filter((b) => b.word >= 0);
  const letters = assigned.filter((b) => b.blob.y1 - b.blob.y0 >= 0.45 * hMed);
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

  // Всё, что относится к словам строки: буквы, точки, надстрочные знаки — без соседних строк.
  const kept = assigned.filter(({ blob, cx }) => {
    const x = toPage.x(cx);
    return toPage.y(blob.y1) >= at(x) - 1.3 * top && toPage.y(blob.y0) <= at(x) + 0.2 * unit;
  });
  const ascent = Math.min(1.8 * top, Math.max(top, ...kept.map((b) => at(toPage.x(b.cx)) - toPage.y(b.blob.y0))));
  const descent = Math.min(0.8 * unit, Math.max(0, ...kept.map((b) => toPage.y(b.blob.y1) - at(toPage.x(b.cx)))));

  // Чернила слов: свои буквы целиком и пиксели слипшихся областей (подпись поверх слова) в полосе
  // строки между границами слова.
  const pad = 0.35 * hMed;
  const ink0 = Math.min(...kept.filter((b) => b.word === 0).map((b) => b.blob.x0));
  const ink1 = Math.max(...kept.filter((b) => b.word === words.length - 1).map((b) => b.blob.x1));
  const edges = [Math.min(ink0, wordBoxes[0][0]) - pad, ...cuts, Math.max(ink1, wordBoxes[words.length - 1][1]) + pad];
  const mergedPixels = words.map((): number[] => []);
  const crossing = merged.filter((b) =>
    b.blob.pixels.some((i) => {
      const x = i % r.w;
      const y = (i - x) / r.w;
      const yb = at(toPage.x(x)) * s - r.y0;
      return y <= yb && y >= yb - unit * s;
    }),
  );
  for (const b of crossing) {
    for (const i of b.blob.pixels) {
      const x = i % r.w;
      const y = (i - x) / r.w;
      const yb = at(toPage.x(x)) * s - r.y0;
      if (y < yb - ascent * s || y >= yb + descent * s) continue;
      if (x < edges[0] || x >= edges[words.length]) continue;
      let k = 0;
      while (k < cuts.length && x >= cuts[k]) k++;
      mergedPixels[k].push(i);
    }
  }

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
  // Засечки: у шрифтов с засечками горизонтальные штрихи (верх и низ «о», перекладина «н») заметно
  // тоньше вертикальных, у рубленых — почти такие же. Толщина вертикальных — отрезки чернил по
  // горизонтали в середине букв, горизонтальных — короткие отрезки по вертикали.
  const zone = (xHeight ?? capHeight ?? unit) * s;
  const mask = new Uint8Array(r.w * r.h);
  for (const b of kept) for (const i of b.blob.pixels) mask[i] = 1;
  const baseRow = (x: number) => at(toPage.x(x)) * s - r.y0;
  const isMask = (x: number, y: number) => y >= 0 && y < r.h && mask[y * r.w + x] === 1;
  const across: number[] = [];
  for (const f of [0.35, 0.5, 0.65]) {
    for (let x = 0, run = 0; x <= r.w; x++) {
      if (x < r.w && isMask(x, Math.round(baseRow(x) - f * zone))) run++;
      else if (run > 0) [across[across.length], run] = [run, 0];
    }
  }
  const down: number[] = [];
  for (let x = 0; x < r.w; x++) {
    const y0 = Math.round(baseRow(x));
    for (let k = 0, run = 0; k <= 1.05 * zone + 1; k++) {
      if (k <= 1.05 * zone && isMask(x, y0 - k)) run++;
      else if (run > 0) {
        if (run < 0.45 * zone) down.push(run);
        run = 0;
      }
    }
  }
  const stem = across.length > 0 ? middleMean(across) : 0;
  const serif = across.length >= 12 && down.length >= 40 && stem >= 1.8 ? middleMean(down) / stem < SERIF_CONTRAST : null;

  const strokeWords = lowerWords.size > 0 ? lowerWords : capWords;
  const runs = wordStrokes.flatMap((list, k) => (strokeWords.has(k) ? list : []));
  const stroke = runs.length > 0 ? median(runs) : 0;

  const pixels = words.map((_, k) => [...kept.filter((b) => b.word === k).flatMap((b) => b.blob.pixels), ...mergedPixels[k]]);
  const spans = pixels.map((list): [number, number] | null => {
    if (list.length === 0) return null;
    let [a, z] = [r.w, 0];
    for (const i of list) [a, z] = [Math.min(a, i % r.w), Math.max(z, (i % r.w) + 1)];
    return [toPage.x(a), toPage.x(z)];
  });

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
    serif,
    wordStrokes,
    spans,
    pixels,
    fused: mergedPixels.map((list) => list.length > 0),
    rules: rule,
    fallbackSize: lh,
    raster: r,
  };
}

/** Слово строки до правки для раскладки: края чернил, пункты. */
export interface LayoutWord {
  left: number;
  right: number;
  /** Слито с подписью или печатью — двигать нельзя. */
  fixed: boolean;
}

/** Правка для раскладки: слова from..to−1 заменяются текстом ширины width (0 — удаляются). */
export interface LayoutChange {
  from: number;
  to: number;
  width: number;
}

/** Как строка прижата: по ней решается, в какую сторону растёт изменённый текст. */
export type LineAnchor = "left" | "right" | "center";

export interface LineLayout {
  /** Сдвиг каждого старого слова по горизонтали, пункты. */
  shifts: number[];
  /** Начало и горизонтальное сжатие нового текста каждой правки; у удаления — null. */
  runs: ({ x: number; scale: number } | null)[];
}

/** Сильнее новый текст не сжимается. */
const MIN_SCALE = 0.7;

/** Раскладка слева направо от начала строки при сжатии нового текста scale. */
function flowLine(words: LayoutWord[], changes: LayoutChange[], space: number, scale: number) {
  const shifts = words.map(() => 0);
  const xs: (number | null)[] = changes.map(() => null);
  const start = words[0].left;
  let cursor: number | null = null;
  let origCursor: number | null = null;
  // Широкий промежуток — колонка или табуляция: слово за ним стоит на месте, пока текст в него не упрётся.
  const place = (origL: number) => {
    if (cursor === null) return start;
    const gap = origL - (origCursor ?? origL);
    return gap > 3 * space ? Math.max(origL, cursor + space) : cursor + gap;
  };
  let k = 0;
  const visit = (j: number) => {
    const x = place(words[j].left);
    shifts[j] = x - words[j].left;
    cursor = x + words[j].right - words[j].left;
    origCursor = words[j].right;
  };
  changes.forEach((c, ci) => {
    for (; k < c.from; k++) visit(k);
    k = c.to;
    const width = c.width * scale;
    if (c.from < c.to) {
      const origL = words[c.from].left;
      const origR = words[c.to - 1].right;
      if (width > 0) {
        const x = place(origL);
        xs[ci] = x;
        // Небольшая разница ширины уходит в пробел после: слова дальше не сдвигаются.
        cursor = Math.abs(width - (origR - origL)) < 0.6 * space ? origR + (x - origL) : x + width;
      }
      // У удаления следующее слово встаёт за предыдущим через промежуток после удалённого.
      origCursor = origR;
    } else {
      const x: number = cursor === null ? start : cursor + space;
      xs[ci] = x;
      cursor = x + width;
      origCursor ??= start - space;
    }
  });
  for (; k < words.length; k++) visit(k);
  return { shifts, xs };
}

/** Раскладка с учётом того, как строка прижата. */
function anchoredLine(words: LayoutWord[], changes: LayoutChange[], space: number, scale: number, anchor: LineAnchor) {
  if (anchor === "right") {
    // Зеркально: строка растёт влево от правого края.
    const n = words.length;
    const mirrored = flowLine(
      [...words].reverse().map((w) => ({ left: -w.right, right: -w.left, fixed: w.fixed })),
      [...changes].reverse().map((c) => ({ from: n - c.to, to: n - c.from, width: c.width })),
      space,
      scale,
    );
    return {
      shifts: words.map((_, k) => -mirrored.shifts[n - 1 - k]),
      xs: changes.map((c, ci) => {
        const x = mirrored.xs[changes.length - 1 - ci];
        return x === null ? null : -(x + c.width * scale);
      }),
    };
  }
  const flow = flowLine(words, changes, space, scale);
  if (anchor === "left") return flow;
  const [l, r] = lineExtent(words, changes, scale, flow);
  const off = (words[0].left + words[words.length - 1].right - l - r) / 2;
  const changed = (k: number) => changes.some((c) => k >= c.from && k < c.to);
  return { shifts: flow.shifts.map((d, k) => (changed(k) ? 0 : d + off)), xs: flow.xs.map((x) => (x === null ? null : x + off)) };
}

function lineExtent(words: LayoutWord[], changes: LayoutChange[], scale: number, lay: { shifts: number[]; xs: (number | null)[] }): [number, number] {
  let l = Infinity;
  let r = -Infinity;
  words.forEach((w, k) => {
    if (changes.some((c) => k >= c.from && k < c.to)) return;
    [l, r] = [Math.min(l, w.left + lay.shifts[k]), Math.max(r, w.right + lay.shifts[k])];
  });
  changes.forEach((c, ci) => {
    const x = lay.xs[ci];
    if (x !== null) [l, r] = [Math.min(l, x), Math.max(r, x + c.width * scale)];
  });
  return [l, r];
}

/**
 * Раскладка строки после правки, как при наборе: новый текст встаёт на место заменённых слов,
 * следующие слова сдвигаются, сохраняя промежутки. Строка, прижатая вправо, растёт влево,
 * по центру — в обе стороны. Если строка не помещается в пределы limit, новый текст сжимается;
 * если сдвинуть пришлось бы слово, слитое с подписью, слова остаются на местах, а новый текст
 * сжимается до места, которое ему есть.
 */
export function layoutLine(words: LayoutWord[], changes: LayoutChange[], space: number, anchor: LineAnchor, limit: [number, number]): LineLayout {
  const total = changes.reduce((sum, c) => sum + c.width, 0);
  let scale = 1;
  for (let pass = 0; ; pass++) {
    const lay = anchoredLine(words, changes, space, scale, anchor);
    const kept = (k: number) => !changes.some((c) => k >= c.from && k < c.to);
    if (words.some((w, k) => w.fixed && kept(k) && Math.abs(lay.shifts[k]) > 0.25)) {
      return layoutInPlace(words, changes, space, limit);
    }
    const [l, r] = lineExtent(words, changes, scale, lay);
    const over = Math.max(0, r - limit[1]) + Math.max(0, limit[0] - l);
    if (over < 0.1 || scale <= MIN_SCALE || total === 0 || pass >= 4) {
      return {
        // Сдвиг меньше четверти пункта не стоит переписывать картинку.
        shifts: lay.shifts.map((d) => (Math.abs(d) > 0.25 ? d : 0)),
        runs: changes.map((c, ci) => (c.width > 0 && lay.xs[ci] !== null ? { x: lay.xs[ci]!, scale } : null)),
      };
    }
    scale = Math.max(MIN_SCALE, scale * (1 - over / (total * scale)));
  }
}

/** Слова на местах; новый текст сжимается до промежутка между соседями. */
function layoutInPlace(words: LayoutWord[], changes: LayoutChange[], space: number, limit: [number, number]): LineLayout {
  return {
    shifts: words.map(() => 0),
    runs: changes.map((c) => {
      if (c.width === 0) return null;
      const next = c.to < words.length ? words[c.to].left - space : limit[1];
      let x: number;
      if (c.from < c.to) x = words[c.from].left;
      else if (c.from > 0) x = words[c.from - 1].right + space;
      else return { x: words[0].left - space - c.width, scale: 1 };
      return { x, scale: clamp((next - x) / c.width, MIN_SCALE, 1) };
    }),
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
    const original = jpegOf(doc, place.ref!, filters);
    const quality = original ? jpegQuality(original) : null;
    const jpeg = lossy ? jpegBytes(pix, quality ?? 90) : null;
    const image = jpeg ? new mupdf.Image(jpeg) : new mupdf.Image(pix);
    try {
      ref = doc.addImage(image);
    } finally {
      image.destroy();
    }
    if (jpeg && filters.length > 1 && filters.includes("FlateDecode")) ref.resolve().put(FLATE_JPEG, true);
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
 * Пометка картинки-JPEG, которая в исходном файле была обёрнута ещё и в FlateDecode (так кладут
 * фон скана копиры — обёртка уменьшает его в несколько раз): при сохранении обёртка возвращается.
 */
export const FLATE_JPEG = "PdfEditorFlateJpeg";

/** Сжатие без потерь, которым бывает дополнительно обёрнут JPEG картинки. */
const LOSSLESS = new Set(["FlateDecode", "LZWDecode", "ASCII85Decode", "ASCIIHexDecode", "RunLengthDecode"]);

/**
 * Байты JPEG картинки, чтобы узнать его качество. Сканеры копиров сжимают JPEG ещё и FlateDecode:
 * внешние фильтры снимаются через временный поток с ними одними. null — картинка не JPEG.
 */
function jpegOf(doc: mupdf.PDFDocument, ref: mupdf.PDFObject, filters: string[]): Uint8Array | null {
  if (filters[filters.length - 1] !== "DCTDecode") return null;
  const raw = ref.readRawStream();
  if (filters.length === 1) return raw.asUint8Array();
  const outer = filters.slice(0, -1);
  if (!outer.every((f) => LOSSLESS.has(f))) return null;
  const dict = doc.newDictionary();
  const names = doc.newArray();
  for (const f of outer) names.push(doc.newName(f));
  dict.put("Filter", names);
  const parms = ref.resolve().get("DecodeParms");
  if (parms.isArray()) {
    const list = doc.newArray();
    for (let i = 0; i < outer.length; i++) list.push(parms.get(i));
    dict.put("DecodeParms", list);
  }
  const tmp = doc.addRawStream(raw, dict);
  try {
    return tmp.readStream().asUint8Array();
  } catch {
    return null;
  } finally {
    doc.deleteObject(tmp);
  }
}

/** Пиксели слов в растре оценки, расширенные на grow: быстрая проверка прямоугольника. */
function wordMask(look: ScanLook, words: number[], grow: number) {
  const r = look.raster;
  const mask = new Uint8Array(r.w * r.h);
  let [x0, y0, x1, y1] = [r.w, r.h, 0, 0];
  for (const k of words) {
    for (const i of look.pixels[k] ?? []) {
      mask[i] = 1;
      const x = i % r.w;
      const y = (i - x) / r.w;
      [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x + 1), Math.max(y1, y + 1)];
    }
  }
  if (x1 <= x0) return null;
  const W = r.w + 1;
  const sums = new Int32Array(W * (r.h + 1));
  for (let y = 0; y < r.h; y++) {
    for (let x = 0; x < r.w; x++) {
      sums[(y + 1) * W + x + 1] = mask[y * r.w + x] + sums[y * W + x + 1] + sums[(y + 1) * W + x] - sums[y * W + x];
    }
  }
  return {
    /** Прямоугольник на странице, пункты. */
    area: [(x0 - grow + r.x0) / r.scale, (y0 - grow + r.y0) / r.scale, (x1 + grow + r.x0) / r.scale, (y1 + grow + r.y0) / r.scale] as Rect,
    /** Есть ли пиксель маски в прямоугольнике растра, расширенном на grow. */
    marked(qx0: number, qy0: number, qx1: number, qy1: number) {
      const a = clamp(Math.floor(qx0) - grow, 0, r.w);
      const b = clamp(Math.floor(qy0) - grow, 0, r.h);
      const c = clamp(Math.ceil(qx1) + grow, 0, r.w);
      const d = clamp(Math.ceil(qy1) + grow, 0, r.h);
      if (c <= a || d <= b) return false;
      return sums[d * W + c] - sums[b * W + c] - sums[d * W + a] + sums[b * W + a] > 0;
    },
  };
}

/**
 * Стереть слова words на картинках скана — закрасить цветом бумаги — и сдвинуть слова shifts
 * (номер слова → сдвиг по горизонтали в пунктах, вдоль перекоса строки). Картинка переписывается
 * в том же виде (JPEG — с прежним качеством). Возвращает, чёрно-белый ли скан.
 */
export function eraseScanWords(
  doc: mupdf.PDFDocument,
  page: mupdf.PDFPage,
  look: ScanLook,
  words: number[],
  shifts: Map<number, number> = new Map(),
): boolean {
  const r = look.raster;
  const s = r.scale;
  // Маски в растре оценки: чернила слов, расширенные на край букв и ореолы JPEG.
  const grow = Math.max(1, Math.round(0.5 * s));
  const groups = new Map<number, number[]>();
  for (const [k, dx] of shifts) if (dx !== 0) groups.set(dx, [...(groups.get(dx) ?? []), k]);
  const erase = wordMask(look, words, grow);
  const moves = [...groups].flatMap(([dx, list]) => {
    const mask = wordMask(look, list, grow);
    return mask ? [{ dx, dy: look.slope * dx, mask }] : [];
  });
  if (!erase && moves.length === 0) return false;
  // Подчёркивание под словом остаётся на месте: ни стирается, ни сдвигается.
  const onRule = (x: number, y: number) => {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    if (xi < 0 || xi >= r.w) return false;
    for (let j = Math.max(0, yi - 1); j <= Math.min(r.h - 1, yi + 1); j++) if (look.rules[j * r.w + xi]) return true;
    return false;
  };
  let area: Rect | null = erase?.area ?? null;
  for (const m of moves) {
    const [a0, a1, a2, a3] = m.mask.area;
    for (const box of [m.mask.area, [a0 + m.dx, a1 + m.dy, a2 + m.dx, a3 + m.dy] as Rect]) {
      area = area ? [Math.min(area[0], box[0]), Math.min(area[1], box[1]), Math.max(area[2], box[2]), Math.max(area[3], box[3])] : box;
    }
  }

  const { list, dispose } = placements(doc, page);
  try {
    const touched = list.filter((p) => overlaps(mupdf.Rect.transform([0, 0, 1, 1], p.ctm) as Rect, area!));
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
        const fromImage = mupdf.Matrix.concat(mupdf.Matrix.invert(toImage), mupdf.Matrix.scale(s, s));
        const fill = place.stencil
          ? [0]
          : n - pix.getAlpha() === 1
            ? [Math.round(255 * (0.3 * look.paper[0] + 0.59 * look.paper[1] + 0.11 * look.paper[2]))]
            : look.paper.map((c) => Math.round(255 * c));
        /** Пиксели картинки, на которые приходится маска. */
        const covered = (mask: NonNullable<ReturnType<typeof wordMask>>) => {
          const [ix0, iy0, ix1, iy1] = mupdf.Rect.transform(mask.area, toImage);
          const out: number[] = [];
          for (let iy = clamp(Math.floor(iy0), 0, H); iy < clamp(Math.ceil(iy1), 0, H); iy++) {
            for (let ix = clamp(Math.floor(ix0), 0, W); ix < clamp(Math.ceil(ix1), 0, W); ix++) {
              const [qx0, qy0, qx1, qy1] = mupdf.Rect.transform([ix, iy, ix + 1, iy + 1], fromImage);
              if (mask.marked(qx0 - r.x0, qy0 - r.y0, qx1 - r.x0, qy1 - r.y0) && !onRule((qx0 + qx1) / 2 - r.x0, (qy0 + qy1) / 2 - r.y0)) {
                out.push(iy * stride + ix * n);
              }
            }
          }
          return out;
        };
        const px = pix.getPixels();
        const erased = erase ? covered(erase) : [];
        // Сдвигаемые слова: запомнить, стереть, затем положить на новое место поверх бумаги
        // (берётся более тёмный пиксель, чтобы ореол слова не стирал соседние буквы).
        const lifted = moves.map((m) => {
          const at = covered(m.mask);
          const di = Math.round(m.dx * toImage[0] + m.dy * toImage[2]);
          const dj = Math.round(m.dx * toImage[1] + m.dy * toImage[3]);
          return { at, di, dj, values: at.map((i) => Array.from(px.subarray(i, i + n))) };
        });
        if (erased.length === 0 && lifted.every((m) => m.at.length === 0)) continue;
        for (const at of [...erased, ...lifted.flatMap((m) => m.at)]) for (let c = 0; c < fill.length; c++) px[at + c] = fill[c];
        for (const m of lifted) {
          m.at.forEach((at, j) => {
            const iy = Math.floor(at / stride) + m.dj;
            const ix = (at % stride) / n + m.di;
            if (ix < 0 || iy < 0 || ix >= W || iy >= H) return;
            const to = iy * stride + ix * n;
            for (let c = 0; c < fill.length; c++) {
              px[to + c] = place.stencil ? Math.max(px[to + c], m.values[j][c]) : Math.min(px[to + c], m.values[j][c]);
            }
          });
        }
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
  /** Горизонтальное сжатие сверх общего растяжения (новый текст длиннее места). */
  scale?: number;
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
    const wide = stretch * (run.scale ?? 1);
    const trm: mupdf.Matrix = [size * wide * cos, size * wide * sin, size * sin, -size * cos, ox, oy];
    const width = measureText(font, run.text, size) * wide;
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
