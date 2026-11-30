import argparse
import itertools
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys
import tomllib


BACKENDS = ("gvisor", "kata", "firecracker")
HOST_FIELDS = ("kernel", "architecture", "cpus", "toolchain", "network")
SCRIPTS = Path(__file__).resolve().parent


def emit(record):
    print(json.dumps(record), flush=True)


def run_sample(command):
    result = subprocess.run(command, env={**os.environ, "PIKA_BENCH_ROUNDS": "1"}, stdout=subprocess.PIPE, text=True)
    if result.returncode:
        if result.stdout:
            print(result.stdout, end="", file=sys.stderr)
        raise ValueError(f"Benchmark exited with status {result.returncode}.")
    metadata, sample, summary = map(json.loads, result.stdout.splitlines())
    if (summary["failures"] != 0 or summary["samples"] != 1 or summary["verifiedSandboxes"] != 5
            or sample["run"] != 1 or len(sample["single"]["startupMs"]) != 1 or len(sample["four"]["startupMs"]) != 4):
        raise ValueError("Expected one verified startup and four verified concurrent startups with no failures.")
    return metadata, sample, summary


def summary(values):
    return {"median": statistics.median(values), "min": min(values), "max": max(values)}


def summarize(batches):
    return {
        "samples": len(batches),
        "verifiedSandboxes": sum(result["verifiedSandboxes"] for _, result in batches),
        "singleStartupMs": summary([result["singleStartupMs"]["median"] for _, result in batches]),
        "fourStartupMs": summary([time for sample, _ in batches for time in sample["four"]["startupMs"]]),
        "fourTotalPssKiB": summary([result["fourTotalPssKiB"]["median"] for _, result in batches]),
        "fourCleanupMs": summary([result["fourCleanupMs"]["median"] for _, result in batches]),
    }


def compare(commands, memory):
    rounds = tuple(itertools.permutations(BACKENDS))
    emit({"type": "comparison", "order": rounds, "guestVcpus": 1, "guestMemoryMiB": memory})
    host = None
    inputs_by_backend = {}
    batches = {backend: [] for backend in BACKENDS}
    for round_number, order in enumerate(rounds, 1):
        for backend in order:
            print(f"Round {round_number}/{len(rounds)}: {backend}", file=sys.stderr, flush=True)
            try:
                metadata, sample, result = run_sample(commands[backend])
                observed_host = {field: metadata[field] for field in HOST_FIELDS}
                if observed_host["network"] != "none" or (host is not None and host != observed_host):
                    raise ValueError("Host, toolchain or network metadata changed during the comparison.")
                host = observed_host
                if backend != "gvisor" and (metadata["guestVcpus"], metadata["guestMemoryMiB"]) != (1, memory):
                    raise ValueError("Kata and Firecracker must use one vCPU and the same memory.")
                stable_metadata = {name: value for name, value in metadata.items() if name != "load"}
                if inputs_by_backend.setdefault(backend, stable_metadata) != stable_metadata:
                    raise ValueError("Benchmark configuration changed during the comparison.")
            except (OSError, TypeError, ValueError, KeyError) as error:
                raise ValueError(f"Round {round_number} {backend}: {error}") from error
            batches[backend].append((sample, result))
            emit({"type": "sample", "round": round_number, "backend": backend, "metadata": metadata,
                  "measurement": sample, "backendSummary": result})
    emit({"type": "summary", "failures": 0, "backends": {backend: summarize(samples) for backend, samples in batches.items()}})


def main():
    parser = argparse.ArgumentParser(description="Compare Linux sandbox backends using the same toolchain on one KVM host.")
    parser.add_argument("kata_config", type=Path)
    parser.add_argument("firecracker_kernel", type=Path)
    parser.add_argument("busybox", type=Path)
    parser.add_argument("toolchain", nargs=4, metavar=("NODE", "GIT", "SQLITE3", "RUSTC"))
    args = parser.parse_args()
    kvm = Path("/dev/kvm")
    if sys.platform != "linux" or os.geteuid() != 0 or not kvm.is_char_device() or not os.access(kvm, os.R_OK | os.W_OK):
        parser.error("Run as root on a disposable Linux host with read/write access to /dev/kvm.")
    try:
        with args.kata_config.open("rb") as source:
            qemu = tomllib.load(source)["hypervisor"]["qemu"]
        memory = qemu["default_memory"]
        if qemu["default_vcpus"] != 1 or type(memory) is not int or memory < 256:
            raise ValueError("Set the Kata QEMU defaults to one vCPU and at least 256 MiB of memory.")
        common = [str(args.busybox.resolve(strict=True)), *args.toolchain]
        compare({
            "gvisor": ["bash", SCRIPTS / "benchmark-gvisor.sh", *common],
            "kata": ["bash", SCRIPTS / "benchmark-containerd.sh", "kata", str(args.kata_config), *common],
            "firecracker": [sys.executable, SCRIPTS / "benchmark-firecracker.py", str(args.firecracker_kernel),
                            *common, "--memory-mib", str(memory)],
        }, memory)
    except (OSError, TypeError, ValueError, KeyError) as error:
        parser.exit(1, f"Comparison failed: {error}\n")


if __name__ == "__main__":
    main()
