import { useEffect, useRef, useState, type RefObject } from "react";
import { renderPage } from "./pdf";
import { useStore } from "./store";

/** Виден ли элемент (с запасом margin вокруг области прокрутки). */
export function useVisible(ref: RefObject<Element | null>, margin = "600px"): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { rootMargin: margin });
    io.observe(el);
    return () => io.disconnect();
  }, [ref, margin]);
  return visible;
}

const MAX_PIXELS = 16_000_000;

interface Props {
  index: number;
  pageKey: string;
  /** Размер на экране в CSS-пикселях. */
  width: number;
  height: number;
  /** Ширина страницы в пунктах — для расчёта масштаба растра. */
  pageWidth: number;
  className?: string;
}

/** Страница PDF: растр рисуется, когда страница видна; старый растр остаётся до прихода нового. */
export function PageCanvas({ index, pageKey, width, height, pageWidth, className }: Props) {
  const ref = useRef<HTMLCanvasElement>(null);
  const visible = useVisible(ref);
  const busy = useStore((s) => s.busy);

  const dpr = window.devicePixelRatio || 1;
  let scale = (width * dpr) / pageWidth;
  const pixels = width * dpr * height * dpr;
  if (pixels > MAX_PIXELS) scale *= Math.sqrt(MAX_PIXELS / pixels);
  scale = Math.round(scale * 1000) / 1000;

  useEffect(() => {
    if (!visible || busy) return;
    let cancelled = false;
    renderPage(index, pageKey, scale)
      .then((bitmap) => {
        const canvas = ref.current;
        if (cancelled || !canvas) return;
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        try {
          canvas.getContext("2d")!.drawImage(bitmap, 0, 0);
        } catch {
          // растр уже вытеснен из кэша — перерисуется при следующем запросе
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [index, pageKey, scale, visible, busy]);

  return <canvas ref={ref} style={{ width, height }} className={`block bg-white ${className ?? ""}`} />;
}
