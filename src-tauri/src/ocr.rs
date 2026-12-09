//! Распознавание текста встроенным OCR Windows (Windows.Media.Ocr) и сведения о железе
//! для выбора способа распознавания.

use serde::{Deserialize, Serialize};
use windows::core::HSTRING;
use windows::Globalization::Language;
use windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
use windows::Media::Ocr::OcrEngine;
use windows::Security::Cryptography::CryptographicBuffer;
use windows::core::Interface;
use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIDevice, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE};
use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

/// Слово: текст и прямоугольник в пикселях изображения.
#[derive(Serialize, Deserialize, Debug)]
pub struct Word {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct Line {
    pub words: Vec<Word>,
}

#[derive(Serialize, Deserialize, Debug)]
pub struct Page {
    /// Угол перекоса текста в градусах, если OCR его определил.
    pub angle: Option<f64>,
    pub lines: Vec<Line>,
    /// Чем распознано, для подписи в программе.
    #[serde(default)]
    pub engine: String,
}

#[derive(Serialize, Debug)]
pub struct Gpu {
    /// Номер адаптера в DXGI (его же ждёт DirectML).
    pub index: u32,
    pub name: String,
    /// "nvidia", "amd", "intel" или "other".
    pub vendor: String,
    pub vram_mb: u64,
    /// Версия драйвера, например "32.0.15.6094".
    pub driver: String,
    /// Модель видеокарты и драйвер: результат самопроверки действителен, пока они те же.
    pub key: String,
}

#[derive(Serialize, Debug)]
pub struct Capabilities {
    /// Языки встроенного OCR Windows, например ["en-US", "ru"].
    pub languages: Vec<String>,
    pub gpus: Vec<Gpu>,
    pub cpu_threads: usize,
    pub ram_mb: u64,
    /// Папка установленного модуля точного распознавания (PP-OCRv6).
    pub module: Option<String>,
    /// Размер архива модуля для скачивания; None — скачать нельзя (только из файла).
    pub module_download_mb: Option<u64>,
}

pub fn languages() -> Vec<String> {
    let Ok(list) = OcrEngine::AvailableRecognizerLanguages() else {
        return Vec::new();
    };
    let count = list.Size().unwrap_or(0);
    (0..count)
        .filter_map(|i| list.GetAt(i).ok())
        .filter_map(|lang| lang.LanguageTag().ok())
        .map(|tag| tag.to_string())
        .collect()
}

/// Видеокарты через DXGI: в отличие от WMI, он показывает память больше 4 ГБ.
pub fn gpus() -> Vec<Gpu> {
    let mut out = Vec::new();
    let Ok(factory) = (unsafe { CreateDXGIFactory1::<IDXGIFactory1>() }) else {
        return out;
    };
    for i in 0.. {
        let Ok(adapter) = (unsafe { factory.EnumAdapters1(i) }) else {
            break;
        };
        let Ok(desc) = (unsafe { adapter.GetDesc1() }) else {
            continue;
        };
        if desc.Flags & (DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32) != 0 {
            continue;
        }
        let len = desc.Description.iter().position(|&c| c == 0).unwrap_or(desc.Description.len());
        let vendor = match desc.VendorId {
            0x10DE => "nvidia",
            0x1002 => "amd",
            0x8086 => "intel",
            _ => "other",
        };
        // Версия пользовательской части драйвера: четыре числа по 16 бит.
        let driver = unsafe { adapter.CheckInterfaceSupport(&IDXGIDevice::IID) }
            .map(|v| format!("{}.{}.{}.{}", (v >> 48) & 0xffff, (v >> 32) & 0xffff, (v >> 16) & 0xffff, v & 0xffff))
            .unwrap_or_default();
        out.push(Gpu {
            index: i,
            key: format!("{:04x}:{:04x}:{driver}", desc.VendorId, desc.DeviceId),
            driver,
            name: String::from_utf16_lossy(&desc.Description[..len]).trim().to_string(),
            vendor: vendor.into(),
            vram_mb: (desc.DedicatedVideoMemory as u64) / (1024 * 1024),
        });
    }
    out
}

fn ram_mb() -> u64 {
    let mut status = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    match unsafe { GlobalMemoryStatusEx(&mut status) } {
        Ok(()) => status.ullTotalPhys / (1024 * 1024),
        Err(_) => 0,
    }
}

pub fn capabilities() -> Capabilities {
    Capabilities {
        languages: languages(),
        gpus: gpus(),
        cpu_threads: std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1),
        ram_mb: ram_mb(),
        module: crate::ocr_module::find().map(|m| m.dir.display().to_string()),
        module_download_mb: crate::ocr_module::manifest()
            .url
            .as_ref()
            .map(|_| crate::ocr_module::manifest().zip_size.unwrap_or(0).div_ceil(1 << 20)),
    }
}

fn engine(lang: &str) -> Result<OcrEngine, String> {
    let missing = || {
        format!("В Windows не установлено распознавание текста для языка «{lang}». Его можно добавить в Параметры → Время и язык → Язык и регион.")
    };
    let language = Language::CreateLanguage(&HSTRING::from(lang)).map_err(|_| missing())?;
    OcrEngine::TryCreateFromLanguage(&language).map_err(|_| missing())
}

pub fn recognize_bitmap(bitmap: &SoftwareBitmap, lang: &str) -> Result<Page, String> {
    let fail = |e: windows::core::Error| format!("Ошибка распознавания: {}", e.message());
    let engine = engine(lang)?;
    let result = engine.RecognizeAsync(bitmap).map_err(fail)?.join().map_err(fail)?;
    let angle = result.TextAngle().and_then(|a| a.Value()).ok();
    let ocr_lines = result.Lines().map_err(fail)?;
    let mut lines = Vec::new();
    for i in 0..ocr_lines.Size().map_err(fail)? {
        let line = ocr_lines.GetAt(i).map_err(fail)?;
        let ocr_words = line.Words().map_err(fail)?;
        let mut words = Vec::new();
        for j in 0..ocr_words.Size().map_err(fail)? {
            let word = ocr_words.GetAt(j).map_err(fail)?;
            let r = word.BoundingRect().map_err(fail)?;
            words.push(Word {
                text: word.Text().map_err(fail)?.to_string(),
                x: r.X as f64,
                y: r.Y as f64,
                w: r.Width as f64,
                h: r.Height as f64,
            });
        }
        if !words.is_empty() {
            lines.push(Line { words });
        }
    }
    Ok(Page { angle, lines, engine: "Windows".into() })
}

/// Распознать изображение в оттенках серого (1 байт на пиксель, без выравнивания строк).
pub fn recognize(gray: &[u8], width: u32, height: u32, lang: &str) -> Result<Page, String> {
    if width == 0 || height == 0 || gray.len() != width as usize * height as usize {
        return Err("Неверный размер изображения для распознавания.".into());
    }
    let max = OcrEngine::MaxImageDimension().unwrap_or(10000);
    if width > max || height > max {
        return Err(format!("Изображение слишком большое для распознавания (больше {max} точек)."));
    }
    let fail = |e: windows::core::Error| format!("Ошибка подготовки изображения: {}", e.message());
    let buffer = CryptographicBuffer::CreateFromByteArray(gray).map_err(fail)?;
    let bitmap = SoftwareBitmap::CreateCopyFromBuffer(&buffer, BitmapPixelFormat::Gray8, width as i32, height as i32)
        .map_err(fail)?;
    recognize_bitmap(&bitmap, lang)
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Graphics::Imaging::{
        BitmapAlphaMode, BitmapDecoder, BitmapTransform, ColorManagementMode, ExifOrientationMode,
    };
    use windows::Storage::Streams::{DataWriter, InMemoryRandomAccessStream};

    /// JPEG → серые пиксели (как их готовит программа) + ширина и высота.
    fn decode_gray(bytes: &[u8]) -> (Vec<u8>, u32, u32) {
        let stream = InMemoryRandomAccessStream::new().unwrap();
        let writer = DataWriter::CreateDataWriter(&stream).unwrap();
        writer.WriteBytes(bytes).unwrap();
        writer.StoreAsync().unwrap().join().unwrap();
        writer.DetachStream().unwrap();
        stream.Seek(0).unwrap();
        let decoder = BitmapDecoder::CreateAsync(&stream).unwrap().join().unwrap();
        let (w, h) = (decoder.PixelWidth().unwrap(), decoder.PixelHeight().unwrap());
        let bgra = decoder
            .GetPixelDataTransformedAsync(
                BitmapPixelFormat::Bgra8,
                BitmapAlphaMode::Ignore,
                &BitmapTransform::new().unwrap(),
                ExifOrientationMode::IgnoreExifOrientation,
                ColorManagementMode::DoNotColorManage,
            )
            .unwrap()
            .join()
            .unwrap()
            .DetachPixelData()
            .unwrap();
        let gray = bgra.chunks_exact(4).map(|p| p[1]).collect();
        (gray, w, h)
    }

    fn text(page: &Page) -> String {
        page.lines
            .iter()
            .map(|l| l.words.iter().map(|w| w.text.as_str()).collect::<Vec<_>>().join(" "))
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn capabilities_report_languages_and_hardware() {
        let caps = capabilities();
        println!("{caps:?}");
        assert!(caps.cpu_threads >= 1);
        assert!(caps.ram_mb > 0);
    }

    #[test]
    fn blank_gray_image_has_no_text() {
        let gray = vec![255u8; 400 * 300];
        let page = recognize(&gray, 400, 300, "ru").expect("распознавание пустого листа");
        assert!(page.lines.is_empty());
    }

    #[test]
    fn rejects_wrong_buffer_size() {
        assert!(recognize(&[0u8; 10], 400, 300, "ru").is_err());
    }

    /// Эксперимент: OCR_RAW=файл серых пикселей, OCR_W, OCR_H → JSON результата в OCR_OUT.
    #[test]
    #[ignore]
    fn recognize_raw_file() {
        let raw = std::fs::read(std::env::var("OCR_RAW").unwrap()).unwrap();
        let w: u32 = std::env::var("OCR_W").unwrap().parse().unwrap();
        let h: u32 = std::env::var("OCR_H").unwrap().parse().unwrap();
        let page = recognize(&raw, w, h, "ru").unwrap();
        std::fs::write(std::env::var("OCR_OUT").unwrap(), serde_json::to_string(&page).unwrap()).unwrap();
    }

    #[test]
    fn recognizes_russian_scan() {
        let jpeg = std::fs::read(concat!(env!("CARGO_MANIFEST_DIR"), "/../tests/fixtures/scan-invoice.jpg")).unwrap();
        let (gray, w, h) = decode_gray(&jpeg);
        let start = std::time::Instant::now();
        let page = recognize(&gray, w, h, "ru").unwrap();
        let all = text(&page);
        println!("{} ms, angle {:?}\n{all}", start.elapsed().as_millis(), page.angle);
        for expected in ["Счёт на оплату", "7701234567", "131 400,00", "Покупатель"] {
            assert!(all.contains(expected), "нет «{expected}»");
        }
        // Образец ответа OCR для тестов TypeScript: OCR_FIXTURE_OUT=путь cargo test
        if let Ok(path) = std::env::var("OCR_FIXTURE_OUT") {
            std::fs::write(path, serde_json::to_string_pretty(&page).unwrap()).unwrap();
        }
    }
}
