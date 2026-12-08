// Замер качества OCR Windows: скан рисуется в разных DPI → OCR → доля слов эталона (сырой текст и после исправлений).
// Запуск: npx tsx tests/ocr-benchmark.ts [скан.pdf]   (эталон — tests/fixtures/invoice.pdf)
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as mupdf from "mupdf";
import { toHiddenLines } from "../src/core/ocr";

const ROOT = resolve(import.meta.dirname, "..");
const TMP = tmpdir();
const truthDoc = mupdf.Document.openDocument(readFileSync(`${ROOT}/tests/fixtures/invoice.pdf`), "application/pdf");
const truth = truthDoc.loadPage(0).toStructuredText("").asText();
const scanFile = process.argv[2] ?? `${ROOT}/tests/fixtures/scan-invoice.pdf`;
const scan = mupdf.Document.openDocument(readFileSync(scanFile), "application/pdf");
const page = scan.loadPage(0);

function recall(text: string): number {
  const words = (s: string) => s.split(/\s+/).filter(Boolean);
  const pool = new Map<string, number>();
  for (const w of words(text)) pool.set(w, (pool.get(w) ?? 0) + 1);
  let hit = 0;
  const exp = words(truth);
  for (const w of exp) {
    const n = pool.get(w) ?? 0;
    if (n > 0) (hit++, pool.set(w, n - 1));
  }
  return hit / exp.length;
}

for (const dpi of [150, 200, 250, 300, 400]) {
  const s = dpi / 72;
  const pix = page.toPixmap(mupdf.Matrix.scale(s, s), mupdf.ColorSpace.DeviceGray, false, false);
  const w = pix.getWidth(), h = pix.getHeight(), stride = pix.getStride(), src = pix.getPixels();
  const raw = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) raw.set(src.subarray(y * stride, y * stride + w), y * w);
  writeFileSync(join(TMP, "ocr-raw.bin"), raw);
  execFileSync("cargo", ["test", "--release", "recognize_raw_file", "--", "--ignored", "--quiet"], {
    cwd: `${ROOT}/src-tauri`,
    env: { ...process.env, OCR_RAW: join(TMP, "ocr-raw.bin"), OCR_W: String(w), OCR_H: String(h), OCR_OUT: join(TMP, "ocr-out.json") },
    stdio: "ignore",
  });
  const result = JSON.parse(readFileSync(join(TMP, "ocr-out.json"), "utf8"));
  const rawText = result.lines.map((l: any) => l.words.map((x: any) => x.text).join(" ")).join("\n");
  const fixed = toHiddenLines(result, { scale: s, originX: pix.getX(), originY: pix.getY() })
    .map((r) => r.map((x) => x.text).join(" "))
    .join("\n");
  console.log(`${dpi} DPI (${w}x${h}): сырой ${(recall(rawText) * 100).toFixed(1)}%, с исправлениями ${(recall(fixed) * 100).toFixed(1)}%`);
}
