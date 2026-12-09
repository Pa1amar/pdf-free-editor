//! Распознавание PP-OCRv6 в отдельном процессе: та же программа с ключом `--ocr-worker`.
//! Падение или зависание ONNX Runtime и драйвера видеокарты не роняет редактор: процесс
//! распознавания убивается и запускается заново, а после сбоя на видеокарте — на процессоре.
//!
//! Обмен через stdin/stdout сообщениями [длина u32 LE][данные]. Первое сообщение — настройки
//! (JSON `Config`), дальше — страницы [ширина u32 LE][высота u32 LE][пиксели Gray8].
//! На каждое сообщение процесс отвечает JSON {"Ok": …} или {"Err": "текст"}.

use std::fs::{File, OpenOptions};
use std::io::{self, BufReader, Read, Write};
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::System::Console::{GetStdHandle, SetStdHandle, STD_ERROR_HANDLE, STD_OUTPUT_HANDLE};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
    TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};

use crate::ocr::{Gpu, Page};
use crate::ocr_gpu;
use crate::ocr_module::{self, Module};
use crate::ppocr::Gray;
use crate::ppocr_engine::{Device, Engine};

pub const WORKER_ARG: &str = "--ocr-worker";

/// Загрузка моделей; на медленном диске с антивирусом может занять заметное время.
const LOAD_TIMEOUT: Duration = Duration::from_secs(180);
pub(crate) const GPU_PAGE_TIMEOUT: Duration = Duration::from_secs(120);
/// Слабый офисный процессор с точными моделями тратит на страницу до минуты; 10 минут — точно зависание.
pub(crate) const CPU_PAGE_TIMEOUT: Duration = Duration::from_secs(600);

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// Распознавание на процессоре не должно мешать работе за компьютером.
const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;

pub const CANCELLED: &str = "Распознавание остановлено.";

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct Config {
    pub module: PathBuf,
    pub det: String,
    pub rec: String,
    pub device: Device,
}

fn write_msg(w: &mut impl Write, parts: &[&[u8]]) -> io::Result<()> {
    let len: usize = parts.iter().map(|p| p.len()).sum();
    let len = u32::try_from(len).map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "сообщение больше 4 ГБ"))?;
    w.write_all(&len.to_le_bytes())?;
    for p in parts {
        w.write_all(p)?;
    }
    w.flush()
}

fn read_msg(r: &mut impl Read) -> io::Result<Vec<u8>> {
    let mut len = [0u8; 4];
    r.read_exact(&mut len)?;
    let mut buf = vec![0u8; u32::from_le_bytes(len) as usize];
    r.read_exact(&mut buf)?;
    Ok(buf)
}

// ---------------------------------------------------------------- процесс распознавания

fn reply<T: Serialize>(out: &mut impl Write, r: &Result<T, String>) -> io::Result<()> {
    let bytes = serde_json::to_vec(r).unwrap_or_else(|e| serde_json::to_vec(&Err::<(), _>(e.to_string())).unwrap());
    write_msg(out, &[&bytes])
}

/// Ответы идут через исходный stdout, а сам stdout перенаправляется в stderr (журнал):
/// случайный вывод библиотек не испортит обмен.
fn protocol_output() -> Option<File> {
    unsafe {
        let out = GetStdHandle(STD_OUTPUT_HANDLE).ok()?;
        if let Ok(err) = GetStdHandle(STD_ERROR_HANDLE) {
            let _ = SetStdHandle(STD_OUTPUT_HANDLE, err);
        }
        Some(File::from_raw_handle(out.0))
    }
}

fn image(mut msg: Vec<u8>) -> Result<Gray, String> {
    let bad = || "Неверный формат изображения для распознавания.".to_string();
    let at = |i: usize| -> Option<usize> { Some(u32::from_le_bytes(msg.get(i..i + 4)?.try_into().ok()?) as usize) };
    let (w, h) = (at(0).ok_or_else(bad)?, at(4).ok_or_else(bad)?);
    if w == 0 || h == 0 || msg.len() - 8 != w * h {
        return Err(bad());
    }
    msg.drain(..8);
    Ok(Gray::new(msg, w, h))
}

/// Главная функция процесса распознавания; возвращает код выхода.
pub fn serve() -> i32 {
    let Some(mut out) = protocol_output() else { return 2 };
    let mut input = BufReader::new(io::stdin().lock());
    let Ok(msg) = read_msg(&mut input) else { return 2 };
    let engine = serde_json::from_slice::<Config>(&msg)
        .map_err(|e| e.to_string())
        .and_then(|c| Engine::load(&Module { dir: c.module }, &c.det, &c.rec, c.device));
    if reply(&mut out, &engine.as_ref().map(|_| ()).map_err(Clone::clone)).is_err() {
        return 2;
    }
    let Ok(mut engine) = engine else { return 1 };
    // Конец ввода — программа закрылась или больше не нуждается в распознавании.
    while let Ok(msg) = read_msg(&mut input) {
        let page = image(msg).and_then(|img| engine.recognize(&img));
        if reply(&mut out, &page).is_err() {
            break;
        }
    }
    0
}

// ---------------------------------------------------------------- сторона программы

/// Объект задания Windows: процесс распознавания умирает вместе с программой, даже при её аварии.
struct Job(HANDLE);
unsafe impl Send for Job {}
unsafe impl Sync for Job {}

impl Job {
    fn new() -> windows::core::Result<Self> {
        unsafe {
            let job = Job(CreateJobObjectW(None, PCWSTR::null())?);
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )?;
            Ok(job)
        }
    }

    fn assign(&self, child: &Child) -> windows::core::Result<()> {
        unsafe { AssignProcessToJobObject(self.0, HANDLE(child.as_raw_handle())) }
    }

    fn terminate(&self) {
        let _ = unsafe { TerminateJobObject(self.0, 1) };
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

#[derive(Debug)]
pub(crate) enum Failure {
    /// Процесс не запустился или не загрузил модели.
    Start(String),
    /// Процесс ответил ошибкой.
    Engine(String),
    /// Процесс завершился аварийно.
    Crashed,
    /// Процесс не ответил вовремя и был убит.
    Hung,
}

impl Failure {
    pub(crate) fn message(&self) -> String {
        match self {
            Failure::Start(e) | Failure::Engine(e) => e.clone(),
            Failure::Crashed => "Процесс распознавания аварийно завершился.".into(),
            Failure::Hung => "Распознавание зависло и было прервано.".into(),
        }
    }
}

/// Журнал процесса распознавания (stderr): %LOCALAPPDATA%\PDF Free Editor\ocr-worker.log.
fn log_output() -> Stdio {
    let Some(dir) = ocr_module::user_location().and_then(|d| d.parent().map(Path::to_path_buf)) else {
        return Stdio::null();
    };
    let path = dir.join("ocr-worker.log");
    let big = std::fs::metadata(&path).is_ok_and(|m| m.len() > 1 << 20);
    let file = std::fs::create_dir_all(&dir)
        .and_then(|_| OpenOptions::new().create(true).append(!big).write(true).truncate(big).open(&path));
    file.map(Stdio::from).unwrap_or_else(|_| Stdio::null())
}

pub(crate) struct Worker {
    config: Config,
    child: Child,
    job: Arc<Job>,
    requests: Option<mpsc::Sender<Vec<u8>>>,
    replies: mpsc::Receiver<io::Result<Vec<u8>>>,
}

impl Worker {
    pub(crate) fn start(exe: &Path, config: Config) -> Result<Self, Failure> {
        let fail = |what: &str, e: &dyn std::fmt::Display| Failure::Start(format!("Не удалось {what}: {e}"));
        let mut child = Command::new(exe)
            .arg(WORKER_ARG)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(log_output())
            .creation_flags(CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS)
            .spawn()
            .map_err(|e| fail("запустить процесс распознавания", &e))?;
        let job = match Job::new().and_then(|j| j.assign(&child).map(|_| j)) {
            Ok(j) => Arc::new(j),
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(fail("подготовить процесс распознавания", &e));
            }
        };
        let mut stdin = child.stdin.take().expect("stdin");
        let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
        let (requests, inbox) = mpsc::channel::<Vec<u8>>();
        let (outbox, replies) = mpsc::channel();
        // Запись и чтение — в своих потоках: зависший процесс не заблокирует программу.
        std::thread::spawn(move || {
            for msg in inbox {
                if write_msg(&mut stdin, &[&msg]).is_err() {
                    break;
                }
            }
        });
        std::thread::spawn(move || loop {
            let msg = read_msg(&mut stdout);
            let end = msg.is_err();
            if outbox.send(msg).is_err() || end {
                break;
            }
        });
        let mut worker = Worker { config, child, job, requests: Some(requests), replies };
        let settings = serde_json::to_vec(&worker.config).expect("Config");
        match worker.call::<()>(settings, LOAD_TIMEOUT) {
            Ok(()) => Ok(worker),
            Err(Failure::Engine(e)) => Err(Failure::Start(e)),
            Err(f) => Err(f),
        }
    }

    pub(crate) fn call<T: DeserializeOwned>(&mut self, msg: Vec<u8>, timeout: Duration) -> Result<T, Failure> {
        if !self.requests.as_ref().is_some_and(|tx| tx.send(msg).is_ok()) {
            return Err(Failure::Crashed);
        }
        match self.replies.recv_timeout(timeout) {
            Ok(Ok(bytes)) => match serde_json::from_slice::<Result<T, String>>(&bytes) {
                Ok(Ok(v)) => Ok(v),
                Ok(Err(e)) => Err(Failure::Engine(e)),
                Err(e) => Err(Failure::Engine(format!("Неверный ответ процесса распознавания: {e}"))),
            },
            Ok(Err(_)) | Err(RecvTimeoutError::Disconnected) => Err(Failure::Crashed),
            Err(RecvTimeoutError::Timeout) => {
                self.job.terminate();
                Err(Failure::Hung)
            }
        }
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.requests = None;
        self.job.terminate();
        let _ = self.child.wait();
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    /// Видеокарта, если есть; иначе быстрые модели на процессоре.
    Auto,
    /// Точные модели: на видеокарте или (медленно) на процессоре.
    Accurate,
}

impl std::str::FromStr for Mode {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, String> {
        match s {
            "auto" => Ok(Mode::Auto),
            "accurate" => Ok(Mode::Accurate),
            _ => Err(format!("Неизвестный способ распознавания: {s}")),
        }
    }
}

/// Распознавание для программы: держит процесс распознавания между страницами.
pub struct Service {
    exe: PathBuf,
    /// Папка модуля для проверок; в программе модуль ищется в обычных местах.
    module: Option<PathBuf>,
    worker: Mutex<Option<Worker>>,
    /// Задание процесса, пока он распознаёт страницу, — чтобы «Остановить» сработало сразу.
    busy: Mutex<Option<Arc<Job>>>,
    cancelled: AtomicBool,
    gpu_failed: AtomicBool,
    /// Проверенная видеокарта (см. ocr_gpu); выясняется один раз за запуск программы.
    gpu: OnceLock<Option<Gpu>>,
}

impl Service {
    pub fn new() -> Self {
        Self::with_exe(std::env::current_exe().unwrap_or_default())
    }

    pub fn with_exe(exe: PathBuf) -> Self {
        Self {
            exe,
            module: None,
            worker: Mutex::new(None),
            busy: Mutex::new(None),
            cancelled: AtomicBool::new(false),
            gpu_failed: AtomicBool::new(false),
            gpu: OnceLock::new(),
        }
    }

    /// Видеокарта, прошедшая самопроверку; при первом обращении проверка может занять секунды.
    fn gpu(&self, module: &Module) -> Option<&Gpu> {
        if self.gpu_failed.load(Ordering::Relaxed) {
            return None;
        }
        self.gpu.get_or_init(|| ocr_gpu::usable_gpu(&self.exe, module)).as_ref()
    }

    fn module(&self) -> Result<Module, String> {
        match &self.module {
            Some(dir) => Ok(Module { dir: dir.clone() }),
            None => ocr_module::find().ok_or_else(|| "Модуль точного распознавания не установлен.".into()),
        }
    }

    fn plan(&self, mode: Mode, module: &Module) -> (Config, String) {
        let (det, rec, device, label) = match (self.gpu(module), mode) {
            (Some(g), _) => ("medium", "medium", Device::Gpu { adapter: g.index }, format!("видеокарта {}", g.name)),
            (None, Mode::Auto) => ("small", "tiny", Device::Cpu { threads: 0 }, "процессор".to_string()),
            (None, Mode::Accurate) => ("medium", "medium", Device::Cpu { threads: 0 }, "процессор, точные модели".to_string()),
        };
        let config = Config { module: module.dir.clone(), det: det.into(), rec: rec.into(), device };
        (config, format!("PP-OCRv6, {label}"))
    }

    pub fn recognize(&self, mode: Mode, width: u32, height: u32, pixels: &[u8]) -> Result<Page, String> {
        if width == 0 || height == 0 || pixels.len() != width as usize * height as usize {
            return Err("Неверный размер изображения для распознавания.".into());
        }
        let module = self.module()?;
        let mut msg = Vec::with_capacity(8 + pixels.len());
        msg.extend_from_slice(&width.to_le_bytes());
        msg.extend_from_slice(&height.to_le_bytes());
        msg.extend_from_slice(pixels);

        self.cancelled.store(false, Ordering::Relaxed);
        let mut slot = self.worker.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            let (config, label) = self.plan(mode, &module);
            let on_gpu = matches!(config.device, Device::Gpu { .. });
            match self.run(&mut slot, config, msg.clone()) {
                Ok(mut page) => {
                    page.engine = label;
                    return Ok(page);
                }
                Err(failure) => {
                    *slot = None;
                    if self.cancelled.load(Ordering::Relaxed) {
                        return Err(CANCELLED.into());
                    }
                    eprintln!("распознавание ({label}): {failure:?}");
                    if !on_gpu {
                        return Err(failure.message());
                    }
                    // Видеокарта подвела — до конца работы программы распознаём на процессоре.
                    self.gpu_failed.store(true, Ordering::Relaxed);
                }
            }
        }
    }

    fn run(&self, slot: &mut Option<Worker>, config: Config, msg: Vec<u8>) -> Result<Page, Failure> {
        if slot.as_ref().is_none_or(|w| w.config != config) {
            *slot = None;
            *slot = Some(Worker::start(&self.exe, config)?);
        }
        let worker = slot.as_mut().expect("процесс распознавания");
        let timeout = if matches!(worker.config.device, Device::Gpu { .. }) { GPU_PAGE_TIMEOUT } else { CPU_PAGE_TIMEOUT };
        *self.busy.lock().unwrap_or_else(|e| e.into_inner()) = Some(worker.job.clone());
        let result = worker.call(msg, timeout);
        *self.busy.lock().unwrap_or_else(|e| e.into_inner()) = None;
        result
    }

    /// Выяснить, чем будет распознавать способ `mode` (при первом вызове — с самопроверкой видеокарты).
    pub fn prepare(&self, mode: Mode) -> Result<String, String> {
        let module = self.module()?;
        let _slot = self.worker.lock().unwrap_or_else(|e| e.into_inner());
        Ok(self.plan(mode, &module).1)
    }

    /// Закрыть процесс распознавания (например, перед заменой модуля: он держит его файлы).
    pub fn shutdown(&self) {
        *self.worker.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }

    /// Прервать распознавание текущей страницы.
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Relaxed);
        if let Some(job) = self.busy.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            job.terminate();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_round_trip() {
        let mut buf = Vec::new();
        write_msg(&mut buf, &[b"ab", b"cde"]).unwrap();
        assert_eq!(buf, [5, 0, 0, 0, b'a', b'b', b'c', b'd', b'e']);
        assert_eq!(read_msg(&mut buf.as_slice()).unwrap(), b"abcde");
        assert!(read_msg(&mut &buf[..6]).is_err());
    }

    #[test]
    fn image_message_is_checked() {
        let mut msg = vec![2, 0, 0, 0, 1, 0, 0, 0];
        msg.extend([10, 20]);
        let img = image(msg.clone()).unwrap();
        assert_eq!((img.width, img.height, img.data), (2, 1, vec![10, 20]));
        msg.push(0);
        assert!(image(msg).is_err());
    }

    /// Настоящий процесс распознавания: OCR_WORKER_EXE — собранная программа,
    /// OCR_MODULE — папка модуля, OCR_IMAGE — картинка.
    #[test]
    #[ignore]
    fn worker_process_recognizes_and_survives_kill() {
        let exe = PathBuf::from(std::env::var("OCR_WORKER_EXE").unwrap());
        let module = Module { dir: std::env::var("OCR_MODULE").unwrap().into() };
        let img = crate::ocr_gpu::decode_gray(&std::fs::read(std::env::var("OCR_IMAGE").unwrap()).unwrap()).unwrap();
        let mut msg = Vec::new();
        msg.extend((img.width as u32).to_le_bytes());
        msg.extend((img.height as u32).to_le_bytes());
        msg.extend(&img.data);
        for device in [Device::Gpu { adapter: 0 }, Device::Cpu { threads: 0 }] {
            let config = Config { module: module.dir.clone(), det: "medium".into(), rec: "medium".into(), device };
            let t = std::time::Instant::now();
            let mut w = Worker::start(&exe, config).unwrap();
            let load = t.elapsed();
            let page: Page = w.call(msg.clone(), CPU_PAGE_TIMEOUT).unwrap();
            println!("{device:?}: загрузка {load:?}, страница {:?}, строк {}", t.elapsed() - load, page.lines.len());
            assert!(page.lines.len() > 10);
            // Убитый процесс — это ошибка, а не зависание программы.
            w.job.terminate();
            assert!(matches!(w.call::<Page>(msg.clone(), Duration::from_secs(5)), Err(Failure::Crashed)));
        }
        // Неверный модуль — понятная ошибка запуска.
        let bad = Config { module: r"C:\нет такой папки".into(), det: "medium".into(), rec: "medium".into(), device: Device::Cpu { threads: 0 } };
        match Worker::start(&exe, bad) {
            Err(Failure::Start(e)) => println!("ожидаемая ошибка: {e}"),
            other => panic!("{:?}", other.err()),
        }
    }

    /// Сбой видеокарты (несуществующий адаптер) → та же страница распознаётся на процессоре;
    /// «Остановить» прерывает страницу сразу.
    #[test]
    #[ignore]
    fn service_falls_back_to_cpu_and_cancels() {
        let mut service = Service::with_exe(std::env::var("OCR_WORKER_EXE").unwrap().into());
        service.module = Some(std::env::var("OCR_MODULE").unwrap().into());
        service.gpu.set(Some(Gpu { index: 99, name: "несуществующая".into(), vendor: "other".into(), vram_mb: 8192, driver: String::new(), key: String::new() })).unwrap();
        let img = crate::ocr_gpu::decode_gray(&std::fs::read(std::env::var("OCR_IMAGE").unwrap()).unwrap()).unwrap();
        let page = service.recognize(Mode::Accurate, img.width as u32, img.height as u32, &img.data).unwrap();
        println!("после сбоя видеокарты: {}, строк {}", page.engine, page.lines.len());
        assert!(page.engine.contains("процессор") && page.lines.len() > 10);

        let service = Arc::new(service);
        let s = service.clone();
        let t = std::time::Instant::now();
        let job = std::thread::spawn(move || s.recognize(Mode::Accurate, img.width as u32, img.height as u32, &img.data));
        std::thread::sleep(Duration::from_millis(1500));
        service.cancel();
        let result = job.join().unwrap();
        println!("остановка через {:?}: {:?}", t.elapsed(), result.as_ref().err());
        assert_eq!(result.err().as_deref(), Some(CANCELLED));
        assert!(t.elapsed() < Duration::from_secs(3));
    }
}
