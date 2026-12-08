# PDF-редактор — план реализации

**Цель:** портативный `pdf-editor.exe` для Windows 11 с операциями над страницами, вставкой текста/картинок, аннотациями и правкой существующего текста.

**Архитектура:** вся логика PDF — в `src/core` на mupdf.js (тестируется в Node через Vitest). UI на React общается с ядром через Web Worker + Comlink. Tauri 2 даёт окно, диалоги и файловый ввод-вывод через собственные Rust-команды.

**Стек:** Tauri 2.13, React 19, TypeScript 7, Vite 8, Tailwind 4, Zustand 5, dnd-kit, lucide-react, mupdf 1.28.6, Comlink 4, Vitest 5.

## Глобальные ограничения

- Windows 11, WebView2; Rust 1.100.0 закреплён в `rust-toolchain.toml` (глобальный rustup не меняем).
- Весь текст интерфейса — на русском.
- Координаты в ядре — пространство страницы MuPDF (точки, начало в левом верхнем углу, y вниз, с учётом /Rotate). Перевод в координаты PDF — только внутри `src/core/content.ts`.
- Шрифты для кириллицы — системные из `C:\Windows\Fonts`; запасной вариант — Arial / Times New Roman / Courier New по признакам serif/mono (они есть в любой Windows 11). Bundled Noto не нужен — уточнение к спецификации.
- Файлы читаются и пишутся собственными командами Rust (`read_file`, `write_file`, `read_system_font`); `tauri-plugin-fs` не используется.
- Сохранение: запись во временный файл рядом и переименование.

## Карта файлов

```
src/core/geometry.ts     операции с Matrix/Point/Rect, перевод «страница → PDF»
src/core/fonts.ts        FontProvider, выбор файла системного шрифта по имени/флагам
src/core/content.ts      дописывание в поток содержимого страницы: текст (CID-шрифт), картинка
src/core/text-edit.ts    getTextLines(), replaceLine()
src/core/editor.ts       класс PdfEditor — публичный API ядра
src/core/types.ts        общие типы (PageInfo, AnnotInfo, TextLine, RGB, RenderResult)
src/worker/pdf.worker.ts Comlink-обёртка над PdfEditor, рендер в ImageBitmap
src/ui/platform.ts       Tauri / браузерная реализация: открыть, сохранить, шрифты
src/ui/store.ts          Zustand
src/ui/App.tsx, Toolbar.tsx, Thumbnails.tsx, PageView.tsx, PageCanvas.tsx, PropertiesPanel.tsx, InlineEditor.tsx
src-tauri/src/lib.rs     команды Rust
tests/fixtures.ts        генерация тестовых PDF через DocumentWriter (независимо от нашего кода записи)
tests/*.test.ts          тесты ядра
```

## Публичный API ядра (`PdfEditor`)

```ts
type RGB = [number, number, number];           // 0..1
interface PageInfo { width: number; height: number; rotation: 0|90|180|270 }
interface AnnotInfo { index: number; type: string; rect: Rect }
interface TextLine { id: number; text: string; bbox: Rect; origin: Point; size: number;
                     fontName: string; color: RGB; horizontal: boolean }
interface RenderResult { width: number; height: number; pixels: Uint8ClampedArray } // RGBA

class PdfEditor {
  constructor(fonts: FontProvider)
  open(bytes: Uint8Array, password?: string): void        // throws PasswordRequiredError / WrongPasswordError
  save(): Uint8Array
  readonly modified: boolean
  pages(): PageInfo[]
  render(page: number, scale: number): RenderResult
  canUndo(): boolean; canRedo(): boolean; undo(): void; redo(): void
  rotatePages(pages: number[], delta: 90 | -90): void
  deletePages(pages: number[]): void
  movePages(order: number[]): void                         // новый порядок старых индексов
  appendPdf(bytes: Uint8Array): void
  extractPages(pages: number[]): Uint8Array
  annotations(page: number): AnnotInfo[]
  deleteAnnotation(page: number, index: number): void
  addHighlight(page: number, from: Point, to: Point, color: RGB): boolean
  addInk(page: number, strokes: Point[][], color: RGB, width: number): void
  addRect(page: number, rect: Rect, color: RGB, width: number): void
  addNote(page: number, at: Point, text: string): void
  addText(page: number, at: Point, text: string, size: number, color: RGB): void
  addImage(page: number, rect: Rect, imageBytes: Uint8Array): void
  textLines(page: number): TextLine[]
  replaceLine(page: number, lineId: number, newText: string): void
}
```

Каждая изменяющая операция выполняется внутри `beginOperation`/`endOperation` журнала MuPDF; при исключении — `abandonOperation` и проброс ошибки.

## Задачи

### Задача 1: прототип правки текста (главный риск — первым)
Файлы: `src/core/{types,geometry,fonts,content,text-edit}.ts`, `tests/fixtures.ts`, `tests/text-edit.test.ts`, `vitest.config.ts`.
- [x] Фикстура: PDF с двумя строками кириллицы (Arial) через `DocumentWriter` + `Device.fillText`; плюс «настоящий» PDF из Edge (`msedge --headless --print-to-pdf`).
- [x] Тест: `textLines` находит строки; `replaceLine` → после save/open старой строки нет в `asText()`, новая (кириллица) есть, соседняя строка цела.
- [x] Тест: `addText` на повёрнутой на 90° странице даёт извлекаемый текст.
- [x] Реализация: CID-шрифт через `doc.addFont`, коды глифов `font.encodeCharacter`, оборачивание старого содержимого в `q … Q`, Tm из обратной матрицы страницы; redaction без чёрных рамок и без затрагивания картинок/графики.
- [x] Прогнать тесты, вручную отрендерить результат в PNG и посмотреть.

### Задача 2: ядро — документ, страницы, отмена
Файлы: `src/core/editor.ts`, `tests/editor.test.ts`.
- [x] Тесты: open/save, пароль, rotate/delete/move/append/extract с проверкой после save/open, undo/redo для каждой операции, render возвращает RGBA нужного размера.
- [x] Реализация через `rearrangePages`, `deletePage`, `PDFGraftMap.graftPage`, `/Rotate`, журнал.

### Задача 3: ядро — аннотации, текст, картинки
Файлы: `src/core/editor.ts`, `tests/annotations.test.ts`.
- [x] Тесты: каждая аннотация создаётся, видна в `annotations()`, удаляется, переживает save/open; `addImage` добавляет XObject и картинка видна при рендере (пиксели в рамке не белые).
- [x] Реализация: `Highlight` через `StructuredText.highlight`, `Ink`, `Square`, `Text`; картинка через `doc.addImage` + `content.ts`.

### Задача 4: каркас приложения и просмотр
Файлы: `index.html`, `vite.config.ts`, `tsconfig.json`, `src/main.tsx`, `src/worker/pdf.worker.ts`, `src/ui/{platform,store,App,Toolbar,Thumbnails,PageView,PageCanvas}.tsx`, `src/index.css`.
- [x] Vite: worker `format: 'es'`, `build.target: 'esnext'`, dev-middleware `/__fonts/<file>` (только для браузерного режима разработки).
- [x] Непрерывная прокрутка страниц с ленивым рендером (IntersectionObserver), масштаб, миниатюры с dnd-kit и мультивыбором, контекстное меню страниц.
- [x] Проверка: `npm run build` без ошибок типов; открыть страницу в браузерной панели, загрузить тестовый PDF, увидеть страницы.

### Задача 5: инструменты и панель свойств
Файлы: `src/ui/{Toolbar,PageView,PropertiesPanel,InlineEditor}.tsx`, `src/ui/store.ts`.
- [x] Инструменты: Выбор (выбор и Delete аннотаций), Правка текста (подсветка строк, поле на месте), Текст, Картинка, Маркер, Карандаш, Прямоугольник, Заметка.
- [x] Горячие клавиши: Ctrl+O/S/Shift+S/Z/Y, Delete, Ctrl+колесо — масштаб.
- [x] Проверка в браузерной панели по каждому инструменту.

### Задача 6: оболочка Tauri и сборка .exe
Файлы: `src-tauri/{Cargo.toml,build.rs,tauri.conf.json,rust-toolchain.toml,capabilities/default.json,src/main.rs,src/lib.rs,icons/*}`.
- [x] Команды: `read_file(path) -> Response(bytes)`, `write_file(raw body: [u32 len][path utf8][data])` с temp+rename, `read_system_font(file)` (только имя файла, без разделителей пути), `initial_file()` из аргументов командной строки.
- [x] Диалоги через `tauri-plugin-dialog`; подтверждение закрытия при несохранённых изменениях.
- [x] Иконка: SVG → PNG через mupdf → `tauri icon`.
- [x] `npm run tauri build -- --no-bundle`; запустить exe, пройти сценарии всех групп функций, сохранить и открыть результат.
