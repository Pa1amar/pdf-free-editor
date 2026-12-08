// Список сторонних компонентов, входящих в программу, с текстами их лицензий.
// npm — зависимости интерфейса (попадают в .exe), Rust — библиотеки, собираемые под Windows x64.
// Запуск: node scripts/third-party-licenses.mjs <файл.txt>
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const OUT = process.argv[2] ?? join(ROOT, "THIRD_PARTY_LICENSES.txt");
const LICENSE_FILE = /^(licen[cs]e|copying|notice|unlicense)([-._].*)?$/i;

function licenseTexts(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => LICENSE_FILE.test(f))
    .sort()
    .map((f) => readFileSync(join(dir, f), "utf8").replace(/\r\n/g, "\n").trim())
    .filter(Boolean);
}

/** @type {{name: string, version: string, license: string, texts: string[]}[]} */
const components = [];

// ---------- npm ----------
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const seen = new Set();
const walk = (name) => {
  if (seen.has(name)) return;
  seen.add(name);
  const dir = join(ROOT, "node_modules", name);
  const file = join(dir, "package.json");
  if (!existsSync(file)) return;
  const p = JSON.parse(readFileSync(file, "utf8"));
  components.push({ name: p.name, version: p.version, license: p.license ?? "?", texts: licenseTexts(dir) });
  Object.keys(p.dependencies ?? {}).forEach(walk);
};
Object.keys(pkg.dependencies).forEach(walk);

// ---------- Rust ----------
const meta = JSON.parse(
  execFileSync(
    "cargo",
    ["metadata", "--format-version", "1", "--locked", "--filter-platform", "x86_64-pc-windows-msvc"],
    { cwd: join(ROOT, "src-tauri"), maxBuffer: 256 * 1024 * 1024 },
  ).toString(),
);
const byId = new Map(meta.packages.map((p) => [p.id, p]));
const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
const isProcMacro = (p) => p.targets.some((t) => t.kind.includes("proc-macro"));
const rustSeen = new Set();
const stack = [meta.resolve.root];
while (stack.length) {
  const id = stack.pop();
  if (rustSeen.has(id)) continue;
  rustSeen.add(id);
  // Только обычные зависимости: сборочные скрипты и proc-macro в программу не попадают.
  for (const dep of nodes.get(id)?.deps ?? []) {
    const normal = dep.dep_kinds.some((k) => k.kind === null);
    if (normal && !isProcMacro(byId.get(dep.pkg))) stack.push(dep.pkg);
  }
}
for (const id of rustSeen) {
  if (id === meta.resolve.root) continue;
  const p = byId.get(id);
  components.push({ name: p.name, version: p.version, license: p.license ?? p.license_file ?? "?", texts: licenseTexts(dirname(p.manifest_path)) });
}

components.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));

// Одинаковые тексты печатаются один раз со списком компонентов.
const groups = new Map();
for (const c of components) {
  const text = c.texts.length ? c.texts.join("\n\n-----\n\n") : `(текст лицензии не приложен к пакету; лицензия: ${c.license})`;
  const key = createHash("sha256").update(text).digest("hex");
  if (!groups.has(key)) groups.set(key, { text, names: [] });
  groups.get(key).names.push(`${c.name} ${c.version}`);
}

const lines = [
  `${"PDF Free Reader"} ${pkg.version} — сторонние компоненты и их лицензии`,
  "",
  "Программа распространяется по лицензии AGPL-3.0-or-later (файл LICENSE в репозитории).",
  "Исходный код: https://github.com/Pa1amar/pdf-free-reader",
  "",
  "MuPDF (Artifex Software) включает сторонние библиотеки, в том числе FreeType, Little CMS,",
  "OpenJPEG, jbig2dec, zlib, Brotli и Gumbo. Portions of this software are copyright",
  "© The FreeType Project (www.freetype.org). All rights reserved.",
  "",
  `== Компоненты (${components.length}) ==`,
  "",
  ...components.map((c) => `${c.name} ${c.version} — ${c.license}`),
  "",
  "== Тексты лицензий ==",
];
for (const g of groups.values()) lines.push("", "=".repeat(78), g.names.join(", "), "=".repeat(78), "", g.text);
writeFileSync(OUT, lines.join("\n") + "\n");
console.log(`${OUT}: ${components.length} компонентов, ${groups.size} разных текстов лицензий`);
