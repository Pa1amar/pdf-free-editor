import * as Comlink from "comlink";
import type { PdfApi } from "../worker/pdf.worker";
import { platform } from "./platform";
import { toast } from "./store";

/**
 * Ядро PDF в фоновом потоке. Воркер сначала загружает WASM (top-level await) и в это
 * время не принимает сообщения, поэтому все вызовы ждут его сигнала готовности.
 */
const worker = new Worker(new URL("../worker/pdf.worker.ts", import.meta.url), { type: "module" });
const remote = Comlink.wrap<PdfApi>(worker);

const ready = new Promise<void>((resolve) => {
  const onMessage = (e: MessageEvent) => {
    if (e.data !== "pdf-worker-ready") return;
    worker.removeEventListener("message", onMessage);
    resolve();
  };
  worker.addEventListener("message", onMessage);
});
worker.addEventListener("error", (e) => toast(`Не удалось запустить движок PDF: ${e.message}`));

export const pdf = new Proxy({} as Comlink.Remote<PdfApi>, {
  get(_, prop: string) {
    return async (...args: unknown[]) => {
      await ready;
      return (remote[prop as keyof PdfApi] as (...a: unknown[]) => unknown)(...args);
    };
  },
});

void pdf.setFontLoader(Comlink.proxy(platform.loadFont));

// ---------- кэш отрисованных страниц ----------

const MAX_CACHED = 60;
const cache = new Map<string, ImageBitmap>();
const pending = new Map<string, Promise<ImageBitmap>>();

/**
 * Растр страницы. pageKey меняется при каждом изменении содержимого страницы,
 * поэтому старые растры просто перестают запрашиваться.
 */
export function renderPage(index: number, pageKey: string, scale: number): Promise<ImageBitmap> {
  const key = `${pageKey}@${scale.toFixed(3)}`;
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return Promise.resolve(hit);
  }
  let p = pending.get(key);
  if (!p) {
    p = pdf.render(index, scale).then(
      (bitmap) => {
        pending.delete(key);
        cache.set(key, bitmap);
        while (cache.size > MAX_CACHED) {
          const [oldKey, old] = cache.entries().next().value!;
          cache.delete(oldKey);
          old.close();
        }
        return bitmap;
      },
      (e) => {
        pending.delete(key);
        throw e;
      },
    );
    pending.set(key, p);
  }
  return p;
}
