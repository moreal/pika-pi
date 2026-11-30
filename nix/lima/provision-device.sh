#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin

guest_user=${LIMA_CIDATA_USER:?}
[[ $(id -u) == 0 && $guest_user =~ ^[a-z_][a-z0-9_-]{0,31}$ && $(id -u "$guest_user") != 0 ]]

. /etc/os-release
case "$ID:$VERSION_ID" in
  debian:13|ubuntu:24.04) ;;
  *) printf '%s\n' 'Unsupported Lima Device guest distribution' >&2; exit 1 ;;
esac

packages=(nix-bin nix-setup-systemd bubblewrap ca-certificates sudo)
if [[ $ID == ubuntu && -r /proc/sys/kernel/apparmor_restrict_unprivileged_userns ]] &&
   [[ $(</proc/sys/kernel/apparmor_restrict_unprivileged_userns) == 1 ]]; then
  packages+=(apparmor)
  configure_apparmor=1
else
  configure_apparmor=0
fi
for package in "${packages[@]}"; do
  if [[ $(dpkg-query -W -f='${Status}' "$package" 2>/dev/null || :) != 'install ok installed' ]]; then
    apt-get -q update
    DEBIAN_FRONTEND=noninteractive apt-get -qy install "${packages[@]}"
    break
  fi
done

if [[ $configure_apparmor == 1 && ! -f /etc/apparmor.d/bwrap-userns-restrict ]]; then
  cat >/etc/apparmor.d/pika-pi-device-bwrap <<'APPARMOR'
abi <abi/4.0>,
include <tunables/global>

profile pika-pi-device-bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
APPARMOR
  apparmor_parser -r /etc/apparmor.d/pika-pi-device-bwrap
fi

install -d -m 0700 /etc/pika-pi-device
install -d -m 0755 /usr/local/libexec /usr/local/sbin
if ! id -u pika-pi-device >/dev/null 2>&1; then
  useradd --system --user-group --no-create-home --home-dir /var/lib/pika-pi-device --shell /usr/sbin/nologin pika-pi-device
fi

cat >/usr/local/libexec/pika-pi-device-launch <<'LAUNCHER'
#!/bin/bash
set -euo pipefail
credentials=${CREDENTIALS_DIRECTORY:?}
IFS= read -r runtime <"$credentials/runtime"
if [[ ! $runtime =~ ^/nix/store/[a-z0-9]{32}-pika-pi-lima-device-runtime([._-][a-zA-Z0-9._+-]+)?$ ]]; then
  printf '%s\n' 'Invalid Device runtime bundle' >&2
  exit 1
fi
{
  IFS= read -r PIKA_CENTRAL_URL
  IFS= read -r PIKA_DEVICE_ID
  IFS= read -r PIKA_DEVICE_CAPACITY
} <"$credentials/connection"
export PIKA_CENTRAL_URL PIKA_DEVICE_ID PIKA_DEVICE_CAPACITY
export PIKA_BWRAP=/usr/bin/bwrap
export PIKA_DEVICE_SYSTEMD_NOTIFY=/usr/bin/systemd-notify
export PIKA_DEVICE_PROFILES_FILE="$runtime/share/pika-pi/profiles.json"
if [[ -s $credentials/model-config ]]; then
  export PIKA_DEVICE_MODEL_CONFIG_FILE="$credentials/model-config"
  export PIKA_DEVICE_MODEL_TOKEN_FILE="$credentials/model-token"
fi
exec "$runtime/bin/pika-pi-device-delegated" "$runtime/bin/pika-pi-device" cpu memory pids
LAUNCHER
chmod 0755 /usr/local/libexec/pika-pi-device-launch

cat >/etc/systemd/system/pika-pi-device.service <<'UNIT'
[Unit]
Description=pika-pi Device daemon
Wants=network-online.target
After=network-online.target
ConditionPathExists=/etc/pika-pi-device/current/connection

[Service]
Type=notify
NotifyAccess=all
TimeoutStartSec=35s
ExecStart=/usr/local/libexec/pika-pi-device-launch
User=pika-pi-device
Group=pika-pi-device
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
StateDirectory=pika-pi-device
StateDirectoryMode=0700
UMask=0077
Delegate=cpu memory pids
DelegateSubgroup=daemon
CPUQuota=200%
MemoryMax=2G
MemorySwapMax=0
TasksMax=256
LoadCredential=runtime:/etc/pika-pi-device/current/runtime
LoadCredential=connection:/etc/pika-pi-device/current/connection
LoadCredential=enrollment-token:/etc/pika-pi-device/current/enrollment-token
LoadCredential=model-config:/etc/pika-pi-device/current/model-config
LoadCredential=model-token:/etc/pika-pi-device/current/model-token
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=multi-user.target
UNIT

cat >/usr/local/sbin/pika-pi-device-configure <<'CONFIGURE'
#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
export LC_ALL=C
umask 077

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

[[ $# == 0 ]] || fail 'This command takes configuration through standard input'
base=/etc/pika-pi-device
exec 9>"$base/configure.lock"
flock -x -w 15 9 || fail 'Another Device configuration is in progress'
stage=$(mktemp -d "$base/release.XXXXXXXX")
keep=0
trap 'if [[ $keep == 0 ]]; then rm -rf -- "$stage"; fi' EXIT

timeout 15 head -c 131073 >"$stage/input" || fail 'Could not read Device configuration'
[[ $(stat -c %s "$stage/input") -le 131072 ]] || fail 'Device configuration is too large'
cmp -s "$stage/input" <(tr -d '\000\r' <"$stage/input") || fail 'Invalid Device configuration encoding'
mapfile -t records <"$stage/input"
[[ ${#records[@]} == 7 ]] || fail 'Expected seven Device configuration records'
rm "$stage/input"

central=${records[0]}
device=${records[1]}
capacity=${records[2]}
runtime=${records[3]}
[[ ${#central} -le 2048 && $central =~ ^https://[^/?#@[:space:][:cntrl:]]+/?$ && $central != *\\* ]] ||
  fail 'Device requires a Central HTTPS origin'
[[ $device =~ ^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$ ]] || fail 'Invalid Device ID'
[[ $capacity =~ ^[1-9][0-9]{0,2}$ && $capacity -le 256 ]] || fail 'Invalid Device capacity'
[[ $runtime =~ ^/nix/store/[a-z0-9]{32}-pika-pi-lima-device-runtime([._-][a-zA-Z0-9._+-]+)?$ &&
   -d $runtime && $(realpath -e "$runtime") == "$runtime" &&
   -x $runtime/bin/pika-pi-device-delegated && -x $runtime/bin/pika-pi-device &&
   -f $runtime/share/pika-pi/profiles.json ]] || fail 'Invalid Device runtime bundle'
nix-store --check-validity "$runtime" >/dev/null 2>&1 || fail 'Device runtime bundle is unavailable'

printf '%s\n' "$runtime" >"$stage/runtime"
printf '%s\n' "$central" "$device" "$capacity" >"$stage/connection"
printf '%s' "${records[4]}" | base64 -d >"$stage/enrollment-token" 2>/dev/null || fail 'Invalid enrollment token encoding'
printf '%s' "${records[5]}" | base64 -d >"$stage/model-config" 2>/dev/null || fail 'Invalid model configuration encoding'
printf '%s' "${records[6]}" | base64 -d >"$stage/model-token" 2>/dev/null || fail 'Invalid model token encoding'
[[ $(stat -c %s "$stage/enrollment-token") -le 65 ]] || fail 'Invalid enrollment token'
grep -aEq '^[a-fA-F0-9]{64}$' "$stage/enrollment-token" || fail 'Invalid enrollment token'
IFS= read -r token <"$stage/enrollment-token" || [[ -n $token ]]
printf '%s\n' "$token" >"$stage/enrollment-token"
[[ $(stat -c %s "$stage/model-config") -le 65536 && $(stat -c %s "$stage/model-token") -le 8192 ]] ||
  fail 'Device model credentials are too large'
if [[ -s $stage/model-config && ! -s $stage/model-token || ! -s $stage/model-config && -s $stage/model-token ]]; then
  fail 'Device model configuration and token must be supplied together'
fi
if [[ -s $stage/model-config ]]; then
  /usr/bin/python3 -I -m json.tool "$stage/model-config" >/dev/null 2>&1 || fail 'Invalid Device model configuration'
fi

previous=$(readlink "$base/current" || :)
if [[ -n $previous && ! $previous =~ ^release\.[A-Za-z0-9]{8}$ ]]; then
  fail 'Invalid previous Device configuration'
fi
ln -s "${stage##*/}" "$stage/next"
systemctl stop pika-pi-device.service || fail 'Device service could not stop'
keep=1
mv -Tf -- "$stage/next" "$base/current"
if ! systemctl start pika-pi-device.service; then
  systemctl stop pika-pi-device.service || fail 'Device service could not stop after failing to start'
  if [[ -n $previous ]]; then
    ln -s "$previous" "$stage/previous"
    mv -Tf -- "$stage/previous" "$base/current"
    systemctl start pika-pi-device.service || :
  else
    rm -f -- "$base/current"
  fi
  keep=0
  fail 'Device service could not start'
fi
if [[ -n $previous ]]; then rm -rf -- "${base:?}/${previous:?}"; fi
CONFIGURE
chmod 0755 /usr/local/sbin/pika-pi-device-configure

cloud_sudo=/etc/sudoers.d/90-cloud-init-users
if [[ -f $cloud_sudo ]]; then
  sed -i -E "/^[[:space:]]*${guest_user}[[:space:]]/d" "$cloud_sudo"
fi
for group in sudo wheel; do
  if id -nG "$guest_user" | tr ' ' '\n' | grep -Fxq "$group"; then
    gpasswd -d "$guest_user" "$group" >/dev/null
  fi
done
sudo_rule=/etc/sudoers.d/pika-pi-device
printf '%s ALL=(root) NOPASSWD: /usr/local/sbin/pika-pi-device-configure ""\n' "$guest_user" >"$sudo_rule"
chmod 0440 "$sudo_rule"
visudo -cf "$sudo_rule" >/dev/null

systemctl daemon-reload
if getent group nix-users >/dev/null; then
  usermod -aG nix-users "$guest_user"
fi
systemctl enable --now nix-daemon.service
systemctl enable pika-pi-device.service
