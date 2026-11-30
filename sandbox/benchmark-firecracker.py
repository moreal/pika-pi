import argparse
import hashlib
import json
import os
import selectors
import shlex
import shutil
import stat
import statistics
import subprocess
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


def output(*argv):
    return subprocess.check_output(argv, text=True, timeout=30).strip()


def store_closure(toolchain):
    roots = sorted({Path(*tool.parts[:4]) for tool in toolchain})
    closure = output("nix-store", "--query", "--requisites", *roots).splitlines()
    if not closure or any(Path(path).parent != Path("/nix/store") for path in closure):
        raise ValueError("The toolchain must resolve to a local Nix store closure.")
    return sorted(set(closure))


def build_root(disk, busybox, toolchain, closure):
    with tempfile.TemporaryDirectory(dir=disk.parent) as directory:
        root = Path(directory)
        for subdirectory in ("bin", "dev", "nix/store", "work"):
            (root / subdirectory).mkdir(parents=True)
        shutil.copy2(busybox, root / "bin/busybox")
        shutil.copy2(Path(__file__).with_name("benchmark-toolchain.sh"), root / "bin/benchmark-toolchain.sh")
        subprocess.run(["cp", "-a", "--", *closure, root / "nix/store"], check=True, timeout=300)
        init = root / "init"
        init.write_text(f"""#!/bin/busybox sh
set -eu
if [ ! -c /dev/console ]; then
    /bin/busybox mount -t devtmpfs devtmpfs /dev
fi
exec </dev/null >/dev/console 2>&1
/bin/busybox mount -t tmpfs -o nosuid,nodev,size=256m tmpfs /work
printf 'PIKA_BENCH_READY\n'
/bin/busybox sh /bin/benchmark-toolchain.sh {shlex.join(map(str, toolchain))}
printf 'PIKA_BENCH_DONE node git sqlite rustc\n'
exec /bin/busybox sleep 180
""")
        init.chmod(0o755)
        size = int(output("du", "-s", "-B1", "--apparent-size", root).split()[0])
        block_size = 4096
        image_size = size * 5 // 4 + 64 * 1024 * 1024
        with disk.open("wb") as image:
            image.truncate((image_size + block_size - 1) // block_size * block_size)
        subprocess.run([
            "mke2fs", "-q", "-t", "ext4", "-O", "^orphan_file,^metadata_csum_seed", "-F", "-d", root, disk,
        ], check=True, timeout=300)


def vm_config(kernel, disk, memory):
    console = "keep_bootcon console=ttyS0" if os.uname().machine == "aarch64" else "console=ttyS0"
    return {
        "boot-source": {
            "kernel_image_path": str(kernel),
            "boot_args": f"{console} reboot=k panic=1 ro init=/init",
        },
        "drives": [{
            "drive_id": "rootfs",
            "path_on_host": str(disk),
            "is_root_device": True,
            "is_read_only": True,
        }],
        "machine-config": {"vcpu_count": 1, "mem_size_mib": memory},
    }


def launch(guest, config, executable):
    started = time.perf_counter()
    guest["process"] = process = subprocess.Popen(
        [executable, "--no-api", "--config-file", config],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
    )
    deadline = started + 60
    first_marker = None
    pending = b""
    log = bytearray()
    with selectors.DefaultSelector() as selector:
        selector.register(process.stdout, selectors.EVENT_READ)
        while selector.select(max(0, deadline - time.perf_counter())):
            chunk = os.read(process.stdout.fileno(), 65_536)
            if not chunk:
                break
            log.extend(chunk)
            del log[:-8192]
            *lines, pending = (pending + chunk).split(b"\n")
            for line in lines:
                line = line.rstrip(b"\r")
                if line == b"PIKA_BENCH_READY":
                    first_marker = time.perf_counter()
                if line == b"PIKA_BENCH_DONE node git sqlite rustc" and first_marker is not None:
                    return round((first_marker - started) * 1000, 2)
            if time.perf_counter() >= deadline:
                break
    raise RuntimeError(f"Firecracker guest did not complete the probe: {log.decode(errors='replace')}")


def pss_kib(process):
    if process.poll() is not None:
        raise RuntimeError("A microVM exited before cancellation.")
    for line in Path(f"/proc/{process.pid}/smaps_rollup").read_text().splitlines():
        if line.startswith("Pss:"):
            return int(line.split()[1])
    raise RuntimeError(f"Could not read PSS for process {process.pid}.")


def measure(config, executable, count):
    guests = [{} for _ in range(count)]
    try:
        with ThreadPoolExecutor(max_workers=count) as threads:
            starts = list(threads.map(lambda guest: launch(guest, config, executable), guests))
        memory = sum(pss_kib(guest["process"]) for guest in guests)
    finally:
        processes = [guest["process"] for guest in guests if "process" in guest]
        cancelling = time.perf_counter()
        for process in processes:
            if process.poll() is None:
                process.kill()
        for process in processes:
            process.wait(timeout=15)
            process.stdout.close()
    if any(process.returncode != -9 for process in processes):
        raise RuntimeError("Expected a running microVM to be killed and reaped for each cancellation.")
    return {"startupMs": starts, "totalPssKiB": memory, "cleanupMs": round((time.perf_counter() - cancelling) * 1000, 2)}


def summary(values):
    return {"median": statistics.median(values), "min": min(values), "max": max(values)}


def main():
    parser = argparse.ArgumentParser(description="Measure direct Firecracker boot, toolchain execution, memory and cancellation.")
    parser.add_argument("kernel", type=Path)
    parser.add_argument("busybox", type=Path)
    parser.add_argument("toolchain", type=Path, nargs=4, metavar=("NODE", "GIT", "SQLITE3", "RUSTC"))
    parser.add_argument("--memory-mib", type=int, default=512)
    args = parser.parse_args()
    try:
        rounds = int(os.environ.get("PIKA_BENCH_ROUNDS", "5"))
        if rounds < 1:
            raise ValueError
    except ValueError:
        parser.error("PIKA_BENCH_ROUNDS must be a positive integer.")
    kvm = Path("/dev/kvm")
    if os.uname().sysname != "Linux" or not kvm.exists() or not stat.S_ISCHR(kvm.stat().st_mode) or not os.access(kvm, os.R_OK | os.W_OK):
        parser.error("A Linux host with read/write access to /dev/kvm is required.")
    if not args.kernel.is_file() or not args.busybox.is_file() or args.memory_mib < 256:
        parser.error("Provide a guest kernel, a static BusyBox and at least 256 MiB of guest memory.")
    if any(not tool.is_relative_to("/nix/store") or not os.access(tool, os.X_OK) for tool in args.toolchain):
        parser.error("Pass absolute Nix store executables for Node, Git, SQLite and rustc.")
    executable = shutil.which("firecracker")
    if not executable:
        parser.error("firecracker must be on PATH.")

    samples = []
    try:
        closure = store_closure(args.toolchain)
        with args.kernel.open("rb") as kernel:
            kernel_digest = hashlib.file_digest(kernel, "sha256").hexdigest()
        print(json.dumps({
            "kernel": os.uname().release, "architecture": os.uname().machine, "cpus": os.cpu_count(),
            "load": os.getloadavg(), "firecracker": output(executable, "--version").splitlines()[0],
            "kernelSha256": kernel_digest, "guestVcpus": 1, "guestMemoryMiB": args.memory_mib,
            "toolchain": [output(tool, "--version").splitlines()[0] for tool in args.toolchain], "network": "none",
        }), flush=True)
        with tempfile.TemporaryDirectory(
            prefix="pika-firecracker-benchmark.", dir=os.environ.get("TMPDIR", "/var/tmp"),
        ) as directory:
            disk = Path(directory) / "rootfs.ext4"
            build_root(disk, args.busybox, args.toolchain, closure)
            config = Path(directory) / "vm.json"
            config.write_text(json.dumps(vm_config(args.kernel.resolve(), disk, args.memory_mib)))
            for run in range(1, rounds + 1):
                sample = {"run": run, "single": measure(config, executable, 1), "four": measure(config, executable, 4)}
                samples.append(sample)
                print(json.dumps(sample), flush=True)
        print(json.dumps({
            "samples": len(samples),
            "verifiedSandboxes": sum(len(sample[scale]["startupMs"]) for sample in samples for scale in ("single", "four")),
            "failures": 0,
            "singleStartupMs": summary([sample["single"]["startupMs"][0] for sample in samples]),
            "fourStartupMs": summary([value for sample in samples for value in sample["four"]["startupMs"]]),
            "fourTotalPssKiB": summary([sample["four"]["totalPssKiB"] for sample in samples]),
            "fourCleanupMs": summary([sample["four"]["cleanupMs"] for sample in samples]),
        }), flush=True)
    except (OSError, ValueError, subprocess.SubprocessError, RuntimeError) as error:
        parser.exit(1, json.dumps({"failures": 1, "completedSamples": len(samples), "error": str(error)}) + "\n")


if __name__ == "__main__":
    main()
