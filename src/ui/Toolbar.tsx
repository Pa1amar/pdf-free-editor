import {
  FileOutput,
  FilePlus2,
  FileText,
  FolderOpen,
  Highlighter,
  ImagePlus,
  MousePointer2,
  MoveHorizontal,
  Pencil,
  Redo2,
  RotateCcw,
  RotateCw,
  Save,
  SaveAll,
  ScanText,
  Square,
  StickyNote,
  TextCursorInput,
  Trash2,
  Type,
  Undo2,
  ZoomIn,
  ZoomOut,
  type LucideIcon,
} from "lucide-react";
import {
  appendPdf,
  deletePages,
  extractPages,
  openFile,
  redo,
  rotate,
  save,
  saveAs,
  showPageText,
  undo,
  zoomFitWidth,
  zoomStep,
} from "./actions";
import { set, TOOL_NAMES, useStore, type Tool } from "./store";

function Button({
  icon: Icon,
  title,
  onClick,
  disabled,
  active,
  label,
  alwaysLabel,
}: {
  icon: LucideIcon;
  title: string;
  onClick: () => unknown;
  disabled?: boolean;
  active?: boolean;
  label?: string;
  /** Подпись видна и в окне средней ширины, а не только в широком. */
  alwaysLabel?: boolean;
}) {
  return (
    <button
      title={title}
      disabled={disabled}
      onClick={() => void onClick()}
      className={`flex h-9 items-center gap-1.5 rounded-md px-2 text-sm transition-colors disabled:pointer-events-none disabled:opacity-35 ${
        active ? "bg-blue-600 text-white shadow-sm" : "text-zinc-700 hover:bg-zinc-200/80 active:bg-zinc-300"
      }`}
    >
      <Icon size={18} strokeWidth={1.75} />
      {label && <span className={alwaysLabel ? "hidden whitespace-nowrap lg:inline" : "hidden xl:inline"}>{label}</span>}
    </button>
  );
}

const Sep = () => <div className="mx-1.5 h-6 w-px bg-zinc-300" />;

const TOOLS: Array<[Tool, LucideIcon]> = [
  ["select", MousePointer2],
  ["edit", TextCursorInput],
  ["text", Type],
  ["image", ImagePlus],
  ["highlight", Highlighter],
  ["ink", Pencil],
  ["rect", Square],
  ["note", StickyNote],
];

export function Toolbar() {
  const doc = useStore((s) => s.doc);
  const tool = useStore((s) => s.tool);
  const zoom = useStore((s) => s.zoom);
  const many = useStore((s) => s.selectedPages.length > 1);
  const open = doc !== null;
  const pagesHint = many ? " (выбранные страницы)" : " (текущая страница)";

  return (
    <header className="flex h-12 shrink-0 items-center gap-0.5 border-b border-zinc-200 bg-zinc-50 px-2">
      <Button icon={FolderOpen} title="Открыть (Ctrl+O)" label="Открыть" onClick={openFile} />
      <Button icon={Save} title="Сохранить (Ctrl+S)" label="Сохранить" onClick={save} disabled={!open} />
      <Button icon={SaveAll} title="Сохранить как… (Ctrl+Shift+S)" onClick={saveAs} disabled={!open} />
      <Sep />
      <Button
        icon={Undo2}
        title={doc?.undoLabel ? `Отменить: ${doc.undoLabel} (Ctrl+Z)` : "Отменить (Ctrl+Z)"}
        onClick={undo}
        disabled={!doc?.canUndo}
      />
      <Button
        icon={Redo2}
        title={doc?.redoLabel ? `Повторить: ${doc.redoLabel} (Ctrl+Y)` : "Повторить (Ctrl+Y)"}
        onClick={redo}
        disabled={!doc?.canRedo}
      />
      <Sep />
      <Button icon={FilePlus2} title="Добавить страницы из другого PDF в конец" onClick={appendPdf} disabled={!open} />
      <Button icon={FileOutput} title={"Извлечь в новый PDF" + pagesHint} onClick={extractPages} disabled={!open} />
      <Button icon={RotateCcw} title={"Повернуть влево" + pagesHint} onClick={() => rotate(-90)} disabled={!open} />
      <Button icon={RotateCw} title={"Повернуть вправо" + pagesHint} onClick={() => rotate(90)} disabled={!open} />
      <Button icon={Trash2} title={"Удалить" + pagesHint} onClick={deletePages} disabled={!open} />
      <Sep />
      <Button
        icon={ScanText}
        title="Распознать текст на сканах"
        label="Распознать"
        onClick={() => set({ ocrDialog: true })}
        disabled={!open}
      />
      <Button icon={FileText} title="Текст страницы: посмотреть, скопировать, сохранить в .txt" onClick={() => showPageText()} disabled={!open} />
      <Sep />
      <div className="flex items-center gap-0.5 rounded-lg bg-zinc-200/60 p-0.5">
        {TOOLS.map(([t, icon]) => (
          <Button
            key={t}
            icon={icon}
            title={TOOL_NAMES[t]}
            // Правку текста ищут первой — её подпись видна и в окне средней ширины.
            label={t === "edit" ? TOOL_NAMES[t] : undefined}
            alwaysLabel={t === "edit"}
            active={tool === t}
            disabled={!open}
            onClick={() => set({ tool: t, selectedAnnot: null, editing: null })}
          />
        ))}
      </div>
      <div className="ml-auto flex items-center gap-0.5">
        <Button icon={ZoomOut} title="Уменьшить (Ctrl+−)" onClick={() => zoomStep(-1)} disabled={!open} />
        <span className="w-12 text-center text-sm tabular-nums text-zinc-600">{Math.round(zoom * 100)}%</span>
        <Button icon={ZoomIn} title="Увеличить (Ctrl+=)" onClick={() => zoomStep(1)} disabled={!open} />
        <Button icon={MoveHorizontal} title="По ширине окна" onClick={zoomFitWidth} disabled={!open} />
      </div>
    </header>
  );
}
