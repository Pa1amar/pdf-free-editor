import type { ScanStyle } from "../core/scan-edit";
import type { Point, Rect } from "../core/types";
import type { DocState } from "../worker/pdf.worker";
import { pdf } from "./pdf";
import { platform, type OpenedFile } from "./platform";
import { get, hexToRgb, newKey, set, toast } from "./store";

/**
 * Действия пользователя: вызывают ядро в воркере и обновляют состояние интерфейса.
 * Действия выполняются строго по очереди; пока очередь не пуста, busy = true
 * (страницы не перерисовываются, щелчки по страницам игнорируются — индексы могут меняться).
 */

const USER_ERRORS = new Set(["EditorError", "PasswordRequiredError", "WrongPasswordError"]);

function message(e: unknown): string {
  if (e instanceof Error) return USER_ERRORS.has(e.name) ? e.message : `Ошибка: ${e.message}`;
  return `Ошибка: ${String(e)}`;
}

let queue: Promise<unknown> = Promise.resolve();
let queued = 0;

function run<T>(fn: () => Promise<T>): Promise<T | undefined> {
  queued++;
  set({ busy: true });
  const p = queue
    .then(fn)
    .catch((e) => {
      toast(message(e));
      return undefined;
    })
    .finally(() => {
      if (--queued === 0) set({ busy: false });
    });
  queue = p;
  return p;
}

/** Новый state и обновлённые ключи страниц. */
function apply(state: DocState, keys: string[] = state.pages.map(() => newKey())): void {
  const count = state.pages.length;
  set((s) => ({
    doc: state,
    pageKeys: keys,
    currentPage: Math.min(s.currentPage, count - 1),
    selectedPages: s.selectedPages.filter((i) => i < count),
    selectedAnnot: null,
  }));
}

/** Перерисовать только указанные страницы. */
function touched(state: DocState, pages: number[]): void {
  const keys = [...get().pageKeys];
  for (const i of pages) keys[i] = newKey();
  apply(state, keys);
}

function targetPages(): number[] {
  const { selectedPages, currentPage } = get();
  return selectedPages.length > 0 ? [...selectedPages].sort((a, b) => a - b) : [currentPage];
}

// ---------- файл ----------

async function confirmDiscard(): Promise<boolean> {
  if (!get().doc?.modified) return true;
  return platform.confirm("В документе есть несохранённые изменения. Продолжить без сохранения?");
}

function askPassword(wrong: boolean): Promise<string | null> {
  return new Promise((resolve) => set({ passwordPrompt: { wrong, resolve } }));
}

export async function loadFile(file: OpenedFile): Promise<void> {
  if (!(await confirmDiscard())) return;
  await run(async () => {
    let password: string | undefined;
    for (;;) {
      try {
        const state = await pdf.open(file.bytes, password);
        apply(state);
        set({ file: { path: file.path, name: file.name }, currentPage: 0, selectedPages: [], editing: null });
        document.getElementById("page-scroll")?.scrollTo({ top: 0 });
        return;
      } catch (e) {
        const name = e instanceof Error ? e.name : "";
        if (name !== "PasswordRequiredError" && name !== "WrongPasswordError") throw e;
        const entered = await askPassword(name === "WrongPasswordError");
        if (entered === null) return;
        password = entered;
      }
    }
  });
}

export async function openFile(): Promise<void> {
  try {
    const file = await platform.openPdf();
    if (file) await loadFile(file);
  } catch (e) {
    toast(message(e));
  }
}

async function saveTo(path: string | null): Promise<boolean> {
  const { file } = get();
  if (!file) return false;
  const result = await run(async () => {
    const bytes = await pdf.save();
    const saved = await platform.savePdf(bytes, path, file.name);
    if (!saved) return false;
    apply(await pdf.markSaved(), get().pageKeys);
    set({ file: saved });
    toast(`Сохранено: ${saved.name}`, "info");
    return true;
  });
  return result ?? false;
}

export function save(): Promise<boolean> {
  return saveTo(get().file?.path ?? null);
}

export function saveAs(): Promise<boolean> {
  return saveTo(null);
}

export async function canClose(): Promise<boolean> {
  return confirmDiscard();
}

// ---------- отмена ----------

export const undo = () => run(async () => apply(await pdf.undo()));
export const redo = () => run(async () => apply(await pdf.redo()));

// ---------- страницы ----------

export function rotate(delta: 90 | -90): Promise<void | undefined> {
  return run(async () => {
    const pages = targetPages();
    touched(await pdf.rotatePages(pages, delta), pages);
  });
}

export async function deletePages(): Promise<void> {
  const pages = targetPages();
  const word = pages.length === 1 ? `страницу ${pages[0] + 1}` : `страницы: ${pages.length} шт.`;
  if (!(await platform.confirm(`Удалить ${word}?`))) return;
  await run(async () => {
    const state = await pdf.deletePages(pages);
    const keys = get().pageKeys.filter((_, i) => !pages.includes(i));
    set({ selectedPages: [] });
    apply(state, keys);
  });
}

export function movePage(from: number, to: number): Promise<void | undefined> {
  return run(async () => {
    const order = get().pageKeys.map((_, i) => i);
    order.splice(to, 0, ...order.splice(from, 1));
    const state = await pdf.movePages(order);
    const keys = get().pageKeys;
    set({ selectedPages: [to], currentPage: to });
    apply(state, order.map((i) => keys[i]));
  });
}

export async function appendPdf(): Promise<void> {
  try {
    const file = await platform.openPdf();
    if (!file) return;
    await run(async () => {
      const state = await pdf.appendPdf(file.bytes);
      const keys = get().pageKeys;
      apply(state, [...keys, ...state.pages.slice(keys.length).map(() => newKey())]);
      toast(`Добавлено страниц: ${state.pages.length - keys.length}`, "info");
    });
  } catch (e) {
    toast(message(e));
  }
}

export async function extractPages(): Promise<void> {
  const pages = targetPages();
  const base = (get().file?.name ?? "документ").replace(/\.pdf$/i, "");
  const label = pages.length === 1 ? `стр ${pages[0] + 1}` : `стр ${pages.map((p) => p + 1).join(",")}`;
  await run(async () => {
    const bytes = await pdf.extractPages(pages);
    const saved = await platform.savePdf(bytes, null, `${base} (${label.slice(0, 40)}).pdf`);
    if (saved) toast(`Страницы сохранены в ${saved.name}`, "info");
  });
}

// ---------- инструменты ----------

export function deleteSelectedAnnot(): Promise<void | undefined> {
  return run(async () => {
    const sel = get().selectedAnnot;
    if (!sel) return;
    touched(await pdf.deleteAnnotation(sel.page, sel.index), [sel.page]);
  });
}

export function addHighlight(page: number, from: Point, to: Point) {
  return run(async () => {
    const r = await pdf.addHighlight(page, from, to, hexToRgb(get().colors.highlight));
    if (!r.ok) toast("Здесь нет текста для выделения.", "info");
    else touched(r.state, [page]);
  });
}

export function addInk(page: number, points: Point[]) {
  return run(async () => {
    const { colors, strokeWidth } = get();
    touched(await pdf.addInk(page, [points], hexToRgb(colors.ink), strokeWidth), [page]);
  });
}

export function addRect(page: number, rect: Rect) {
  return run(async () => {
    const { colors, strokeWidth } = get();
    touched(await pdf.addRect(page, rect, hexToRgb(colors.rect), strokeWidth), [page]);
  });
}

export function addNote(page: number, at: Point, text: string) {
  return run(async () => touched(await pdf.addNote(page, at, text), [page]));
}

export function addText(page: number, at: Point, text: string) {
  return run(async () => {
    const { colors, fontSize } = get();
    touched(await pdf.addText(page, at, text, fontSize, hexToRgb(colors.text)), [page]);
  });
}

export async function addImage(page: number, rect: Rect): Promise<void> {
  try {
    const bytes = await platform.pickImage();
    if (!bytes) return;
    await run(async () => touched(await pdf.addImage(page, rect, bytes), [page]));
  } catch (e) {
    toast(message(e));
  }
}

/** Правка строки. scan — для строки скана: перерисовать слова на скане этим шрифтом (null — только распознанный текст). */
export function replaceLine(page: number, lineId: number, text: string, scan: ScanStyle | null = null) {
  return run(async () => touched(await pdf.replaceLine(page, lineId, text, scan), [page]));
}

// ---------- распознавание и текст ----------

export interface RecognizeOptions {
  pages: number[];
  /** Способ: «ppocr:auto», «ppocr:accurate», «windows:ru» (см. recognitionMethod). */
  method: string;
  /** Чем распознаётся — для подписи в ходе распознавания. */
  engine: string;
  /** Распознать заново страницы, где распознанный текст уже есть. */
  redo: boolean;
}

function pagesWord(n: number): string {
  const d = n % 10;
  const dd = n % 100;
  if (d === 1 && dd !== 11) return `${n} страница`;
  if (d >= 2 && d <= 4 && (dd < 12 || dd > 14)) return `${n} страницы`;
  return `${n} страниц`;
}

export function recognize(opts: RecognizeOptions): Promise<void | undefined> {
  set({ ocrDialog: false });
  return run(async () => {
    const plan = await pdf.ocrPlan(opts.pages);
    const todo = plan.filter((p) => p.kind === "scan" || (opts.redo && p.kind === "ocr")).map((p) => p.page);
    const withText = plan.filter((p) => p.kind === "text").length;
    const already = plan.filter((p) => p.kind === "ocr").length;
    const skipped = [
      withText > 0 ? `${pagesWord(withText)} уже с текстом` : "",
      !opts.redo && already > 0 ? `${pagesWord(already)} уже распознаны` : "",
    ].filter(Boolean);
    if (todo.length === 0) {
      toast(`Нечего распознавать${skipped.length ? `: ${skipped.join(", ")}` : " — на страницах нет сканов"}.`, "info");
      return;
    }

    set({ ocrProgress: { done: 0, total: todo.length, cancel: false, engine: opts.engine } });
    try {
      const results: Parameters<typeof pdf.applyOcr>[0] = [];
      for (const page of todo) {
        if (get().ocrProgress?.cancel) break;
        const image = await pdf.ocrImage(page);
        let result;
        try {
          result = await platform.recognize(image, opts.method);
        } catch (e) {
          // «Остановить» прерывает страницу на середине — это не ошибка.
          if (get().ocrProgress?.cancel) break;
          throw e;
        }
        results.push({ page, image: { scale: image.scale, originX: image.originX, originY: image.originY }, result });
        set((s) => ({ ocrProgress: s.ocrProgress && { ...s.ocrProgress, done: results.length } }));
      }
      if (results.length === 0) return;
      const { found, state } = await pdf.applyOcr(results);
      touched(state, results.map((r) => r.page));
      const stopped = results.length < todo.length ? `Остановлено. ` : "";
      const empty = results.length - found;
      toast(
        `${stopped}Распознано: ${pagesWord(found)}` +
          (empty > 0 ? `, без текста: ${empty}` : "") +
          (skipped.length ? `. Пропущено: ${skipped.join(", ")}` : "") +
          ". Текст можно скопировать — кнопка «Текст страницы».",
        "info",
      );
    } finally {
      set({ ocrProgress: null });
      // Модели распознавания занимают сотни мегабайт — освобождаем, пока они не нужны.
      if (opts.method.startsWith("ppocr")) void platform.releaseOcr().catch(() => {});
    }
  });
}

export function cancelRecognize(): void {
  set((s) => ({ ocrProgress: s.ocrProgress && { ...s.ocrProgress, cancel: true } }));
  void platform.cancelOcr().catch(() => {});
}

export function showPageText(page = get().currentPage): Promise<void | undefined> {
  return run(async () => set({ textView: { page, text: await pdf.pageText(page) } }));
}

export async function copyText(text: string): Promise<void> {
  try {
    await platform.copyText(text);
    toast("Текст скопирован.", "info");
  } catch (e) {
    toast(message(e));
  }
}

export function saveDocumentText(): Promise<void | undefined> {
  const base = (get().file?.name ?? "документ").replace(/\.pdf$/i, "");
  return run(async () => {
    const saved = await platform.saveText(await pdf.documentText(), `${base}.txt`);
    if (saved) toast(`Текст сохранён: ${saved.name}`, "info");
  });
}

// ---------- масштаб ----------

const ZOOMS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];

export function zoomStep(dir: 1 | -1): void {
  const z = get().zoom;
  const next = dir > 0 ? ZOOMS.find((v) => v > z + 0.001) : [...ZOOMS].reverse().find((v) => v < z - 0.001);
  if (next) set({ zoom: next });
}

export function zoomFitWidth(): void {
  const el = document.getElementById("page-scroll");
  const page = get().doc?.pages[get().currentPage];
  if (!el || !page) return;
  const z = (el.clientWidth - 48) / (page.width * (96 / 72));
  set({ zoom: Math.max(0.25, Math.min(4, Math.round(z * 100) / 100)) });
}
