#!/usr/bin/env bash
# =============================================================================
# ETAPA 2 — LEO en redroid NATIVO ARM64 (se corre DENTRO de la VM ARM de QEMU,
# o en cualquier host ARM64 real: nube Ampere/Graviton o equipo en sitio).
#
# Aquí NO hay traducción: la VM/host ya es ARM, así que LEO (APK ARM) corre nativo
# y el error de Mono (FPSIMD) no aplica. Mantenemos el bypass de anti-root (RootBeer),
# porque la imagen redroid también trae `su` y build de ingeniería.
#
# Uso (dentro de la VM ARM, como root):
#   sudo bash setup-leo-arm64.sh /ruta/a/leo.apk    instala todo y arranca LEO
#   sudo bash setup-leo-arm64.sh status             estado ahora
#   sudo bash setup-leo-arm64.sh diag               relanza LEO y junta errores
#   sudo bash setup-leo-arm64.sh reiniciar          reinicia solo LEO
#   sudo bash setup-leo-arm64.sh recrear            recrea el contenedor (conserva datos)
#
# Variables: SLUG=hermosillo LAT=29.0729000 LNG=-110.9559000 ADB_PORT=5555 MEM=3g CPUS=2 ANDROID=11.0.0
# =============================================================================
set -euo pipefail

SLUG="${SLUG:-hermosillo}"
LAT="${LAT:-29.0729000}"
LNG="${LNG:--110.9559000}"
ADB_PORT="${ADB_PORT:-5555}"
MEM="${MEM:-3g}"
CPUS="${CPUS:-2}"
ANDROID="${ANDROID:-11.0.0}"

NAME="leo-${SLUG}"
DATA_DIR="/srv/leo/${SLUG}/data"
SERIAL="127.0.0.1:${ADB_PORT}"
IMAGE="redroid/redroid:${ANDROID}_gapps"      # arm64 nativo, sin traductor
SCRIPT_DIR="/opt/redroid-script"
XBIN_DIR="/srv/leo/_shared/xbin-sin-su"
STATE_FILE="/srv/leo/${SLUG}/leo-package"

c_ok()   { printf '\e[32m✔ %s\e[0m\n' "$*"; }
c_info() { printf '\e[36m→ %s\e[0m\n' "$*"; }
c_warn() { printf '\e[33m⚠ %s\e[0m\n' "$*"; }
c_err()  { printf '\e[31m✖ %s\e[0m\n' "$*" >&2; }
need_root(){ [[ $EUID -eq 0 ]] || { c_err "Ejecuta con sudo."; exit 1; }; }
adbc(){ adb -s "$SERIAL" "$@" </dev/null; }

leo_pkg() {
  [[ -f "$STATE_FILE" ]] && { cat "$STATE_FILE"; return; }
  adbc shell pm list packages 2>/dev/null | tr -d '\r' | sed 's/^package://' | grep -i 'leolite' | head -1 || true
}

preflight() {
  c_info "Revisando el host ARM…"
  local m; m=$(uname -m)
  [[ "$m" == "aarch64" || "$m" == "arm64" ]] || { c_err "Esto es para ARM64 y aquí veo '$m'. En x86 usa setup-leo-piloto.sh."; exit 1; }
  echo "   Arquitectura: $m (nativo, sin traducción) · Kernel: $(uname -r) · CPUs $(nproc)"
}

install_deps() {
  c_info "Instalando docker, adb, redroid-script…"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  command -v docker >/dev/null || apt-get install -y -qq docker.io
  apt-get install -y -qq adb python3 python3-venv lzip git curl
  apt-get install -y -qq "linux-modules-extra-$(uname -r)" || c_warn "Sin linux-modules-extra para $(uname -r); se intenta binder igual."
  systemctl enable --now docker >/dev/null
  c_ok "Dependencias listas."
}

kernel_modules() {
  c_info "Cargando binder…"
  modprobe binder_linux devices="binder,hwbinder,vndbinder" 2>/dev/null || true
  echo 'binder_linux' > /etc/modules-load.d/redroid.conf
  echo 'options binder_linux devices="binder,hwbinder,vndbinder"' > /etc/modprobe.d/redroid.conf
  if lsmod | grep -q '^binder_linux' || grep -qw binder /proc/filesystems || [[ -e /dev/binder ]]; then
    c_ok "binder disponible."
  else
    c_err "Este kernel ($(uname -r)) no tiene binder."; exit 1
  fi
}

build_image() {
  if docker image inspect "$IMAGE" >/dev/null 2>&1; then c_ok "Imagen $IMAGE ya existe."; return; fi
  c_info "Construyendo imagen Android ${ANDROID} + Google Apps (ARM64, sin traductor)…"
  [[ -d "$SCRIPT_DIR" ]] || git clone --depth 1 https://github.com/ayasa520/redroid-script "$SCRIPT_DIR"
  cd "$SCRIPT_DIR"
  [[ -d .venv ]] || python3 -m venv .venv
  # shellcheck disable=SC1091
  source .venv/bin/activate
  [[ -f requirements.txt ]] && pip install -q -r requirements.txt
  python3 redroid.py -a "$ANDROID" -g
  deactivate; cd - >/dev/null
  docker image inspect "$IMAGE" >/dev/null 2>&1 || { c_err "No se generó $IMAGE."; docker images | grep redroid; exit 1; }
  c_ok "Imagen $IMAGE lista."
}

prepare_clean_xbin() {
  [[ -d "$XBIN_DIR" ]] && return
  c_info "Preparando /system/xbin sin 'su' (anti-root de LEO)…"
  local tmpc; tmpc=$(docker create "$IMAGE")
  mkdir -p "$(dirname "$XBIN_DIR")"
  docker cp "$tmpc:/system/xbin" "$XBIN_DIR"; docker rm "$tmpc" >/dev/null
  rm -f "$XBIN_DIR/su"
  c_ok "xbin sin su listo."
}

seed_adb_key() {
  adb start-server >/dev/null 2>&1 || true
  local pub="$HOME/.android/adbkey.pub"
  [[ -f "$pub" ]] || pub="/root/.android/adbkey.pub"
  [[ -f "$pub" ]] || { adb keygen "${HOME:-/root}/.android/adbkey" >/dev/null 2>&1 || true; pub="${HOME:-/root}/.android/adbkey.pub"; }
  [[ -f "$pub" ]] || { c_err "Sin llave pública de adb."; exit 1; }
  mkdir -p "$DATA_DIR/misc/adb"; cp "$pub" "$DATA_DIR/misc/adb/adb_keys"; chmod 644 "$DATA_DIR/misc/adb/adb_keys"
  c_ok "Llave de adb autorizada."
}

run_container() {
  mkdir -p "$DATA_DIR"
  if docker ps -a --format '{{.Names}}' | grep -qx "$NAME"; then
    docker start "$NAME" >/dev/null; return
  fi
  prepare_clean_xbin; seed_adb_key
  c_info "Creando contenedor $NAME (ARM64 nativo, ${MEM} RAM, ${CPUS} CPU)…"
  # Anti-root (RootBeer): sin su, build de fábrica, props de depuración apagadas + llave adb pre-sembrada.
  docker run -d --name "$NAME" --restart unless-stopped --privileged \
    --memory "$MEM" --cpus "$CPUS" \
    -v "$DATA_DIR:/data" \
    -v "$XBIN_DIR:/system/xbin:ro" \
    -p "127.0.0.1:${ADB_PORT}:5555" \
    "$IMAGE" \
    ro.build.tags=release-keys ro.build.type=user ro.debuggable=0 ro.secure=1 \
    androidboot.use_memfd=1 \
    androidboot.redroid_width=720 androidboot.redroid_height=1280 androidboot.redroid_dpi=320 >/dev/null
  c_ok "Contenedor creado."
}

wait_boot() {
  c_info "Esperando a que Android arranque…"
  local st
  for _ in $(seq 1 60); do
    adb connect "$SERIAL" >/dev/null 2>&1 || true
    st=$(adb devices | awk -v s="$SERIAL" '$1==s{print $2}')
    [[ "$st" == "unauthorized" ]] && { adb kill-server >/dev/null 2>&1; adb start-server >/dev/null 2>&1; sleep 2; continue; }
    [[ "$(adbc shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == "1" ]] && { c_ok "Android arrancó."; return; }
    sleep 5
  done
  c_err "Android no arrancó en 5 min (adb: ${st:-sin conexión}). docker logs $NAME | tail -50"; exit 1
}

set_location() {
  if ! adbc shell pm list packages | grep -q 'io.appium.settings'; then
    c_info "Instalando fijador de ubicación (Appium Settings)…"
    local tmp; tmp=$(mktemp -d)
    ( cd "$tmp" && npm pack io.appium.settings --silent >/dev/null 2>&1 && tar xzf io.appium.settings-*.tgz ) || c_warn "npm no disponible; ubicación se puede fijar luego."
    local apk; apk=$(find "$tmp/package" -name '*.apk' 2>/dev/null | head -1)
    [[ -n "$apk" ]] && adbc install -r -g "$apk"; rm -rf "$tmp"
  fi
  adbc shell appops set io.appium.settings android:mock_location allow 2>/dev/null || true
  adbc shell am start-foreground-service --user 0 -n io.appium.settings/.LocationService --es longitude "$LNG" --es latitude "$LAT" >/dev/null 2>&1 || true
  c_ok "Ubicación: $LAT, $LNG"
}

install_leo() {
  local apk="$1"; [[ -f "$apk" ]] || { c_err "No encuentro el APK: $apk"; exit 1; }
  c_info "Instalando LEO…"; adbc install -r -g "$apk"
  local pkg; pkg=$(adbc shell pm list packages | tr -d '\r' | sed 's/^package://' | grep -i 'leolite' | head -1)
  [[ -n "$pkg" ]] || { c_err "LEO no quedó instalado."; exit 1; }
  echo "$pkg" > "$STATE_FILE"; c_ok "LEO instalado: $pkg"
}

launch_leo() {
  local pkg; pkg=$(leo_pkg)
  adbc shell am start -n "$pkg/leolite.mainactivity" >/dev/null 2>&1 || adbc shell monkey -p "$pkg" -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1
  c_ok "LEO abierto."
}

status() {
  adb connect "$SERIAL" >/dev/null 2>&1 || true
  local pkg; pkg=$(leo_pkg)
  local cs; cs=$(docker inspect -f '{{.State.Status}}' "$NAME" 2>/dev/null || echo no-existe)
  local pid; pid=$(adbc shell pidof "$pkg" 2>/dev/null | tr -d '\r' || true)
  local mem; mem=$(docker stats --no-stream --format '{{.MemUsage}}' "$NAME" 2>/dev/null || echo -)
  printf '%s contenedor=%s leo=%s mem=%s\n' "$(date '+%F %T')" "$cs" "${pid:+vivo(pid $pid)}${pid:-CERRADO}" "$mem"
}

diag() {
  adb connect "$SERIAL" >/dev/null 2>&1 || true
  local pkg; pkg=$(leo_pkg)
  { echo "== status"; status
    echo "== abi"; adbc shell getprop ro.product.cpu.abilist
    echo "== relanzando LEO…"; adbc logcat -c; adbc shell am force-stop "$pkg" || true; launch_leo; sleep 25
    echo "== vivo?"; adbc shell pidof "$pkg" || echo "LEO NO ESTA CORRIENDO"
    local first; first=$(adbc logcat -d | grep -oE 'Start proc [0-9]+:LeoLiteApp' | head -1 | grep -oE '[0-9]+' || true)
    echo "== primer arranque (pid ${first:-?})"; [[ -n "$first" ]] && adbc logcat -d | awk -v p="$first" '$3==p' | grep -v GREF | head -120
    echo "== crashes"; adbc logcat -d -b crash | tail -30 || true
  } 2>&1 | tee /tmp/leo-diag.txt
}

recreate() { need_root; docker rm -f "$NAME" >/dev/null 2>&1 || true; run_container; wait_boot; set_location; launch_leo; sleep 15; status; }

case "${1:-}" in
  status)    status ;;
  diag)      diag ;;
  reiniciar) adb connect "$SERIAL" >/dev/null; adbc shell am force-stop "$(leo_pkg)"; launch_leo ;;
  recrear)   recreate ;;
  ""|-h|--help) sed -n '2,20p' "$0" ;;
  *)
    need_root; APK="$(readlink -f "$1")"
    preflight; install_deps; kernel_modules; build_image; run_container; wait_boot
    install_leo "$APK"; set_location; launch_leo; sleep 15
    echo; status
    echo; c_info "Si leo=vivo y el pid se mantiene, LEO corre en ARM nativo. Pruébalo con scrcpy o ws-scrcpy."
    ;;
esac
