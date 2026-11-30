#!/usr/bin/env bash
set -euo pipefail

backend=${1-}
if [[ $# != 6 && $# != 7 ]] || [[ $(uname -s) != Linux || $EUID != 0 ]]; then
    echo "Usage on a disposable Linux host: sudo bash sandbox/benchmark-containerd.sh gvisor STATIC_BUSYBOX NODE GIT SQLITE3 RUSTC" >&2
    echo "   or: sudo bash sandbox/benchmark-containerd.sh kata KATA_CONFIG STATIC_BUSYBOX NODE GIT SQLITE3 RUSTC" >&2
    exit 2
fi
case "$backend:$#" in
    gvisor:6) runtime_tools=(containerd-shim-runsc-v1 runsc) ;;
    kata:7)
        if [[ ! -c /dev/kvm || ! -r /dev/kvm || ! -w /dev/kvm ]]; then
            echo "Kata requires read/write access to /dev/kvm." >&2
            exit 2
        fi
        runtime_tools=(containerd-shim-kata-v2)
        ;;
    *) echo "Expected gvisor with five paths or kata with a config and five paths." >&2; exit 2 ;;
esac
for tool in containerd ctr python3 "${runtime_tools[@]}"; do
    command -v "$tool" >/dev/null || { echo "Missing executable: $tool" >&2; exit 2; }
done

umask 077
exec python3 - "$(dirname -- "${BASH_SOURCE[0]}")/benchmark-toolchain.sh" "$@" <<'PY'
import concurrent.futures
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import statistics
import subprocess
import sys
import tempfile
import time

workload = Path(sys.argv[1])
backend = sys.argv[2]
kata = backend == "kata"
try:
    rounds = int(os.environ.get("PIKA_BENCH_ROUNDS", "5"))
    if rounds < 1:
        raise ValueError
except ValueError:
    raise SystemExit("PIKA_BENCH_ROUNDS must be a positive integer.") from None
if kata:
    import tomllib

    runtime_config = Path(sys.argv[3]).resolve(strict=True)
    with runtime_config.open("rb") as source:
        settings = tomllib.load(source)
    qemu = settings.get("hypervisor", {}).get("qemu", {})
    kata_runtime = settings.get("runtime", {})
    factory = settings.get("factory", {})
    if (qemu.get("shared_fs") != "virtio-fs" or kata_runtime.get("internetworking_model") != "none"
            or kata_runtime.get("disable_new_netns", False)):
        raise SystemExit("Use the Kata QEMU configuration with virtio-fs, network model none, and a private network namespace.")
    if factory.get("enable_template", False) or factory.get("vm_cache_number", 0) != 0:
        raise SystemExit("Disable Kata VM templating and caching for fresh sandbox measurements.")
    kvm_get_api_version = 0xAE00
    with open("/dev/kvm", "r+b", buffering=0) as kvm:
        if fcntl.ioctl(kvm, kvm_get_api_version) != 12:
            raise SystemExit("The host KVM API is unavailable.")
    busybox, *toolchain = map(Path, sys.argv[4:])
else:
    busybox, *toolchain = map(Path, sys.argv[3:])
if not all(path.is_absolute() and os.access(path, os.X_OK) for path in [busybox, *toolchain]):
    raise SystemExit("All inputs must be absolute executable paths.")
if not all(path.is_relative_to("/nix/store") for path in toolchain):
    raise SystemExit("Pass Nix store executables for Node, Git, SQLite and rustc.")
if kata:
    probe_environment = """
    interfaces=$(/bin/busybox ls /sys/class/net)
    if [ "$interfaces" != lo ]; then
        printf 'Unexpected guest network interfaces: %s\n' "$interfaces" >&2
        exit 1
    fi
"""
else:
    probe_environment = "/bin/busybox dmesg >/out/kernel.log"
probe = """
    set -eu
    exec 2>/out/probe.log
    printf 'ready\n' >/out/ready
""" + probe_environment + """
    /bin/busybox sh /bin/benchmark-toolchain.sh "$@"
    printf 'node git sqlite rustc\n' >/out/done.tmp
    /bin/busybox mv /out/done.tmp /out/done
    exec /bin/busybox sleep 180
"""
scope = Path(tempfile.mkdtemp(prefix=f"pika-{backend}-benchmark.", dir="/tmp"))
socket = scope / "containerd.sock"
namespace = "pika-benchmark"
runsc_root = scope / "runsc" / namespace
runsc = shutil.which("runsc")
runtime_name = "io.containerd.kata.v2" if kata else "io.containerd.runsc.v1"
if not kata:
    runtime_config = scope / "runsc.toml"
daemon = None
ids = []
samples = []


def call(*args, check=True):
    return subprocess.run(args, check=check, timeout=15, text=True, capture_output=True)


def ctr(*args, check=True):
    return call("ctr", "--address", str(socket), "--namespace", namespace, *args, check=check)


def wait_for(condition, description, timeout=12):
    deadline = time.perf_counter() + timeout
    while time.perf_counter() < deadline:
        if condition():
            return
        time.sleep(0.004)
    raise RuntimeError(description)


def kata_process(name, arguments, executable):
    target = os.fsencode(name)
    if executable.startswith(b"containerd-shim-kata") and target in arguments:
        return "shim"
    if (executable.startswith(b"qemu-system-") or executable == b"qemu-kvm") and b"sandbox-" + target in arguments:
        return "qemu"
    if executable.startswith(b"virtiofsd") and any(b"/" + target + b"/" in arg for arg in arguments):
        return "virtiofsd"
    return None


def scoped_processes():
    signatures = (b"runsc-sandbox", b"runsc-gofer", b"containerd-shim-runsc")
    marker = os.fsencode(str(scope) + "/")
    matches = {}
    for process in Path("/proc").iterdir():
        if not process.name.isdecimal():
            continue
        try:
            arguments = (process / "cmdline").read_bytes()
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            continue
        argv = arguments.split(b"\0")
        if kata:
            executable = os.path.basename(argv[0])
            for name in ids:
                kind = kata_process(name, argv[1:], executable)
                if kind:
                    matches[process] = (name, kind)
                    break
        elif marker in arguments and any(signature in argv[0] for signature in signatures):
            matches[process] = None
    return matches


def pss_kib(process):
    values = (process / "smaps_rollup").read_text().splitlines()
    return int(next(line.split()[1] for line in values if line.startswith("Pss:")))


def verify_cleanup():
    if ctr("tasks", "ls", "-q").stdout.strip() or ctr("containers", "ls", "-q").stdout.strip():
        raise RuntimeError("Task or container survived cancellation")
    if not kata and json.loads(call(runsc, "--root", str(runsc_root), "list", "--format=json").stdout):
        raise RuntimeError("A runsc sandbox survived cancellation")
    wait_for(lambda: not scoped_processes(), "Scoped processes survived cancellation")


def cancel(names, check=True):
    for name in names:
        ctr("tasks", "kill", "--signal", "SIGKILL", "--all", name, check=check)
    for name in names:
        ctr("tasks", "rm", "--force", name, check=check)
        ctr("containers", "rm", name, check=check)
        if not check and not kata:
            call(runsc, "--root", str(runsc_root), "delete", "--force", name, check=False)


def configure(name, template):
    directory = scope / name
    directory.mkdir()
    (directory / "out").mkdir()
    spec = json.loads(template)
    spec["root"] = {"path": str(scope / "rootfs"), "readonly": True}
    spec["process"].update(terminal=False, cwd="/work", args=[
        "/bin/busybox", "sh", "-c", probe, "probe", *map(str, toolchain),
    ])
    spec["mounts"].extend([
        {"destination": "/nix/store", "type": "bind", "source": "/nix/store", "options": ["rbind", "ro", "rprivate"]},
        {"destination": "/out", "type": "bind", "source": str(directory / "out"), "options": ["bind", "rw"]},
        {"destination": "/work", "type": "tmpfs", "source": "tmpfs", "options": ["nosuid", "nodev", "size=256m"]},
    ])
    (directory / "config.json").write_text(json.dumps(spec))
    ids.append(name)


def launch(name):
    directory = scope / name
    start = time.perf_counter()
    launch = subprocess.Popen([
        "ctr", "--address", str(socket), "--namespace", namespace, "run", "--detach", "--null-io",
        "--runtime", runtime_name, "--runtime-config-path", str(runtime_config),
        "--config", str(directory / "config.json"), name,
    ], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    try:
        timeout = 60 if kata else 12
        wait_for(lambda: (directory / "out/ready").is_file() or launch.poll() not in (0, None), f"{name} never wrote its first marker", timeout)
        startup = (time.perf_counter() - start) * 1000
        _, error = launch.communicate(timeout=15)
        if launch.returncode:
            raise RuntimeError(f"{name} startup exited {launch.returncode}: {error.strip()}")
        wait_for(lambda: (directory / "out/done").is_file(), f"{name} toolchain probe did not complete", timeout)
        if (directory / "out/done").read_text() != "node git sqlite rustc\n":
            raise RuntimeError(f"{name} reported incomplete toolchain work")
        if not kata and "Starting gVisor" not in (directory / "out/kernel.log").read_text():
            raise RuntimeError(f"{name} did not run on gVisor")
        return startup
    finally:
        if launch.poll() is None:
            launch.kill()
            launch.communicate()


def measure(run, count, template):
    run_id = scope.name.rsplit(".", 1)[-1].encode().hex()
    names = [f"{backend}-{run_id}-{run}-{count}-{worker}" for worker in range(count)]
    for name in names:
        configure(name, template)
    with concurrent.futures.ThreadPoolExecutor(max_workers=count) as threads:
        starts = list(threads.map(launch, names))
    tasks = {line.split()[0]: line.split()[2] for line in ctr("tasks", "ls").stdout.splitlines()[1:]}
    if any(tasks.get(name) != "RUNNING" for name in names) or len(tasks) != count:
        raise RuntimeError("Expected live sandbox count did not match")
    members = scoped_processes()
    if kata:
        expected = {(name, kind) for name in names for kind in ("shim", "qemu", "virtiofsd")}
        if set(members.values()) != expected:
            raise RuntimeError(f"Could not identify every Kata shim, QEMU and virtiofsd process: {list(members.values())}")
    if len(members) < count * 3:
        raise RuntimeError(f"Found only {len(members)} scope-matched runtime processes")
    runtime_kib = sum(map(pss_kib, members))
    daemon_kib = pss_kib(Path(f"/proc/{daemon.pid}"))
    cancel_started = time.perf_counter()
    cancel(names)
    verify_cleanup()
    for name in names:
        ids.remove(name)
    return {
        "startupMs": [round(value, 2) for value in starts],
        "runtimePssKiB": runtime_kib,
        "daemonPssKiB": daemon_kib,
        "cleanupMs": round((time.perf_counter() - cancel_started) * 1000, 2),
        "runtimeProcesses": len(members),
    }


try:
    if kata:
        runtime_metadata = {
            "kataShim": call("containerd-shim-kata-v2", "-v").stdout.strip(),
            "kataConfigSha256": hashlib.sha256(runtime_config.read_bytes()).hexdigest(),
            "guestVcpus": qemu.get("default_vcpus"),
            "guestMemoryMiB": qemu.get("default_memory"),
        }
    else:
        runtime_metadata = {"runsc": call(runsc, "--version").stdout.strip(), "platform": "systrap"}
    print(json.dumps({
        "kernel": os.uname().release, "architecture": os.uname().machine, "cpus": os.cpu_count(), "load": os.getloadavg(),
        "backend": backend, **runtime_metadata,
        "containerd": call("containerd", "--version").stdout.strip(),
        "toolchain": [call(str(tool), "--version").stdout.strip().splitlines()[0] for tool in toolchain],
        "network": "none",
    }), flush=True)
    (scope / "rootfs/bin").mkdir(parents=True)
    shutil.copy2(busybox, scope / "rootfs/bin/busybox")
    shutil.copy2(workload, scope / "rootfs/bin/benchmark-toolchain.sh")
    if kata:
        for mountpoint in ("dev", "proc", "sys", "nix/store", "out", "work"):
            (scope / "rootfs" / mountpoint).mkdir(parents=True)
        template = call("ctr", "oci", "spec").stdout
    else:
        subprocess.run([runsc, "spec", "--", "/bin/busybox"], cwd=scope, check=True, timeout=10)
        template = (scope / "config.json").read_text()
        runtime_config.write_text(f'root = "{scope / "runsc"}"\nbinary_name = "{runsc}"\n[runsc_config]\nplatform = "systrap"\nnetwork = "none"\n')
    (scope / "containerd.toml").write_text('version = 3\ndisabled_plugins = ["io.containerd.grpc.v1.cri", "io.containerd.cri.v1.images", "io.containerd.cri.v1.runtime"]\n')
    with (scope / "containerd.log").open("w") as log:
        daemon = subprocess.Popen(["containerd", "--config", str(scope / "containerd.toml"),
            "--root", str(scope / "root"), "--state", str(scope / "state"), "--address", str(socket)], stdout=log, stderr=log)
    wait_for(lambda: ctr("version", check=False).returncode == 0, "Private containerd did not start")
    baseline = pss_kib(Path(f"/proc/{daemon.pid}"))
    for run in range(1, rounds + 1):
        sample = {"run": run, "single": measure(run, 1, template), "four": measure(run, 4, template)}
        samples.append(sample)
        print(json.dumps(sample), flush=True)

    def summarize(values):
        return {"median": statistics.median(values), "min": min(values), "max": max(values)}

    print(json.dumps({
        "samples": len(samples), "verifiedSandboxes": sum(len(sample["single"]["startupMs"]) + len(sample["four"]["startupMs"]) for sample in samples),
        "failures": 0, "daemonBaselinePssKiB": baseline,
        "singleStartupMs": summarize([sample["single"]["startupMs"][0] for sample in samples]),
        "fourStartupMs": summarize([start for sample in samples for start in sample["four"]["startupMs"]]),
        "fourTotalPssKiB": summarize([sample["four"]["runtimePssKiB"] + sample["four"]["daemonPssKiB"] for sample in samples]),
        "fourCleanupMs": summarize([sample["four"]["cleanupMs"] for sample in samples]),
    }), flush=True)
except (OSError, ValueError, subprocess.SubprocessError, RuntimeError) as error:
    print(json.dumps({"failures": 1, "completedSamples": len(samples), "error": str(error)}), file=sys.stderr)
    for path in scope.glob("*/out/probe.log"):
        if path.stat().st_size:
            print(f"{path.parent.parent.name}: {path.read_text()[-4096:]}", file=sys.stderr)
    if (scope / "containerd.log").is_file():
        print((scope / "containerd.log").read_text()[-4096:], file=sys.stderr)
    raise SystemExit(1)
finally:
    if daemon is not None:
        if daemon.poll() is None:
            cancel(ids, check=False)
            daemon.terminate()
            try:
                daemon.wait(timeout=10)
            except subprocess.TimeoutExpired:
                daemon.kill()
                daemon.wait()
    network_mount = runsc_root / "null-netns"
    if not kata and call("mountpoint", "-q", str(network_mount), check=False).returncode == 0:
        call("umount", str(network_mount))
    shutil.rmtree(scope)
PY
