import { describe, expect, it } from "vitest";
import {
  chooseEngine,
  defaultLanguage,
  languageName,
  mainGpu,
  NEED_MODULE,
  NO_WINDOWS_OCR,
  recognitionMethod,
} from "../src/ui/ocr-engines";
import type { OcrCapabilities } from "../src/ui/platform";

const office: OcrCapabilities = {
  languages: ["en-US", "ru"],
  gpus: [{ name: "Intel(R) UHD Graphics 630", vendor: "intel", vram_mb: 128 }],
  cpu_threads: 8,
  ram_mb: 8192,
  module: null,
  module_download_mb: 92,
};
const withModule = { ...office, module: "C:\\Users\\u\\AppData\\Local\\PDF Free Editor\\ocr" };

describe("выбор способа распознавания", () => {
  it("с модулем «автоматически» и «точнее» — PP-OCR", () => {
    expect(chooseEngine(withModule, "auto").engine).toBe("ppocr");
    expect(chooseEngine(withModule, "accurate").engine).toBe("ppocr");
    expect(recognitionMethod(chooseEngine(withModule, "auto"), "auto", "ru")).toBe("ppocr:auto");
    expect(recognitionMethod(chooseEngine(withModule, "accurate"), "accurate", "ru")).toBe("ppocr:accurate");
  });

  it("без модуля «автоматически» — Windows с советом установить модуль", () => {
    const plan = chooseEngine(office, "auto");
    expect(plan.engine).toBe("windows");
    expect(plan.note).toContain(NEED_MODULE);
    expect(recognitionMethod(plan, "auto", "ru")).toBe("windows:ru");
  });

  it("без модуля «точнее» распознавать не даёт", () => {
    expect(chooseEngine(office, "accurate")).toEqual({ engine: null, note: NEED_MODULE });
  });

  it("встроенное распознавание Windows — только с языком Windows", () => {
    expect(chooseEngine(withModule, "windows").engine).toBe("windows");
    expect(chooseEngine({ ...office, languages: [] }, "windows")).toEqual({ engine: null, note: NO_WINDOWS_OCR });
    expect(recognitionMethod(chooseEngine(office, "windows"), "windows", null)).toBeNull();
  });

  it("без модуля и языков Windows — совет установить модуль", () => {
    expect(chooseEngine({ ...office, languages: [] }, "auto")).toEqual({ engine: null, note: NEED_MODULE });
  });

  it("в браузере распознавания нет", () => {
    expect(chooseEngine(null, "auto").engine).toBeNull();
  });

  it("главная видеокарта — с наибольшей памятью", () => {
    const rtx = { name: "NVIDIA GeForce RTX 3090", vendor: "nvidia" as const, vram_mb: 24326 };
    expect(mainGpu({ ...office, gpus: [...office.gpus, rtx] })).toEqual(rtx);
    expect(mainGpu({ ...office, gpus: [] })).toBeNull();
  });

  it("язык по умолчанию — украинский, потом русский", () => {
    expect(defaultLanguage(["en-US", "ru", "uk"])).toBe("uk");
    expect(defaultLanguage(["en-US", "ru"])).toBe("ru");
    expect(defaultLanguage(["en-US"])).toBe("en-US");
    expect(defaultLanguage([])).toBeNull();
    expect(languageName("ru")).toBe("Русский (и латиница)");
    expect(languageName("uk-UA")).toBe("Украинский");
  });
});
