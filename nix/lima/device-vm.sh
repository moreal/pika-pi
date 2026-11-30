#!/bin/sh
set -eu

die() {
  printf '%s\n' "$1" >&2
  exit 1
}

usage() {
  die 'Usage: sh nix/lima/device-vm.sh create NAME | install NAME SOURCE_ARCHIVE CENTRAL_HTTPS_ORIGIN DEVICE_ID CAPACITY ENROLLMENT_FILE MODEL_CONFIG_FILE MODEL_TOKEN_FILE | install-fixture NAME SOURCE_ARCHIVE CENTRAL_HTTPS_ORIGIN DEVICE_ID CAPACITY ENROLLMENT_FILE'
}

[ "$(uname -s)" = Darwin ] || die 'Creating a VZ Device requires macOS.'
[ "$#" -ge 2 ] || usage
command -v limactl >/dev/null || die 'Lima is required.'
action=$1
instance=$2
shift 2
case "$instance" in
  [!a-z0-9]*|*[!a-z0-9-]*) die 'Expected a lowercase Lima instance name.' ;;
esac
[ -n "$instance" ] || usage

directory=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
state=${PIKA_LIMA_HOME:-"${HOME}/.local/state/pika-pi/lima"}
case "$state" in /*) ;; *) die 'PIKA_LIMA_HOME must be an absolute path.' ;; esac
export LIMA_HOME="$state"
export SSH=/usr/bin/ssh
instance_file=$state/$instance/lima.yaml
profile_receipt=$state/$instance/pika-device-profile.sha256
newline='
'

[ ! -e "$state/_config/default.yaml" ] && [ ! -e "$state/_config/override.yaml" ] ||
  die 'The dedicated Lima home must not have global configuration overrides.'

config_digest() {
  /usr/bin/shasum -a 256 < "$instance_file" | cut -d ' ' -f 1
}

check_instance() {
  [ -f "$profile_receipt" ] && [ -f "$instance_file" ] && [ "$(cat "$profile_receipt")" = "$(config_digest)" ] ||
    die 'The instance must have been created by this command with its original isolation settings.'
}

check_guest() {
  limactl shell --workdir / "$instance" -- cloud-init status --wait || [ "$?" -eq 2 ]
  limactl shell --workdir / "$instance" -- sh -ec '
    test -x /usr/local/sbin/pika-pi-device-configure
    systemctl --quiet is-enabled pika-pi-device.service
  '
}

make_instance() {
  [ "$#" -eq 0 ] || usage
  umask 077
  mkdir -p "$state"
  if [ -e "$state/$instance" ]; then
    check_instance
  else
    {
      cat "$directory/device.yaml"
      printf '\nprovision:\n  - mode: system\n    script: |\n'
      sed 's/^/      /' "$directory/provision-device.sh"
    } | limactl create --tty=false --name="$instance" -
    config_digest > "$profile_receipt"
  fi
  limactl start --tty=false "$instance"
  check_instance
  check_guest
}

encode_secret() {
  base64 < "$1" | tr -d '\n'
  printf '\n'
}

install_runtime() {
  if [ "$action" = install ]; then
    [ "$#" -eq 7 ] || usage
    package=lima-device-runtime-metered
  else
    [ "$#" -eq 5 ] || usage
    package=lima-device-runtime
  fi
  archive=$1
  central=$2
  device=$3
  capacity=$4
  enrollment=$5
  case "$central" in https://?*) ;; *) die 'Central requires an HTTPS origin.' ;; esac
  case "$central$device$capacity" in *"$(printf '\r')"*|*"$newline"*) die 'Invalid Device connection settings.' ;; esac
  case "$device" in [!A-Za-z0-9_-]*|*[!A-Za-z0-9_.-]*) die 'Expected a Device identifier.' ;; esac
  [ -n "$device" ] || die 'Expected a Device identifier.'
  case "$capacity" in ''|*[!0-9]*) die 'Expected a numeric Device capacity.' ;; esac
  [ "${#capacity}" -le 3 ] && [ "$capacity" -ge 1 ] && [ "$capacity" -le 256 ] || die 'Device capacity must be between 1 and 256.'
  [ -f "$archive" ] && [ -r "$archive" ] && [ -f "$enrollment" ] && [ -r "$enrollment" ] || die 'Provide a readable source archive and enrollment token file.'
  if [ "$#" -eq 7 ]; then
    [ -f "$6" ] && [ -r "$6" ] && [ -f "$7" ] && [ -r "$7" ] || die 'Provide a readable model configuration and token file.'
  fi
  check_instance
  check_guest

  runtime=$(limactl shell --workdir / "$instance" -- sh -eu -c '
    work=$(mktemp -d)
    trap '\''rm -rf "$work"'\'' EXIT HUP INT TERM
    tar -xzf - -C "$work"
    mkdir -p "$HOME/.local/state/pika-pi-device"
    link="$HOME/.local/state/pika-pi-device/$1-$(basename "$work")"
    export NIX_REMOTE=daemon PIKA_LIMA_NIX_LINK="$link" PIKA_LIMA_NIX_INSTALLABLE="path:$work#$1"
    build="nix --extra-experimental-features \"nix-command flakes\" build --no-write-lock-file --out-link \"\$PIKA_LIMA_NIX_LINK\" \"\$PIKA_LIMA_NIX_INSTALLABLE\""
    if getent group nix-users >/dev/null; then
      sg nix-users -c "$build"
    else
      sh -eu -c "$build"
    fi
    readlink -f "$link"
  ' sh "$package" < "$archive")
  case "$runtime" in /nix/store/*-pika-pi-lima-device-runtime*) ;; *) die 'The guest did not return a Device runtime store path.' ;; esac
  {
    printf '%s\n' "$central" "$device" "$capacity" "$runtime"
    encode_secret "$enrollment"
    if [ "$#" -eq 7 ]; then
      encode_secret "$6"
      encode_secret "$7"
    else
      printf '\n\n'
    fi
  } | limactl shell --workdir / "$instance" -- sudo -n /usr/local/sbin/pika-pi-device-configure
}

case "$action" in
  create) make_instance "$@" ;;
  install|install-fixture) install_runtime "$@" ;;
  *) usage ;;
esac
