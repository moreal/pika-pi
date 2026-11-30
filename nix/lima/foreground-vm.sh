#!/bin/sh
set -eu

die() {
  printf '%s\n' "$1" >&2
  exit 1
}

usage() {
  die 'Usage: sh nix/lima/foreground-vm.sh create [NAME] | install NAME SOURCE_ARCHIVE'
}

[ "$(uname -s)" = Darwin ] || die 'Creating a VZ foreground backend requires macOS.'
[ "$#" -ge 1 ] || usage
command -v limactl >/dev/null || die 'Lima is required.'
action=$1
case "$action:$#" in
  create:1) instance=${PIKA_FOREGROUND_LIMA_INSTANCE:-foreground} ;;
  create:2|install:3) instance=$2 ;;
  *) usage ;;
esac
case "$instance" in
  ''|[!a-z0-9]*|*[!a-z0-9-]*) die 'Expected a lowercase Lima instance name.' ;;
esac

umask 077
directory=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
state=${PIKA_FOREGROUND_LIMA_HOME:-"${HOME}/.local/state/pika-pi/foreground-lima"}
case "$state" in /*) ;; *) die 'PIKA_FOREGROUND_LIMA_HOME must be an absolute path.' ;; esac
if [ "$action" = create ]; then
  mkdir -p "$state"
fi
state=$(CDPATH='' cd -- "$state" && pwd -P) || die 'The foreground Lima directory does not exist.'
export LIMA_HOME="$state"
export SSH=/usr/bin/ssh
instance_file=$state/$instance/lima.yaml
profile_receipt=$state/$instance/pika-foreground-profile.sha256
for path in "$state/_config/default.yaml" "$state/_config/override.yaml"; do
  [ ! -e "$path" ] && [ ! -L "$path" ] || die 'The dedicated Lima home must not have global configuration overrides.'
done

config_digest() {
  /usr/bin/shasum -a 256 < "$instance_file" | cut -d ' ' -f 1
}

check_instance() {
  [ -f "$profile_receipt" ] && [ ! -L "$profile_receipt" ] &&
    [ -f "$instance_file" ] && [ ! -L "$instance_file" ] &&
    [ "$(cat "$profile_receipt")" = "$(config_digest)" ] ||
    die 'The instance must have been created by this command with its original isolation settings.'
}

check_guest() {
  limactl shell --workdir / "$instance" -- cloud-init status --wait || [ "$?" -eq 2 ]
  limactl shell --workdir / "$instance" -- sh -ec '
    test -x /usr/local/sbin/pika-pi-foreground-configure
    test -x /usr/local/libexec/pika-pi-foreground-connect
    systemctl --quiet is-enabled pika-pi-foreground.socket
  '
}

make_instance() {
  if [ -e "$state/$instance" ]; then
    check_instance
  else
    {
      cat "$directory/device.yaml"
      printf '\nprovision:\n  - mode: system\n    script: |\n'
      sed 's/^/      /' "$directory/provision-foreground.sh"
    } | limactl create --tty=false --name="$instance" -
    config_digest > "$profile_receipt"
  fi
  limactl start --tty=false "$instance"
  check_instance
  check_guest
}

install_runtime() {
  archive=$1
  [ -f "$archive" ] && [ -r "$archive" ] || die 'Provide a readable source archive.'
  check_instance
  check_guest

  runtime=$(limactl shell --workdir / "$instance" -- sh -eu -c '
    work=$(mktemp -d)
    trap '\''rm -rf "$work"'\'' EXIT HUP INT TERM
    tar -xzf - -C "$work" --no-same-owner --no-same-permissions
    mkdir -p "$HOME/.local/state/pika-pi-foreground"
    link="$HOME/.local/state/pika-pi-foreground/$(basename "$work")"
    export NIX_REMOTE=daemon PIKA_LIMA_NIX_LINK="$link" PIKA_LIMA_NIX_INSTALLABLE="path:$work#lima-foreground-runtime"
    sg nix-users -c '\''nix --extra-experimental-features "nix-command flakes" build --no-write-lock-file --out-link "$PIKA_LIMA_NIX_LINK" "$PIKA_LIMA_NIX_INSTALLABLE"'\''
    readlink -f "$link"
  ' < "$archive")
  case "$runtime" in /nix/store/*-pika-pi-lima-foreground-runtime*) ;; *) die 'The guest did not return a foreground runtime store path.' ;; esac
  printf '%s\n' "$runtime" | limactl shell --workdir / "$instance" -- sudo -n /usr/local/sbin/pika-pi-foreground-configure
}

case "$action" in
  create) make_instance ;;
  install) install_runtime "$3" ;;
esac
