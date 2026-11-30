#!/usr/bin/python3 -I
import json
import pathlib
import subprocess
import sys
import time

unit = "pika-pi-device.service"
controls = ("cpu.max", "memory.max", "memory.swap.max", "pids.max")


def read_limits(group):
    return [(group / field).read_text().strip() for field in controls]


def watch(root):
    print(json.dumps(read_limits(root)), flush=True)
    sampled = set()
    maximum_active = 0
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        active = 0
        for group in root.glob("pika-tool-*"):
            try:
                if "populated 1" in (group / "cgroup.events").read_text().splitlines():
                    active += 1
                    if group.name not in sampled:
                        print(json.dumps(read_limits(group)), flush=True)
                        sampled.add(group.name)
            except FileNotFoundError:
                pass
        maximum_active = max(maximum_active, active)
        time.sleep(0.025)
    print(json.dumps(maximum_active), flush=True)


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in {"watch", "clean"}:
        raise SystemExit("Expected watch or clean")
    subprocess.run(["/usr/bin/systemctl", "is-active", "--quiet", unit], check=True)
    relative = subprocess.check_output(
        ["/usr/bin/systemctl", "show", "-p", "ControlGroup", "--value", unit], text=True
    ).strip()
    if relative != "/system.slice/" + unit:
        raise SystemExit("Unexpected Device service cgroup")
    root = pathlib.Path("/sys/fs/cgroup" + relative)
    if sys.argv[1] == "watch":
        watch(root)
    elif any(root.glob("pika-tool-*")):
        raise SystemExit("Attempt cgroups were not removed")


if __name__ == "__main__":
    main()
