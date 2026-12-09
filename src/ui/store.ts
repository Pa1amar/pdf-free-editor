import { create } from "zustand";
import type { Point, TextLine } from "../core/types";
import type { DocState } from "../worker/pdf.worker";

export type Tool = "select" | "edit" | "text" | "image" | "highlight" | "ink" | "rect" | "note";

export type Editing =
  | { kind: "text"; page: number; at: Point }
  | { kind: "note"; page: number; at: Point }
  | { kind: "line"; page: number; line: TextLine };

export interface Toast {
  id: number;
  message: string;
  kind: "error" | "info";
}

export interface FileRef {
  path: string | null;
  name: string;
}

export interface AppState {
  file: FileRef | null;
  doc: DocState | null;
  /** Ключ содержимого каждой страницы: меняется, когда страницу надо перерисовать. */
  pageKeys: string[];
  busy: boolean;
  tool: Tool;
  zoom: number;
  currentPage: number;
  selectedPages: number[];
  selectedAnnot: { page: number; index: number; type: string } | null;
  editing: Editing | null;
  colors: { text: string; ink: string; rect: string; highlight: string };
  fontSize: number;
  strokeWidth: number;
  toasts: Toast[];
  passwordPrompt: { wrong: boolean; resolve: (password: string | null) => void } | null;
  /** Открыт диалог «Распознать текст». */
  ocrDialog: boolean;
  /** Идёт распознавание: сколько страниц готово; cancel — пользователь нажал «Остановить». */
  /** engine — чем распознаётся, для подписи. */
  ocrProgress: { done: number; total: number; cancel: boolean; engine?: string } | null;
  /** Окно с текстом страницы. */
  textView: { page: number; text: string } | null;
  /**
   * Правка строк скана: visible — менять и сам скан (иначе только распознанный текст);
   * serif — шрифт, когда по скану не понять, с засечками он или без.
   */
  scanEdit: { visible: boolean; serif: boolean };
}

export const useStore = create<AppState>(() => ({
  file: null,
  doc: null,
  pageKeys: [],
  busy: false,
  tool: "select",
  zoom: 1,
  currentPage: 0,
  selectedPages: [],
  selectedAnnot: null,
  editing: null,
  colors: { text: "#000000", ink: "#1d4ed8", rect: "#dc2626", highlight: "#fde047" },
  fontSize: 14,
  strokeWidth: 2,
  toasts: [],
  passwordPrompt: null,
  ocrDialog: false,
  ocrProgress: null,
  textView: null,
  scanEdit: { visible: true, serif: true },
}));

export const set = useStore.setState;
export const get = useStore.getState;

/** CSS-пикселей на пункт PDF при масштабе 100%. */
export const PT = 96 / 72;

let keyCounter = 0;
export function newKey(): string {
  return `p${++keyCounter}`;
}

let toastCounter = 0;
export function toast(message: string, kind: Toast["kind"] = "error"): void {
  const id = ++toastCounter;
  set((s) => ({ toasts: [...s.toasts, { id, message, kind }] }));
  setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), kind === "error" ? 6000 : 3000);
}

export const TOOL_NAMES: Record<Tool, string> = {
  select: "Выбор",
  edit: "Правка текста",
  text: "Текст",
  image: "Картинка",
  highlight: "Маркер",
  ink: "Карандаш",
  rect: "Прямоугольник",
  note: "Заметка",
};

export const TOOL_HINTS: Record<Tool, string> = {
  select: "Чтобы изменить текст документа — кнопка «Правка текста» на панели. Щелчок по аннотации выбирает её, Delete — удалить.",
  edit: "Наведите мышь на текст и щёлкните по строке, исправьте её и нажмите Enter (Esc — отмена). Фиолетовые строки — распознанный текст скана: правка исправляет только его, картинка скана не меняется.",
  text: "Щёлкните на странице и введите текст. Ctrl+Enter или щелчок вне поля — готово.",
  image: "Выделите область на странице, затем выберите картинку PNG или JPEG.",
  highlight: "Протяните мышью по тексту, который нужно выделить.",
  ink: "Рисуйте мышью с зажатой кнопкой.",
  rect: "Протяните мышью, чтобы нарисовать прямоугольник.",
  note: "Щёлкните на странице, чтобы оставить заметку.",
};

export function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export function rgbToCss([r, g, b]: [number, number, number]): string {
  return `rgb(${Math.round(r * 255)} ${Math.round(g * 255)} ${Math.round(b * 255)})`;
}
