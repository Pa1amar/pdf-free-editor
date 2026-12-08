import type { FontFlags } from "./types";

/** Источник байтов системных шрифтов по имени файла (например, "arial.ttf"). */
export interface FontProvider {
  load(file: string): Promise<Uint8Array | null>;
}

type Family = [regular: string, bold: string, italic: string, boldItalic: string];

const FAMILIES: Array<[RegExp, Family]> = [
  [/timesnewroman|times/, ["times.ttf", "timesbd.ttf", "timesi.ttf", "timesbi.ttf"]],
  [/couriernew|courier/, ["cour.ttf", "courbd.ttf", "couri.ttf", "courbi.ttf"]],
  [/calibri/, ["calibri.ttf", "calibrib.ttf", "calibrii.ttf", "calibriz.ttf"]],
  [/cambria/, ["cambria.ttc", "cambriab.ttf", "cambriai.ttf", "cambriaz.ttf"]],
  [/verdana/, ["verdana.ttf", "verdanab.ttf", "verdanai.ttf", "verdanaz.ttf"]],
  [/tahoma/, ["tahoma.ttf", "tahomabd.ttf", "tahoma.ttf", "tahomabd.ttf"]],
  [/georgia/, ["georgia.ttf", "georgiab.ttf", "georgiai.ttf", "georgiaz.ttf"]],
  [/segoeui/, ["segoeui.ttf", "segoeuib.ttf", "segoeuii.ttf", "segoeuiz.ttf"]],
  [/consolas/, ["consola.ttf", "consolab.ttf", "consolai.ttf", "consolaz.ttf"]],
  [/trebuchet/, ["trebuc.ttf", "trebucbd.ttf", "trebucit.ttf", "trebucbi.ttf"]],
  [/arial|helvetica|liberationsans|arimo/, ["arial.ttf", "arialbd.ttf", "ariali.ttf", "arialbi.ttf"]],
];

const SANS: Family = ["arial.ttf", "arialbd.ttf", "ariali.ttf", "arialbi.ttf"];
const SERIF: Family = ["times.ttf", "timesbd.ttf", "timesi.ttf", "timesbi.ttf"];
const MONO: Family = ["cour.ttf", "courbd.ttf", "couri.ttf", "courbi.ttf"];

/** Шрифт по умолчанию для нового текста. */
export const DEFAULT_TEXT_FONT = "arial.ttf";

function pick(family: Family, bold: boolean, italic: boolean): string {
  return family[(bold ? 1 : 0) + (italic ? 2 : 0)];
}

/**
 * Файлы системных шрифтов в порядке предпочтения для шрифта из PDF.
 * Имя вида "ABCDEF+TimesNewRomanPS-BoldMT" сопоставляется с семейством Windows,
 * иначе — запасной шрифт по признакам serif/mono.
 */
export function fontCandidates(pdfFontName: string, flags: FontFlags): string[] {
  const raw = pdfFontName.replace(/^[A-Z]{6}\+/, "").toLowerCase();
  const key = raw.replace(/[^a-z]/g, "");
  const bold = flags.bold || /bold|black|heavy|semibold|demi/.test(key);
  const italic = flags.italic || /italic|oblique/.test(key);

  const result: string[] = [];
  for (const [re, family] of FAMILIES) {
    if (re.test(key)) {
      result.push(pick(family, bold, italic), family[0]);
      break;
    }
  }
  const fallback = flags.mono ? MONO : flags.serif ? SERIF : SANS;
  result.push(pick(fallback, bold, italic), fallback[0], DEFAULT_TEXT_FONT);
  return [...new Set(result)];
}
