import { useEffect, useRef, useState, type PointerEvent } from "react";
import { rectFromPoints } from "../core/geometry";
import type { AnnotInfo, PageInfo, Point, TextLine } from "../core/types";
import { addHighlight, addImage, addInk, addRect } from "./actions";
import { InlineEditor } from "./InlineEditor";
import { pdf } from "./pdf";
import { get, set, toast, useStore, type Tool } from "./store";

const CURSORS: Record<Tool, string> = {
  select: "default",
  edit: "text",
  text: "text",
  image: "crosshair",
  highlight: "text",
  ink: "crosshair",
  rect: "crosshair",
  note: "cell",
};

function inside([x, y]: Point, r: [number, number, number, number], pad = 0): boolean {
  return x >= r[0] - pad && x <= r[2] + pad && y >= r[1] - pad && y <= r[3] + pad;
}

interface Props {
  index: number;
  info: PageInfo;
  pageKey: string;
  scale: number;
}

/** Слой поверх страницы: обработка мыши для текущего инструмента и подсказки (рамки, штрихи). */
export function PageOverlay({ index, info, pageKey, scale }: Props) {
  const tool = useStore((s) => s.tool);
  const busy = useStore((s) => s.busy);
  const editing = useStore((s) => (s.editing?.page === index ? s.editing : null));
  const selected = useStore((s) => (s.selectedAnnot?.page === index ? s.selectedAnnot.index : null));
  const colors = useStore((s) => s.colors);
  const strokeWidth = useStore((s) => s.strokeWidth);

  const [annots, setAnnots] = useState<AnnotInfo[]>([]);
  const [lines, setLines] = useState<TextLine[]>([]);
  const [hoverLine, setHoverLine] = useState<number | null>(null);
  const [drag, setDrag] = useState<{ from: Point; to: Point } | null>(null);
  const [ink, setInk] = useState<Point[] | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);

  // Аннотации нужны инструменту «Выбор», строки — «Правке текста».
  useEffect(() => {
    if (busy) return;
    let cancelled = false;
    if (tool === "select") pdf.annotations(index).then((a) => !cancelled && setAnnots(a), () => {});
    else setAnnots([]);
    if (tool === "edit") pdf.textLines(index).then((l) => !cancelled && setLines(l), () => {});
    else setLines([]);
    return () => {
      cancelled = true;
    };
  }, [tool, index, pageKey, busy]);

  function toPage(e: PointerEvent): Point {
    const r = svgRef.current!.getBoundingClientRect();
    return [(e.clientX - r.left) / scale, (e.clientY - r.top) / scale];
  }

  function lineAt(p: Point): TextLine | undefined {
    return lines.find((l) => inside(p, l.bbox, 1));
  }

  function onPointerDown(e: PointerEvent) {
    if (e.button !== 0 || busy) return;
    // Открыто поле ввода — первый щелчок только применяет его (через blur).
    if (get().editing) {
      e.preventDefault();
      (document.activeElement as HTMLElement | null)?.blur();
      return;
    }
    const p = toPage(e);
    set({ currentPage: index });
    switch (tool) {
      case "select": {
        const hit = [...annots].reverse().find((a) => inside(p, a.rect, 2));
        set({ selectedAnnot: hit ? { page: index, index: hit.index, type: hit.type } : null });
        return;
      }
      case "edit": {
        const line = lineAt(p);
        if (!line) {
          if (lines.length === 0) {
            toast("На этой странице нет текста, который можно править. Если это скан — сначала нажмите «Распознать».", "info");
          }
          return;
        }
        if (!line.horizontal) {
          toast("Эту строку нельзя изменить: текст повёрнут или вертикальный.", "info");
          return;
        }
        e.preventDefault();
        set({ editing: { kind: "line", page: index, line } });
        return;
      }
      case "text":
      case "note":
        e.preventDefault();
        set({ editing: { kind: tool, page: index, at: p } });
        return;
      case "ink":
        svgRef.current!.setPointerCapture(e.pointerId);
        setInk([p]);
        return;
      default:
        svgRef.current!.setPointerCapture(e.pointerId);
        setDrag({ from: p, to: p });
    }
  }

  function onPointerMove(e: PointerEvent) {
    const p = toPage(e);
    if (tool === "edit") setHoverLine(lineAt(p)?.id ?? null);
    if (ink) setInk([...ink, p]);
    if (drag) setDrag({ ...drag, to: p });
  }

  function onPointerUp() {
    if (ink) {
      if (ink.length > 1) void addInk(index, ink);
      setInk(null);
    }
    if (drag) {
      const { from, to } = drag;
      setDrag(null);
      const r = rectFromPoints(from, to);
      const small = r[2] - r[0] < 8 && r[3] - r[1] < 8;
      if (tool === "highlight" && !small) void addHighlight(index, from, to);
      if (tool === "rect" && !small) void addRect(index, r);
      if (tool === "image") void addImage(index, small ? [from[0], from[1], from[0] + 200, from[1] + 150] : r);
    }
  }

  const W = info.width;
  const H = info.height;
  const dragRect = drag ? rectFromPoints(drag.from, drag.to) : null;

  return (
    <>
      <svg
        ref={svgRef}
        viewBox={`0 0 ${W} ${H}`}
        className="absolute inset-0 h-full w-full touch-none select-none"
        style={{ cursor: busy ? "progress" : CURSORS[tool] }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={() => setHoverLine(null)}
      >
        {tool === "select" &&
          annots.map((a) => (
            <rect
              key={a.index}
              x={a.rect[0] - 2}
              y={a.rect[1] - 2}
              width={a.rect[2] - a.rect[0] + 4}
              height={a.rect[3] - a.rect[1] + 4}
              fill={a.index === selected ? "rgb(59 130 246 / 0.08)" : "transparent"}
              stroke={a.index === selected ? "rgb(37 99 235)" : "rgb(59 130 246 / 0.35)"}
              strokeWidth={(a.index === selected ? 2 : 1) / scale}
              strokeDasharray={a.index === selected ? undefined : `${4 / scale}`}
            />
          ))}
        {tool === "edit" &&
          lines.map((l) => {
            // Распознанный (невидимый) текст скана — фиолетовым пунктиром: правка исправляет только его.
            const [hover, rest] = l.hidden
              ? ["rgb(147 51 234)", "rgb(147 51 234 / 0.35)"]
              : ["rgb(37 99 235)", "rgb(59 130 246 / 0.25)"];
            return (
              <rect
                key={l.id}
                data-hidden={l.hidden || undefined}
                x={l.bbox[0] - 1}
                y={l.bbox[1] - 1}
                width={l.bbox[2] - l.bbox[0] + 2}
                height={l.bbox[3] - l.bbox[1] + 2}
                fill={l.id === hoverLine ? (l.hidden ? "rgb(147 51 234 / 0.1)" : "rgb(59 130 246 / 0.12)") : "transparent"}
                stroke={l.id === hoverLine ? hover : rest}
                strokeWidth={1 / scale}
                strokeDasharray={l.hidden ? `${3 / scale}` : undefined}
              >
                {l.hidden && <title>Распознанный текст: {l.text}</title>}
              </rect>
            );
          })}
        {dragRect && tool === "highlight" && (
          <rect
            x={dragRect[0]}
            y={dragRect[1]}
            width={dragRect[2] - dragRect[0]}
            height={dragRect[3] - dragRect[1]}
            fill={colors.highlight}
            fillOpacity={0.35}
          />
        )}
        {dragRect && (tool === "rect" || tool === "image") && (
          <rect
            x={dragRect[0]}
            y={dragRect[1]}
            width={dragRect[2] - dragRect[0]}
            height={dragRect[3] - dragRect[1]}
            fill={tool === "image" ? "rgb(59 130 246 / 0.08)" : "none"}
            stroke={tool === "rect" ? colors.rect : "rgb(37 99 235)"}
            strokeWidth={tool === "rect" ? strokeWidth : 1 / scale}
            strokeDasharray={tool === "image" ? `${4 / scale}` : undefined}
          />
        )}
        {ink && (
          <polyline
            points={ink.map((p) => p.join(",")).join(" ")}
            fill="none"
            stroke={colors.ink}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
      </svg>
      {editing && <InlineEditor key={JSON.stringify(editing)} editing={editing} scale={scale} />}
    </>
  );
}
