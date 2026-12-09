import * as Comlink from "comlink";
import { PdfEditor } from "../core/editor";
import type { ScanStyle } from "../core/scan-edit";
import type { Point, Rect, RGB } from "../core/types";

type FontLoader = (file: string) => Promise<Uint8Array | null>;

export const READY = "pdf-worker-ready";

let loadFont: FontLoader = async () => null;
const editor = new PdfEditor({ load: (file) => loadFont(file) });

function state() {
  return {
    pages: editor.isOpen ? editor.pages() : [],
    canUndo: editor.canUndo(),
    canRedo: editor.canRedo(),
    undoLabel: editor.undoLabel(),
    redoLabel: editor.redoLabel(),
    modified: editor.modified,
  };
}

export type DocState = ReturnType<typeof state>;

const api = {
  setFontLoader(fn: FontLoader) {
    loadFont = fn;
  },
  open(bytes: Uint8Array, password?: string): DocState {
    editor.open(bytes, password);
    return state();
  },
  close() {
    editor.close();
  },
  state,
  save() {
    const bytes = editor.save();
    return Comlink.transfer(bytes, [bytes.buffer]);
  },
  markSaved() {
    editor.markSaved();
    return state();
  },
  extractPages(pages: number[]) {
    const bytes = editor.extractPages(pages);
    return Comlink.transfer(bytes, [bytes.buffer]);
  },
  async render(page: number, scale: number) {
    const r = editor.render(page, scale);
    const image = new ImageData(r.pixels as Uint8ClampedArray<ArrayBuffer>, r.width, r.height);
    const bitmap = await createImageBitmap(image);
    return Comlink.transfer(bitmap, [bitmap]);
  },
  annotations: (page: number) => editor.annotations(page),
  textLines: (page: number) => editor.textLines(page),
  scanLineLook: (page: number, lineId: number) => editor.scanLineLook(page, lineId),

  undo() {
    editor.undo();
    return state();
  },
  redo() {
    editor.redo();
    return state();
  },
  rotatePages(pages: number[], delta: 90 | -90) {
    editor.rotatePages(pages, delta);
    return state();
  },
  deletePages(pages: number[]) {
    editor.deletePages(pages);
    return state();
  },
  movePages(order: number[]) {
    editor.movePages(order);
    return state();
  },
  appendPdf(bytes: Uint8Array) {
    editor.appendPdf(bytes);
    return state();
  },
  deleteAnnotation(page: number, index: number) {
    editor.deleteAnnotation(page, index);
    return state();
  },
  addHighlight(page: number, from: Point, to: Point, color: RGB) {
    const ok = editor.addHighlight(page, from, to, color);
    return { ok, state: state() };
  },
  addInk(page: number, strokes: Point[][], color: RGB, width: number) {
    editor.addInk(page, strokes, color, width);
    return state();
  },
  addRect(page: number, rect: Rect, color: RGB, width: number) {
    editor.addRect(page, rect, color, width);
    return state();
  },
  addNote(page: number, at: Point, text: string) {
    editor.addNote(page, at, text);
    return state();
  },
  async addText(page: number, at: Point, text: string, size: number, color: RGB) {
    await editor.addText(page, at, text, size, color);
    return state();
  },
  addImage(page: number, rect: Rect, bytes: Uint8Array) {
    editor.addImage(page, rect, bytes);
    return state();
  },
  async replaceLine(page: number, lineId: number, text: string, scan: ScanStyle | null) {
    await editor.replaceLine(page, lineId, text, scan);
    return state();
  },

  pageText: (page: number) => editor.pageText(page),
  documentText: () => editor.documentText(),
  ocrPlan: (pages: number[]) => editor.ocrPlan(pages),
  ocrImage(page: number) {
    const image = editor.ocrImage(page);
    return Comlink.transfer(image, [image.pixels.buffer]);
  },
  async applyOcr(results: Parameters<PdfEditor["applyOcr"]>[0]) {
    const found = await editor.applyOcr(results);
    return { found, state: state() };
  },
};

export type PdfApi = typeof api;

Comlink.expose(api);

/** Сигнал главному потоку: WASM загружен, обработчик сообщений подключён. */
self.postMessage(READY);
