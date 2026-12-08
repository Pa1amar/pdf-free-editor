// Делает из цифрового PDF правдоподобный «скан»: растр 200 DPI в оттенках серого,
// перекос 0,7°, шум и JPEG. Повторяемо (шум с фиксированным зерном).
// Запуск: node tests/fixtures/make-scan.mjs tests/fixtures/invoice.pdf tests/fixtures/scan-invoice [DPI=200]
import { readFileSync, writeFileSync } from "node:fs";
import * as mupdf from "mupdf";

const [src, outBase, dpiArg] = process.argv.slice(2);
const DPI = Number(dpiArg ?? 200);
const SKEW = 0.7;

let seed = 12345;
const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

const doc = mupdf.Document.openDocument(readFileSync(src), "application/pdf");
const page = doc.loadPage(0);
const m = mupdf.Matrix.concat(mupdf.Matrix.scale(DPI / 72, DPI / 72), mupdf.Matrix.rotate(SKEW));
const pix = page.toPixmap(m, mupdf.ColorSpace.DeviceGray, false, false);

const px = pix.getPixels();
for (let i = 0; i < px.length; i++) {
  const noise = (rand() + rand() + rand() - 1.5) * 18;
  let v = px[i] * 0.92 + 14 + noise; // бумага чуть серая, тонер не идеально чёрный
  if (rand() < 0.0008) v = 40 + rand() * 60; // редкие точки пыли
  px[i] = v;
}

const jpeg = pix.asJPEG(72);
writeFileSync(`${outBase}.jpg`, jpeg);

const out = new mupdf.PDFDocument();
const w = (pix.getWidth() * 72) / DPI;
const h = (pix.getHeight() * 72) / DPI;
const image = out.addImage(new mupdf.Image(jpeg));
const resources = out.addObject({ XObject: { Im0: image } });
out.insertPage(-1, out.addPage([0, 0, w, h], 0, resources, `q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`));
writeFileSync(`${outBase}.pdf`, out.saveToBuffer("compress").asUint8Array());
console.log(`${outBase}.pdf: ${pix.getWidth()}x${pix.getHeight()} px, ${jpeg.length} bytes JPEG`);
