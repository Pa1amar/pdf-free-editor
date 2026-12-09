/**
 * Исправление типичных ошибок OCR в русских документах по контексту слова.
 * Правила осторожные: меняем только то, что в деловом тексте почти наверняка ошибка.
 */

const DIGIT_LOOKALIKE: Record<string, string> = { о: "0", О: "0", o: "0", O: "0", з: "3", З: "3" };
const NUMBERISH = /^[0-9оОoOзЗ]+(?:[.,][0-9оОoOзЗ]+)?[.,;:)]?$/;
const PURE_NUMBER = /^\d+(?:[.,]\d+)?$/;

/** Латинские буквы, которые выглядят как кириллические, и наоборот. */
const LAT_TO_CYR: Record<string, string> = {
  A: "А", B: "В", C: "С", E: "Е", H: "Н", K: "К", M: "М", O: "О", P: "Р", T: "Т", X: "Х", Y: "У",
  a: "а", c: "с", e: "е", o: "о", p: "р", x: "х", y: "у",
};
const CYR_TO_LAT: Record<string, string> = Object.fromEntries(Object.entries(LAT_TO_CYR).map(([l, c]) => [c, l]));

const CYR = /[а-яё]/i;
const LAT = /[a-z]/i;

const RU_MONTHS = /^(января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)[,.]?$/i;
const UK_MONTHS = /^(січня|лютого|березня|квітня|травня|червня|липня|серпня|вересня|жовтня|листопада|грудня)[,.]?$/i;

/**
 * «З» стоит на месте числа даты: перед русским месяцем (в русском «з» не слово) или перед
 * украинским после «від» («від 3 грудня»; просто «з грудня» — это «с декабря»).
 */
function isDateAfter(prev: string | undefined, next: string | undefined): boolean {
  if (next === undefined) return false;
  if (RU_MONTHS.test(next)) return true;
  return UK_MONTHS.test(next) && prev !== undefined && /^від$/i.test(prev);
}

function toDigits(token: string): string {
  return [...token].map((ch) => DIGIT_LOOKALIKE[ch] ?? ch).join("");
}

/** Слово из букв двух алфавитов: переводим похожие буквы в алфавит большинства. */
function unifyScript(token: string): string {
  const letters = [...token].filter((ch) => CYR.test(ch) || LAT.test(ch));
  const cyr = letters.filter((ch) => CYR.test(ch)).length;
  const lat = letters.length - cyr;
  if (cyr === 0 || lat === 0) return token;
  const map = cyr >= lat ? LAT_TO_CYR : CYR_TO_LAT;
  const fixed = [...token].map((ch) => map[ch] ?? ch).join("");
  // Если остались буквы обоих алфавитов, это не опечатка OCR, а что-то осмысленное.
  const still = [...fixed];
  return still.some((ch) => CYR.test(ch)) && still.some((ch) => LAT.test(ch)) ? token : fixed;
}

function fixToken(token: string, prev: string | undefined, next: string | undefined): string {
  // «20%» читается как «200/0».
  const percent = /^(\d+)0\/0([.,:;)]?)$/.exec(token);
  if (percent) return `${percent[1]}%${percent[2]}`;

  // «№» читается как «N2», «N°», «No».
  if (/^N[2°ºo9]$/.test(token) && next !== undefined && /^\d/.test(next)) return "№";

  // Организационно-правовая форма перед названием: «000 «Ромашка»» → «ООО «Ромашка»».
  if (/^[0ОOАAПЗ3]{2,3}$/.test(token) && /[03]/.test(token) && next !== undefined && /^[«"„A-ZА-ЯЁ]/.test(next)) {
    return [...token].map((ch) => ({ "0": "О", O: "О", A: "А", "3": "З" })[ch] ?? ch).join("");
  }

  // Одиночная «З» — цифра 3, но только там, где это точно число: перед знаком препинания
  // («наименований З,») или в дате («от З декабря», «від з грудня»). Иначе это украинский
  // предлог «з» («згідно з наказом», «З повагою»). С точкой не трогаем: «З.» — инициал.
  const ze = /^[Зз]([,;:)]?)$/.exec(token);
  if (ze && (ze[1] || isDateAfter(prev, next))) return "3" + ze[1];

  // Строчная «l» перед прописными латинскими — это «I»: «lNV-2026» → «INV-2026».
  if (/^l[A-Z]{2}/.test(token)) return "I" + token.slice(1);

  // Число, в котором нули и тройки прочитаны как буквы: «18 ооо,оо», «1О0».
  if (NUMBERISH.test(token) && !PURE_NUMBER.test(token)) {
    const hasDigit = /\d/.test(token);
    const hasSeparator = /[.,]/.test(token.replace(/[.,;:)]$/, ""));
    const afterNumber = prev !== undefined && PURE_NUMBER.test(prev) && token.length === 3;
    if (hasDigit || hasSeparator || afterNumber) return toDigits(token);
  }

  return unifyScript(token);
}

/** Исправить слова одной строки (в порядке чтения). */
export function fixWords(words: string[]): string[] {
  const out = [...words];
  for (let i = 0; i < out.length; i++) out[i] = fixToken(out[i], out[i - 1], words[i + 1]);
  return out;
}
