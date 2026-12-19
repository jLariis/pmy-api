#!/usr/bin/env bash
# =============================================================================
# ETAPA 1 — Máquina ARM64 EMULADA (QEMU TCG) sobre el servidor x86.
#
# Objetivo: medir si una VM ARM arranca a una velocidad tolerable en este Xeon.
# Es EMULACIÓN PURA (sin KVM): va lento a propósito. Si esto ya se siente
# imposible, no seguimos con redroid/LEO dentro.
#
# NO corre LEO todavía. Solo deja una VM Ubuntu ARM64 accesible por SSH, con el
# puerto de adb reenviado para la etapa 2.
#
# Uso (en el servidor, como root):
#   sudo bash deploy/leo-piloto/qemu-arm/setup-arm-vm.sh preparar   # instala, descarga, crea la VM
#   sudo bash deploy/leo-piloto/qemu-arm/setup-arm-vm.sh arrancar   # enciende la VM (en segundo plano) y CRONOMETRA el arranque
#   sudo bash deploy/leo-piloto/qemu-arm/setup-arm-vm.sh estado     # ¿ya responde SSH?
#   sudo bash deploy/leo-piloto/qemu-arm/setup-arm-vm.sh entrar     # entra por SSH a la VM ARM
#   sudo bash deploy/leo-piloto/qemu-arm/setup-arm-vm.sh apagar     # apaga la VM
#   sudo bash deploy/leo-piloto/qemu-arm/setup-arm-vm.sh log        # últimas líneas del arranque
#
# Variables opcionales: MEM=6144  SMP=4  DISK_GB=20  SSH_PORT=2222  ADB_PORT=5560
# =============================================================================
set -euo pipefail

VM_DIR="${VM_DIR:-/srv/leo-arm}"
MEM="${MEM:-6144}"                 # MB de RAM para la VM
SMP="${SMP:-4}"                    # CPUs emuladas
DISK_GB="${DISK_GB:-20}"
SSH_PORT="${SSH_PORT:-2222}"       # host -> VM:22
ADB_PORT="${ADB_PORT:-5602}"       # host -> VM:5555 (redroid, etapa 2). 5560 lo usa el contenedor x86.
VM_USER="pmy"
VM_PASS="${VM_PASS:-leo}"
RELEASE="${RELEASE:-noble}"        # Ubuntu 24.04
IMG_URL="https://cloud-images.ubuntu.com/${RELEASE}/current/${RELEASE}-server-cloudimg-arm64.img"

BASE_IMG="$VM_DIR/base.img"
DISK="$VM_DIR/disk.qcow2"
SEED="$VM_DIR/seed.img"
VARS="$VM_DIR/efivars.fd"
PIDF="$VM_DIR/qemu.pid"
QLOG="$VM_DIR/qemu-serial.log"
SSHKEY="/root/.ssh/leo_arm_key"

c_ok()   { printf '\e[32m✔ %s\e[0m\n' "$*"; }
c_info() { printf '\e[36m→ %s\e[0m\n' "$*"; }
c_warn() { printf '\e[33m⚠ %s\e[0m\n' "$*"; }
c_err()  { printf '\e[31m✖ %s\e[0m\n' "$*" >&2; }
need_root(){ [[ $EUID -eq 0 ]] || { c_err "Ejecuta con sudo."; exit 1; }; }

CODE_FW=""
find_firmware() {
  for f in /usr/share/AAVMF/AAVMF_CODE.fd /usr/share/qemu-efi-aarch64/QEMU_EFI.fd /usr/share/edk2/aarch64/QEMU_EFI.fd; do
    [[ -f "$f" ]] && { CODE_FW="$f"; return; }
  done
  c_err "No encuentro el firmware UEFI ARM (AAVMF). ¿Se instaló qemu-efi-aarch64?"; exit 1
}
vars_template() {
  for f in /usr/share/AAVMF/AAVMF_VARS.fd /usr/share/qemu-efi-aarch64/QEMU_VARS.fd /usr/share/edk2/aarch64/QEMU_VARS.fd; do
    [[ -f "$f" ]] && { echo "$f"; return; }
  done
  echo ""
}

# ----------------------------------------------------------------------------- preparar
prepare() {
  need_root
  c_info "Instalando QEMU ARM y utilidades…"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq qemu-system-arm qemu-utils cloud-image-utils qemu-efi-aarch64 wget openssh-client
  mkdir -p "$VM_DIR"

  [[ -f "$SSHKEY" ]] || { c_info "Generando llave SSH para la VM…"; ssh-keygen -t ed25519 -N '' -f "$SSHKEY" -q; }

  if [[ ! -f "$BASE_IMG" ]]; then
    c_info "Descargando imagen Ubuntu ARM64 ($RELEASE)… (varios cientos de MB)"
    wget -q --show-progress -O "$BASE_IMG" "$IMG_URL"
  fi
  c_ok "Imagen base: $BASE_IMG"

  c_info "Creando disco de la VM (${DISK_GB}G, sobre la base)…"
  rm -f "$DISK"
  qemu-img create -f qcow2 -F qcow2 -b "$BASE_IMG" "$DISK" "${DISK_GB}G" >/dev/null

  c_info "Creando configuración inicial (usuario $VM_USER, SSH, docker)…"
  local pub; pub=$(cat "$SSHKEY.pub")
  local ud="$VM_DIR/user-data"
  cat > "$ud" <<EOF
#cloud-config
hostname: leo-arm
users:
  - name: $VM_USER
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    lock_passwd: false
    ssh_authorized_keys:
      - $pub
ssh_pwauth: true
chpasswd:
  expire: false
  list: |
    $VM_USER:$VM_PASS
package_update: true
packages:
  - docker.io
  - adb
runcmd:
  - [ systemctl, enable, --now, docker ]
EOF
  echo 'instance-id: leo-arm; local-hostname: leo-arm' > "$VM_DIR/meta-data"
  cloud-localds "$SEED" "$ud" "$VM_DIR/meta-data"

  find_firmware
  local vt; vt=$(vars_template)
  [[ -n "$vt" ]] && cp -f "$vt" "$VARS" || { dd if=/dev/zero of="$VARS" bs=1M count=64 status=none; }
  c_ok "VM preparada en $VM_DIR. Ahora: sudo bash $0 arrancar"
}

# ----------------------------------------------------------------------------- arrancar
is_running() { [[ -f "$PIDF" ]] && kill -0 "$(cat "$PIDF")" 2>/dev/null; }

boot() {
  need_root
  is_running && { c_warn "La VM ya está encendida (pid $(cat "$PIDF"))."; return; }
  [[ -f "$DISK" ]] || { c_err "Falta la VM. Corre primero: sudo bash $0 preparar"; exit 1; }
  find_firmware
  c_info "Encendiendo la VM ARM (emulada, SIN aceleración: el arranque es lento)…"
  : > "$QLOG"
  nohup qemu-system-aarch64 \
    -name leo-arm \
    -machine virt -cpu max -smp "$SMP" -m "$MEM" \
    -drive if=pflash,format=raw,readonly=on,file="$CODE_FW" \
    -drive if=pflash,format=raw,file="$VARS" \
    -drive if=virtio,format=qcow2,file="$DISK" \
    -drive if=virtio,format=raw,file="$SEED" \
    -netdev user,id=n0,hostfwd=tcp:127.0.0.1:${SSH_PORT}-:22,hostfwd=tcp:127.0.0.1:${ADB_PORT}-:5555 \
    -device virtio-net-pci,netdev=n0 \
    -display none -serial "file:$QLOG" >/dev/null 2>"$VM_DIR/qemu-err.log" &
  echo $! > "$PIDF"
  sleep 3
  if ! is_running; then
    c_err "QEMU no se mantuvo encendido. Error:"; cat "$VM_DIR/qemu-err.log"; rm -f "$PIDF"; exit 1
  fi
  c_ok "VM lanzada (pid $(cat "$PIDF")). Cronometrando el primer arranque…"

  local start; start=$(date +%s)
  for i in $(seq 1 60); do        # hasta 30 min
    if ssh_ready; then
      local secs=$(( $(date +%s) - start ))
      c_ok "SSH respondió en ${secs}s ($(( secs/60 ))m $(( secs%60 ))s)."
      echo "   → Si eso te parece tolerable, seguimos con la etapa 2 (redroid+LEO)."
      return
    fi
    printf '\r   esperando SSH… %sm' "$(( ($(date +%s)-start)/60 ))"
    sleep 30
  done
  echo
  c_warn "La VM no respondió por SSH en 30 min. Revisa el arranque: sudo bash $0 log"
}

ssh_ready() { ssh -i "$SSHKEY" -p "$SSH_PORT" -o StrictHostKeyChecking=no -o ConnectTimeout=5 \
  -o BatchMode=yes "$VM_USER@127.0.0.1" true 2>/dev/null; }

# ----------------------------------------------------------------------------- utilidades
case "${1:-}" in
  preparar) prepare ;;
  arrancar) boot ;;
  estado)
    if is_running; then
      if ssh_ready; then c_ok "VM encendida y SSH responde."; else c_warn "VM encendida, SSH aún no responde (sigue arrancando)."; fi
    else c_warn "VM apagada."; fi ;;
  entrar)   exec ssh -i "$SSHKEY" -p "$SSH_PORT" -o StrictHostKeyChecking=no "$VM_USER@127.0.0.1" ;;
  copiar-apk)
    [[ -f "${2:-}" ]] || { c_err "Uso: sudo bash $0 copiar-apk /tmp/leo.apk"; exit 1; }
    scp -i "$SSHKEY" -P "$SSH_PORT" -o StrictHostKeyChecking=no "$2" "$VM_USER@127.0.0.1:/tmp/leo.apk" \
      && c_ok "APK copiado a la VM en /tmp/leo.apk" ;;
  clonar-repo)
    ssh -i "$SSHKEY" -p "$SSH_PORT" -o StrictHostKeyChecking=no "$VM_USER@127.0.0.1" \
      'cd ~ && (git -C pmy-api pull || git clone https://github.com/jLariis/pmy-api.git) && echo LISTO' ;;
  apagar)
    if is_running; then kill "$(cat "$PIDF")" && rm -f "$PIDF" && c_ok "VM apagada."; else c_warn "No estaba encendida."; fi ;;
  log)      echo "=== serial ==="; tail -n 40 "$QLOG" 2>/dev/null || c_warn "Sin serial ($QLOG)."
            echo "=== errores de QEMU ==="; tail -n 20 "$VM_DIR/qemu-err.log" 2>/dev/null || echo "(sin errores)" ;;
  consola)
    # Arranca en PRIMER PLANO con la consola en pantalla: ves el arranque en vivo.
    # Para salir: Ctrl-A y luego X.
    need_root; is_running && { c_warn "Apágala primero: sudo bash $0 apagar"; exit 1; }
    find_firmware
    c_warn "Verás el arranque en vivo. Para salir de QEMU: Ctrl-A, luego X."
    exec qemu-system-aarch64 -name leo-arm -machine virt -cpu max -smp "$SMP" -m "$MEM" \
      -drive if=pflash,format=raw,readonly=on,file="$CODE_FW" \
      -drive if=pflash,format=raw,file="$VARS" \
      -drive if=virtio,format=qcow2,file="$DISK" \
      -drive if=virtio,format=raw,file="$SEED" \
      -netdev user,id=n0,hostfwd=tcp:127.0.0.1:${SSH_PORT}-:22,hostfwd=tcp:127.0.0.1:${ADB_PORT}-:5555 \
      -device virtio-net-pci,netdev=n0 -nographic ;;
  ""|-h|--help) sed -n '2,20p' "$0" ;;
  *) c_err "Comando desconocido: $1"; sed -n '2,20p' "$0"; exit 1 ;;
esac
