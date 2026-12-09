/**
 * Что изменилось в строке по словам: при правке скана перерисовываются только изменённые слова,
 * остальные остаются нетронутыми пикселями скана.
 */

/** Старые слова [from, to) заменяются новыми [nfrom, nto); пустой диапазон — вставка или удаление. */
export interface WordChange {
  from: number;
  to: number;
  nfrom: number;
  nto: number;
}

/** Изменения по наибольшей общей подпоследовательности слов. */
export function diffWords(old: string[], next: string[]): WordChange[] {
  const n = old.length;
  const m = next.length;
  // lcs[i][j] — длина общей подпоследовательности хвостов old[i..] и next[j..].
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = old[i] === next[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const changes: WordChange[] = [];
  let cur: WordChange | null = null;
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && old[i] === next[j]) {
      if (cur) changes.push(cur);
      cur = null;
      i++;
      j++;
      continue;
    }
    cur ??= { from: i, to: i, nfrom: j, nto: j };
    if (j < m && (i >= n || lcs[i][j + 1] >= lcs[i + 1][j])) cur.nto = ++j;
    else cur.to = ++i;
  }
  if (cur) changes.push(cur);
  return changes;
}
