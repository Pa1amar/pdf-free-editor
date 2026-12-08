// Без консольного окна в релизной сборке.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use tauri::ipc::{InvokeBody, Request, Response};

mod ocr;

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

/// Распознать страницу встроенным OCR Windows.
/// Тело: [ширина u32 LE][высота u32 LE][длина языка u32 LE][язык UTF-8][пиксели Gray8].
#[tauri::command]
async fn ocr_recognize(request: Request<'_>) -> Result<ocr::Page, String> {
    let InvokeBody::Raw(body) = request.body() else {
        return Err("Неверный формат данных для распознавания.".into());
    };
    let u32_at = |i: usize| -> Option<u32> { Some(u32::from_le_bytes(body.get(i..i + 4)?.try_into().ok()?)) };
    let parsed = (|| {
        let (w, h, len) = (u32_at(0)?, u32_at(4)?, u32_at(8)? as usize);
        let lang = std::str::from_utf8(body.get(12..12 + len)?).ok()?.to_string();
        Some((w, h, lang, body.get(12 + len..)?.to_vec()))
    })();
    let Some((width, height, lang, pixels)) = parsed else {
        return Err("Неверный формат данных для распознавания.".into());
    };
    tauri::async_runtime::spawn_blocking(move || ocr::recognize(&pixels, width, height, &lang))
        .await
        .map_err(|e| format!("Ошибка распознавания: {e}"))?
}

/// PDF из командной строки — для «Открыть с помощью» и перетаскивания на значок программы.
#[tauri::command]
fn initial_file() -> Option<String> {
    std::env::args()
        .skip(1)
        .find(|a| a.to_lowercase().ends_with(".pdf") && Path::new(a).is_file())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            read_file,
            write_file,
            read_system_font,
            initial_file,
            ocr_capabilities,
            ocr_recognize
        ])
        .run(tauri::generate_context!())
        .expect("не удалось запустить приложение");
}
