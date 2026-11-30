#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 || $1 != /* || ! -x $1 || $(uname -s) != Linux || $EUID != 0 ]]; then
    echo "Usage on a disposable Linux host: sudo bash sandbox/verify-gvisor.sh /absolute/path/to/static-busybox" >&2
    exit 2
fi
for tool in containerd ctr containerd-shim-runsc-v1 runsc python3; do
    command -v "$tool" >/dev/null || { echo "Missing executable: $tool" >&2; exit 2; }
done
busybox=$1
runtime=$(command -v runsc)
umask 077
work=$(mktemp -d /tmp/pika-gvisor.XXXXXX)
socket="$work/containerd.sock"
namespace=pika-smoke
network_mount="$work/runsc/$namespace/null-netns"
daemon=

ctr_private() {
    timeout -k 1s 8s ctr --address "$socket" --namespace "$namespace" "$@"
}

cleanup() {
    local result=$1
    trap - EXIT
    if (( result != 0 )) && [[ -f $work/containerd.log ]]; then
        tail -n 20 "$work/containerd.log" >&2
        if [[ -f $work/runsc-boot.log ]]; then
            tail -n 20 "$work/runsc-boot.log" >&2
        fi
    fi
    if [[ -n $daemon ]]; then
        if (( result != 0 )); then
            ctr_private tasks kill --signal SIGKILL --all probe >/dev/null 2>&1 || true
            ctr_private tasks rm --force probe >/dev/null 2>&1 || true
            ctr_private containers rm probe >/dev/null 2>&1 || true
            timeout -k 1s 3s "$runtime" --root "$work/runsc/$namespace" delete --force probe >/dev/null 2>&1 || true
        fi
        if kill "$daemon" 2>/dev/null; then
            for ((poll=0; poll<20; poll++)); do
                if ! kill -0 "$daemon" 2>/dev/null; then break; fi
                sleep .1
            done
            kill -KILL "$daemon" 2>/dev/null || true
        fi
        wait "$daemon" 2>/dev/null || true
    fi
    if mountpoint -q "$network_mount"; then
        umount "$network_mount" || { echo "Could not unmount $network_mount" >&2; exit 1; }
    fi
    rm -rf -- "$work"
    if (( result == 0 )); then
        echo "PASS: gVisor executed and cancelled the workload, with no tasks or sandbox processes left"
    fi
    exit "$result"
}
trap 'cleanup "$?"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

install -Dm755 "$busybox" "$work/rootfs/bin/busybox"
mkdir "$work/out"
cat > "$work/containerd.toml" <<'CONFIG'
version = 3
disabled_plugins = ["io.containerd.grpc.v1.cri", "io.containerd.cri.v1.images", "io.containerd.cri.v1.runtime"]
CONFIG
cat > "$work/runsc.toml" <<CONFIG
root = "$work/runsc"
binary_name = "$runtime"
[runsc_config]
platform = "systrap"
network = "none"
debug = "true"
debug-log = "$work/runsc-%COMMAND%.log"
CONFIG
(
    cd "$work"
    "$runtime" spec -- /bin/busybox sh -c \
        '/bin/busybox dmesg > /out/kernel.log && /bin/busybox touch /out/completed; exec /bin/busybox sleep 90'
)
python3 - "$work" <<'PY'
import json
import sys
from pathlib import Path

work = Path(sys.argv[1])
path = work / "config.json"
spec = json.loads(path.read_text())
spec["process"]["terminal"] = False
spec["root"]["path"] = str(work / "rootfs")
spec["mounts"].append({
    "destination": "/out", "type": "bind", "source": str(work / "out"), "options": ["bind", "rw"],
})
path.write_text(json.dumps(spec))
PY

containerd --config "$work/containerd.toml" --root "$work/root" \
    --state "$work/state" --address "$socket" > "$work/containerd.log" 2>&1 &
daemon=$!
for ((attempt=0; attempt<80; attempt++)); do
    if ctr_private version >/dev/null 2>&1; then break; fi
    kill -0 "$daemon"
    sleep .1
done
ctr_private run --detach --null-io --runtime io.containerd.runsc.v1 \
    --runtime-config-path "$work/runsc.toml" --config "$work/config.json" probe
for ((attempt=0; attempt<40; attempt++)); do
    if [[ -f $work/out/completed ]]; then break; fi
    sleep .2
done
test -f "$work/out/completed"
grep -F 'Starting gVisor' "$work/out/kernel.log"
grep -m1 -F 'Platform: systrap' "$work/runsc-boot.log"
grep -m1 -F 'Config.Network (--network): none' "$work/runsc-boot.log"
ctr_private tasks ls | awk '$1 == "probe" && $3 == "RUNNING" { found=1 } END { exit !found }'
ctr_private tasks kill --signal SIGKILL --all probe
ctr_private tasks rm --force probe
ctr_private containers rm probe
remaining_tasks=$(ctr_private tasks ls -q)
remaining_containers=$(ctr_private containers ls -q)
[[ -z $remaining_tasks && -z $remaining_containers ]]
test "$("$runtime" --root "$work/runsc/$namespace" list --format=json)" = null
for ((attempt=0; attempt<30; attempt++)); do
    remaining_processes=$(ps -eo args | awk -v scope="$work/" '
        /runsc-sandbox|runsc-gofer|containerd-shim-runsc/ && index($0, scope) && !/awk/ { print }
    ')
    if [[ -z $remaining_processes ]]; then
        cleanup 0
    fi
    sleep .1
done
echo "Sandbox processes remained after cancellation" >&2
exit 1
