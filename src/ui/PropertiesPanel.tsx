import { Trash2 } from "lucide-react";
import { deleteSelectedAnnot } from "./actions";
import { set, TOOL_HINTS, TOOL_NAMES, useStore, type AppState } from "./store";

type ColorKey = keyof AppState["colors"];

const PALETTES: Record<ColorKey, string[]> = {
  text: ["#000000", "#374151", "#1d4ed8", "#dc2626", "#15803d"],
  ink: ["#1d4ed8", "#000000", "#dc2626", "#15803d", "#9333ea"],
  rect: ["#dc2626", "#000000", "#1d4ed8", "#15803d", "#ea580c"],
  highlight: ["#fde047", "#86efac", "#f9a8d4", "#93c5fd", "#fdba74"],
};

const ANNOT_NAMES: Record<string, string> = {
  Highlight: "Маркер",
  Ink: "Рисунок",
  Square: "Прямоугольник",
  Text: "Заметка",
  FreeText: "Надпись",
  Underline: "Подчёркивание",
  StrikeOut: "Зачёркивание",
  Stamp: "Штамп",
  Circle: "Эллипс",
  Line: "Линия",
};

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="border-b border-zinc-200 px-4 py-3">
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">{title}</h3>
      {children}
    </section>
  );
}

function ColorPicker({ which }: { which: ColorKey }) {
  const value = useStore((s) => s.colors[which]);
  const choose = (c: string) => set((s) => ({ colors: { ...s.colors, [which]: c } }));
  return (
    <div className="flex items-center gap-1.5">
      {PALETTES[which].map((c) => (
        <button
          key={c}
          title={c}
          onClick={() => choose(c)}
          className={`h-6 w-6 rounded-full border border-black/10 ${value === c ? "ring-2 ring-blue-500 ring-offset-1" : ""}`}
          style={{ background: c }}
        />
      ))}
      <label title="Другой цвет" className="relative ml-1 h-6 w-6 cursor-pointer overflow-hidden rounded-full border border-zinc-300 bg-[conic-gradient(red,yellow,lime,cyan,blue,magenta,red)]">
        <input type="color" value={value} onChange={(e) => choose(e.target.value)} className="absolute inset-0 cursor-pointer opacity-0" />
      </label>
    </div>
  );
}

function Slider({ label, value, min, max, unit, onChange }: { label: string; value: number; min: number; max: number; unit: string; onChange: (v: number) => void }) {
  return (
    <label className="block">
      <div className="mb-1 flex justify-between text-sm text-zinc-700">
        <span>{label}</span>
        <span className="tabular-nums text-zinc-500">
          {value} {unit}
        </span>
      </div>
      <input type="range" min={min} max={max} value={value} onChange={(e) => onChange(Number(e.target.value))} className="w-full accent-blue-600" />
    </label>
  );
}

/** Правая панель: параметры текущего инструмента и выбранной аннотации. */
export function PropertiesPanel() {
  const tool = useStore((s) => s.tool);
  const fontSize = useStore((s) => s.fontSize);
  const strokeWidth = useStore((s) => s.strokeWidth);
  const selectedAnnot = useStore((s) => s.selectedAnnot);
  const doc = useStore((s) => s.doc);
  const currentPage = useStore((s) => s.currentPage);
  const selectedPages = useStore((s) => s.selectedPages);

  return (
    <aside className="h-full w-64 shrink-0 overflow-y-auto border-l border-zinc-200 bg-zinc-50">
      <Section title={TOOL_NAMES[tool]}>
        <p className="text-sm leading-relaxed text-zinc-600">{TOOL_HINTS[tool]}</p>
      </Section>

      {tool === "text" && (
        <Section title="Параметры текста">
          <div className="space-y-3">
            <Slider label="Размер" value={fontSize} min={6} max={72} unit="пт" onChange={(v) => set({ fontSize: v })} />
            <ColorPicker which="text" />
          </div>
        </Section>
      )}

      {(tool === "ink" || tool === "rect") && (
        <Section title="Параметры линии">
          <div className="space-y-3">
            <Slider label="Толщина" value={strokeWidth} min={1} max={12} unit="пт" onChange={(v) => set({ strokeWidth: v })} />
            <ColorPicker which={tool} />
          </div>
        </Section>
      )}

      {tool === "highlight" && (
        <Section title="Цвет маркера">
          <ColorPicker which="highlight" />
        </Section>
      )}

      {tool === "edit" && (
        <Section title="Как это работает">
          <p className="text-sm leading-relaxed text-zinc-600">
            Старая строка стирается, новая пишется на её место тем же шрифтом, размером и цветом. Если каких-то
            букв в шрифте документа нет (например, кириллицы), строка пишется похожим шрифтом Windows. Картинки
            сканов не правятся.
          </p>
        </Section>
      )}

      {tool === "select" && selectedAnnot && (
        <Section title="Выбранная аннотация">
          <div className="space-y-2">
            <p className="text-sm text-zinc-700">
              {ANNOT_NAMES[selectedAnnot.type] ?? selectedAnnot.type}, страница {selectedAnnot.page + 1}
            </p>
            <button
              onClick={() => void deleteSelectedAnnot()}
              className="flex items-center gap-2 rounded-md border border-red-200 bg-white px-3 py-1.5 text-sm text-red-600 hover:bg-red-50"
            >
              <Trash2 size={15} /> Удалить (Delete)
            </button>
          </div>
        </Section>
      )}

      {doc && (
        <Section title="Документ">
          <p className="text-sm text-zinc-600">
            Страница {currentPage + 1} из {doc.pages.length}
          </p>
          {selectedPages.length > 1 && <p className="mt-1 text-sm text-blue-700">Выбрано страниц: {selectedPages.length}</p>}
          <p className="mt-2 text-xs leading-relaxed text-zinc-500">
            Ctrl/Shift+щелчок по миниатюрам — выбрать несколько страниц. Перетаскивание — изменить порядок.
          </p>
        </Section>
      )}
    </aside>
  );
}
