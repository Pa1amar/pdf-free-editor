//! Распознавание PP-OCRv6 через ONNX Runtime из модуля распознавания: на видеокарте (DirectML)
//! или процессоре. Работает только в отдельном процессе (см. ocr_worker.rs).

use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

use ort::environment::Environment;
use ort::ep;
use ort::session::Session;
use ort::value::Tensor;
use windows::core::HSTRING;
use windows::Win32::System::LibraryLoader::LoadLibraryW;

use crate::ocr::{Line, Page, Word};
use crate::ocr_module::Module;
use crate::ppocr::{self, Gray, RecText};

/// Строки с уверенностью ниже — шум (text_score в RapidOCR).
const MIN_LINE_SCORE: f32 = 0.5;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Device {
    /// 0 потоков — сколько выберет ONNX Runtime (по числу ядер).
    Cpu { threads: usize },
    /// Номер адаптера DXGI.
    Gpu { adapter: u32 },
}

pub struct Engine {
    det: Session,
    rec: Session,
    chars: Vec<char>,
}

fn err(e: impl std::fmt::Display) -> String {
    format!("Ошибка модуля распознавания: {e}")
}

/// ONNX Runtime загружается один раз на процесс, строго из папки модуля и после сверки хешей.
fn environment(module: &Module, device: Device) -> Result<&'static Environment, String> {
    static ENV: OnceLock<Environment> = OnceLock::new();
    if let Some(env) = ENV.get() {
        return Ok(env);
    }
    if matches!(device, Device::Gpu { .. }) {
        // onnxruntime.dll ищет DirectML.dll по имени: без предзагрузки по полному пути
        // подхватилась бы старая библиотека из System32.
        let dml = module.library("DirectML.dll")?;
        unsafe { LoadLibraryW(&HSTRING::from(dml.as_os_str())) }.map_err(err)?;
    }
    let env = ort::init_from(module.library("onnxruntime.dll")?).map_err(err)?.with_name("pdf-free-editor-ocr").build().map_err(err)?;
    Ok(ENV.get_or_init(|| env))
}

fn session(env: &Environment, model: &[u8], device: Device) -> Result<Session, String> {
    let builder = Session::builder(env).map_err(err)?;
    let builder = match device {
        Device::Cpu { threads: 0 } => builder,
        Device::Cpu { threads } => builder.with_intra_threads(threads).map_err(err)?,
        // DirectML требует последовательного выполнения и без шаблонов памяти.
        Device::Gpu { adapter } => builder
            .with_parallel_execution(false)
            .map_err(err)?
            .with_memory_pattern(false)
            .map_err(err)?
            .with_execution_providers([ep::DirectML::default().with_device_id(adapter as i32).build().error_on_failure()])
            .map_err(err)?,
    };
    let mut builder = builder;
    builder.commit_from_memory(model).map_err(err)
}

/// Символы распознавателя: пустой символ CTC, словарь из chars.txt, пробел.
fn load_chars(module: &Module) -> Result<Vec<char>, String> {
    let text = String::from_utf8(module.read("chars.txt")?).map_err(err)?;
    let mut chars = vec!['\0'];
    chars.extend(text.split('\n').filter_map(|l| l.chars().next()));
    chars.push(' ');
    Ok(chars)
}

impl Engine {
    /// `det`, `rec` — имена моделей в модуле, например "medium" и "tiny".
    pub fn load(module: &Module, det: &str, rec: &str, device: Device) -> Result<Self, String> {
        let env = environment(module, device)?;
        Ok(Self {
            det: session(env, &module.read(&format!("det-{det}.onnx"))?, device)?,
            rec: session(env, &module.read(&format!("rec-{rec}.onnx"))?, device)?,
            chars: load_chars(module)?,
        })
    }

    pub fn recognize(&mut self, img: &Gray) -> Result<Page, String> {
        let quads = self.detect(img)?;
        let crops: Vec<(Gray, bool)> = quads.iter().map(|q| ppocr::crop_line(img, q)).collect();
        let texts = self.read_lines(&crops)?;
        let mut lines = Vec::new();
        for ((q, (crop, rotated)), (rec, steps, tensor_w, line_w)) in quads.iter().zip(&crops).zip(texts) {
            if rec.score < MIN_LINE_SCORE {
                continue;
            }
            let words: Vec<Word> = ppocr::words(&rec, steps, tensor_w, line_w, crop.width, q, *rotated)
                .into_iter()
                .map(|(text, [x, y, w, h])| Word { text, x: x as f64, y: y as f64, w: w as f64, h: h as f64 })
                .collect();
            if !words.is_empty() {
                lines.push(Line { words });
            }
        }
        Ok(Page { angle: None, lines, engine: String::new() })
    }

    fn detect(&mut self, img: &Gray) -> Result<Vec<ppocr::Quad>, String> {
        let (input, dw, dh) = ppocr::det_input(img);
        let tensor = Tensor::from_array(([1usize, 3, dh, dw], input)).map_err(err)?;
        let out = self.det.run(ort::inputs![tensor]).map_err(err)?;
        let (shape, pred) = out[0].try_extract_tensor::<f32>().map_err(err)?;
        if shape.len() != 4 || shape[2] as usize != dh || shape[3] as usize != dw {
            return Err(err(format!("неожиданный ответ детектора {shape:?}")));
        }
        Ok(ppocr::db_boxes(pred, dw, dh, img.width, img.height, &ppocr::DB))
    }

    /// Для каждой строки: текст, число столбцов CTC, ширина входа и ширина изображения строки в нём.
    fn read_lines(&mut self, crops: &[(Gray, bool)]) -> Result<Vec<(RecText, usize, usize, usize)>, String> {
        let ratio = |i: usize| crops[i].0.width as f32 / crops[i].0.height as f32;
        let mut order: Vec<usize> = (0..crops.len()).collect();
        order.sort_by(|&a, &b| ratio(a).total_cmp(&ratio(b)));
        let mut out: Vec<Option<(RecText, usize, usize, usize)>> = (0..crops.len()).map(|_| None).collect();
        for chunk in order.chunks(ppocr::REC_BATCH) {
            let lines: Vec<&Gray> = chunk.iter().map(|&i| &crops[i].0).collect();
            let (input, w, widths) = ppocr::rec_input(&lines);
            let tensor = Tensor::from_array(([lines.len(), 3, ppocr::REC_HEIGHT, w], input)).map_err(err)?;
            let result = self.rec.run(ort::inputs![tensor]).map_err(err)?;
            let (shape, probs) = result[0].try_extract_tensor::<f32>().map_err(err)?;
            let (steps, classes) = (shape[1] as usize, shape[2] as usize);
            if classes != self.chars.len() {
                return Err(err(format!("словарь на {} символов, а распознаватель выдаёт {classes}", self.chars.len())));
            }
            for (k, &i) in chunk.iter().enumerate() {
                let rec = ppocr::ctc_decode(&probs[k * steps * classes..(k + 1) * steps * classes], steps, classes, &self.chars);
                out[i] = Some((rec, steps, w, widths[k]));
            }
        }
        Ok(out.into_iter().map(|r| r.expect("каждая строка распознана")).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    /// Стенд: OCR_MODULE=папка модуля, OCR_BENCH_IN=папка с картинками, OCR_BENCH_OUT=куда писать JSON,
    /// OCR_DEVICE=cpu|gpu, OCR_DET/OCR_REC=имена моделей.
    #[test]
    #[ignore]
    fn bench_folder() {
        let var = |k: &str, d: &str| std::env::var(k).unwrap_or_else(|_| d.to_string());
        let module = Module { dir: std::env::var("OCR_MODULE").unwrap().into() };
        let device = if var("OCR_DEVICE", "gpu") == "cpu" { Device::Cpu { threads: 0 } } else { Device::Gpu { adapter: 0 } };
        let mut engine = Engine::load(&module, &var("OCR_DET", "medium"), &var("OCR_REC", "medium"), device).unwrap();
        let out = std::path::PathBuf::from(std::env::var("OCR_BENCH_OUT").unwrap());
        std::fs::create_dir_all(&out).unwrap();
        let mut files: Vec<_> = std::fs::read_dir(std::env::var("OCR_BENCH_IN").unwrap()).unwrap().map(|e| e.unwrap().path()).collect();
        files.sort();
        for f in files {
            let target = out.join(format!("{}.json", f.file_stem().unwrap().to_string_lossy()));
            if target.exists() {
                continue;
            }
            let img = crate::ocr_gpu::decode_gray(&std::fs::read(&f).unwrap()).unwrap();
            let t = std::time::Instant::now();
            let page = engine.recognize(&img).unwrap();
            let ms = t.elapsed().as_secs_f64() * 1000.0;
            let lines: Vec<_> = page
                .lines
                .iter()
                .map(|l| {
                    let x0 = l.words.iter().map(|w| w.x).fold(f64::MAX, f64::min);
                    let y0 = l.words.iter().map(|w| w.y).fold(f64::MAX, f64::min);
                    let x1 = l.words.iter().map(|w| w.x + w.w).fold(f64::MIN, f64::max);
                    let y1 = l.words.iter().map(|w| w.y + w.h).fold(f64::MIN, f64::max);
                    serde_json::json!({ "text": l.words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" "), "box": [x0, y0, x1, y1] })
                })
                .collect();
            std::fs::write(&target, serde_json::json!({ "lines": lines, "ms": ms }).to_string()).unwrap();
            println!("{} {ms:.0} мс, строк {}", f.display(), page.lines.len());
        }
    }
}
