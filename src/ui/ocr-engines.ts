import type { Gpu, OcrCapabilities } from "./platform";

/**
 * Выбор способа распознавания по железу компьютера и установленным модулям.
 * Сейчас есть один движок — встроенный OCR Windows («быстро»). Точный движок на видеокарте
 * (нейросеть ~1 млрд параметров) подключается позже; здесь уже решается, где он уместен.
 */

export type OcrMode = "auto" | "fast" | "accurate";

export const OCR_MODE_NAMES: Record<OcrMode, string> = {
  auto: "Автоматически",
  fast: "Быстро (Windows)",
  accurate: "Точно (видеокарта)",
};

/** Минимум видеопамяти для точного распознавания с запасом. */
export const MIN_ACCURATE_VRAM_MB = 6 * 1024;

export interface InstalledEngines {
  /** Модуль точного распознавания скачан и готов. */
  accurate: boolean;
}

export interface EnginePlan {
  /** Что будет работать; null — распознать нельзя (причина в note). */
  engine: "windows" | null;
  /** Подсказка пользователю: почему выбран этот способ или чего не хватает. */
  note: string;
}

export function suitableGpu(caps: OcrCapabilities): Gpu | null {
  return (
    caps.gpus
      .filter((g) => g.vendor === "nvidia" && g.vram_mb >= MIN_ACCURATE_VRAM_MB)
      .sort((a, b) => b.vram_mb - a.vram_mb)[0] ?? null
  );
}

const gb = (mb: number) => `${Math.round(mb / 1024)} ГБ`;

export const NO_WINDOWS_OCR =
  "В Windows не установлено распознавание текста. Добавьте русский язык: Параметры → Время и язык → Язык и регион.";

export function chooseEngine(caps: OcrCapabilities | null, mode: OcrMode, installed: InstalledEngines): EnginePlan {
  if (!caps) return { engine: null, note: "Распознавание доступно только в программе для Windows." };
  const gpu = suitableGpu(caps);
  const hasWindows = caps.languages.length > 0;

  if (mode === "accurate" && !installed.accurate) {
    return {
      engine: null,
      note: gpu
        ? `Видеокарта ${gpu.name} (${gb(gpu.vram_mb)}) подходит, но модуль точного распознавания ещё не установлен.`
        : "Для точного распознавания нужна видеокарта NVIDIA с памятью от 6 ГБ — на этом компьютере её нет.",
    };
  }
  if (!hasWindows) return { engine: null, note: NO_WINDOWS_OCR };
  if (mode === "fast") return { engine: "windows", note: "Встроенное распознавание Windows: быстро, без интернета." };

  // auto
  if (gpu && !installed.accurate) {
    return {
      engine: "windows",
      note: `Сейчас — распознавание Windows. Видеокарта ${gpu.name} (${gb(gpu.vram_mb)}) подойдёт для точного распознавания, когда модуль будет установлен.`,
    };
  }
  return {
    engine: "windows",
    note: "Распознавание Windows: подходящей видеокарты для точного распознавания на этом компьютере нет.",
  };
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

/** Русский, если есть; иначе первый доступный. */
export function defaultLanguage(languages: string[]): string | null {
  return languages.find((l) => l.toLowerCase().startsWith("ru")) ?? languages[0] ?? null;
}
