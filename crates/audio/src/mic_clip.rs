//! A short take from the microphone, held in memory: what dictation records before it is
//! transcribed. Nothing is written to disk.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::thread::JoinHandle;
use std::time::Duration;

use ringbuf::traits::Consumer;

use crate::{AudioError, AudioResult, CaptureSource, MicSource, resample_to_16k};

/// How often the take drains the device's ring buffer.
const POLL: Duration = Duration::from_millis(10);

/// A microphone take in progress. [`stop`](Self::stop) ends it and hands back the audio;
/// dropping it throws the audio away.
pub struct MicClip {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<AudioResult<Vec<f32>>>>,
}

impl MicClip {
    /// Open the microphone (`device_id` from [`list_input_devices`](crate::list_input_devices),
    /// `None` for the default) and start recording. Returns once the device is open, so a
    /// missing device or a refused permission is an error here. The take ends by itself after
    /// `max`, keeping what it has.
    pub fn start(device_id: Option<String>, max: Duration) -> AudioResult<Self> {
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = stop.clone();
        let (opened, wait) = mpsc::channel::<AudioResult<()>>();
        // The OS stream is not `Send`: it lives and dies on this thread.
        let thread = std::thread::Builder::new()
            .name("mic-clip".into())
            .spawn(move || {
                let mut stream = match MicSource::new(device_id).open() {
                    Ok(stream) => stream,
                    Err(error) => {
                        let _ = opened.send(Err(error));
                        return Ok(Vec::new());
                    }
                };
                let _ = opened.send(Ok(()));
                let limit = (max.as_secs_f64() * f64::from(stream.sample_rate)) as usize;
                let mut samples = Vec::new();
                let mut chunk = vec![0.0f32; 4096];
                while !stopped.load(Ordering::Acquire) && samples.len() < limit {
                    if stream.status.is_failed() {
                        return Err(AudioError::Device(stream.status.message().unwrap_or_else(|| "the microphone stopped".into())));
                    }
                    match stream.consumer.pop_slice(&mut chunk) {
                        0 => std::thread::sleep(POLL),
                        n => samples.extend_from_slice(&chunk[..n]),
                    }
                }
                // What arrived while the last sleep ran.
                loop {
                    match stream.consumer.pop_slice(&mut chunk) {
                        0 => break,
                        n => samples.extend_from_slice(&chunk[..n]),
                    }
                }
                resample_to_16k(&samples, stream.sample_rate)
            })
            .map_err(|e| AudioError::Device(e.to_string()))?;
        match wait.recv() {
            Ok(Ok(())) => Ok(Self { stop, thread: Some(thread) }),
            Ok(Err(error)) => Err(error),
            Err(_) => Err(AudioError::Device("the microphone could not be opened".into())),
        }
    }

    /// End the take. Returns everything recorded, as 16 kHz mono.
    pub fn stop(mut self) -> AudioResult<Vec<f32>> {
        self.stop.store(true, Ordering::Release);
        let thread = self.thread.take().expect("a take is stopped once");
        thread.join().map_err(|_| AudioError::Device("the microphone take stopped unexpectedly".into()))?
    }
}

impl Drop for MicClip {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
    }
}
