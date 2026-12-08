import { useEffect, useRef, useState } from "react";
import { addNote, addText, replaceLine } from "./actions";
import { rgbToCss, set, useStore, type Editing } from "./store";

/** Сдвиг базовой линии от верха поля ввода при line-height 1.2 (метрики Arial). */
const BASELINE = 0.95;

function stop() {
  set({ editing: null });
}

/** Поле ввода поверх страницы: новый текст, заметка или правка строки. */
export function InlineEditor({ editing, scale }: { editing: Editing; scale: number }) {
  const { fontSize, colors } = useStore();
  const [value, setValue] = useState(editing.kind === "line" ? editing.line.text : "");
  const done = useRef(false);
  const ref = useRef<HTMLTextAreaElement & HTMLInputElement>(null);

  useEffect(() => {
    ref.current?.focus();
    if (editing.kind === "line") ref.current?.select();
  }, [editing]);

  function commit() {
    if (done.current) return;
    done.current = true;
    stop();
    if (editing.kind === "line") {
      if (value !== editing.line.text) void replaceLine(editing.page, editing.line.id, value);
    } else if (value.trim() !== "") {
      if (editing.kind === "text") void addText(editing.page, [editing.at[0], editing.at[1] + fontSize * BASELINE], value);
      else void addNote(editing.page, editing.at, value);
    }
  }

  function cancel() {
    done.current = true;
    stop();
  }

  if (editing.kind === "line") {
    const { line } = editing;
    const [x0, y0, x1, y1] = line.bbox;
    const serif = /times|serif|georgia|cambria|garamond/i.test(line.fontName);
    return (
      <input
        ref={ref}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          if (e.key === "Escape") cancel();
          e.stopPropagation();
        }}
        className="absolute z-20 rounded-sm bg-white px-0.5 shadow-[0_0_0_2px_var(--color-blue-500)] outline-none"
        style={{
          left: x0 * scale - 2,
          top: y0 * scale - 2,
          minWidth: (x1 - x0) * scale + 40,
          height: (y1 - y0) * scale + 4,
          fontSize: line.size * scale,
          fontFamily: serif ? "'Times New Roman', serif" : "Arial, sans-serif",
          color: rgbToCss(line.color),
          fieldSizing: "content",
        }}
      />
    );
  }

  if (editing.kind === "text") {
    return (
      <textarea
        ref={ref}
        value={value}
        rows={1}
        placeholder="Текст"
        onChange={(e) => setValue(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter" && e.ctrlKey) commit();
          if (e.key === "Escape") cancel();
          e.stopPropagation();
        }}
        className="absolute z-20 resize-none overflow-hidden whitespace-pre bg-blue-50/60 p-0 outline-dashed outline-1 outline-blue-500"
        style={{
          left: editing.at[0] * scale,
          top: editing.at[1] * scale,
          minWidth: 40,
          fontSize: fontSize * scale,
          lineHeight: 1.2,
          fontFamily: "Arial, sans-serif",
          color: colors.text,
          fieldSizing: "content",
        }}
      />
    );
  }

  return (
    <div
      className="absolute z-20 w-64 rounded-lg border border-amber-300 bg-amber-50 p-2 shadow-lg"
      style={{ left: editing.at[0] * scale, top: editing.at[1] * scale }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <textarea
        ref={ref}
        value={value}
        rows={4}
        placeholder="Текст заметки"
        onChange={(e) => setValue(e.target.value)}
        onBlur={(e) => {
          // Уход фокуса на кнопки карточки — не повод применять.
          if (!e.currentTarget.parentElement?.contains(e.relatedTarget as Node | null)) commit();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && e.ctrlKey) commit();
          if (e.key === "Escape") cancel();
          e.stopPropagation();
        }}
        className="w-full resize-none rounded border border-amber-200 bg-white p-1.5 text-sm outline-none focus:border-amber-400"
      />
      <div className="mt-1.5 flex justify-end gap-1.5">
        <button onClick={cancel} className="rounded px-2 py-1 text-xs text-zinc-600 hover:bg-amber-100">
          Отмена
        </button>
        <button onClick={commit} className="rounded bg-amber-500 px-2 py-1 text-xs font-medium text-white hover:bg-amber-600">
          Добавить
        </button>
      </div>
    </div>
  );
}
