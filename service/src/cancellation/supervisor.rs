use super::{
    Cancellation, Outcome, OutputLimitExceeded, VerificationExecution, VerificationOutcome,
    WorkerExit, WorkerTimeout,
};
use std::env;
use std::ffi::OsString;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::mem::MaybeUninit;
use std::net::Shutdown;
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::os::unix::{
    net::UnixStream,
    process::{CommandExt, ExitStatusExt},
};
use std::path::Path;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::thread;
use std::time::{Duration, Instant};

const MAX_INPUT: usize = 64 * 1024 * 1024;
const VERIFICATION_STREAM_LIMIT: usize = 16 * 1024;
const POLL_DELAY: Duration = Duration::from_millis(25);
const STOP_GRACE: Duration = Duration::from_secs(2);
const STREAM_CONTROL: RawFd = 4;

fn supervisor_command(worker: &Command, fence: &Path, mode: Option<&str>) -> Outcome<Command> {
    let mut supervisor = Command::new(env::current_exe()?);
    supervisor.arg("__supervise");
    if let Some(mode) = mode {
        supervisor.arg(mode);
        if mode != "--bounded-command" {
            supervisor.env_clear();
        }
    }
    supervisor
        .arg(fence)
        .arg(worker.get_program())
        .args(worker.get_args())
        .process_group(0);
    if let Some(directory) = worker.get_current_dir() {
        supervisor.current_dir(directory);
    }
    for (key, value) in worker.get_envs() {
        match value {
            Some(value) => {
                supervisor.env(key, value);
            }
            None => {
                supervisor.env_remove(key);
            }
        }
    }
    Ok(supervisor)
}

struct VerificationStream {
    reader: UnixStream,
    bytes: Vec<u8>,
    truncated: bool,
    closed: bool,
}

impl VerificationStream {
    fn pair() -> io::Result<(Self, Stdio)> {
        let (reader, writer) = UnixStream::pair()?;
        reader.set_nonblocking(true)?;
        Ok((
            Self {
                reader,
                bytes: Vec::new(),
                truncated: false,
                closed: false,
            },
            Stdio::from(OwnedFd::from(writer)),
        ))
    }

    fn drain(&mut self) -> io::Result<bool> {
        if self.closed {
            return Ok(false);
        }
        let mut buffer = [0u8; 8192];
        match self.reader.read(&mut buffer) {
            Ok(0) => {
                self.closed = true;
                Ok(false)
            }
            Ok(length) => {
                let retained = length.min(VERIFICATION_STREAM_LIMIT - self.bytes.len());
                self.bytes.extend_from_slice(&buffer[..retained]);
                self.truncated |= retained < length;
                Ok(true)
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(false),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => Ok(true),
            Err(error) => Err(error),
        }
    }

    fn finish(&mut self) -> io::Result<()> {
        while !self.truncated && self.drain()? {}
        Ok(())
    }

    fn poll_fd(&self) -> libc::pollfd {
        libc::pollfd {
            fd: if self.closed {
                -1
            } else {
                self.reader.as_raw_fd()
            },
            events: libc::POLLIN,
            revents: 0,
        }
    }
}

fn wait_for_verification_output(
    stdout: &VerificationStream,
    stderr: &VerificationStream,
    remaining: Duration,
) -> io::Result<()> {
    let mut streams = [stdout.poll_fd(), stderr.poll_fd()];
    let timeout = remaining.min(POLL_DELAY).as_millis().max(1) as libc::c_int;
    if unsafe { libc::poll(streams.as_mut_ptr(), streams.len() as libc::nfds_t, timeout) } < 0 {
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
    Ok(())
}

pub(super) fn verification(
    cancellation: &Cancellation,
    worker: &Command,
    fence: &Path,
    timeout: Duration,
) -> Outcome<VerificationExecution> {
    let (control, supervisor_input) = UnixStream::pair()?;
    let (mut stdout, worker_stdout) = VerificationStream::pair()?;
    let (mut stderr, worker_stderr) = VerificationStream::pair()?;
    let started = Instant::now();
    let mut child = supervisor_command(worker, fence, Some("--verification"))?
        .stdin(Stdio::from(OwnedFd::from(supervisor_input)))
        .stdout(worker_stdout)
        .stderr(worker_stderr)
        .spawn()?;
    let result: io::Result<VerificationOutcome> = (|| loop {
        let remaining = timeout.saturating_sub(started.elapsed());
        if cancellation.check().is_err() || remaining.is_zero() {
            return Ok(VerificationOutcome::TimedOut);
        }
        if let Some(status) = child.try_wait()? {
            return Ok(if status.success() {
                VerificationOutcome::Passed
            } else {
                VerificationOutcome::Failed
            });
        }
        let received_stdout = stdout.drain()?;
        let received_stderr = stderr.drain()?;
        if !received_stdout && !received_stderr {
            wait_for_verification_output(&stdout, &stderr, remaining)?;
        }
    })();
    let _ = control.shutdown(Shutdown::Write);
    child.wait()?;
    cancellation.check()?;
    let outcome = result?;
    stdout.finish()?;
    stderr.finish()?;
    Ok(VerificationExecution {
        outcome,
        stdout: stdout.bytes,
        stderr: stderr.bytes,
        stdout_truncated: stdout.truncated,
        stderr_truncated: stderr.truncated,
    })
}

pub(crate) type OutputObserver<'a> = &'a mut (dyn FnMut(&[u8]) + Send);

pub(super) enum CommandMode<'a> {
    Standard,
    Artifact {
        limit: usize,
        timeout: Duration,
    },
    Bounded {
        limit: usize,
        timeout: Duration,
        observe: Option<OutputObserver<'a>>,
    },
}

pub(super) fn command(
    cancellation: &Cancellation,
    worker: &Command,
    fence: &Path,
    input: &[u8],
    mode: CommandMode<'_>,
) -> Outcome<String> {
    if input.len() > MAX_INPUT {
        return Err("Worker input exceeds 64 MiB".into());
    }
    let artifact = matches!(mode, CommandMode::Artifact { .. });
    let bounded = matches!(mode, CommandMode::Bounded { .. });
    let (limits, observe) = match mode {
        CommandMode::Standard => (None, None),
        CommandMode::Artifact { limit, timeout } => (Some((limit, timeout)), None),
        CommandMode::Bounded {
            limit,
            timeout,
            observe,
        } => (Some((limit, timeout)), observe),
    };
    let (control, supervisor_input) = UnixStream::pair()?;
    let mut sender = control.try_clone()?;
    let supervisor_mode = if bounded {
        Some("--bounded-command")
    } else {
        artifact.then_some("--bounded-output")
    };
    let mut supervisor = supervisor_command(worker, fence, supervisor_mode)?;
    if artifact {
        supervisor
            .env_clear()
            .env("PATH", env::var_os("PATH").unwrap_or_default());
    }
    supervisor
        .stdin(Stdio::from(OwnedFd::from(supervisor_input)))
        .stderr(if artifact {
            Stdio::null()
        } else {
            Stdio::inherit()
        });
    let (output, interrupt_output) = if bounded {
        let (reader, worker_output) = UnixStream::pair()?;
        let interrupt = reader.try_clone()?;
        supervisor.stdout(Stdio::from(OwnedFd::from(worker_output)));
        (Some(reader), Some(interrupt))
    } else {
        supervisor.stdout(Stdio::piped());
        (None, None)
    };
    let mut child = supervisor.spawn()?;
    drop(supervisor);
    let mut stdout: Box<dyn Read + Send> = match output {
        Some(socket) => Box::new(socket),
        None => Box::new(child.stdout.take().ok_or("missing supervisor stdout")?),
    };
    let output_too_large = std::sync::atomic::AtomicBool::new(false);
    thread::scope(|scope| -> Outcome<String> {
        let started = Instant::now();
        let overflow = &output_too_large;
        let writer = scope.spawn(move || -> io::Result<()> {
            sender.write_all(&(input.len() as u64).to_be_bytes())?;
            sender.write_all(input)
        });
        let reader = scope.spawn(move || {
            let mut output = Vec::new();
            if let Some((limit, _)) = limits {
                let mut stream = stdout.take(limit as u64 + 1);
                if let Some(observe) = observe {
                    let mut stream = BufReader::new(stream);
                    let mut offset = 0;
                    while stream.read_until(b'\n', &mut output)? != 0 {
                        if output.len() > limit {
                            break;
                        }
                        observe(&output[offset..]);
                        offset = output.len();
                    }
                } else {
                    stream.read_to_end(&mut output)?;
                }
                overflow.store(output.len() > limit, std::sync::atomic::Ordering::Relaxed);
            } else {
                stdout.read_to_end(&mut output)?;
            }
            Ok::<_, io::Error>(output)
        });
        let interrupt = || {
            let _ = control.shutdown(Shutdown::Write);
            if let Some(output) = &interrupt_output {
                let _ = output.shutdown(Shutdown::Read);
            }
        };
        let mut status = None;
        let (result, timed_out) = loop {
            let timed_out = limits.is_some_and(|(_, timeout)| started.elapsed() >= timeout);
            if cancellation.check().is_err()
                || timed_out
                || output_too_large.load(std::sync::atomic::Ordering::Relaxed)
            {
                interrupt();
                break (child.wait(), timed_out);
            }
            if status.is_none() {
                match child.try_wait() {
                    Ok(waited) => status = waited,
                    Err(error) => {
                        interrupt();
                        child.wait()?;
                        break (Err(error), false);
                    }
                }
            }
            if let Some(status) = status
                && (!bounded || reader.is_finished())
            {
                break (Ok(status), false);
            }
            thread::sleep(POLL_DELAY);
        };
        let _ = control.shutdown(Shutdown::Write);
        let written = writer
            .join()
            .map_err(|_| "supervisor input writer stopped")?;
        let output = reader
            .join()
            .map_err(|_| "supervisor output reader stopped")??;
        cancellation.check()?;
        let status = result?;
        if let Some((limit, timeout)) = limits {
            if output.len() > limit {
                return Err(OutputLimitExceeded.into());
            }
            if artifact && started.elapsed() >= timeout {
                return Err("Worker could not produce its output".into());
            }
            if timed_out {
                return Err(WorkerTimeout.into());
            }
            if artifact && !status.success() {
                return Err(WorkerExit(status).into());
            }
        }
        if !status.success() {
            return Err(format!(
                "{} exited with {status}: {}",
                worker.get_program().to_string_lossy(),
                String::from_utf8_lossy(&output)
            )
            .into());
        }
        written?;
        Ok(String::from_utf8(output)?)
    })
}

pub fn supervise(args: &[OsString]) -> Outcome<()> {
    let (verification, args) = match args {
        [mode, rest @ ..] if mode == "--verification" => (true, rest),
        _ => (false, args),
    };
    let (stream, args) = match args {
        [mode, rest @ ..] if mode == "--stream" => (true, rest),
        _ => (false, args),
    };
    let (bounded, args) = match args {
        [mode, rest @ ..] if mode == "--bounded-output" => (true, rest),
        _ => (false, args),
    };
    let (bounded_command, args) = match args {
        [mode, rest @ ..] if mode == "--bounded-command" => (true, rest),
        _ => (false, args),
    };
    let [fence, program, arguments @ ..] = args else {
        return Err("Missing worker supervision arguments".into());
    };
    let lock = File::open(fence)?;
    lock.lock_shared()?;
    adopt_orphans()?;
    let mut worker = Command::new(program);
    worker
        .args(arguments)
        .process_group(0)
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    if verification {
        let control = io::stdin().as_raw_fd();
        prepare_control(control)?;
        require_owner(control)?;
        let mut child = worker.stdin(Stdio::null()).spawn()?;
        let status = watch_worker(&mut child, control, Duration::ZERO, false)?;
        return stream_status(status);
    }
    if stream {
        prepare_control(STREAM_CONTROL)?;
        require_owner(STREAM_CONTROL)?;
        let mut child = worker.stdin(Stdio::inherit()).spawn()?;
        let status = watch_worker(&mut child, STREAM_CONTROL, Duration::ZERO, false)?;
        return stream_status(status);
    }

    let input = io::stdin();
    let mut size = [0; 8];
    input.lock().read_exact(&mut size)?;
    let size = usize::try_from(u64::from_be_bytes(size))?;
    if size > MAX_INPUT {
        return Err("Worker input exceeds 64 MiB".into());
    }
    let mut request = vec![0; size];
    input.lock().read_exact(&mut request)?;
    let control = input.as_raw_fd();
    prepare_control(control)?;
    require_owner(control)?;
    let mut child = worker
        .env("PIKA_LOCAL_WORKER_SUPERVISOR", env::current_exe()?)
        .env("PIKA_LOCAL_WORKER_FENCE", fence)
        .stdin(Stdio::piped())
        .spawn()?;
    let mut stdin = child.stdin.take().ok_or("missing worker stdin")?;
    let status = thread::scope(|scope| -> Outcome<ExitStatus> {
        let writer = scope.spawn(move || stdin.write_all(&request));
        let status = watch_worker(&mut child, control, STOP_GRACE, bounded_command)?;
        if status.success() {
            writer.join().map_err(|_| "worker input writer stopped")??;
        }
        Ok(status)
    })?;
    if bounded {
        return stream_status(status);
    }
    if !status.success() {
        return Err(format!("Worker exited with {status}").into());
    }
    Ok(())
}

fn stream_status(status: ExitStatus) -> Outcome<()> {
    if status.success() {
        return Ok(());
    }
    if let Some(signal) = status.signal() {
        unsafe {
            libc::signal(signal, libc::SIG_DFL);
            libc::raise(signal);
        }
        std::process::exit(128 + signal);
    }
    std::process::exit(status.code().unwrap_or(1));
}

fn prepare_control(control: RawFd) -> io::Result<()> {
    let status_flags = unsafe { libc::fcntl(control, libc::F_GETFL) };
    if status_flags < 0
        || unsafe { libc::fcntl(control, libc::F_SETFL, status_flags | libc::O_NONBLOCK) } < 0
        || unsafe { libc::fcntl(control, libc::F_SETFD, libc::FD_CLOEXEC) } < 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn require_owner(control: RawFd) -> Outcome<()> {
    if owner_connected(control)? {
        Ok(())
    } else {
        Err("Worker owner disconnected before launch".into())
    }
}

fn owner_connected(control: RawFd) -> io::Result<bool> {
    let mut frame = [0u8];
    loop {
        let read = unsafe { libc::read(control, frame.as_mut_ptr().cast(), frame.len()) };
        if read >= 0 {
            return Ok(false);
        }
        let error = io::Error::last_os_error();
        match error.kind() {
            io::ErrorKind::WouldBlock => return Ok(true),
            io::ErrorKind::Interrupted => {}
            _ => return Err(error),
        }
    }
}

fn observe_exit(pid: libc::pid_t) -> io::Result<bool> {
    loop {
        let mut status = MaybeUninit::<libc::siginfo_t>::zeroed();
        let result = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                status.as_mut_ptr(),
                libc::WEXITED | libc::WNOWAIT | libc::WNOHANG,
            )
        };
        if result == 0 {
            return Ok(unsafe { status.assume_init().si_pid() } == pid);
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

fn watch_worker(
    child: &mut Child,
    control: RawFd,
    grace: Duration,
    reap_escaped: bool,
) -> io::Result<ExitStatus> {
    let pid = child.id() as libc::pid_t;
    let mut disconnected_at = None;
    let observed = loop {
        match observe_exit(pid) {
            Ok(true) => break Ok(()),
            Ok(false) => {}
            Err(error) => break Err(error),
        }
        if let Some(disconnected_at) = disconnected_at {
            if Instant::elapsed(&disconnected_at) >= grace {
                break Ok(());
            }
        } else if !owner_connected(control).unwrap_or(false) {
            disconnected_at = Some(Instant::now());
            signal_group(pid, libc::SIGTERM);
        }
        thread::sleep(POLL_DELAY);
    };
    signal_group(pid, libc::SIGKILL);
    let _ = child.kill();
    let status = child.wait()?;
    if reap_escaped && cfg!(target_os = "linux") {
        reap_adopted_children()?;
        observed?;
        return Ok(status);
    }
    while group_exists(pid)? {
        reap_orphans(pid)?;
        thread::sleep(POLL_DELAY);
    }
    observed?;
    Ok(status)
}

#[cfg(target_os = "linux")]
fn reap_adopted_children() -> io::Result<()> {
    loop {
        match unsafe { libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) } {
            -1 => {
                let error = io::Error::last_os_error();
                match error.raw_os_error() {
                    Some(libc::ECHILD) => return Ok(()),
                    Some(libc::EINTR) => continue,
                    _ => return Err(error),
                }
            }
            0 => {}
            _ => continue,
        }
        let children = std::fs::read_to_string("/proc/thread-self/children")?;
        for pid in children
            .split_whitespace()
            .filter_map(|pid| pid.parse().ok())
            .filter(|pid| *pid > 1)
        {
            match observe_exit(pid) {
                Ok(false) => {
                    if unsafe { libc::kill(pid, libc::SIGKILL) } != 0 {
                        let error = io::Error::last_os_error();
                        if error.raw_os_error() != Some(libc::ESRCH) {
                            return Err(error);
                        }
                    }
                }
                Ok(true) => {}
                Err(error) if error.raw_os_error() == Some(libc::ECHILD) => {}
                Err(error) => return Err(error),
            }
        }
        thread::sleep(POLL_DELAY);
    }
}

#[cfg(not(target_os = "linux"))]
fn reap_adopted_children() -> io::Result<()> {
    Ok(())
}

fn signal_group(pid: libc::pid_t, signal: libc::c_int) {
    unsafe { libc::kill(-pid, signal) };
}

fn group_exists(pid: libc::pid_t) -> io::Result<bool> {
    if unsafe { libc::kill(-pid, 0) } == 0 {
        return Ok(true);
    }
    let error = io::Error::last_os_error();
    match error.raw_os_error() {
        Some(libc::ESRCH) => Ok(false),
        Some(libc::EPERM) => Ok(true),
        _ => Err(error),
    }
}

#[cfg(target_os = "linux")]
fn adopt_orphans() -> io::Result<()> {
    let result = unsafe {
        libc::prctl(
            libc::PR_SET_CHILD_SUBREAPER,
            1 as libc::c_ulong,
            0 as libc::c_ulong,
            0 as libc::c_ulong,
            0 as libc::c_ulong,
        )
    };
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(not(target_os = "linux"))]
fn adopt_orphans() -> io::Result<()> {
    Ok(())
}

#[cfg(target_os = "linux")]
fn reap_orphans(pid: libc::pid_t) -> io::Result<()> {
    loop {
        let status = unsafe { libc::waitpid(-pid, std::ptr::null_mut(), libc::WNOHANG) };
        if status == 0 {
            return Ok(());
        }
        if status < 0 {
            let error = io::Error::last_os_error();
            match error.raw_os_error() {
                Some(libc::ECHILD) => return Ok(()),
                Some(libc::EINTR) => {}
                _ => return Err(error),
            }
        }
    }
}

#[cfg(not(target_os = "linux"))]
fn reap_orphans(_: libc::pid_t) -> io::Result<()> {
    Ok(())
}
