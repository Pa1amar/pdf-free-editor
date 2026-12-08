import { useEffect, useRef } from "react";
import type { PageInfo } from "../core/types";
import { zoomStep } from "./actions";
import { PageCanvas } from "./PageCanvas";
import { PageOverlay } from "./PageOverlay";
import { get, PT, set, useStore } from "./store";

const slots = new Map<number, HTMLElement>();

export function scrollToPage(index: number): void {
  slots.get(index)?.scrollIntoView({ block: "start" });
}

function PageSlot({ index, info, pageKey, scale }: { index: number; info: PageInfo; pageKey: string; scale: number }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current!;
    slots.set(index, el);
    return () => {
      if (slots.get(index) === el) slots.delete(index);
    };
  }, [index]);

  const w = Math.round(info.width * scale);
  const h = Math.round(info.height * scale);
  return (
    <div ref={ref} data-page={index} className="relative shadow-[0_1px_3px_rgb(0_0_0/0.15),0_4px_16px_rgb(0_0_0/0.08)]" style={{ width: w, height: h }}>
      <PageCanvas index={index} pageKey={pageKey} width={w} height={h} pageWidth={info.width} />
      <PageOverlay index={index} info={info} pageKey={pageKey} scale={w / info.width} />
    </div>
  );
}

/** Все страницы подряд с прокруткой. Ctrl+колесо — масштаб. */
export function PageView() {
  const pages = useStore((s) => s.doc?.pages ?? []);
  const pageKeys = useStore((s) => s.pageKeys);
  const zoom = useStore((s) => s.zoom);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scale = zoom * PT;

  // Текущая страница — та, что пересекает верхнюю треть окна.
  useEffect(() => {
    const el = scrollRef.current!;
    let frame = 0;
    const onScroll = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const line = el.getBoundingClientRect().top + el.clientHeight / 3;
        for (const [i, slot] of slots) {
          const r = slot.getBoundingClientRect();
          if (r.top <= line && r.bottom >= line) {
            if (get().currentPage !== i) set({ currentPage: i });
            break;
          }
        }
      });
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  // Ctrl+колесо: масштаб с сохранением точки под курсором по вертикали.
  useEffect(() => {
    const el = scrollRef.current!;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      const before = get().zoom;
      zoomStep(e.deltaY < 0 ? 1 : -1);
      const ratio = get().zoom / before;
      const y = e.clientY - el.getBoundingClientRect().top;
      requestAnimationFrame(() => el.scrollTo({ top: (el.scrollTop + y) * ratio - y }));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  return (
    <div id="page-scroll" ref={scrollRef} className="h-full overflow-auto bg-zinc-200/70">
      <div className="flex min-w-fit flex-col items-center gap-5 px-6 py-6">
        {pages.map((info, i) => (
          <PageSlot key={i} index={i} info={info} pageKey={pageKeys[i]} scale={scale} />
        ))}
      </div>
    </div>
  );
}
