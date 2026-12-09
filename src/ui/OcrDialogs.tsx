import { ChevronLeft, ChevronRight, Copy, Cpu, Download, FileArchive, FileDown, LoaderCircle, ScanText, X } from "lucide-react";
import { useEffect, useState } from "react";
import { cancelRecognize, copyText, recognize, saveDocumentText, showPageText } from "./actions";
import {
  chooseEngine,
  defaultLanguage,
  languageName,
  mainGpu,
  OCR_MODE_NAMES,
  recognitionMethod,
  type OcrMode,
} from "./ocr-engines";
import { platform, type ModuleProgress, type OcrCapabilities } from "./platform";
import { set, useStore } from "./store";

let capsPromise: Promise<OcrCapabilities | null> | null = null;
/** Сведения о компьютере читаются один раз за запуск (и заново после установки модуля). */
function capabilities(refresh = false): Promise<OcrCapabilities | null> {
  if (refresh) capsPromise = null;
  capsPromise ??= platform.ocrCapabilities().catch(() => null);
  return capsPromise;
}

function Modal({ children, onClose, width = "w-[30rem]" }: { children: React.ReactNode; onClose: () => void; width?: string }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30" onMouseDown={onClose}>
      <div className={`${width} max-w-[95vw] rounded-xl bg-white p-5 shadow-2xl`} onMouseDown={(e) => e.stopPropagation()}>
        {children}
      </div>
    </div>
  );
}

function Radio<T extends string>({
  value,
  current,
  onChange,
  children,
  disabled,
}: {
  value: T;
  current: T;
  onChange: (v: T) => void;
  children: React.ReactNode;
  disabled?: boolean;
}) {
  return (
    <label className={`flex items-center gap-2 py-0.5 text-sm ${disabled ? "text-zinc-400" : "text-zinc-700"}`}>
      <input type="radio" checked={current === value} disabled={disabled} onChange={() => onChange(value)} />
      {children}
    </label>
  );
}

type Scope = "all" | "current" | "selected";

const mb = (bytes: number) => Math.round(bytes / (1 << 20));

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Установка модуля точного распознавания: скачать или из файла, с ходом установки. */
function ModuleInstall({ caps, onInstalled }: { caps: OcrCapabilities; onInstalled: () => void }) {
  const [progress, setProgress] = useState<ModuleProgress | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const install = async (zip: string | null) => {
    setBusy(true);
    setError(null);
    setProgress(null);
    try {
      await platform.installOcrModule(zip, setProgress);
      onInstalled();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const fromFile = async () => {
    const zip = await platform.pickOcrModule();
    if (zip) await install(zip);
  };

  if (busy) {
    const pct = progress && progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : null;
    const label =
      progress?.stage === "install"
        ? "Проверка и установка…"
        : progress
          ? `Скачивание: ${mb(progress.done)}${progress.total ? ` из ${mb(progress.total)}` : ""} МБ`
          : "Подготовка…";
    return (
      <div className="rounded-md border border-zinc-200 p-2.5 text-xs text-zinc-600">
        <div className="mb-1.5 flex items-center gap-2">
          <LoaderCircle size={14} className="animate-spin text-blue-600" /> {label}
          <button
            onClick={() => void platform.cancelOcrModule()}
            className="ml-auto rounded px-2 py-0.5 text-zinc-600 hover:bg-zinc-100"
          >
            Отмена
          </button>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-zinc-200">
          <div className="h-full bg-blue-600 transition-[width]" style={{ width: `${pct ?? 0}%` }} />
        </div>
      </div>
    );
  }
  return (
    <div className="rounded-md border border-amber-200 bg-amber-50 p-2.5 text-xs text-zinc-700">
      <div className="mb-2">
        Модуль точного распознавания не установлен. Он распознаёт сканы на этом компьютере, без интернета,
        и понимает украинский.
      </div>
      <div className="flex flex-wrap gap-2">
        {caps.module_download_mb !== null && (
          <button
            onClick={() => void install(null)}
            className="flex items-center gap-1.5 rounded-md bg-blue-600 px-2.5 py-1 font-medium text-white hover:bg-blue-700"
          >
            <Download size={14} /> Скачать ({caps.module_download_mb} МБ)
          </button>
        )}
        <button
          onClick={() => void fromFile()}
          className="flex items-center gap-1.5 rounded-md border border-zinc-300 bg-white px-2.5 py-1 hover:bg-zinc-50"
        >
          <FileArchive size={14} /> Установить из файла…
        </button>
      </div>
      {caps.module_download_mb === null && (
        <div className="mt-1.5 text-zinc-500">Архив модуля выдаёт администратор (файл pdf-free-editor-ocr-….zip).</div>
      )}
      {error && <div className="mt-1.5 text-red-700">{error}</div>}
    </div>
  );
}

export function OcrDialog() {
  const open = useStore((s) => s.ocrDialog);
  const pageCount = useStore((s) => s.doc?.pages.length ?? 0);
  const currentPage = useStore((s) => s.currentPage);
  const selected = useStore((s) => s.selectedPages);
  const [caps, setCaps] = useState<OcrCapabilities | null | undefined>(undefined);
  const [mode, setMode] = useState<OcrMode>("auto");
  const [lang, setLang] = useState<string | null>(null);
  const [scope, setScope] = useState<Scope>("all");
  const [redo, setRedo] = useState(false);
  /** Чем будет распознавать PP-OCR: null — ещё выясняется (первый раз проверяется видеокарта). */
  const [engineLabel, setEngineLabel] = useState<{ mode: OcrMode; text: string; error: boolean } | null>(null);

  useEffect(() => {
    if (!open) return;
    setScope(selected.length > 1 ? "selected" : "all");
    void capabilities().then((c) => {
      setCaps(c);
      setLang((l) => l ?? (c ? defaultLanguage(c.languages) : null));
    });
  }, [open, selected.length]);

  const plan = caps === undefined ? null : chooseEngine(caps, mode);
  const ppocr = plan?.engine === "ppocr";

  useEffect(() => {
    if (!open || !ppocr || mode === "windows") return;
    let live = true;
    setEngineLabel(null);
    platform
      .prepareOcr(mode)
      .then((text) => live && setEngineLabel({ mode, text, error: false }))
      .catch((e) => live && setEngineLabel({ mode, text: errorText(e), error: true }));
    return () => {
      live = false;
    };
  }, [open, ppocr, mode]);

  if (!open) return null;
  const close = () => set({ ocrDialog: false });
  const gpu = caps ? mainGpu(caps) : null;
  const pages =
    scope === "all"
      ? Array.from({ length: pageCount }, (_, i) => i)
      : scope === "selected"
        ? [...selected].sort((a, b) => a - b)
        : [currentPage];
  const method = plan ? recognitionMethod(plan, mode, lang) : null;
  const preparing = ppocr && engineLabel?.mode !== mode;
  const canRun = method !== null && pages.length > 0 && !preparing && !(ppocr && engineLabel?.error);
  const engineText = ppocr ? (engineLabel?.mode === mode ? engineLabel.text : null) : plan?.engine === "windows" ? "Распознавание Windows" : null;

  return (
    <Modal onClose={close} width="w-[34rem]">
      <div className="mb-4 flex items-center gap-2 font-semibold text-zinc-800">
        <ScanText size={18} /> Распознать текст на сканах
      </div>

      <div className="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-3 text-sm">
        <div className="pt-0.5 text-zinc-500">Страницы</div>
        <div>
          <Radio value="all" current={scope} onChange={setScope}>
            Все ({pageCount})
          </Radio>
          <Radio value="current" current={scope} onChange={setScope}>
            Текущая ({currentPage + 1})
          </Radio>
          <Radio value="selected" current={scope} onChange={setScope} disabled={selected.length < 2}>
            Выбранные{selected.length > 1 ? ` (${selected.length})` : ""}
          </Radio>
          <label className="mt-1 flex items-center gap-2 text-zinc-700">
            <input type="checkbox" checked={redo} onChange={(e) => setRedo(e.target.checked)} />
            Распознать заново уже распознанные
          </label>
        </div>

        <div className="pt-0.5 text-zinc-500">Способ</div>
        <div>
          {(Object.keys(OCR_MODE_NAMES) as OcrMode[]).map((m) => (
            <Radio key={m} value={m} current={mode} onChange={setMode}>
              {OCR_MODE_NAMES[m]}
            </Radio>
          ))}
          {plan && <p className={`mt-1.5 text-xs ${plan.engine ? "text-zinc-500" : "text-amber-700"}`}>{plan.note}</p>}
          {ppocr && (
            <p className={`mt-1 flex items-center gap-1.5 text-xs ${engineLabel?.error ? "text-red-700" : "text-zinc-700"}`}>
              {preparing ? (
                <>
                  <LoaderCircle size={12} className="animate-spin text-blue-600" /> Проверяю видеокарту (только в первый
                  раз)…
                </>
              ) : (
                <>
                  <Cpu size={12} /> {engineText}
                </>
              )}
            </p>
          )}
        </div>

        {plan?.engine === "windows" && (
          <>
            <div className="pt-0.5 text-zinc-500">Язык</div>
            <select
              value={lang ?? ""}
              onChange={(e) => setLang(e.target.value)}
              disabled={!caps?.languages.length}
              className="rounded-md border border-zinc-300 px-2 py-1"
            >
              {[...(caps?.languages ?? [])].map((l) => (
                <option key={l} value={l}>
                  {languageName(l)}
                </option>
              ))}
            </select>
          </>
        )}

        {caps && caps.module === null && (
          <>
            <div className="pt-0.5 text-zinc-500">Модуль</div>
            <ModuleInstall caps={caps} onInstalled={() => void capabilities(true).then(setCaps)} />
          </>
        )}

        {caps && (
          <>
            <div className="text-zinc-500">Компьютер</div>
            <div className="text-xs leading-5 text-zinc-500">
              {gpu ? `${gpu.name}, ${Math.round(gpu.vram_mb / 1024) || "<1"} ГБ видеопамяти` : "Без видеокарты с DirectX 12"}
              <br />
              {caps.cpu_threads} потоков процессора, {Math.round(caps.ram_mb / 1024)} ГБ памяти
            </div>
          </>
        )}
      </div>

      <div className="mt-5 flex justify-end gap-2">
        <button onClick={close} className="rounded-md px-3 py-1.5 text-sm text-zinc-600 hover:bg-zinc-100">
          Отмена
        </button>
        <button
          disabled={!canRun}
          onClick={() => method && void recognize({ pages, method, redo, engine: engineText ?? "" })}
          className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-40"
        >
          Распознать
        </button>
      </div>
    </Modal>
  );
}

export function OcrProgress() {
  const progress = useStore((s) => s.ocrProgress);
  if (!progress) return null;
  const pct = Math.round((progress.done / progress.total) * 100);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/20">
      <div className="w-80 rounded-xl bg-white p-5 shadow-2xl">
        <div className="mb-1 flex items-center gap-2 text-sm font-medium text-zinc-800">
          <LoaderCircle size={18} className="animate-spin text-blue-600" />
          {progress.cancel
            ? "Останавливаю…"
            : `Распознавание: ${Math.min(progress.done + 1, progress.total)} из ${progress.total}`}
        </div>
        <div className="mb-3 min-h-4 truncate pl-[26px] text-xs text-zinc-500" title={progress.engine}>
          {progress.engine}
        </div>
        <div className="h-2 overflow-hidden rounded-full bg-zinc-200">
          <div className="h-full bg-blue-600 transition-[width]" style={{ width: `${pct}%` }} />
        </div>
        <div className="mt-4 flex justify-end">
          <button
            onClick={cancelRecognize}
            disabled={progress.cancel}
            className="rounded-md px-3 py-1.5 text-sm text-zinc-600 hover:bg-zinc-100 disabled:opacity-40"
          >
            Остановить
          </button>
        </div>
      </div>
    </div>
  );
}

export function TextView() {
  const view = useStore((s) => s.textView);
  const pageCount = useStore((s) => s.doc?.pages.length ?? 0);
  if (!view) return null;
  const close = () => set({ textView: null });
  const go = (page: number) => void showPageText(page);
  return (
    <Modal onClose={close} width="w-[44rem]">
      <div className="mb-3 flex items-center gap-2">
        <div className="font-semibold text-zinc-800">Текст страницы {view.page + 1}</div>
        <div className="ml-auto flex items-center gap-1">
          <button
            title="Предыдущая страница"
            disabled={view.page === 0}
            onClick={() => go(view.page - 1)}
            className="rounded-md p-1 text-zinc-600 hover:bg-zinc-100 disabled:opacity-30"
          >
            <ChevronLeft size={18} />
          </button>
          <button
            title="Следующая страница"
            disabled={view.page >= pageCount - 1}
            onClick={() => go(view.page + 1)}
            className="rounded-md p-1 text-zinc-600 hover:bg-zinc-100 disabled:opacity-30"
          >
            <ChevronRight size={18} />
          </button>
          <button title="Закрыть (Esc)" onClick={close} className="rounded-md p-1 text-zinc-600 hover:bg-zinc-100">
            <X size={18} />
          </button>
        </div>
      </div>
      <textarea
        readOnly
        value={view.text}
        placeholder="На странице нет текста. Если это скан — сначала распознайте его кнопкой «Распознать»."
        className="h-[55vh] w-full resize-none rounded-md border border-zinc-300 p-3 font-mono text-[13px] leading-5 text-zinc-800 outline-none focus:border-blue-500"
      />
      <div className="mt-3 flex justify-end gap-2">
        <button
          onClick={() => void saveDocumentText()}
          className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm text-zinc-700 hover:bg-zinc-100"
        >
          <FileDown size={16} /> Сохранить весь документ в .txt
        </button>
        <button
          disabled={!view.text}
          onClick={() => void copyText(view.text)}
          className="flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-40"
        >
          <Copy size={16} /> Копировать
        </button>
      </div>
    </Modal>
  );
}
