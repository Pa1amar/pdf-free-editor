import type { Point, Rect } from "mupdf";

export type { Point, Rect };

/** Цвет RGB, компоненты 0..1. */
export type RGB = [number, number, number];

export type Rotation = 0 | 90 | 180 | 270;

export interface PageInfo {
  /** Размеры в точках, как страница видна на экране (с учётом поворота). */
  width: number;
  height: number;
  rotation: Rotation;
}

export interface AnnotInfo {
  index: number;
  type: string;
  rect: Rect;
}

export interface FontFlags {
  bold: boolean;
  italic: boolean;
  serif: boolean;
  mono: boolean;
}

export interface TextLine {
  id: number;
  text: string;
  bbox: Rect;
  /** Начало базовой линии первого символа. */
  origin: Point;
  size: number;
  fontName: string;
  color: RGB;
  /** Строка идёт слева направо горизонтально — только такие можно править. */
  horizontal: boolean;
  /** Невидимый текст (распознанный слой скана): правка меняет только его, скан не трогается. */
  hidden: boolean;
}

/** Как распознанная строка выглядит на скане (для поля правки). */
export interface ScanLineLook {
  /** Кегль, при котором буквы будут той же высоты: шрифт с засечками и без. */
  size: { serif: number; sans: number };
  /** Похоже ли на шрифт с засечками (по отношению высоты прописных к строчным); null — не понять. */
  serif: boolean | null;
  bold: boolean;
  color: RGB;
  /** Начало первого слова и базовая линия там, пункты. */
  left: number;
  baseline: number;
}

/** Результат распознавания одной картинки: слова с прямоугольниками в пикселях. */
export interface OcrWord {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface OcrResult {
  angle: number | null;
  lines: { words: OcrWord[] }[];
  /** Чем распознано: «Windows» или «PP-OCRv6, …». */
  engine?: string;
}

/** Страница, отрисованная для распознавания: серые пиксели и связь с координатами страницы. */
export interface OcrImage {
  width: number;
  height: number;
  /** Пикселей на пункт. */
  scale: number;
  /** Пиксель (0,0) соответствует точке страницы (originX/scale, originY/scale). */
  originX: number;
  originY: number;
  pixels: Uint8Array;
}

/**
 * text — есть обычный текст (распознавать не нужно); ocr — уже есть невидимый распознанный текст;
 * scan — картинка без текста; empty — пустая страница.
 */
export type PageKind = "text" | "ocr" | "scan" | "empty";

export interface RenderResult {
  width: number;
  height: number;
  /** RGBA, непрозрачные пиксели. */
  pixels: Uint8ClampedArray;
}

/** Ошибка с сообщением для пользователя (по-русски). */
export class EditorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EditorError";
  }
}

export class PasswordRequiredError extends Error {
  constructor() {
    super("Файл защищён паролем.");
    this.name = "PasswordRequiredError";
  }
}

export class WrongPasswordError extends Error {
  constructor() {
    super("Неверный пароль.");
    this.name = "WrongPasswordError";
  }
}
