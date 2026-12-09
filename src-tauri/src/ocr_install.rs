//! Установка модуля распознавания в папку пользователя: из zip-архива (для компьютеров без
//! интернета) или скачиванием из выпуска на GitHub с докачкой. Каждый файл сверяется с хешем
//! из программы во временной папке; программа увидит модуль только целиком и проверенным.

use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::Serialize;
use windows::core::{Interface, HSTRING};
use windows::Foundation::Uri;
use windows::Storage::Streams::{DataReader, InputStreamOptions};
use windows::Web::Http::Filters::{HttpBaseProtocolFilter, HttpCacheReadBehavior, HttpCacheWriteBehavior};
use windows::Web::Http::{HttpClient, HttpCompletionOption, HttpMethod, HttpRequestMessage, HttpStatusCode};

use windows_future::{AsyncStatus, IAsyncInfo};

use crate::ocr_module::{self, manifest};

pub const CANCELLED: &str = "Установка модуля остановлена.";
/// Сеть молчит дольше — считаем соединение оборванным.
const STALL: Duration = Duration::from_secs(60);
/// Порция чтения: при скорости ниже 4 КБ/с её ожидание превысит STALL.
const CHUNK: u32 = 256 << 10;

#[derive(Serialize, Clone)]
#[serde(tag = "stage", rename_all = "lowercase")]
pub enum Progress {
    Download { done: u64, total: u64 },
    Install { done: u64, total: u64 },
}

fn io_err(what: &str, e: impl std::fmt::Display) -> String {
    format!("{what}: {e}")
}

fn stop(cancel: &AtomicBool) -> Result<(), String> {
    if cancel.load(Ordering::Relaxed) { Err(CANCELLED.into()) } else { Ok(()) }
}

/// Имя файла в архиве без папок (архив могли переупаковать с вложенной папкой).
fn base_name(entry: &str) -> &str {
    entry.rsplit(['/', '\\']).next().unwrap_or(entry)
}

/// Установить модуль из zip-архива в папку пользователя. Возвращает папку модуля.
pub fn install_zip(zip: &Path, progress: &dyn Fn(Progress), cancel: &AtomicBool) -> Result<PathBuf, String> {
    let target = ocr_module::user_location().ok_or("Не найдена папка пользователя (LOCALAPPDATA).")?;
    let base = target.parent().expect("папка программы").to_path_buf();
    fs::create_dir_all(&base).map_err(|e| io_err("Не удалось создать папку модуля", e))?;
    let tmp = base.join(format!("{}.new-{}", ocr_module::DIR_NAME, std::process::id()));
    let _ = fs::remove_dir_all(&tmp);
    let result = unpack(zip, &tmp, progress, cancel).and_then(|_| replace(&tmp, &target, &base));
    if result.is_err() {
        let _ = fs::remove_dir_all(&tmp);
    }
    result.map(|_| target)
}

fn unpack(zip: &Path, dir: &Path, progress: &dyn Fn(Progress), cancel: &AtomicBool) -> Result<(), String> {
    let file = File::open(zip).map_err(|e| io_err(&format!("Не удалось открыть {}", zip.display()), e))?;
    let mut archive = zip::ZipArchive::new(BufReader::new(file))
        .map_err(|e| io_err("Это не архив модуля распознавания или он повреждён", e))?;
    let names: Vec<String> = archive.file_names().filter_map(Result::ok).map(|n| n.into_owned()).collect();
    // Имя записи с «\» вместо «/» (так пишут некоторые архиваторы) — та же запись.
    let key = |n: &str| n.replace('\\', "/").to_lowercase();
    fs::create_dir_all(dir.join("LICENSES")).map_err(|e| io_err("Не удалось создать папку", e))?;

    let total: u64 = manifest().files.iter().map(|f| f.size).sum();
    let mut done = 0;
    for f in &manifest().files {
        stop(cancel)?;
        let name = names
            .iter()
            .find(|n| base_name(n).eq_ignore_ascii_case(&f.name) && !key(n).contains("licenses/"))
            .ok_or_else(|| format!("В архиве нет файла {}. Нужен архив модуля версии {}.", f.name, manifest().version))?;
        let mut entry = archive.by_name(name).map_err(|e| io_err(&f.name, e))?;
        if entry.size() != f.size {
            return Err(format!("Архив от другой версии модуля (файл {}). Нужна версия {}.", f.name, manifest().version));
        }
        let mut data = Vec::with_capacity(f.size as usize);
        entry.read_to_end(&mut data).map_err(|e| io_err(&format!("Архив повреждён ({})", f.name), e))?;
        ocr_module::check(&f.name, &data)?;
        fs::write(dir.join(&f.name), &data).map_err(|e| io_err(&format!("Не удалось записать {}", f.name), e))?;
        done += f.size;
        progress(Progress::Install { done, total });
    }
    // Лицензии сторонних компонентов — небольшие текстовые файлы из папки LICENSES архива.
    for n in names.iter().filter(|n| key(n).contains("licenses/") && !key(n).ends_with('/')) {
        let mut entry = archive.by_name(n).map_err(|e| io_err(n, e))?;
        let file = base_name(n);
        let safe = !file.is_empty() && file.chars().all(|c| c.is_ascii_alphanumeric() || "._- ".contains(c));
        if safe && entry.size() < 4 << 20 {
            let mut data = Vec::new();
            entry.read_to_end(&mut data).map_err(|e| io_err(n, e))?;
            fs::write(dir.join("LICENSES").join(file), data).map_err(|e| io_err(n, e))?;
        }
    }
    fs::write(dir.join("manifest.json"), include_str!("../ocr-module.json")).map_err(|e| io_err("manifest.json", e))
}

/// Заменить старый модуль новым двумя переименованиями: модуль никогда не бывает наполовину обновлён.
fn replace(new: &Path, target: &Path, base: &Path) -> Result<(), String> {
    let old = base.join(format!("{}.old-{}", ocr_module::DIR_NAME, std::process::id()));
    let had_old = target.exists();
    if had_old {
        fs::rename(target, &old).map_err(|_| {
            "Модуль распознавания сейчас используется другим окном PDF Free Editor. Закройте его и повторите.".to_string()
        })?;
    }
    if let Err(e) = fs::rename(new, target) {
        if had_old {
            let _ = fs::rename(&old, target);
        }
        return Err(io_err("Не удалось установить модуль", e));
    }
    if had_old {
        let _ = fs::remove_dir_all(&old);
    }
    Ok(())
}

// ---------------------------------------------------------------- скачивание

/// Дождаться асинхронной операции WinRT, но не дольше STALL и с возможностью отмены.
fn wait<R>(info: IAsyncInfo, results: impl FnOnce() -> windows::core::Result<R>, cancel: &AtomicBool) -> Result<R, String> {
    let start = Instant::now();
    let mut pause = 0;
    loop {
        match info.Status().map_err(|e| e.message())? {
            AsyncStatus::Started => {
                if cancel.load(Ordering::Relaxed) || start.elapsed() > STALL {
                    let _ = info.Cancel();
                    stop(cancel)?;
                    return Err("Сервер не отвечает. Повторите позже — скачивание продолжится с места остановки.".into());
                }
                // Быстрые операции ждём мелкими паузами, медленные — не чаще 50 раз в секунду.
                std::thread::sleep(Duration::from_millis(pause));
                pause = (pause * 2 + 1).min(20);
            }
            AsyncStatus::Completed => return results().map_err(|e| e.message()),
            _ => {
                let code = info.ErrorCode().map(|c| windows::core::Error::from_hresult(c).message()).unwrap_or_default();
                return Err(format!(
                    "Нет связи с сервером загрузки ({code}). Если на компьютере нет интернета, скачайте архив модуля на другом компьютере и установите его кнопкой «Установить из файла»."
                ));
            }
        }
    }
}

/// Скачать `url` в файл `part`, дописывая к уже скачанному.
pub fn download(url: &str, part: &Path, progress: &dyn Fn(Progress), cancel: &AtomicBool) -> Result<(), String> {
    let have = fs::metadata(part).map(|m| m.len()).unwrap_or(0);
    let win = |e: windows::core::Error| e.message();

    let filter = HttpBaseProtocolFilter::new().map_err(win)?;
    // Без системного кэша: иначе 150 МБ осели бы второй копией в кэше Windows.
    let cache = filter.CacheControl().map_err(win)?;
    cache.SetReadBehavior(HttpCacheReadBehavior::NoCache).map_err(win)?;
    cache.SetWriteBehavior(HttpCacheWriteBehavior::NoCache).map_err(win)?;
    let client = HttpClient::Create(&filter).map_err(win)?;
    let request = HttpRequestMessage::Create(&HttpMethod::Get().map_err(win)?, &Uri::CreateUri(&HSTRING::from(url)).map_err(win)?).map_err(win)?;
    if have > 0 {
        let range = HSTRING::from(format!("bytes={have}-"));
        request.Headers().map_err(win)?.Append(&HSTRING::from("Range"), &range).map_err(win)?;
    }
    let op = client.SendRequestWithOptionAsync(&request, HttpCompletionOption::ResponseHeadersRead).map_err(win)?;
    let response = wait(op.cast().map_err(win)?, || op.GetResults(), cancel)?;
    let status = response.StatusCode().map_err(win)?;
    let (mut done, append) = match status {
        HttpStatusCode::PartialContent => (have, true),
        HttpStatusCode::Ok => (0, false),
        // Уже скачано целиком.
        HttpStatusCode::RequestedRangeNotSatisfiable if have > 0 => return Ok(()),
        _ => return Err(format!("Сервер загрузки ответил ошибкой {}.", status.0)),
    };
    let content = response.Content().map_err(win)?;
    let length = content.Headers().and_then(|h| h.ContentLength()).and_then(|l| l.Value()).ok();
    let total = length.map(|l| l + done).unwrap_or(0);

    let mut file = OpenOptions::new()
        .create(true)
        .write(true)
        .append(append)
        .truncate(!append)
        .open(part)
        .map_err(|e| io_err("Не удалось записать скачиваемый файл", e))?;
    let op = content.ReadAsInputStreamAsync().map_err(win)?;
    let stream = wait(op.cast().map_err(win)?, || op.GetResults(), cancel)?;
    let reader = DataReader::CreateDataReader(&stream).map_err(win)?;
    // Порция целиком (или до конца файла): меньше переключений, чем с Partial.
    reader.SetInputStreamOptions(InputStreamOptions::None).map_err(win)?;
    let mut buf = Vec::new();
    loop {
        let op = reader.LoadAsync(CHUNK).map_err(win)?;
        let n = wait(op.cast().map_err(win)?, || op.GetResults(), cancel)?;
        if n == 0 {
            break;
        }
        buf.resize(n as usize, 0);
        reader.ReadBytes(&mut buf).map_err(win)?;
        file.write_all(&buf).map_err(|e| io_err("Не удалось записать скачиваемый файл", e))?;
        done += n as u64;
        progress(Progress::Download { done, total });
        stop(cancel)?;
    }
    file.sync_all().map_err(|e| io_err("Не удалось записать скачиваемый файл", e))?;
    if total != 0 && done != total {
        return Err("Скачивание прервалось. Повторите — оно продолжится с места остановки.".into());
    }
    Ok(())
}

/// Скачать архив модуля и установить его. Недокачанный архив остаётся для докачки.
pub fn download_and_install(progress: &dyn Fn(Progress), cancel: &AtomicBool) -> Result<PathBuf, String> {
    let url = manifest().url.as_deref().ok_or("Для этой версии программы модуль не опубликован.")?;
    let base = ocr_module::user_location()
        .and_then(|t| t.parent().map(Path::to_path_buf))
        .ok_or("Не найдена папка пользователя (LOCALAPPDATA).")?;
    fs::create_dir_all(&base).map_err(|e| io_err("Не удалось создать папку модуля", e))?;
    let part = base.join(format!("ocr-module-{}.zip.part", manifest().version));
    download(url, &part, progress, cancel)?;
    match install_zip(&part, progress, cancel) {
        Ok(dir) => {
            let _ = fs::remove_file(&part);
            Ok(dir)
        }
        Err(e) if e != CANCELLED => {
            // Испорченный архив не докачать — в следующий раз скачаем заново.
            let _ = fs::remove_file(&part);
            Err(e)
        }
        Err(e) => Err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archive_names_without_folders() {
        assert_eq!(base_name("pdf-free-editor-ocr/det-small.onnx"), "det-small.onnx");
        assert_eq!(base_name("rec-tiny.onnx"), "rec-tiny.onnx");
        assert_eq!(base_name(r"x\LICENSES\a.txt"), "a.txt");
    }

    /// Скачивание с обрывом и докачкой: DL_URL — файл, DL_SHA256 — его хеш.
    #[test]
    #[ignore]
    fn download_resumes_after_cancel() {
        let url = std::env::var("DL_URL").unwrap();
        let part = std::env::temp_dir().join("pfe-dl-test.part");
        let _ = fs::remove_file(&part);
        let cancel = AtomicBool::new(false);
        let stop_at = |p: Progress| {
            if let Progress::Download { done, .. } = p {
                if done > 2 << 20 {
                    cancel.store(true, Ordering::Relaxed);
                }
            }
        };
        assert_eq!(download(&url, &part, &stop_at, &cancel).unwrap_err(), CANCELLED);
        let first = fs::metadata(&part).unwrap().len();
        cancel.store(false, Ordering::Relaxed);
        let last = std::cell::Cell::new((0, 0));
        download(&url, &part, &|p| if let Progress::Download { done, total } = p { last.set((done, total)) }, &cancel).unwrap();
        let data = fs::read(&part).unwrap();
        println!("до обрыва {first} байт, после докачки {:?}, итог {}", last.get(), data.len());
        assert!(first > 0 && (first as usize) < data.len());
        assert_eq!(ocr_module::sha256(&data), std::env::var("DL_SHA256").unwrap());
        // Повторный вызов на целом файле ничего не портит.
        download(&url, &part, &|_| {}, &cancel).unwrap();
        assert_eq!(fs::read(&part).unwrap(), data);
        let _ = fs::remove_file(&part);
    }

    /// Собрать архив из папки модуля разработки, установить и проверить отказ на подменённом файле.
    /// OCR_MODULE — папка модуля. Пишет в %LOCALAPPDATA%\PDF Free Editor\ocr.
    #[test]
    #[ignore]
    fn installs_from_zip_and_rejects_tampered() {
        let src = PathBuf::from(std::env::var("OCR_MODULE").unwrap());
        let tmp = std::env::temp_dir().join("pfe-ocr-zip-test");
        let _ = fs::create_dir_all(&tmp);
        let make = |path: &Path, tamper: bool| {
            let mut z = zip::ZipWriter::new(File::create(path).unwrap());
            let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
            for f in &manifest().files {
                z.start_file(format!("pdf-free-editor-ocr/{}", f.name), opts).unwrap();
                let mut data = fs::read(src.join(&f.name)).unwrap();
                if tamper && f.name == "chars.txt" {
                    data[0] ^= 1;
                }
                z.write_all(&data).unwrap();
            }
            z.start_file("pdf-free-editor-ocr/LICENSES/README.txt", opts).unwrap();
            z.write_all(b"test").unwrap();
            z.finish().unwrap();
        };
        let good = tmp.join("good.zip");
        let bad = tmp.join("bad.zip");
        make(&good, false);
        make(&bad, true);
        let cancel = AtomicBool::new(false);
        let steps = std::cell::Cell::new(0);
        let dir = install_zip(&good, &|_| steps.set(steps.get() + 1), &cancel).unwrap();
        assert_eq!(steps.get(), manifest().files.len());
        assert!(dir.join("LICENSES").join("README.txt").exists());
        assert_eq!(ocr_module::find().map(|m| m.dir), Some(dir.clone()));
        let err = install_zip(&bad, &|_| {}, &cancel).unwrap_err();
        println!("подменённый архив: {err}");
        assert!(err.contains("chars.txt"));
        // Старый модуль цел.
        assert_eq!(ocr_module::find().map(|m| m.dir), Some(dir.clone()));
        // Архив, собранный scriptsuild-ocr-module.ps1.
        if let Ok(zip) = std::env::var("OCR_ZIP") {
            install_zip(Path::new(&zip), &|_| {}, &cancel).unwrap();
            let licenses: Vec<_> = fs::read_dir(dir.join("LICENSES")).unwrap().map(|e| e.unwrap().file_name()).collect();
            println!("лицензии из архива сборки: {licenses:?}");
            assert!(dir.join("LICENSES").join("onnxruntime-LICENSE.txt").exists());
        }
        let _ = fs::remove_dir_all(&tmp);
    }
}
