import { useEffect, useMemo, useRef, useState } from "react";
import type { ScanLineLook, TextLine } from "../core/types";
import { addNote, addText, replaceLine } from "./actions";
import { pdf } from "./pdf";
import { get, rgbToCss, set, useStore, type Editing } from "./store";

/** Сдвиг базовой линии от верха поля ввода при line-height 1.2 (метрики Arial). */
const BASELINE = 0.95;

function stop() {
  set({ editing: null });
}

/** Поле ввода поверх страницы: новый текст, заметка или правка строки. */
export function InlineEditor({ editing, scale }: { editing: Editing; scale: number }) {
  if (editing.kind === "line") return <LineEditor page={editing.page} line={editing.line} scale={scale} />;
  return <NewTextEditor editing={editing} scale={scale} />;
}

const SERIF = "'Times New Roman', Times, serif";
const SANS = "Arial, Helvetica, sans-serif";

/**
 * Правка строки. У строки скана (распознанный слой) под полем — выбор: перерисовать слова
 * на самом скане (шрифт, кегль, жирность и цвет угаданы по скану) или изменить только
 * распознанный текст.
 */
function LineEditor({ page, line, scale }: { page: number; line: TextLine; scale: number }) {
  const scanEdit = useStore((s) => s.scanEdit);
  const [value, setValue] = useState(line.text);
  // undefined — скан ещё разбирается, null — строку на скане найти не удалось.
  const [look, setLook] = useState<ScanLineLook | null | undefined>(line.hidden ? undefined : null);
  const [serifChoice, setSerifChoice] = useState<boolean | null>(null);
  const [boldChoice, setBoldChoice] = useState<boolean | null>(null);
  const lookPromise = useMemo(
    () => (line.hidden ? pdf.scanLineLook(page, line.id).catch(() => null) : Promise.resolve(null)),
    [page, line],
  );
  const done = useRef(false);
  const box = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLInputElement>(null);

  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, [line]);

  useEffect(() => {
    let cancelled = false;
    void lookPromise.then((l) => !cancelled && setLook(l));
    return () => {
      cancelled = true;
    };
  }, [lookPromise]);

  const styleOf = (l: ScanLineLook | null | undefined) => ({
    serif: serifChoice ?? l?.serif ?? get().scanEdit.serif,
    bold: boldChoice ?? l?.bold ?? false,
  });
  const onScan = line.hidden && scanEdit.visible && look !== null;
  const { serif, bold } = styleOf(look);

  function commit() {
    if (done.current) return;
    done.current = true;
    stop();
    if (value === line.text) return;
    if (!line.hidden) {
      void replaceLine(page, line.id, value);
      return;
    }
    // Скан мог ещё не разобраться: шрифт по умолчанию — по нему. Жирный, если его не выбрали, —
    // как у заменяемых слов (в строке бывает жирная дата).
    const visible = get().scanEdit.visible;
    void lookPromise.then((l) => replaceLine(page, line.id, value, visible && l ? { serif: styleOf(l).serif, bold: boldChoice } : null));
  }

  function cancel() {
    done.current = true;
    stop();
  }

  const [x0, y0, x1, y1] = line.bbox;
  let field: React.CSSProperties;
  if (onScan && look) {
    // Поле с тем же кеглем и на той же базовой линии, что строка на скане.
    const size = serif ? look.size.serif : look.size.sans;
    field = {
      left: look.left * scale - 2,
      top: (look.baseline - size * BASELINE) * scale,
      height: size * 1.2 * scale,
      minWidth: (x1 - look.left) * scale + 40,
      fontSize: size * scale,
      lineHeight: 1.2,
      fontFamily: serif ? SERIF : SANS,
      fontWeight: bold ? 700 : 400,
      color: rgbToCss(look.color),
    };
  } else {
    field = {
      left: x0 * scale - 2,
      top: y0 * scale - 2,
      height: (y1 - y0) * scale + 4,
      minWidth: (x1 - x0) * scale + 40,
      fontSize: line.size * scale,
      fontFamily: /times|serif|georgia|cambria|garamond/i.test(line.fontName) ? SERIF : SANS,
      color: rgbToCss(line.color),
    };
  }
  const barTop = Number(field.top) + Number(field.height) + 6;

  return (
    <div
      ref={box}
      onBlur={(e) => {
        // Уход фокуса на кнопки под полем — не повод применять.
        if (!box.current?.contains(e.relatedTarget as Node | null)) commit();
      }}
    >
      <input
        ref={ref}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          if (e.key === "Escape") cancel();
          e.stopPropagation();
        }}
        className="absolute z-20 rounded-sm bg-white px-0.5 py-0 shadow-[0_0_0_2px_var(--color-blue-500)] outline-none"
        style={{ ...field, fieldSizing: "content" }}
      />
      {line.hidden && (
        <div
          className="absolute z-20 flex items-center gap-1 whitespace-nowrap rounded-md border border-zinc-200 bg-white p-1 text-xs shadow-md"
          style={{ left: Number(field.left), top: barTop }}
          // Кнопки не забирают фокус у поля ввода.
          onMouseDown={(e) => e.preventDefault()}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <Segment
            active={onScan}
            disabled={look === null}
            title={look === null ? "Строку не удалось найти на скане" : "Стереть старые слова на скане и написать новые"}
            onClick={() => set({ scanEdit: { ...get().scanEdit, visible: true } })}
          >
            На скане
          </Segment>
          <Segment
            active={!onScan}
            title="Изменить только распознанный текст (для поиска и копирования); скан не меняется"
            onClick={() => set({ scanEdit: { ...get().scanEdit, visible: false } })}
          >
            Только текст
          </Segment>
          {onScan && (
            <>
              <span className="mx-1 h-4 w-px bg-zinc-200" />
              <Segment
                active={serif}
                title="Шрифт с засечками (Times New Roman)"
                onClick={() => {
                  setSerifChoice(true);
                  set({ scanEdit: { ...get().scanEdit, serif: true } });
                }}
              >
                <span style={{ fontFamily: SERIF }}>Times</span>
              </Segment>
              <Segment
                active={!serif}
                title="Шрифт без засечек (Arial)"
                onClick={() => {
                  setSerifChoice(false);
                  set({ scanEdit: { ...get().scanEdit, serif: false } });
                }}
              >
                <span style={{ fontFamily: SANS }}>Arial</span>
              </Segment>
              <Segment active={bold} title="Жирный" onClick={() => setBoldChoice(!bold)}>
                <b>Ж</b>
              </Segment>
            </>
          )}
          {look === undefined && <span className="px-1 text-zinc-400">разбираю скан…</span>}
        </div>
      )}
    </div>
  );
}

function Segment(props: { active: boolean; disabled?: boolean; title: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      title={props.title}
      disabled={props.disabled}
      onClick={props.onClick}
      className={`rounded px-2 py-0.5 ${
        props.active ? "bg-blue-600 text-white" : "text-zinc-700 hover:bg-zinc-100"
      } disabled:cursor-not-allowed disabled:opacity-40`}
    >
      {props.children}
    </button>
  );
}

/** Новый текст или заметка. */
function NewTextEditor({ editing, scale }: { editing: Exclude<Editing, { kind: "line" }>; scale: number }) {
  const { fontSize, colors } = useStore();
  const [value, setValue] = useState("");
  const done = useRef(false);
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    ref.current?.focus();
  }, [editing]);

  function commit() {
    if (done.current) return;
    done.current = true;
    stop();
    if (value.trim() !== "") {
      if (editing.kind === "text") void addText(editing.page, [editing.at[0], editing.at[1] + fontSize * BASELINE], value);
      else void addNote(editing.page, editing.at, value);
    }
  }

  function cancel() {
    done.current = true;
    stop();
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
