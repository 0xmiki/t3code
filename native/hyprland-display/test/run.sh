#!/usr/bin/env bash
# End-to-end test of the t3-display plugin in a throwaway headless VM, so a bad build can never
# take down the Hyprland session you are working in. Needs Nix and KVM.
#   T3_DISPLAY_VM_KEEP=1 leaves the VM running afterwards for debugging.
#   T3_DISPLAY_VM_PLUGIN=/nix/store/...-t3-display/lib/t3-display.so tests that build instead.
#   native/hyprland-display/test/run.sh
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
work=$here/.vm
port=${T3_DISPLAY_VM_SSH_PORT:-2622}
mkdir -p "$work/shared"

if ss -H -ltn "sport = :$port" | grep -q .; then
  echo "port $port is in use; set T3_DISPLAY_VM_SSH_PORT" >&2
  exit 1
fi
[ -f "$work/id" ] || ssh-keygen -q -t ed25519 -N "" -f "$work/id" -C t3-display-vm

echo "building the plugin and the VM"
plugin=${T3_DISPLAY_VM_PLUGIN:-$(nix-build "$here/.." --no-out-link)/lib/t3-display.so}
vm=$(nix-build '<nixpkgs/nixos>' -A vm -I "nixos-config=$here/vm.nix" --no-out-link)
cp "$here/e2e.sh" "$here/page.html" "$work/shared/"
rm -f "$work/disk.qcow2"

(
  cd "$work"
  SHARED_DIR=$work/shared NIX_DISK_IMAGE=$work/disk.qcow2 QEMU_NET_OPTS="hostfwd=tcp:127.0.0.1:$port-:22" \
    exec "$vm"/bin/run-*-vm > "$work/console.log" 2>&1 < /dev/null
) &
qemu=$!

ssh_vm() {
  ssh -q -i "$work/id" -p "$port" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o ConnectTimeout=3 t@127.0.0.1 "$@"
}
stop_vm() {
  if [ -n "${T3_DISPLAY_VM_KEEP:-}" ]; then
    echo "VM left running (qemu pid $qemu): ssh -i $work/id -p $port t@127.0.0.1"
    return
  fi
  ssh_vm 'sudo systemctl poweroff' 2> /dev/null || kill "$qemu" 2> /dev/null || true
  wait "$qemu" 2> /dev/null || true
}
trap stop_vm EXIT

echo "booting (console: $work/console.log)"
for _ in $(seq 1 90); do
  ssh_vm true 2> /dev/null && break
  sleep 2
done
ssh_vm 'bash /tmp/shared/e2e.sh '"$plugin"
