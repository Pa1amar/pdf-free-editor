import { FileText, FolderOpen } from "lucide-react";
import { useEffect } from "react";
import { canClose, deleteSelectedAnnot, loadFile, openFile, redo, save, saveAs, undo, zoomStep } from "./actions";
import { PasswordDialog, Toasts } from "./Dialogs";
import { OcrDialog, OcrProgress, TextView } from "./OcrDialogs";
import { PageView } from "./PageView";
import { platform } from "./platform";
import { PropertiesPanel } from "./PropertiesPanel";
import { get, TOOL_HINTS, useStore } from "./store";
import { Thumbnails } from "./Thumbnails";
import { Toolbar } from "./Toolbar";

function isTyping(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
}

function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Перезагрузка страницы потеряла бы документ.
      if (e.key === "F5" || (e.ctrlKey && e.key.toLowerCase() === "r")) {
        e.preventDefault();
        return;
      }
      if (isTyping(e)) return;
      const k = e.key.toLowerCase();
      const open = get().doc !== null;
      if (e.ctrlKey && k === "o") (e.preventDefault(), void openFile());
      else if (e.ctrlKey && k === "s" && open) (e.preventDefault(), void (e.shiftKey ? saveAs() : save()));
      else if (e.ctrlKey && k === "z" && !e.shiftKey && open) (e.preventDefault(), void undo());
      else if (e.ctrlKey && (k === "y" || (k === "z" && e.shiftKey)) && open) (e.preventDefault(), void redo());
      else if (e.ctrlKey && (k === "=" || k === "+") && open) (e.preventDefault(), zoomStep(1));
      else if (e.ctrlKey && k === "-" && open) (e.preventDefault(), zoomStep(-1));
      else if ((k === "delete" || k === "backspace") && get().selectedAnnot) (e.preventDefault(), void deleteSelectedAnnot());
      else if (e.ctrlKey && (k === "p" || k === "f" || k === "g" || k === "u")) e.preventDefault();
    };
    const onContextMenu = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (t.tagName !== "INPUT" && t.tagName !== "TEXTAREA") e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("contextmenu", onContextMenu);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("contextmenu", onContextMenu);
    };
  }, []);
}

let windowHooksInstalled = false;

function useWindow() {
  const file = useStore((s) => s.file);
  const modified = useStore((s) => s.doc?.modified ?? false);
  useEffect(() => {
    platform.setTitle(file ? `${modified ? "● " : ""}${file.name} — PDF Free Editor` : "PDF Free Editor");
  }, [file, modified]);

  useEffect(() => {
    if (windowHooksInstalled) return; // StrictMode в разработке вызывает эффекты дважды
    windowHooksInstalled = true;
    platform.onCloseRequested(canClose);
    platform.onFileDrop((f) => void loadFile(f));
    platform
      .initialFile()
      .then((f) => f && loadFile(f))
      .catch(() => {});
    // Только при разработке в браузере: ?open=/tests/fixtures/edge-sample.pdf
    const devFile = import.meta.env.DEV ? new URLSearchParams(location.search).get("open") : null;
    if (devFile) {
      fetch(devFile)
        .then((r) => r.arrayBuffer())
        .then((b) => loadFile({ path: null, name: devFile.split("/").pop()!, bytes: new Uint8Array(b) }))
        .catch(() => {});
    }
  }, []);
}

function Welcome() {
  return (
    <div className="flex h-full items-center justify-center bg-zinc-100">
      <div className="flex flex-col items-center gap-4 rounded-2xl border border-dashed border-zinc-300 bg-white px-16 py-12 text-center">
        <FileText size={48} strokeWidth={1.25} className="text-blue-600" />
        <div>
          <h1 className="text-lg font-semibold text-zinc-800">Откройте PDF-файл</h1>
          <p className="mt-1 text-sm text-zinc-500">или перетащите его в это окно</p>
        </div>
        <button
          onClick={() => void openFile()}
          className="flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white shadow-sm hover:bg-blue-700"
        >
          <FolderOpen size={16} /> Открыть… <span className="text-blue-200">Ctrl+O</span>
        </button>
      </div>
    </div>
  );
}

function StatusBar() {
  const tool = useStore((s) => s.tool);
  const doc = useStore((s) => s.doc);
  const page = useStore((s) => s.currentPage);
  const busy = useStore((s) => s.busy);
  const zoom = useStore((s) => s.zoom);
  return (
    <footer className="flex h-7 shrink-0 items-center gap-4 border-t border-zinc-200 bg-zinc-50 px-3 text-xs text-zinc-500">
      <span className="truncate">{busy ? "Выполняется…" : doc ? TOOL_HINTS[tool] : "Нет открытого документа"}</span>
      {doc && (
        <span className="ml-auto shrink-0 tabular-nums">
          Стр. {page + 1} / {doc.pages.length} · {Math.round(zoom * 100)}%
        </span>
      )}
    </footer>
  );
}

export function App() {
  useShortcuts();
  useWindow();
  const hasDoc = useStore((s) => s.doc !== null);
  const busy = useStore((s) => s.busy);

  return (
    <div className="flex h-screen flex-col bg-white text-zinc-900">
      <Toolbar />
      <div className={`h-0.5 shrink-0 ${busy ? "animate-pulse bg-blue-500" : "bg-transparent"}`} />
      <main className="flex min-h-0 flex-1">
        {hasDoc ? (
          <>
            <Thumbnails />
            <div className="min-w-0 flex-1">
              <PageView />
            </div>
            <PropertiesPanel />
          </>
        ) : (
          <div className="flex-1">
            <Welcome />
          </div>
        )}
      </main>
      <StatusBar />
      <PasswordDialog />
      <OcrDialog />
      <OcrProgress />
      <TextView />
      <Toasts />
    </div>
  );
}
