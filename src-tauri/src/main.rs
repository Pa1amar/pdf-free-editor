// Без консольного окна в релизной сборке.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::ipc::{Channel, InvokeBody, Request, Response};
use tauri::State;

mod ocr;
mod ocr_gpu;
mod ocr_install;
mod ocr_module;
mod ocr_worker;
mod ppocr;
mod ppocr_engine;

fn describe(path: &str, e: std::io::Error) -> String {
    match e.kind() {
        ErrorKind::NotFound => format!("Файл не найден: {path}"),
        ErrorKind::PermissionDenied => {
            format!("Нет доступа к файлу (возможно, он открыт в другой программе): {path}")
        }
        _ => format!("Ошибка работы с файлом {path}: {e}"),
    }
}

/// Прочитать файл целиком; в JS приходит ArrayBuffer без JSON-кодирования.
#[tauri::command]
fn read_file(path: String) -> Result<Response, String> {
    fs::read(&path).map(Response::new).map_err(|e| describe(&path, e))
}

/// Запись через временный файл рядом и переименование: при сбое старый файл цел.
fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let dir = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let name = path
        .file_name()
        .ok_or_else(|| std::io::Error::new(ErrorKind::InvalidInput, "нет имени файла"))?
        .to_string_lossy()
        .into_owned();
    let tmp = dir.join(format!("~{name}.{}.tmp", std::process::id()));
    let written = (|| {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(data)?;
        f.sync_all()
    })();
    let result = written.and_then(|_| fs::rename(&tmp, path));
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// Тело запроса: [длина пути u32 LE][путь UTF-8][данные файла].
#[tauri::command]
fn write_file(request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(body) = request.body() else {
        return Err("Неверный формат данных для записи.".into());
    };
    if body.len() < 4 {
        return Err("Неверный формат данных для записи.".into());
    }
    let len = u32::from_le_bytes([body[0], body[1], body[2], body[3]]) as usize;
    if body.len() < 4 + len {
        return Err("Неверный формат данных для записи.".into());
    }
    let path = std::str::from_utf8(&body[4..4 + len]).map_err(|_| "Неверный путь к файлу.".to_string())?;
    write_atomic(Path::new(path), &body[4 + len..]).map_err(|e| describe(path, e))
}

/// Системный шрифт по имени файла: сначала общие шрифты Windows, затем установленные пользователем.
#[tauri::command]
fn read_system_font(file: String) -> Result<Response, String> {
    let valid = !file.is_empty()
        && file
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-')
        && !file.starts_with('.');
    if !valid {
        return Err("Недопустимое имя шрифта.".into());
    }
    let windir = std::env::var("WINDIR").unwrap_or_else(|_| "C:\\Windows".into());
    let mut dirs = vec![PathBuf::from(windir).join("Fonts")];
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        dirs.push(PathBuf::from(local).join("Microsoft\\Windows\\Fonts"));
    }
    for dir in dirs {
        if let Ok(bytes) = fs::read(dir.join(&file)) {
            return Ok(Response::new(bytes));
        }
    }
    Err(format!("Шрифт не найден: {file}"))
}

/// Что есть на компьютере для распознавания: языки OCR Windows, видеокарты, процессор, память.
#[tauri::command]
fn ocr_capabilities() -> ocr::Capabilities {
    ocr::capabilities()
}

/// Распознать страницу. Тело: [ширина u32 LE][высота u32 LE][длина способа u32 LE][способ UTF-8][пиксели Gray8].
/// Способ: «windows:<язык>» — встроенный OCR Windows, «ppocr:auto» или «ppocr:accurate» — PP-OCRv6.
#[tauri::command]
async fn ocr_recognize(request: Request<'_>, service: State<'_, Arc<ocr_worker::Service>>) -> Result<ocr::Page, String> {
    let InvokeBody::Raw(body) = request.body() else {
        return Err("Неверный формат данных для распознавания.".into());
    };
    let u32_at = |i: usize| -> Option<u32> { Some(u32::from_le_bytes(body.get(i..i + 4)?.try_into().ok()?)) };
    let parsed = (|| {
        let (w, h, len) = (u32_at(0)?, u32_at(4)?, u32_at(8)? as usize);
        let lang = std::str::from_utf8(body.get(12..12 + len)?).ok()?.to_string();
        Some((w, h, lang, body.get(12 + len..)?.to_vec()))
    })();
    let Some((width, height, method, pixels)) = parsed else {
        return Err("Неверный формат данных для распознавания.".into());
    };
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || match method.split_once(':') {
        Some(("windows", lang)) => ocr::recognize(&pixels, width, height, lang),
        Some(("ppocr", mode)) => service.recognize(mode.parse()?, width, height, &pixels),
        _ => Err(format!("Неизвестный способ распознавания: {method}")),
    })
        .await
        .map_err(|e| format!("Ошибка распознавания: {e}"))?
}

/// Чем будет распознавать способ `mode` («auto» или «accurate»), например «PP-OCRv6, видеокарта …».
/// Первый вызов проверяет видеокарту — это может занять несколько секунд.
#[tauri::command]
async fn ocr_prepare(mode: String, service: State<'_, Arc<ocr_worker::Service>>) -> Result<String, String> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || service.prepare(mode.parse()?))
        .await
        .map_err(|e| format!("Ошибка подготовки распознавания: {e}"))?
}

/// Освободить память процесса распознавания, когда распознавание закончено.
#[tauri::command]
async fn ocr_release(service: State<'_, Arc<ocr_worker::Service>>) -> Result<(), String> {
    let service = service.inner().clone();
    tauri::async_runtime::spawn_blocking(move || service.shutdown()).await.map_err(|e| e.to_string())
}

/// Прервать распознавание текущей страницы (только PP-OCRv6: OCR Windows работает секунды).
#[tauri::command]
fn ocr_cancel(service: State<'_, Arc<ocr_worker::Service>>) {
    service.cancel();
}

/// Установка модуля распознавания: флаг отмены и защита от двух установок сразу.
#[derive(Default)]
struct ModuleInstall {
    cancel: AtomicBool,
    running: AtomicBool,
}

/// Установить модуль точного распознавания: из zip-архива `path` или скачать (path = null).
/// Возвращает папку установленного модуля.
#[tauri::command]
async fn ocr_module_install(
    path: Option<String>,
    on_progress: Channel<ocr_install::Progress>,
    service: State<'_, Arc<ocr_worker::Service>>,
    install: State<'_, Arc<ModuleInstall>>,
) -> Result<String, String> {
    if install.running.swap(true, Ordering::SeqCst) {
        return Err("Модуль уже устанавливается.".into());
    }
    install.cancel.store(false, Ordering::SeqCst);
    let (service, state) = (service.inner().clone(), install.inner().clone());
    let result = tauri::async_runtime::spawn_blocking(move || {
        // Процесс распознавания держит файлы модуля открытыми.
        service.shutdown();
        let progress = |p: ocr_install::Progress| {
            let _ = on_progress.send(p);
        };
        match path {
            Some(zip) => ocr_install::install_zip(Path::new(&zip), &progress, &state.cancel),
            None => ocr_install::download_and_install(&progress, &state.cancel),
        }
    })
    .await
    .map_err(|e| format!("Ошибка установки модуля: {e}"))
    .and_then(|r| r);
    install.running.store(false, Ordering::SeqCst);
    result.map(|dir| dir.display().to_string())
}

#[tauri::command]
fn ocr_module_cancel(install: State<'_, Arc<ModuleInstall>>) {
    install.cancel.store(true, Ordering::SeqCst);
}

/// PDF из командной строки — для «Открыть с помощью» и перетаскивания на значок программы.
#[tauri::command]
fn initial_file() -> Option<String> {
    std::env::args()
        .skip(1)
        .find(|a| a.to_lowercase().ends_with(".pdf") && Path::new(a).is_file())
}

fn main() {
    match std::env::args().nth(1).as_deref() {
        Some(ocr_worker::WORKER_ARG) => std::process::exit(ocr_worker::serve()),
        Some(ocr_gpu::SELFTEST_ARG) => std::process::exit(ocr_gpu::selftest_cli()),
        _ => {}
    }
    tauri::Builder::default()
        .manage(Arc::new(ocr_worker::Service::new()))
        .manage(Arc::new(ModuleInstall::default()))
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            read_file,
            write_file,
            read_system_font,
            initial_file,
            ocr_capabilities,
            ocr_recognize,
            ocr_cancel,
            ocr_prepare,
            ocr_release,
            ocr_module_install,
            ocr_module_cancel
        ])
        .run(tauri::generate_context!())
        .expect("не удалось запустить приложение");
}
