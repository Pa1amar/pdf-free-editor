import type { Matrix } from "mupdf";
import type { Point, Rect } from "./types";

export function transformPoint([x, y]: Point, m: Matrix): Point {
  return [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
}

export function transformVector([x, y]: Point, m: Matrix): Point {
  return [x * m[0] + y * m[2], x * m[1] + y * m[3]];
}

export function normalize([x, y]: Point): Point {
  const len = Math.hypot(x, y) || 1;
  return [x / len, y / len];
}

export function rectFromPoints(a: Point, b: Point): Rect {
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
}

/** Вписать прямоугольник с пропорциями w:h в rect по центру. */
export function fitRect(rect: Rect, w: number, h: number): Rect {
  const rw = rect[2] - rect[0];
  const rh = rect[3] - rect[1];
  const scale = Math.min(rw / w, rh / h);
  const fw = w * scale;
  const fh = h * scale;
  const x = rect[0] + (rw - fw) / 2;
  const y = rect[1] + (rh - fh) / 2;
  return [x, y, x + fw, y + fh];
}

/** Число для потока содержимого PDF: без экспоненты и лишних нулей. */
export function num(v: number): string {
  const s = v.toFixed(4);
  return s.replace(/\.?0+$/, "") || "0";
}
