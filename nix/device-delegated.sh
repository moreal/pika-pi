set -eu

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

if [ "$#" -lt 2 ]; then
  fail 'Usage: pika-pi-device-delegated <absolute daemon path> <cpu|memory|pids>...'
fi

daemon=$1
shift
case "$daemon" in
  /*) ;;
  *) fail 'Device daemon path must be absolute' ;;
esac
if [ ! -f "$daemon" ] || [ ! -x "$daemon" ]; then
  fail 'Device daemon must be an executable file'
fi

controllers=""
for controller do
  case "$controller" in
    cpu|memory|pids) controllers="${controllers:+$controllers }+$controller" ;;
    *) fail 'Unsupported Device cgroup controller' ;;
  esac
done

delegated=""
while IFS= read -r line; do
  case "$line" in
    0::/*/daemon) delegated="${line#0::}" ;;
  esac
done < /proc/self/cgroup
case "$delegated/" in
  /|*//*|*/./*|*/../*) fail 'Device requires a delegated cgroup v2 daemon subgroup' ;;
esac

export PIKA_CGROUP_ROOT="/sys/fs/cgroup${delegated%/daemon}"
printf '%s\n' "$controllers" > "$PIKA_CGROUP_ROOT/cgroup.subtree_control"
exec "$daemon"
