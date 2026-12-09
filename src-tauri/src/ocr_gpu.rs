//! Самопроверка видеокарты: эталонная страница распознаётся на процессоре и на видеокарте,
//! тексты сравниваются. Видеокарта используется, только если она даёт тот же текст и не
//! медленнее процессора. Результат хранится для пары «видеокарта + драйвер» и версии модуля:
//! после обновления драйвера проверка повторяется.
//!
//! `pdf-free-editor.exe --ocr-selftest` проверяет все видеокарты компьютера и открывает отчёт в Блокноте.

use std::collections::HashMap;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use windows::Graphics::Imaging::{
    BitmapAlphaMode, BitmapDecoder, BitmapPixelFormat, BitmapTransform, ColorManagementMode, ExifOrientationMode,
};
use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};

use crate::ocr::{self, Gpu, Page};
use crate::ocr_module::{self, Module};
use crate::ocr_worker::{Config, Worker, CPU_PAGE_TIMEOUT, GPU_PAGE_TIMEOUT};
use crate::ppocr::Gray;
use crate::ppocr_engine::Device;

pub const SELFTEST_ARG: &str = "--ocr-selftest";
/// Доля совпадающих символов, ниже которой видеокарта считается неисправной для распознавания.
const MIN_SIMILARITY: f64 = 0.98;
/// Неудачную проверку через неделю повторяем: причина могла быть временной.
const RETRY_FAILED: Duration = Duration::from_secs(7 * 24 * 3600);

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Check {
    /// Видеокарта даёт тот же текст, что и процессор.
    pub ok: bool,
    pub gpu_ms: u64,
    pub cpu_ms: u64,
    pub similarity: f64,
    pub error: Option<String>,
    /// Когда проверено, секунды с 1970 года.
    pub at: u64,
}

impl Check {
    /// Стоит ли распознавать на видеокарте.
    pub fn usable(&self) -> bool {
        self.ok && self.gpu_ms <= self.cpu_ms
    }
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Картинка (JPEG, PNG…) → оттенки серого, как их готовит программа (0,30 R + 0,59 G + 0,11 B).
pub fn decode_gray(bytes: &[u8]) -> Result<Gray, String> {
    let fail = |e: windows::core::Error| format!("Не удалось прочитать картинку: {}", e.message());
    let stream = InMemoryRandomAccessStream::new().map_err(fail)?;
    let writer = DataWriter::CreateDataWriter(&stream).map_err(fail)?;
    writer.WriteBytes(bytes).map_err(fail)?;
    writer.StoreAsync().map_err(fail)?.join().map_err(fail)?;
    writer.DetachStream().map_err(fail)?;
    stream.Seek(0).map_err(fail)?;
    let decoder = BitmapDecoder::CreateAsync(&stream).map_err(fail)?.join().map_err(fail)?;
    let (w, h) = (decoder.PixelWidth().map_err(fail)? as usize, decoder.PixelHeight().map_err(fail)? as usize);
    let bgra = decoder
        .GetPixelDataTransformedAsync(
            BitmapPixelFormat::Bgra8,
            BitmapAlphaMode::Ignore,
            &BitmapTransform::new().map_err(fail)?,
            ExifOrientationMode::IgnoreExifOrientation,
            ColorManagementMode::DoNotColorManage,
        )
        .map_err(fail)?
        .join()
        .map_err(fail)?
        .DetachPixelData()
        .map_err(fail)?;
    let gray = bgra.chunks_exact(4).map(|p| (0.11 * p[0] as f32 + 0.59 * p[1] as f32 + 0.30 * p[2] as f32).round() as u8).collect();
    Ok(Gray::new(gray, w, h))
}

/// Сообщение для процесса распознавания: верхние 45 % эталонной страницы модуля (шапка счёта и таблица).
fn selftest_message(module: &Module) -> Result<Vec<u8>, String> {
    let img = decode_gray(&module.read("selftest.jpg")?)?;
    let h = img.height * 45 / 100;
    let mut msg = Vec::with_capacity(8 + img.width * h);
    msg.extend((img.width as u32).to_le_bytes());
    msg.extend((h as u32).to_le_bytes());
    msg.extend(&img.data[..img.width * h]);
    Ok(msg)
}

fn text(page: &Page) -> Vec<char> {
    let lines: Vec<String> = page.lines.iter().map(|l| l.words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" ")).collect();
    lines.join("\n").chars().collect()
}

/// 1 − расстояние Левенштейна / длина большего текста.
pub fn similarity(a: &[char], b: &[char]) -> f64 {
    if a.is_empty() && b.is_empty() {
        return 1.0;
    }
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut cur = vec![0; b.len() + 1];
    for (i, ca) in a.iter().enumerate() {
        cur[0] = i + 1;
        for (j, cb) in b.iter().enumerate() {
            cur[j + 1] = (prev[j] + usize::from(ca != cb)).min(prev[j + 1] + 1).min(cur[j] + 1);
        }
        std::mem::swap(&mut prev, &mut cur);
    }
    1.0 - prev[b.len()] as f64 / a.len().max(b.len()) as f64
}

fn config(module: &Module, det: &str, rec: &str, device: Device) -> Config {
    Config { module: module.dir.clone(), det: det.into(), rec: rec.into(), device }
}

/// Время распознавания эталонной страницы на процессоре и её текст.
fn cpu_run(exe: &Path, module: &Module, msg: &[u8], det: &str, rec: &str) -> Result<(Page, u64), String> {
    let mut w = Worker::start(exe, config(module, det, rec, Device::Cpu { threads: 0 })).map_err(|f| f.message())?;
    let t = Instant::now();
    let page = w.call::<Page>(msg.to_vec(), CPU_PAGE_TIMEOUT).map_err(|f| f.message())?;
    Ok((page, t.elapsed().as_millis() as u64))
}

/// Проверить видеокарту. Err — проверка не состоялась (сломан сам модуль), результат не сохраняется.
pub fn run_check(exe: &Path, module: &Module, gpu: &Gpu) -> Result<Check, String> {
    let msg = selftest_message(module)?;
    let (reference, cpu_ms) = cpu_run(exe, module, &msg, "medium", "medium")?;
    let on_gpu = (|| -> Result<(Page, u64), String> {
        let mut w = Worker::start(exe, config(module, "medium", "medium", Device::Gpu { adapter: gpu.index })).map_err(|f| f.message())?;
        // Первый проход — прогрев: DirectML компилирует шейдеры.
        w.call::<Page>(msg.clone(), GPU_PAGE_TIMEOUT).map_err(|f| f.message())?;
        let t = Instant::now();
        let page = w.call::<Page>(msg.clone(), GPU_PAGE_TIMEOUT).map_err(|f| f.message())?;
        Ok((page, t.elapsed().as_millis() as u64))
    })();
    Ok(match on_gpu {
        Ok((page, gpu_ms)) => {
            let similarity = similarity(&text(&reference), &text(&page));
            Check { ok: similarity >= MIN_SIMILARITY, gpu_ms, cpu_ms, similarity, error: None, at: now() }
        }
        Err(e) => Check { ok: false, gpu_ms: 0, cpu_ms, similarity: 0.0, error: Some(e), at: now() },
    })
}

fn cache_path() -> Option<PathBuf> {
    ocr_module::user_location().and_then(|d| d.parent().map(|p| p.join("ocr-gpu.json")))
}

fn cache_key(gpu: &Gpu) -> String {
    format!("{}|{}", gpu.key, ocr_module::manifest().version)
}

fn read_cache() -> HashMap<String, Check> {
    cache_path().and_then(|p| std::fs::read(p).ok()).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

pub fn cached(gpu: &Gpu) -> Option<Check> {
    let check = read_cache().remove(&cache_key(gpu))?;
    let stale = !check.ok && now().saturating_sub(check.at) > RETRY_FAILED.as_secs();
    (!stale).then_some(check)
}

pub fn store(gpu: &Gpu, check: &Check) {
    let Some(path) = cache_path() else { return };
    let mut all = read_cache();
    all.insert(cache_key(gpu), check.clone());
    if let Ok(json) = serde_json::to_vec_pretty(&all) {
        let _ = std::fs::create_dir_all(path.parent().unwrap_or(Path::new(".")));
        let _ = std::fs::write(path, json);
    }
}

/// Проверенная видеокарта для распознавания: из сохранённого результата или после проверки.
pub fn usable_gpu(exe: &Path, module: &Module) -> Option<Gpu> {
    let gpu = ocr::gpus().into_iter().max_by_key(|g| g.vram_mb)?;
    let check = match cached(&gpu) {
        Some(c) => c,
        None => match run_check(exe, module, &gpu) {
            Ok(c) => {
                store(&gpu, &c);
                c
            }
            Err(e) => {
                eprintln!("самопроверка видеокарты не состоялась: {e}");
                return None;
            }
        },
    };
    check.usable().then_some(gpu)
}

/// Проверка из командной строки: все видеокарты, отчёт в файл и в Блокнот.
pub fn selftest_cli() -> i32 {
    let mut r = String::new();
    let exe = std::env::current_exe().unwrap_or_default();
    let caps = ocr::capabilities();
    let _ = writeln!(r, "PDF Free Editor {} — проверка распознавания", env!("CARGO_PKG_VERSION"));
    let _ = writeln!(r, "Процессор: {} потоков, память {} ГБ", caps.cpu_threads, caps.ram_mb.div_ceil(1024));
    let _ = writeln!(r, "Языки OCR Windows: {}", caps.languages.join(", "));
    let code = match ocr_module::find() {
        None => {
            let _ = writeln!(r, "\nМодуль точного распознавания не установлен. Искали в:");
            for l in ocr_module::locations() {
                let _ = writeln!(r, "  {}", l.display());
            }
            1
        }
        Some(module) => {
            let _ = writeln!(r, "Модуль: {} (версия {})\n", module.dir.display(), ocr_module::manifest().version);
            selftest_module(&exe, &module, &mut r)
        }
    };
    let path = cache_path().map(|p| p.with_file_name("ocr-selftest.txt")).unwrap_or_else(|| PathBuf::from("ocr-selftest.txt"));
    let _ = std::fs::write(&path, format!("\u{feff}{}", r.replace('\n', "\r\n")));
    println!("{r}
Отчёт: {}", path.display());
    // --no-open — только записать отчёт (для запуска из сценариев).
    if !std::env::args().any(|a| a == "--no-open") {
        let _ = std::process::Command::new("notepad.exe").arg(&path).spawn();
    }
    code
}

fn selftest_module(exe: &Path, module: &Module, r: &mut String) -> i32 {
    let msg = match selftest_message(module) {
        Ok(m) => m,
        Err(e) => {
            let _ = writeln!(r, "ОШИБКА: {e}");
            return 1;
        }
    };
    for (det, rec, name) in [("small", "tiny", "быстрые модели"), ("medium", "medium", "точные модели")] {
        match cpu_run(exe, module, &msg, det, rec) {
            Ok((page, ms)) => {
                let _ = writeln!(r, "Процессор, {name}: {ms} мс на эталонной странице, строк {}", page.lines.len());
            }
            Err(e) => {
                let _ = writeln!(r, "Процессор, {name}: ОШИБКА {e}");
                return 1;
            }
        }
    }
    let gpus = ocr::gpus();
    if gpus.is_empty() {
        let _ = writeln!(r, "\nВидеокарт с DirectX 12 нет — распознавание на процессоре.");
    }
    for gpu in &gpus {
        let _ = write!(r, "\nВидеокарта «{}», драйвер {}, своя память {} МБ:\n  ", gpu.name, gpu.driver, gpu.vram_mb);
        match run_check(exe, module, gpu) {
            Ok(c) => {
                store(gpu, &c);
                match &c.error {
                    Some(e) => {
                        let _ = writeln!(r, "не работает: {e}");
                    }
                    None => {
                        let _ = writeln!(
                            r,
                            "совпадение с процессором {:.1} %, {} мс (процессор {} мс) — {}",
                            c.similarity * 100.0,
                            c.gpu_ms,
                            c.cpu_ms,
                            if c.usable() { "будет использоваться" } else if c.ok { "медленнее процессора, не используется" } else { "ошибки в тексте, не используется" }
                        );
                    }
                }
            }
            Err(e) => {
                let _ = writeln!(r, "проверка не состоялась: {e}");
            }
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn similarity_counts_edits() {
        let s = |a: &str, b: &str| similarity(&a.chars().collect::<Vec<_>>(), &b.chars().collect::<Vec<_>>());
        assert_eq!(s("", ""), 1.0);
        assert_eq!(s("счёт", "счёт"), 1.0);
        assert_eq!(s("счёт", "счет"), 0.75);
        assert_eq!(s("abc", ""), 0.0);
    }

    #[test]
    fn usable_only_when_correct_and_not_slower() {
        let c = |ok, gpu_ms, cpu_ms| Check { ok, gpu_ms, cpu_ms, similarity: 1.0, error: None, at: 0 };
        assert!(c(true, 500, 4000).usable());
        assert!(!c(true, 5000, 4000).usable());
        assert!(!c(false, 500, 4000).usable());
    }

    /// Самопроверка первой видеокарты. OCR_WORKER_EXE, OCR_MODULE.
    #[test]
    #[ignore]
    fn checks_real_gpu() {
        let exe = PathBuf::from(std::env::var("OCR_WORKER_EXE").unwrap());
        let module = Module { dir: std::env::var("OCR_MODULE").unwrap().into() };
        let gpu = ocr::gpus().into_iter().max_by_key(|g| g.vram_mb).expect("видеокарта");
        let check = run_check(&exe, &module, &gpu).unwrap();
        println!("{} ({}): {check:?}", gpu.name, gpu.key);
        assert!(check.ok, "{check:?}");
    }
}
