import { DndContext, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { FileOutput, RotateCcw, RotateCw, Trash2 } from "lucide-react";
import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import type { PageInfo } from "../core/types";
import { deletePages, extractPages, movePage, rotate } from "./actions";
import { PageCanvas } from "./PageCanvas";
import { scrollToPage } from "./PageView";
import { get, set, useStore } from "./store";

const THUMB_WIDTH = 132;

function select(index: number, e: MouseEvent): void {
  const { selectedPages, currentPage } = get();
  if (e.ctrlKey) {
    const next = selectedPages.includes(index) ? selectedPages.filter((i) => i !== index) : [...selectedPages, index];
    set({ selectedPages: next });
  } else if (e.shiftKey) {
    const from = Math.min(currentPage, index);
    const to = Math.max(currentPage, index);
    set({ selectedPages: Array.from({ length: to - from + 1 }, (_, k) => from + k) });
  } else {
    set({ selectedPages: [index], currentPage: index });
    scrollToPage(index);
  }
}

function Thumb({
  id,
  index,
  info,
  onMenu,
}: {
  id: string;
  index: number;
  info: PageInfo;
  onMenu: (e: MouseEvent, index: number) => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id });
  const selected = useStore((s) => s.selectedPages.includes(index));
  const current = useStore((s) => s.currentPage === index);
  const w = THUMB_WIDTH;
  const h = Math.round((info.height / info.width) * w);

  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition, zIndex: isDragging ? 10 : undefined }}
      className="flex flex-col items-center gap-1 py-1.5"
      {...attributes}
      {...listeners}
      onClick={(e) => select(index, e)}
      onContextMenu={(e) => onMenu(e, index)}
    >
      <div
        className={`rounded-sm p-0.5 transition-colors ${
          selected ? "bg-blue-500" : current ? "bg-zinc-400" : "bg-transparent hover:bg-zinc-300"
        } ${isDragging ? "opacity-80 shadow-xl" : ""}`}
      >
        <PageCanvas index={index} pageKey={id} width={w} height={h} pageWidth={info.width} className="shadow-sm" />
      </div>
      <span className={`text-xs tabular-nums ${selected ? "font-semibold text-blue-700" : "text-zinc-500"}`}>{index + 1}</span>
    </div>
  );
}

function MenuItem({ icon, label, onClick, danger }: { icon: ReactNode; label: string; onClick: () => void; danger?: boolean }) {
  return (
    <button
      onClick={onClick}
      className={`flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-sm hover:bg-zinc-100 ${danger ? "text-red-600" : "text-zinc-800"}`}
    >
      {icon}
      {label}
    </button>
  );
}

/** Миниатюры страниц: выбор (Ctrl/Shift), перестановка перетаскиванием, контекстное меню. */
export function Thumbnails() {
  const pages = useStore((s) => s.doc?.pages ?? []);
  const keys = useStore((s) => s.pageKeys);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", close);
      window.removeEventListener("blur", close);
    };
  }, [menu]);

  function onMenu(e: MouseEvent, index: number) {
    e.preventDefault();
    if (!get().selectedPages.includes(index)) set({ selectedPages: [index], currentPage: index });
    setMenu({ x: e.clientX, y: e.clientY });
  }

  function onDragEnd({ active, over }: DragEndEvent) {
    if (!over || active.id === over.id) return;
    void movePage(keys.indexOf(String(active.id)), keys.indexOf(String(over.id)));
  }

  const act = (fn: () => unknown) => () => {
    setMenu(null);
    void fn();
  };

  return (
    <aside className="h-full w-44 shrink-0 overflow-y-auto border-r border-zinc-200 bg-zinc-50 px-2 py-2">
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
        <SortableContext items={keys} strategy={verticalListSortingStrategy}>
          {pages.map((info, i) => (
            <Thumb key={keys[i]} id={keys[i]} index={i} info={info} onMenu={onMenu} />
          ))}
        </SortableContext>
      </DndContext>
      {menu && (
        <div
          className="fixed z-50 w-56 overflow-hidden rounded-lg border border-zinc-200 bg-white py-1 shadow-xl"
          style={{ left: menu.x, top: menu.y }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <MenuItem icon={<RotateCw size={16} />} label="Повернуть вправо" onClick={act(() => rotate(90))} />
          <MenuItem icon={<RotateCcw size={16} />} label="Повернуть влево" onClick={act(() => rotate(-90))} />
          <MenuItem icon={<FileOutput size={16} />} label="Извлечь в новый PDF…" onClick={act(extractPages)} />
          <div className="my-1 border-t border-zinc-100" />
          <MenuItem icon={<Trash2 size={16} />} label="Удалить" onClick={act(deletePages)} danger />
        </div>
      )}
    </aside>
  );
}
