import type { Gpu, OcrCapabilities } from "./platform";

/**
 * Выбор способа распознавания.
 * Точное распознавание — PP-OCRv6 из модуля распознавания: на видеокарте, если она прошла
 * самопроверку, иначе на процессоре (это решает программа, см. src-tauri/src/ocr_gpu.rs).
 * Встроенное распознавание Windows — запасной способ: модуль не нужен, но ошибок намного больше
 * и языки только те, что добавлены в Windows (украинского в офисной Windows обычно нет).
 */

export type OcrMode = "auto" | "accurate" | "windows";

export const OCR_MODE_NAMES: Record<OcrMode, string> = {
  auto: "Автоматически",
  accurate: "Точнее (без видеокарты — в несколько раз медленнее)",
  windows: "Встроенное распознавание Windows",
};

export interface EnginePlan {
  /** Что будет работать; null — распознать нельзя (причина в note). */
  engine: "ppocr" | "windows" | null;
  /** Подсказка пользователю: что выбрано или чего не хватает. */
  note: string;
}

export const NO_WINDOWS_OCR =
  "В Windows не установлено распознавание текста. Добавьте русский язык: Параметры → Время и язык → Язык и регион.";

export const NEED_MODULE =
  "Установите модуль точного распознавания: он читает сканы намного точнее и понимает украинский.";

export function chooseEngine(caps: OcrCapabilities | null, mode: OcrMode): EnginePlan {
  if (!caps) return { engine: null, note: "Распознавание доступно только в программе для Windows." };
  const hasModule = caps.module !== null;
  const hasWindows = caps.languages.length > 0;

  if (mode === "windows") {
    if (!hasWindows) return { engine: null, note: NO_WINDOWS_OCR };
    return {
      engine: "windows",
      note: "Быстро, но ошибается заметно чаще. Украинский — только если он добавлен в языки Windows.",
    };
  }
  if (hasModule) {
    return {
      engine: "ppocr",
      note:
        mode === "accurate"
          ? "Точные модели и без видеокарты. Русский, украинский, английский."
          : "Точное распознавание: русский, украинский, английский.",
    };
  }
  if (mode === "auto" && hasWindows) {
    return { engine: "windows", note: `Сейчас будет встроенное распознавание Windows. ${NEED_MODULE}` };
  }
  return { engine: null, note: NEED_MODULE };
}

/** Способ распознавания для программы: «ppocr:auto», «ppocr:accurate», «windows:ru»; null — нельзя. */
export function recognitionMethod(plan: EnginePlan, mode: OcrMode, lang: string | null): string | null {
  if (plan.engine === "ppocr") return `ppocr:${mode === "accurate" ? "accurate" : "auto"}`;
  if (plan.engine === "windows" && lang) return `windows:${lang}`;
  return null;
}

/** Видеокарта с наибольшей собственной памятью — её программа и проверяет для распознавания. */
export function mainGpu(caps: OcrCapabilities): Gpu | null {
  return [...caps.gpus].sort((a, b) => b.vram_mb - a.vram_mb)[0] ?? null;
}

const LANGUAGE_NAMES: Record<string, string> = {
  ru: "Русский (и латиница)",
  en: "Английский",
  uk: "Украинский",
  be: "Белорусский",
  kk: "Казахский",
  de: "Немецкий",
  fr: "Французский",
};

export function languageName(tag: string): string {
  return LANGUAGE_NAMES[tag.split("-")[0].toLowerCase()] ?? tag;
}

/** Украинский или русский, если есть; иначе первый доступный. */
export function defaultLanguage(languages: string[]): string | null {
  return (
    languages.find((l) => l.toLowerCase().startsWith("uk")) ??
    languages.find((l) => l.toLowerCase().startsWith("ru")) ??
    languages[0] ??
    null
  );
}
