import { describe, expect, it } from "vitest";
import { chooseEngine, defaultLanguage, languageName, NO_WINDOWS_OCR } from "../src/ui/ocr-engines";
import type { OcrCapabilities } from "../src/ui/platform";

const workstation: OcrCapabilities = {
  languages: ["en-US", "ru"],
  gpus: [{ name: "NVIDIA GeForce RTX 3090", vendor: "nvidia", vram_mb: 24326 }],
  cpu_threads: 32,
  ram_mb: 65456,
};
const office: OcrCapabilities = {
  languages: ["ru"],
  gpus: [{ name: "Intel(R) UHD Graphics 630", vendor: "intel", vram_mb: 128 }],
  cpu_threads: 8,
  ram_mb: 8192,
};
const none = { accurate: false };

describe("выбор способа распознавания", () => {
  it("на мощном ПК без модуля — Windows, с подсказкой про видеокарту", () => {
    const plan = chooseEngine(workstation, "auto", none);
    expect(plan.engine).toBe("windows");
    expect(plan.note).toContain("RTX 3090");
    expect(plan.note).toContain("24 ГБ");
  });

  it("на офисном ПК — Windows", () => {
    const plan = chooseEngine(office, "auto", none);
    expect(plan.engine).toBe("windows");
    expect(plan.note).toContain("видеокарты");
  });

  it("«точно» без модуля распознавать не даёт и объясняет почему", () => {
    expect(chooseEngine(workstation, "accurate", none)).toMatchObject({ engine: null });
    expect(chooseEngine(workstation, "accurate", none).note).toContain("не установлен");
    expect(chooseEngine(office, "accurate", none).note).toContain("нет");
  });

  it("без языков OCR в Windows — подсказка, как установить", () => {
    expect(chooseEngine({ ...office, languages: [] }, "auto", none)).toEqual({ engine: null, note: NO_WINDOWS_OCR });
  });

  it("в браузере распознавания нет", () => {
    expect(chooseEngine(null, "auto", none).engine).toBeNull();
  });

  it("язык по умолчанию — русский", () => {
    expect(defaultLanguage(["en-US", "ru"])).toBe("ru");
    expect(defaultLanguage(["en-US"])).toBe("en-US");
    expect(defaultLanguage([])).toBeNull();
    expect(languageName("ru")).toBe("Русский (и латиница)");
    expect(languageName("en-US")).toBe("Английский");
  });
});
