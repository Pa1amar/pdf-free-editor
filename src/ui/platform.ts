import { Channel, invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ask, open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import type { OcrImage, OcrResult } from "../core/types";

/**
 * Связь с операционной системой: файлы, диалоги, шрифты, окно.
 * В приложении — Tauri; в обычном браузере (только для разработки) — упрощённая замена.
 */

export interface OpenedFile {
  /** Полный путь; null — файл открыт в браузере без доступа к пути. */
  path: string | null;
  name: string;
  bytes: Uint8Array;
}

export interface SavedFile {
  path: string | null;
  name: string;
}

export interface Gpu {
  name: string;
  vendor: "nvidia" | "amd" | "intel" | "other";
  vram_mb: number;
}

/** Ход установки модуля распознавания. */
export interface ModuleProgress {
  stage: "download" | "install";
  done: number;
  /** 0 — размер неизвестен. */
  total: number;
}

/** Что есть на компьютере для распознавания. */
export interface OcrCapabilities {
  /** Языки встроенного OCR Windows, например ["en-US", "ru"]. */
  languages: string[];
  gpus: Gpu[];
  cpu_threads: number;
  ram_mb: number;
  /** Папка модуля точного распознавания (PP-OCRv6); null — не установлен. */
  module: string | null;
  /** Размер архива модуля для скачивания, МБ; null — скачать нельзя, только из файла. */
  module_download_mb: number | null;
}

export interface Platform {
  openPdf(): Promise<OpenedFile | null>;
  /** null — распознавание недоступно (обычный браузер при разработке). */
  ocrCapabilities(): Promise<OcrCapabilities | null>;
  /** Распознать картинку: method — «windows:<язык>», «ppocr:auto» или «ppocr:accurate». */
  recognize(image: OcrImage, method: string): Promise<OcrResult>;
  /** Чем будет распознавать PP-OCR в режиме mode; при первом вызове проверяет видеокарту. */
  prepareOcr(mode: "auto" | "accurate"): Promise<string>;
  /** Прервать распознавание текущей страницы. */
  cancelOcr(): Promise<void>;
  /** Освободить память распознавания после работы. */
  releaseOcr(): Promise<void>;
  /** Установить модуль из zip (zipPath) или скачать (null). Возвращает папку модуля. */
  installOcrModule(zipPath: string | null, onProgress: (p: ModuleProgress) => void): Promise<string>;
  cancelOcrModule(): Promise<void>;
  /** Выбрать архив модуля распознавания. */
  pickOcrModule(): Promise<string | null>;
  /** Сохранить текст в .txt (UTF-8) через диалог. */
  saveText(text: string, suggestedName: string): Promise<SavedFile | null>;
  copyText(text: string): Promise<void>;
  pickImage(): Promise<Uint8Array | null>;
  /** Записать в path; если path = null — спросить место через диалог. null — пользователь отменил. */
  savePdf(bytes: Uint8Array, path: string | null, suggestedName: string): Promise<SavedFile | null>;
  loadFont(file: string): Promise<Uint8Array | null>;
  confirm(message: string): Promise<boolean>;
  setTitle(title: string): void;
  /** Файл из командной строки («Открыть с помощью»). */
  initialFile(): Promise<OpenedFile | null>;
  /** Обработчик закрытия окна; false — не закрывать. */
  onCloseRequested(handler: () => Promise<boolean>): void;
  onFileDrop(handler: (file: OpenedFile) => void): void;
}

const APP = "PDF Free Editor";

function baseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

// ---------- Tauri ----------

async function readFile(path: string): Promise<Uint8Array> {
  return new Uint8Array(await invoke<ArrayBuffer>("read_file", { path }));
}

async function writeFile(path: string, bytes: Uint8Array): Promise<void> {
  // Тело запроса: [длина пути u32 LE][путь UTF-8][данные] — без JSON, чтобы не раздувать большие файлы.
  const p = new TextEncoder().encode(path);
  const body = new Uint8Array(4 + p.length + bytes.length);
  new DataView(body.buffer).setUint32(0, p.length, true);
  body.set(p, 4);
  body.set(bytes, 4 + p.length);
  await invoke("write_file", body);
}

/** Текст в UTF-8 с BOM — чтобы кириллицу верно открывали и старые программы. */
function textBytes(text: string): Uint8Array {
  const body = new TextEncoder().encode(text.replace(/\r?\n/g, "\r\n"));
  const out = new Uint8Array(3 + body.length);
  out.set([0xef, 0xbb, 0xbf]);
  out.set(body, 3);
  return out;
}

async function copyToClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    if (!ok) throw new Error("Не удалось скопировать текст в буфер обмена.");
  }
}

const tauriPlatform: Platform = {
  async openPdf() {
    const path = await openDialog({ multiple: false, filters: [{ name: "PDF", extensions: ["pdf"] }] });
    if (!path) return null;
    return { path, name: baseName(path), bytes: await readFile(path) };
  },
  ocrCapabilities() {
    return invoke<OcrCapabilities>("ocr_capabilities");
  },
  async recognize(image, method) {
    // Тело: [ширина u32][высота u32][длина способа u32][способ][пиксели] — без JSON, картинка большая.
    const l = new TextEncoder().encode(method);
    const body = new Uint8Array(12 + l.length + image.pixels.length);
    const view = new DataView(body.buffer);
    view.setUint32(0, image.width, true);
    view.setUint32(4, image.height, true);
    view.setUint32(8, l.length, true);
    body.set(l, 12);
    body.set(image.pixels, 12 + l.length);
    return invoke<OcrResult>("ocr_recognize", body);
  },
  prepareOcr(mode) {
    return invoke<string>("ocr_prepare", { mode });
  },
  cancelOcr() {
    return invoke("ocr_cancel");
  },
  releaseOcr() {
    return invoke("ocr_release");
  },
  installOcrModule(zipPath, onProgress) {
    const channel = new Channel<ModuleProgress>();
    channel.onmessage = onProgress;
    return invoke<string>("ocr_module_install", { path: zipPath, onProgress: channel });
  },
  cancelOcrModule() {
    return invoke("ocr_module_cancel");
  },
  async pickOcrModule() {
    const path = await openDialog({ multiple: false, filters: [{ name: "Модуль распознавания", extensions: ["zip"] }] });
    return path ?? null;
  },
  async saveText(text, suggestedName) {
    const target = await saveDialog({ defaultPath: suggestedName, filters: [{ name: "Текст", extensions: ["txt"] }] });
    if (!target) return null;
    const finalPath = /\.txt$/i.test(target) ? target : target + ".txt";
    await writeFile(finalPath, textBytes(text));
    return { path: finalPath, name: baseName(finalPath) };
  },
  copyText: copyToClipboard,
  async pickImage() {
    const path = await openDialog({
      multiple: false,
      filters: [{ name: "Картинки", extensions: ["png", "jpg", "jpeg"] }],
    });
    return path ? readFile(path) : null;
  },
  async savePdf(bytes, path, suggestedName) {
    const target =
      path ?? (await saveDialog({ defaultPath: suggestedName, filters: [{ name: "PDF", extensions: ["pdf"] }] }));
    if (!target) return null;
    const finalPath = /\.pdf$/i.test(target) ? target : target + ".pdf";
    await writeFile(finalPath, bytes);
    return { path: finalPath, name: baseName(finalPath) };
  },
  async loadFont(file) {
    try {
      return new Uint8Array(await invoke<ArrayBuffer>("read_system_font", { file }));
    } catch {
      return null;
    }
  },
  confirm(message) {
    return ask(message, { title: APP, kind: "warning", okLabel: "Да", cancelLabel: "Нет" });
  },
  setTitle(title) {
    void getCurrentWindow().setTitle(title);
  },
  async initialFile() {
    const path = await invoke<string | null>("initial_file");
    if (!path) return null;
    return { path, name: baseName(path), bytes: await readFile(path) };
  },
  onCloseRequested(handler) {
    void getCurrentWindow().onCloseRequested(async (event) => {
      if (!(await handler())) event.preventDefault();
    });
  },
  onFileDrop(handler) {
    void getCurrentWebview().onDragDropEvent(async (event) => {
      if (event.payload.type !== "drop") return;
      const path = event.payload.paths.find((p) => /\.pdf$/i.test(p));
      if (path) handler({ path, name: baseName(path), bytes: await readFile(path) });
    });
  },
};

// ---------- браузер (разработка) ----------

function pickFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.onchange = () => resolve(input.files?.[0] ?? null);
    input.oncancel = () => resolve(null);
    input.click();
  });
}

function download(bytes: Uint8Array, type: string, name: string): void {
  const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const browserPlatform: Platform = {
  async openPdf() {
    const file = await pickFile(".pdf,application/pdf");
    return file ? { path: null, name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) } : null;
  },
  async ocrCapabilities() {
    return null;
  },
  async recognize() {
    throw new Error("Распознавание доступно только в программе для Windows.");
  },
  async prepareOcr() {
    throw new Error("Распознавание доступно только в программе для Windows.");
  },
  async cancelOcr() {},
  async releaseOcr() {},
  async installOcrModule() {
    throw new Error("Модуль распознавания устанавливается только в программе для Windows.");
  },
  async cancelOcrModule() {},
  async pickOcrModule() {
    return null;
  },
  async saveText(text, suggestedName) {
    download(textBytes(text), "text/plain;charset=utf-8", suggestedName);
    return { path: null, name: suggestedName };
  },
  copyText: copyToClipboard,
  async pickImage() {
    const file = await pickFile("image/png,image/jpeg");
    return file ? new Uint8Array(await file.arrayBuffer()) : null;
  },
  async savePdf(bytes, _path, suggestedName) {
    download(bytes, "application/pdf", suggestedName);
    return { path: null, name: suggestedName };
  },
  async loadFont(file) {
    const res = await fetch(`/__fonts/${encodeURIComponent(file)}`);
    return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
  },
  async confirm(message) {
    return window.confirm(message);
  },
  setTitle(title) {
    document.title = title;
  },
  async initialFile() {
    return null;
  },
  onCloseRequested() {},
  onFileDrop(handler) {
    window.addEventListener("dragover", (e) => e.preventDefault());
    window.addEventListener("drop", async (e) => {
      e.preventDefault();
      const file = [...(e.dataTransfer?.files ?? [])].find((f) => /\.pdf$/i.test(f.name));
      if (file) handler({ path: null, name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
    });
  },
};

export const isTauri = "__TAURI_INTERNALS__" in window;
export const platform: Platform = isTauri ? tauriPlatform : browserPlatform;
