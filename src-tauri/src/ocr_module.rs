//! Модуль точного распознавания: ONNX Runtime, DirectML и модели PP-OCRv6 в отдельной папке `ocr`.
//! Ищется рядом с программой, затем в общей папке компьютера (ProgramData) и в папке пользователя
//! (LOCALAPPDATA). Состав модуля и SHA-256 каждого файла зашиты в программу (ocr-module.json):
//! чужой или повреждённый файл не будет загружен.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::Deserialize;
use windows::Win32::Security::Cryptography::{BCryptHash, BCRYPT_SHA256_ALG_HANDLE};

pub const DIR_NAME: &str = "ocr";
const APP_DIR: &str = "PDF Free Editor";

#[derive(Deserialize)]
pub struct FileInfo {
    pub name: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Deserialize)]
pub struct Manifest {
    pub version: String,
    /// Откуда скачать архив модуля и его размер; нет — модуль для этой версии не опубликован.
    pub url: Option<String>,
    pub zip_size: Option<u64>,
    pub files: Vec<FileInfo>,
}

/// Ожидаемый состав модуля для этой версии программы.
pub fn manifest() -> &'static Manifest {
    static M: OnceLock<Manifest> = OnceLock::new();
    M.get_or_init(|| serde_json::from_str(include_str!("../ocr-module.json")).expect("ocr-module.json"))
}

/// Где искать модуль, по порядку.
pub fn locations() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)) {
        out.push(dir.join(DIR_NAME));
    }
    for var in ["ProgramData", "LOCALAPPDATA"] {
        if let Some(base) = std::env::var_os(var) {
            out.push(PathBuf::from(base).join(APP_DIR).join(DIR_NAME));
        }
    }
    out
}

/// Папка для установки модуля пользователем (без прав администратора).
pub fn user_location() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA").map(|b| PathBuf::from(b).join(APP_DIR).join(DIR_NAME))
}

pub struct Module {
    pub dir: PathBuf,
}

/// Первая папка, где лежат все файлы модуля нужного размера. Содержимое сверяется при загрузке.
pub fn find() -> Option<Module> {
    locations().into_iter().find(|d| complete(d)).map(|dir| Module { dir })
}

fn complete(dir: &Path) -> bool {
    manifest().files.iter().all(|f| std::fs::metadata(dir.join(&f.name)).is_ok_and(|m| m.is_file() && m.len() == f.size))
}

fn info(name: &str) -> Result<&'static FileInfo, String> {
    manifest().files.iter().find(|f| f.name == name).ok_or_else(|| format!("В модуле распознавания нет файла {name}."))
}

pub fn sha256(data: &[u8]) -> String {
    let mut out = [0u8; 32];
    let status = unsafe { BCryptHash(BCRYPT_SHA256_ALG_HANDLE, None, data, &mut out) };
    assert!(status.is_ok(), "BCryptHash");
    out.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn check(name: &str, data: &[u8]) -> Result<(), String> {
    let f = info(name)?;
    if data.len() as u64 != f.size || sha256(data) != f.sha256 {
        return Err(format!(
            "Файл модуля распознавания повреждён или подменён: {name}. Установите модуль заново."
        ));
    }
    Ok(())
}

impl Module {
    /// Содержимое файла, сверенное с хешем: модели загружаются из памяти, без повторного чтения с диска.
    pub fn read(&self, name: &str) -> Result<Vec<u8>, String> {
        let data = std::fs::read(self.dir.join(name)).map_err(|e| format!("Не удалось прочитать {name}: {e}"))?;
        check(name, &data)?;
        Ok(data)
    }

    /// Полный путь к библиотеке после сверки с хешем.
    pub fn library(&self, name: &str) -> Result<PathBuf, String> {
        self.read(name)?;
        Ok(self.dir.join(name))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_of_known_input() {
        assert_eq!(sha256(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }

    #[test]
    fn manifest_lists_every_engine_file() {
        for name in ["onnxruntime.dll", "DirectML.dll", "det-medium.onnx", "det-small.onnx", "rec-medium.onnx", "rec-tiny.onnx", "selftest.jpg", "chars.txt"] {
            assert!(info(name).is_ok(), "{name}");
        }
    }

    #[test]
    fn tampered_file_is_rejected() {
        assert!(check("chars.txt", b"not the dictionary").is_err());
    }
}
