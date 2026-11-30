use super::Outcome;
use std::io::{Read, Write};
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

mod supervisor;
pub use supervisor::supervise;

#[derive(Debug)]
pub struct OutputLimitExceeded;

impl std::fmt::Display for OutputLimitExceeded {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("Worker output exceeds its limit")
    }
}

impl std::error::Error for OutputLimitExceeded {}

#[derive(Debug)]
pub struct WorkerTimeout;

impl std::fmt::Display for WorkerTimeout {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("Worker exceeded its execution deadline")
    }
}

impl std::error::Error for WorkerTimeout {}

#[derive(Debug)]
pub struct WorkerExit(pub std::process::ExitStatus);

impl std::fmt::Display for WorkerExit {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "Worker exited with {}", self.0)
    }
}

impl std::error::Error for WorkerExit {}

pub enum VerificationOutcome {
    Passed,
    Failed,
    TimedOut,
}

pub struct VerificationExecution {
    pub outcome: VerificationOutcome,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
}

#[derive(Default)]
pub struct Cancellation {
    cancelled: AtomicBool,
    worker_fence: Option<PathBuf>,
}

impl Cancellation {
    pub fn for_service(worker_fence: PathBuf) -> Self {
        Self {
            worker_fence: Some(worker_fence),
            ..Self::default()
        }
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }

    pub fn check(&self) -> Outcome<()> {
        if self.cancelled.load(Ordering::SeqCst) {
            return Err("Run cancelled".into());
        }
        Ok(())
    }

    pub fn verification(
        &self,
        process: Command,
        timeout: Duration,
    ) -> Outcome<VerificationExecution> {
        self.check()?;
        let fence = self
            .worker_fence
            .as_deref()
            .ok_or("Verification requires a service worker fence")?;
        supervisor::verification(self, &process, fence, timeout)
    }

    pub fn command(&self, mut process: Command, input: &[u8]) -> Outcome<String> {
        self.check()?;
        if let Some(worker_fence) = &self.worker_fence {
            return supervisor::command(
                self,
                &process,
                worker_fence,
                input,
                supervisor::CommandMode::Standard,
            );
        }
        let label = process.get_program().to_string_lossy().into_owned();
        let mut child = process
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()?;
        let mut stdin = child.stdin.take().ok_or("missing process stdin")?;
        let mut stdout = child.stdout.take().ok_or("missing process stdout")?;
        let group = format!("-{}", child.id());
        let signal = |name: &str| {
            let _ = Command::new("/bin/kill")
                .args([name, "--", &group])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        };
        let (status, output, written) = std::thread::scope(|scope| -> Outcome<_> {
            let writer = scope.spawn(move || stdin.write_all(input));
            let reader = scope.spawn(move || {
                let mut output = Vec::new();
                stdout.read_to_end(&mut output)?;
                Ok::<_, std::io::Error>(output)
            });
            let mut cancelled_at = None;
            let mut status = None;
            loop {
                if status.is_none() {
                    status = child.try_wait()?;
                }
                if status.is_some() && reader.is_finished() && writer.is_finished() {
                    break;
                }
                if self.check().is_err() {
                    match cancelled_at {
                        None => {
                            cancelled_at = Some(Instant::now());
                            signal("-TERM");
                        }
                        Some(start) if start.elapsed() >= Duration::from_secs(2) => {
                            signal("-KILL");
                        }
                        Some(_) => {}
                    }
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Ok((
                status.ok_or("missing process exit status")?,
                reader
                    .join()
                    .map_err(|_| "process stdout reader stopped")??,
                writer.join().map_err(|_| "process stdin writer stopped")?,
            ))
        })?;
        self.check()?;
        if !status.success() {
            return Err(format!(
                "{label} exited with {status}: {}",
                String::from_utf8_lossy(&output)
            )
            .into());
        }
        written?;
        Ok(String::from_utf8(output)?)
    }

    pub fn bounded_output(
        &self,
        process: Command,
        limit: usize,
        timeout: Duration,
    ) -> Outcome<String> {
        let fence = self
            .worker_fence
            .as_deref()
            .ok_or("Bounded output requires a service worker fence")?;
        supervisor::command(
            self,
            &process,
            fence,
            b"",
            supervisor::CommandMode::Artifact { limit, timeout },
        )
    }

    pub fn command_with_limits(
        &self,
        process: Command,
        input: &[u8],
        limit: usize,
        timeout: Duration,
        observe: Option<supervisor::OutputObserver<'_>>,
    ) -> Outcome<String> {
        self.check()?;
        let fence = self
            .worker_fence
            .as_deref()
            .ok_or("Bounded commands require a service worker fence")?;
        supervisor::command(
            self,
            &process,
            fence,
            input,
            supervisor::CommandMode::Bounded {
                limit,
                timeout,
                observe,
            },
        )
    }
}
