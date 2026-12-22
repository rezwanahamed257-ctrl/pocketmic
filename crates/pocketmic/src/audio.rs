use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample};
use std::collections::VecDeque;
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};

/// Pre-fill before playback starts. Kept small: low delay matters more than safety.
const PREFILL_MIN_MS: u32 = 24;
/// Where the adaptor starts before it has measured the network.
const PREFILL_START_MS: u32 = 32;
/// Never grow past this, even on a bad Wi-Fi link.
const PREFILL_MAX_MS: u32 = 90;
/// Hard cap: drop the oldest audio beyond this.
const MAX_BUFFER_MS: u32 = 220;
/// Playback time without a gap before the pre-fill target goes down again.
const SETTLE_MS: u32 = 6000;

pub enum Cmd {
    SetDevice(Option<String>),
    SetNetMs(f32),
    SetProfile(String),
    SetMode(String),
}

#[derive(Clone, Debug)]
pub struct Info {
    pub device: String,
    pub sample_rate: u32,
    pub channels: u16,
    pub underruns: u64,
    pub buffer_ms: f32,
    pub peak: f32,
    /// Measured one-way network time from the phone.
    pub net_ms: f32,
    /// Current pre-fill target of the ring buffer.
    pub prefill_ms: f32,
    /// Gain and cleanup the phone reports, for the panel.
    pub profile: String,
}

impl Default for Info {
    fn default() -> Self {
        Info {
            device: String::new(),
            sample_rate: 48000,
            channels: 1,
            underruns: 0,
            buffer_ms: 0.0,
            peak: 0.0,
            net_ms: 0.0,
            prefill_ms: PREFILL_START_MS as f32,
            profile: String::new(),
        }
    }
}

pub struct Audio {
    /// Held so the audio thread keeps its receiver alive.
    #[allow(dead_code)]
    pub tx: Sender<Cmd>,
    pub info: Arc<Mutex<Info>>,
    pub ring: Arc<Mutex<Ring>>,
}

/// The phone always sends 48 kHz. The device may run at 44.1 kHz, so the
/// ring reads it with a fractional position and resamples as it plays.
const SRC_RATE: f32 = 48_000.0;

pub struct Ring {
    buf: VecDeque<f32>,
    out_rate: u32,
    /// Source samples to advance for one output sample.
    step: f32,
    pos: f32,
    target_ms: f32,
    /// Delay-mode bounds for the pre-fill target.
    min_ms: f32,
    max_ms: f32,
    primed: bool,
    good: u64,
    waited_ms: f32,
    skim: u32,
    /// When the last packet arrived. Silence with no sender is not a drop.
    last_push: Option<std::time::Instant>,
}

impl Ring {
    pub fn new(rate: u32) -> Self {
        Ring {
            buf: VecDeque::with_capacity(SRC_RATE as usize),
            out_rate: rate.max(1),
            step: SRC_RATE / rate.max(1) as f32,
            pos: 0.0,
            target_ms: PREFILL_START_MS as f32,
            min_ms: PREFILL_MIN_MS as f32,
            max_ms: PREFILL_MAX_MS as f32,
            primed: false,
            good: 0,
            waited_ms: 0.0,
            skim: 0,
            last_push: None,
        }
    }

    /// True when audio came in during the last second.
    pub fn recent(&self) -> bool {
        self.last_push
            .map_or(false, |t| t.elapsed().as_millis() < 1200)
    }

    pub fn set_rate(&mut self, rate: u32) {
        self.out_rate = rate.max(1);
        self.step = SRC_RATE / self.out_rate as f32;
        self.buf.clear();
        self.pos = 0.0;
        self.primed = false;
        self.good = 0;
        self.waited_ms = 0.0;
    }

    pub fn target_ms(&self) -> f32 {
        self.target_ms
    }

    fn nudge(&mut self, delta_ms: f32) {
        self.target_ms = (self.target_ms + delta_ms).clamp(self.min_ms, self.max_ms);
    }

    /// Delay mode from the phone: ultra keeps the buffer tight, stable gives
    /// a weak network more room.
    pub fn set_mode(&mut self, mode: &str) {
        let (min, max) = match mode {
            "ultra" => (18.0, 60.0),
            "stable" => (32.0, 140.0),
            _ => (PREFILL_MIN_MS as f32, PREFILL_MAX_MS as f32),
        };
        self.min_ms = min;
        self.max_ms = max;
        self.target_ms = self.target_ms.clamp(min, max);
    }

    pub fn push(&mut self, samples: &[f32]) {
        self.last_push = Some(std::time::Instant::now());
        let max = (SRC_RATE * MAX_BUFFER_MS as f32 / 1000.0) as usize;
        let max = max.max(1);
        // Low latency beats completeness: drop the oldest when we fall behind.
        let over = (self.buf.len() + samples.len()).saturating_sub(max);
        if over > 0 {
            let drop = over.min(self.buf.len());
            self.buf.drain(..drop);
            self.pos = (self.pos - drop as f32).max(0.0);
        }
        self.buf.extend(samples.iter().copied());
    }

    /// Audio still to play, in milliseconds.
    pub fn buffer_ms(&self) -> f32 {
        let spare = self.buf.len() as f32 - self.pos;
        if spare <= 0.0 {
            0.0
        } else {
            spare * 1000.0 / SRC_RATE
        }
    }

    pub fn clear(&mut self) {
        self.buf.clear();
        self.pos = 0.0;
        self.primed = false;
    }

    fn pull(&mut self) -> (f32, bool) {
        if !self.primed {
            if self.buffer_ms() < self.target_ms {
                // Never wait forever: a trickle of small packets must still play.
                self.waited_ms += 1000.0 / self.out_rate as f32;
                if self.waited_ms < 70.0 {
                    return (0.0, false);
                }
            }
            self.primed = true;
            self.waited_ms = 0.0;
        }

        let i = self.pos as usize;
        if i + 1 >= self.buf.len() {
            // A gap: raise the target so the next talk session stays smooth.
            self.buf.clear();
            self.pos = 0.0;
            self.primed = false;
            self.good = 0;
            self.waited_ms = 0.0;
            self.nudge(6.0);
            return (0.0, true);
        }

        let f = self.pos - i as f32;
        let a = self.buf[i];
        let b = self.buf[i + 1];
        let v = a + (b - a) * f;
        self.pos += self.step;

        // Too much audio queued (slow start or a network burst): skip one
        // source sample now and then. Rare, and inaudible.
        if self.buffer_ms() > self.target_ms + 6.0 {
            self.skim += 1;
            if self.skim >= 400 {
                self.skim = 0;
                self.pos += 1.0;
            }
        }

        // Reclaim the part of the buffer that is already played.
        if self.pos >= 2048.0 {
            let n = self.pos as usize;
            self.buf.drain(..n);
            self.pos -= n as f32;
        }

        // Steady playback: slowly lower the target, so delay shrinks on a good link.
        self.good += 1;
        if self.good >= (self.out_rate as u64 * SETTLE_MS as u64 / 1000) {
            self.good = 0;
            if self.target_ms > self.min_ms {
                self.nudge(-2.0);
            }
        }
        (v, false)
    }
}

impl Audio {
    pub fn spawn(initial: Option<String>) -> Self {
        let ring = Arc::new(Mutex::new(Ring::new(48000)));
        let info = Arc::new(Mutex::new(Info {
            device: "starting…".to_string(),
            ..Default::default()
        }));
        let (tx, rx) = mpsc::channel();
        let ring2 = ring.clone();
        let info2 = info.clone();
        std::thread::Builder::new()
            .name("pocketmic-audio".into())
            .spawn(move || audio_loop(rx, ring2, info2))
            .expect("cannot start audio thread");
        let _ = tx.send(Cmd::SetDevice(initial));
        Audio { tx, info, ring }
    }

    /// Decode little-endian i16 PCM and queue it for playback.
    pub fn push_i16(&self, bytes: &[u8]) {
        let mut samples = Vec::with_capacity(bytes.len() / 2);
        for c in bytes.chunks_exact(2) {
            samples.push(i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0);
        }
        if let Ok(mut ring) = self.ring.lock() {
            ring.push(&samples);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(seconds: f32) -> Vec<f32> {
        let n = (SRC_RATE * seconds) as usize;
        (0..n)
            .map(|i| (2.0 * std::f32::consts::PI * 1000.0 * i as f32 / SRC_RATE).sin() * 0.5)
            .collect()
    }

    /// Play in real time: a 10 ms packet in, 10 ms of output out.
    /// Returns the measured tone frequency and the number of gaps.
    fn frequency_at(rate: u32) -> (f32, u64) {
        let mut ring = Ring::new(rate);
        let src = tone(3.0);
        let out_per_hop = rate as usize / 100;
        let mut prev = 0.0f32;
        let mut crossings = 0;
        let mut gaps = 0u64;
        let mut fed = 0;
        let mut pulls = 0usize;
        for _ in 0..100 {
            if fed + 480 <= src.len() {
                ring.push(&src[fed..fed + 480]);
                fed += 480;
            }
            for _ in 0..out_per_hop {
                let (s, gap) = ring.pull();
                if gap {
                    gaps += 1;
                }
                // Skip the pre-fill, then measure the rest.
                if pulls >= 4000 {
                    if prev < 0.0 && s >= 0.0 {
                        crossings += 1;
                    }
                }
                prev = s;
                pulls += 1;
            }
        }
        let measured = pulls.saturating_sub(4000);
        let hz = crossings as f32 * rate as f32 / measured as f32;
        (hz, gaps)
    }

    #[test]
    fn keeps_the_pitch_at_48k() {
        let (hz, gaps) = frequency_at(48_000);
        assert!((hz - 1000.0).abs() < 10.0, "{hz} Hz");
        assert!(gaps < 50, "gaps {gaps}");
    }

    #[test]
    fn keeps_the_pitch_at_44k1() {
        let (hz, gaps) = frequency_at(44_100);
        assert!((hz - 1000.0).abs() < 10.0, "{hz} Hz");
        assert!(gaps < 50, "gaps {gaps}");
    }

    #[test]
    fn modes_change_the_buffer_bounds() {
        let mut ring = Ring::new(48_000);
        for _ in 0..100 {
            ring.nudge(6.0);
        }
        ring.set_mode("ultra");
        assert!(ring.target_ms() <= 60.0);
        ring.set_mode("stable");
        for _ in 0..100 {
            ring.nudge(6.0);
        }
        assert!(ring.target_ms() >= 139.9);
        ring.set_mode("balanced");
        assert!(ring.target_ms() <= 90.0);
    }

    #[test]
    fn finds_virtual_cables_and_mics() {
        assert!(is_virtual_cable("CABLE Input (VB-Audio Virtual Cable)"));
        assert!(is_virtual_cable("VoiceMeeter Input (VB-Audio VoiceMeeter)"));
        assert!(is_virtual_mic("CABLE Output (VB-Audio Virtual Cable)"));
        // AudioRelay's devices are only linked by the AudioRelay app.
        assert!(!is_virtual_cable(
            "Virtual Speakers (Virtual Speakers for AudioRelay)"
        ));
        assert!(!is_virtual_mic("Virtual Mic (Virtual Mic for AudioRelay)"));
        assert!(!is_virtual_cable("Speakers (High Definition Audio Device)"));
        assert!(!is_virtual_mic("Microphone (Camo)"));
    }
}

/// Output devices that loop into a matching recording device: VB-CABLE,
/// VoiceMeeter, BlackHole. AudioRelay's "Virtual Speakers" is not one of
/// these: its driver only connects through the AudioRelay app.
const CABLE_HINTS: [&str; 8] = [
    "cable input",
    "vb-audio",
    "voicemeeter input",
    "voice meeter input",
    "virtual audio cable",
    "virtual cable",
    "blackhole",
    "soundflower",
];

/// Recording devices that carry what was played into a virtual cable.
const MIC_HINTS: [&str; 8] = [
    "cable output",
    "vb-audio",
    "voicemeeter output",
    "voice meeter output",
    "virtual audio cable",
    "virtual cable",
    "blackhole",
    "soundflower",
];

pub fn is_virtual_cable(name: &str) -> bool {
    let lower = name.to_lowercase();
    CABLE_HINTS.iter().any(|h| lower.contains(h))
}

pub fn is_virtual_mic(name: &str) -> bool {
    let lower = name.to_lowercase();
    MIC_HINTS.iter().any(|h| lower.contains(h))
}

/// First virtual cable we can play into, if the user has one installed.
pub fn find_virtual_cable() -> Option<String> {
    let devices = list_output_devices().ok()?;
    devices.into_iter().find(|n| is_virtual_cable(n))
}

fn device_names(devices: impl Iterator<Item = cpal::Device>) -> Vec<String> {
    devices.filter_map(|d| d.name().ok()).collect()
}

pub fn list_output_devices() -> Result<Vec<String>, String> {
    let host = cpal::default_host();
    let devices = host.output_devices().map_err(|e| e.to_string())?;
    Ok(device_names(devices))
}

/// Virtual microphones to pick as the input in Discord, Zoom or OBS.
pub fn virtual_mics() -> Vec<String> {
    let host = cpal::default_host();
    let Ok(devices) = host.input_devices() else {
        return Vec::new();
    };
    device_names(devices)
        .into_iter()
        .filter(|n| is_virtual_mic(n))
        .collect()
}

fn audio_loop(rx: Receiver<Cmd>, ring: Arc<Mutex<Ring>>, info: Arc<Mutex<Info>>) {
    let host = cpal::default_host();
    let mut stream: Option<cpal::Stream> = None;
    while let Ok(cmd) = rx.recv() {
        match cmd {
            Cmd::SetDevice(want) => {
                drop(stream.take());
                match build_stream(&host, want.as_deref(), &ring, &info) {
                    Ok(s) => {
                        if let Err(e) = s.play() {
                            eprintln!("[audio] cannot start stream: {e}");
                        }
                        stream = Some(s);
                    }
                    Err(e) => {
                        eprintln!("[audio] {e}");
                        if let Ok(mut i) = info.lock() {
                            i.device = format!("unavailable ({e})");
                            i.peak = 0.0;
                        }
                    }
                }
            }
            Cmd::SetNetMs(ms) => {
                if let Ok(mut i) = info.lock() {
                    i.net_ms = ms.clamp(0.0, 900.0);
                }
            }
            Cmd::SetProfile(p) => {
                if let Ok(mut i) = info.lock() {
                    i.profile = p;
                }
            }
            Cmd::SetMode(mode) => {
                if let Ok(mut r) = ring.lock() {
                    r.set_mode(&mode);
                }
            }
        }
    }
}

fn build_stream(
    host: &cpal::Host,
    want: Option<&str>,
    ring: &Arc<Mutex<Ring>>,
    info: &Arc<Mutex<Info>>,
) -> Result<cpal::Stream, String> {
    let device = match want.filter(|n| !n.is_empty()) {
        Some(name) => host
            .output_devices()
            .map_err(|e| e.to_string())?
            .find(|d| d.name().map(|n| n == name).unwrap_or(false)),
        None => None,
    }
    .or_else(|| host.default_output_device())
    .ok_or_else(|| "no audio output device".to_string())?;

    let name = device.name().unwrap_or_else(|_| "unknown".into());
    let cfg = device
        .default_output_config()
        .map_err(|e| format!("{name}: {e}"))?;
    let rate = cfg.sample_rate().0;
    let channels = cfg.channels();
    let mut stream_cfg: cpal::StreamConfig = cfg.clone().into();
    // Small hardware buffer = less delay. cpal's default is often 480 frames.
    let buffer_frames = (rate / 200).clamp(64, 256); // 5 ms, capped
    stream_cfg.buffer_size = cpal::BufferSize::Fixed(buffer_frames);

    if let Ok(mut r) = ring.lock() {
        r.set_rate(rate);
    }
    if let Ok(mut i) = info.lock() {
        i.device = name.clone();
        i.sample_rate = rate;
        i.channels = channels;
    }
    println!("[audio] output: {name} · {rate} Hz · {channels} ch");

    let err_fn = |e| eprintln!("[audio] stream error: {e}");
    let stream = match cfg.sample_format() {
        SampleFormat::F32 => build_typed::<f32>(&device, &stream_cfg, ring, info, err_fn),
        SampleFormat::I16 => build_typed::<i16>(&device, &stream_cfg, ring, info, err_fn),
        SampleFormat::I32 => build_typed::<i32>(&device, &stream_cfg, ring, info, err_fn),
        SampleFormat::U16 => build_typed::<u16>(&device, &stream_cfg, ring, info, err_fn),
        other => Err(format!("unsupported sample format: {other:?}")),
    };
    stream
}

fn build_typed<T>(
    device: &cpal::Device,
    cfg: &cpal::StreamConfig,
    ring: &Arc<Mutex<Ring>>,
    info: &Arc<Mutex<Info>>,
    err_fn: impl FnMut(cpal::StreamError) + Send + 'static,
) -> Result<cpal::Stream, String>
where
    T: SizedSample + FromSample<f32>,
{
    let ring = ring.clone();
    let info = info.clone();
    let channels = cfg.channels.max(1) as usize;

    device
        .build_output_stream(
            cfg,
            move |data: &mut [T], _| {
                let mut starved = 0u64;
                let mut peak: f32 = 0.0;
                if let Ok(mut r) = ring.lock() {
                    for frame in data.chunks_mut(channels) {
                        let (s, under) = r.pull();
                        // A silent ring is only a drop while a phone is sending.
                        if under && r.recent() {
                            starved += 1;
                        }
                        let s = s.clamp(-1.0, 1.0);
                        if s.abs() > peak {
                            peak = s.abs();
                        }
                        for out in frame.iter_mut() {
                            *out = T::from_sample(s);
                        }
                    }
                    if let Ok(mut i) = info.lock() {
                        i.buffer_ms = r.buffer_ms();
                        if starved > 0 {
                            i.underruns = i.underruns.saturating_add(1);
                        }
                    }
                }
                if let Ok(mut i) = info.lock() {
                    // Smooth the meter so the UI does not flicker.
                    i.peak = i.peak * 0.75 + peak * 0.25;
                }
            },
            err_fn,
            None,
        )
        .map_err(|e| e.to_string())
}
