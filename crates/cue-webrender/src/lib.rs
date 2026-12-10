//! Frame-locked CDP bridge. The worker owns the browser and loopback server for one engine.
#![deny(clippy::todo, clippy::unimplemented)]
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdout, Command, Stdio},
};
type Error = Box<dyn std::error::Error + Send + Sync>;

#[derive(Debug)]
pub struct Session {
    library: PathBuf,
    worker: Option<Worker>,
    frames: VecDeque<(blake3::Hash, Vec<u8>)>,
    cached_bytes: usize,
}
#[derive(Debug)]
struct Worker {
    child: Child,
    output: BufReader<ChildStdout>,
}
impl Drop for Worker {
    fn drop(&mut self) {
        drop(self.child.stdin.take());
        let _ = self.child.wait();
    }
}
impl Worker {
    fn start() -> Result<Self, Error> {
        const WORKER: &str = include_str!("../../../tools/cue-webrender/worker.mjs");
        let mut cmd = Command::new("node");
        #[cfg(windows)]
        std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x08000000);
        let mut child =
            cmd.args(["--input-type=module", "--eval", WORKER]).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn()?;
        let output = BufReader::new(child.stdout.take().ok_or("missing worker stdout")?);
        Ok(Self { child, output })
    }
}
impl Session {
    pub fn reset(&mut self) {
        self.worker = None;
        self.frames.clear();
        self.cached_bytes = 0;
    }
    pub fn new(library: &Path) -> Self {
        Self { library: library.to_owned(), worker: None, frames: VecDeque::new(), cached_bytes: 0 }
    }
    pub fn render(&mut self, dir: &Path, config: &Value, frame: &Value, images: &Value) -> Result<Vec<u8>, Error> {
        let instance = blake3::hash(&serde_json::to_vec(&(dir, config))?).to_hex().to_string();
        let msg =
            json!({"instance":instance,"library":self.library,"dir":dir,"config":config,"frame":frame,"images":images});
        let json = serde_json::to_vec(&msg)?;
        let key = blake3::hash(&json);
        if let Some(index) = self.frames.iter().position(|(hash, _)| *hash == key)
            && let Some((_, pixels)) = self.frames.remove(index)
        {
            let data = pixels.clone();
            self.frames.push_back((key, pixels));
            return Ok(data);
        }
        if self.worker.is_none() {
            self.worker = Some(Worker::start()?);
        }
        let worker = self.worker.as_mut().ok_or("missing browser")?;
        let input = worker.child.stdin.as_mut().ok_or("missing worker stdin")?;
        input.write_all(&json)?;
        input.write_all(b"\n")?;
        input.flush()?;
        let mut line = String::new();
        if worker.output.read_line(&mut line)? == 0 {
            return Err("browser worker closed".into());
        }
        if line.starts_with('!') {
            return Err(line.into());
        }
        let mut rgba =
            image::load_from_memory_with_format(&base64::decode(line.trim())?, image::ImageFormat::Png)?.into_rgba8();
        if config["width"] != rgba.width() || config["height"] != rgba.height() {
            return Err("CDP viewport mismatch".into());
        }
        for p in rgba.pixels_mut() {
            let a = u16::from(p[3]);
            for c in &mut p.0[..3] {
                *c = ((u16::from(*c) * a + 127) / 255) as u8;
            }
        }
        let pixels = rgba.into_raw();
        const CAP: usize = 96 * 1024 * 1024;
        if pixels.len() <= CAP {
            while self.cached_bytes + pixels.len() > CAP {
                let Some((_, evicted)) = self.frames.pop_front() else {
                    break;
                };
                self.cached_bytes -= evicted.len();
            }
            self.cached_bytes += pixels.len();
            self.frames.push_back((key, pixels.clone()));
        }
        Ok(pixels)
    }
}

/// The track rectangle uses top-left coordinates in normalized source space.
pub fn live(w: u32, h: u32, data: Vec<u8>, tracks: &Value) -> Result<Value, Error> {
    let src = image::RgbaImage::from_raw(w, h, data).ok_or("invalid source buffer")?;
    let mut images = json!({});
    let mut add = |name: &str, img: &image::RgbaImage| -> Result<(), Error> {
        let mut bytes = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 94).encode_image(img)?;
        images[name] = json!(base64::encode(bytes));
        Ok(())
    };
    add("source", &src)?;
    for name in ["eye.l", "eye.r", "mouth", "head"] {
        let r = &tracks[format!("subject.{name}")];
        if r.is_null() {
            continue;
        }
        let axis = |pos: &str, len: &str, n: u32| {
            let size = r[len].as_f64().unwrap_or_default() * f64::from(n);
            let center = r[pos].as_f64().unwrap_or_default() * f64::from(n) + size * 0.5;
            let extent = (size * 1.65).round().clamp(1., f64::from(n)) as u32;
            ((center - f64::from(extent) * 0.5).round().clamp(0., f64::from(n - extent)) as u32, extent)
        };
        let (x, cw) = axis("x", "w", w);
        let (y, ch) = axis("y", "h", h);
        add(name, &image::imageops::crop_imm(&src, x, y, cw, ch).to_image())?;
    }
    Ok(images)
}
