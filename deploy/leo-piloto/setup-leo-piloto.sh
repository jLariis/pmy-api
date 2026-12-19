#!/usr/bin/env bash
# =============================================================================
# PRUEBA DE 1 DÍA — LEO (FedEx LEO Lite) en Docker Android (redroid), piloto Hermosillo
# Diseño: docs/superpowers/specs/2026-12-18-leo-docker-android-design.md
#
# Es DESECHABLE: sirve para confirmar que LEO (APK solo-ARM, Xamarin) corre estable
# en el servidor x86 con traducción ARM (libndk). No toca pmy-api ni la base de datos.
#
# Uso (en el servidor Ubuntu, como root):
#   sudo bash deploy/leo-piloto/setup-leo-piloto.sh /ruta/a/LeoLite.apk
#
# Variables opcionales:
#   SLUG=hermosillo  LAT=29.0729000  LNG=-110.9559000   (ubicación de la bodega)
#   ADB_PORT=5560    MEM=3g  CPUS=2   ANDROID=11.0.0
#
# Subcomandos:
#   setup-leo-piloto.sh <apk>      instala todo y arranca la instancia
#   setup-leo-piloto.sh status     estado actual (contenedor, LEO, memoria)
#   setup-leo-piloto.sh diag       relanza LEO y junta los errores en /tmp/leo-diag.txt
#   setup-leo-piloto.sh recrear    recrea el contenedor con la config actual (conserva datos y sesión)
#   setup-leo-piloto.sh monitor  registra el estado cada 5 min en /var/log/leo-piloto.log
#   setup-leo-piloto.sh ubicacion  vuelve a fijar la ubicación de la bodega
#   setup-leo-piloto.sh reiniciar  reinicia solo LEO
#   setup-leo-piloto.sh borrar     elimina el contenedor (CONSERVA los datos en /srv/leo)
# =============================================================================
set -euo pipefail

SLUG="${SLUG:-hermosillo}"
LAT="${LAT:-29.0729000}"
LNG="${LNG:--110.9559000}"
ADB_PORT="${ADB_PORT:-5560}"
MEM="${MEM:-3g}"
CPUS="${CPUS:-2}"
ANDROID="${ANDROID:-11.0.0}"
BRIDGE="${BRIDGE:-ndk}"            # traductor ARM→x86: ndk | houdini

case "$BRIDGE" in
  houdini) IMG_TAG="${ANDROID}_gapps_houdini"; BUILD_FLAG="-i"; NATIVE_BRIDGE="libhoudini.so" ;;
  ndk)     IMG_TAG="${ANDROID}_gapps_ndk";     BUILD_FLAG="-n"; NATIVE_BRIDGE="libndk_translation.so" ;;
  *) echo "BRIDGE debe ser 'ndk' o 'houdini' (recibí '$BRIDGE')"; exit 1 ;;
esac

NAME="leo-${SLUG}"
DATA_DIR="/srv/leo/${SLUG}/data-${BRIDGE}"
SERIAL="127.0.0.1:${ADB_PORT}"
IMAGE="redroid/redroid:${IMG_TAG}"
SCRIPT_DIR="/opt/redroid-script"
LOG="/var/log/leo-piloto.log"
STATE_FILE="/srv/leo/${SLUG}/leo-package-${BRIDGE}"
XBIN_DIR="/srv/leo/_shared/xbin-sin-su-${BRIDGE}"

c_ok()   { printf '\e[32m✔ %s\e[0m\n' "$*"; }
c_info() { printf '\e[36m→ %s\e[0m\n' "$*"; }
c_warn() { printf '\e[33m⚠ %s\e[0m\n' "$*"; }
c_err()  { printf '\e[31m✖ %s\e[0m\n' "$*" >&2; }

need_root() { [[ $EUID -eq 0 ]] || { c_err "Ejecuta con sudo."; exit 1; }; }

adbc() { adb -s "$SERIAL" "$@" </dev/null; }

leo_pkg() {
  if [[ -f "$STATE_FILE" ]]; then cat "$STATE_FILE"; return; fi
  adbc shell pm list packages 2>/dev/null | tr -d '\r' | sed 's/^package://' | grep -i 'leolite' | head -1 || true
}

# ----------------------------------------------------------------------------- 1
preflight() {
  c_info "Revisando el servidor… (traductor: $BRIDGE · imagen: $IMAGE)"
  [[ "$(uname -m)" == "x86_64" ]] || c_warn "Arquitectura $(uname -m): este script asume x86_64."
  local mem_gb; mem_gb=$(awk '/MemAvailable/ {printf "%.1f", $2/1024/1024}' /proc/meminfo)
  local total_gb; total_gb=$(awk '/MemTotal/ {printf "%.1f", $2/1024/1024}' /proc/meminfo)
  echo "   Kernel: $(uname -r) · RAM total ${total_gb} GB · disponible ${mem_gb} GB · CPUs $(nproc)"
  awk -v m="$mem_gb" 'BEGIN{ exit !(m < 4) }' && c_warn "Menos de 4 GB libres: LEO puede ir lento."
  echo "   Para planear todas las sucursales: ~3 GB por instancia."
}

# ----------------------------------------------------------------------------- 2
install_deps() {
  c_info "Instalando dependencias (docker, adb, scrcpy, módulos del kernel)…"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  command -v docker >/dev/null || apt-get install -y -qq docker.io
  apt-get install -y -qq adb scrcpy python3 python3-venv lzip git curl unzip
  apt-get install -y -qq "linux-modules-extra-$(uname -r)" || c_warn "No hay linux-modules-extra para $(uname -r); se intentará binder igual."
  systemctl enable --now docker >/dev/null
  c_ok "Dependencias listas."
}

# ----------------------------------------------------------------------------- 3
kernel_modules() {
  c_info "Cargando binder (necesario para Android en contenedor)…"
  modprobe binder_linux devices="binder,hwbinder,vndbinder" 2>/dev/null || true
  echo 'binder_linux' > /etc/modules-load.d/redroid.conf
  echo 'options binder_linux devices="binder,hwbinder,vndbinder"' > /etc/modprobe.d/redroid.conf
  # binder puede venir como módulo (aparece en lsmod) o integrado al kernel (binderfs en /proc/filesystems).
  if lsmod | grep -q '^binder_linux' || grep -qw binder /proc/filesystems || [[ -e /dev/binder ]]; then
    c_ok "binder disponible ($(lsmod | grep -q '^binder_linux' && echo módulo || echo integrado al kernel))."
  else
    c_err "Este kernel ($(uname -r)) no tiene binder. Manda esta salida para revisarlo."
    exit 1
  fi
}

# ----------------------------------------------------------------------------- 4
build_image() {
  if docker image inspect "$IMAGE" >/dev/null 2>&1; then c_ok "Imagen $IMAGE ya existe."; return; fi
  c_info "Construyendo imagen Android ${ANDROID} + Google Apps + traducción ARM (tarda 10–20 min)…"
  if [[ ! -d "$SCRIPT_DIR" ]]; then git clone --depth 1 https://github.com/ayasa520/redroid-script "$SCRIPT_DIR"; fi
  cd "$SCRIPT_DIR"
  [[ -d .venv ]] || python3 -m venv .venv
  # shellcheck disable=SC1091
  source .venv/bin/activate
  [[ -f requirements.txt ]] && pip install -q -r requirements.txt
  python3 redroid.py -a "$ANDROID" -g "$BUILD_FLAG"
  deactivate
  cd - >/dev/null
  docker image inspect "$IMAGE" >/dev/null 2>&1 || { c_err "No se generó $IMAGE. Revisa la salida de redroid-script."; docker images | grep redroid; exit 1; }
  c_ok "Imagen $IMAGE lista."
}

# ----------------------------------------------------------------------------- 5
run_container() {
  mkdir -p "$DATA_DIR"
  if docker ps -a --format '{{.Names}}' | grep -qx "$NAME"; then
    c_info "El contenedor $NAME ya existe; se asegura que esté encendido."
    docker start "$NAME" >/dev/null
    return
  fi
  prepare_clean_xbin
  seed_adb_key
  c_info "Creando contenedor $NAME (adb solo en 127.0.0.1:${ADB_PORT}, ${MEM} RAM, ${CPUS} CPU)…"
  # LEO revisa que el equipo sea de fábrica (RootBeer) y se cierra con cada señal:
  # el binario `su`, test-keys, y props de depuración (ro.debuggable/ro.secure).
  # - /system/xbin sin `su`, build release-keys/user.
  # - ro.debuggable=0 + ro.secure=1 para pasar checkForDangerousProps.
  #   ro.secure=1 apaga el adb abierto, así que pre-autorizamos nuestra llave en
  #   /data/misc/adb/adb_keys (seed_adb_key) para no perder el control del contenedor.
  # LEO lo usa la sucursal con licencia, en su propio contenedor, solo para recepción/inventario.
  docker run -d --name "$NAME" --restart unless-stopped --privileged \
    --memory "$MEM" --cpus "$CPUS" \
    -v "$DATA_DIR:/data" \
    -v "$XBIN_DIR:/system/xbin:ro" \
    -p "127.0.0.1:${ADB_PORT}:5555" \
    "$IMAGE" \
    ro.build.tags=release-keys \
    ro.build.type=user \
    ro.debuggable=0 \
    ro.secure=1 \
    androidboot.use_memfd=1 \
    androidboot.redroid_width=720 androidboot.redroid_height=1280 androidboot.redroid_dpi=320 \
    ro.product.cpu.abilist=x86_64,arm64-v8a,x86,armeabi-v7a,armeabi \
    ro.product.cpu.abilist64=x86_64,arm64-v8a \
    ro.product.cpu.abilist32=x86,armeabi-v7a,armeabi \
    ro.dalvik.vm.isa.arm=x86 \
    ro.dalvik.vm.isa.arm64=x86_64 \
    ro.enable.native.bridge.exec=1 \
    ro.vendor.enable.native.bridge.exec=1 \
    ro.vendor.enable.native.bridge.exec64=1 \
    ro.dalvik.vm.native.bridge=$NATIVE_BRIDGE \
    ro.ndk_translation.version=0.2.3 >/dev/null
  c_ok "Contenedor creado."
}

seed_adb_key() {
  # Con ro.secure=1 adbd exige una llave autorizada. Pre-sembramos la pública del
  # servidor adb (root) en el volumen /data para que adb siga funcionando sin pedir permiso.
  adb start-server >/dev/null 2>&1 || true
  local pub="$HOME/.android/adbkey.pub"
  [[ -f "$pub" ]] || pub="/root/.android/adbkey.pub"
  if [[ ! -f "$pub" ]]; then
    c_warn "No encuentro la llave pública de adb; generándola…"
    adb keygen "${HOME:-/root}/.android/adbkey" >/dev/null 2>&1 || true
    pub="${HOME:-/root}/.android/adbkey.pub"
  fi
  [[ -f "$pub" ]] || { c_err "No pude obtener la llave pública de adb ($pub)."; exit 1; }
  mkdir -p "$DATA_DIR/misc/adb"
  cp "$pub" "$DATA_DIR/misc/adb/adb_keys"
  chmod 644 "$DATA_DIR/misc/adb/adb_keys"
  c_ok "Llave de adb autorizada en el contenedor."
}

prepare_clean_xbin() {
  [[ -d "$XBIN_DIR" ]] && return
  c_info "Preparando /system/xbin sin 'su' (para que LEO no lo tome como equipo manipulado)…"
  local tmpc; tmpc=$(docker create "$IMAGE")
  mkdir -p "$(dirname "$XBIN_DIR")"
  docker cp "$tmpc:/system/xbin" "$XBIN_DIR"
  docker rm "$tmpc" >/dev/null
  rm -f "$XBIN_DIR/su"
  c_ok "xbin preparado en $XBIN_DIR ($(ls "$XBIN_DIR" | wc -l) archivos, sin su)."
}

recreate() {
  need_root
  c_info "Recreando $NAME (los datos y la sesión de LEO se conservan en $DATA_DIR)…"
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  run_container
  wait_boot
  echo "   su visible?  $(adbc shell 'ls /system/xbin/su 2>/dev/null || echo NO' | tr -d '\r')"
  echo "   build tags:  $(adbc shell getprop ro.build.tags | tr -d '\r')"
  echo "   debuggable:  $(adbc shell getprop ro.debuggable | tr -d '\r')  ·  secure: $(adbc shell getprop ro.secure | tr -d '\r')"
  set_location || c_warn "No se pudo fijar la ubicación (reintenta con: sudo bash $0 ubicacion)."
  launch_leo
  sleep 15
  status
}

wait_boot() {
  c_info "Esperando a que Android termine de arrancar…"
  local devstate
  for _ in $(seq 1 60); do
    adb connect "$SERIAL" >/dev/null 2>&1 || true
    devstate=$(adb devices | awk -v s="$SERIAL" '$1==s {print $2}')
    if [[ "$devstate" == "unauthorized" ]]; then
      # La llave pre-sembrada aún no la carga adbd; reiniciar el servidor adb la reofrece.
      adb kill-server >/dev/null 2>&1; adb start-server >/dev/null 2>&1; sleep 2; continue
    fi
    if [[ "$(adbc shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == "1" ]]; then
      c_ok "Android arrancó."; return
    fi
    sleep 5
  done
  c_err "Android no arrancó en 5 min (adb: ${devstate:-sin conexión}). Logs: docker logs $NAME | tail -50"
  [[ "$devstate" == "unauthorized" ]] && c_warn "adb quedó 'unauthorized': la llave pre-sembrada no se aceptó."
  exit 1
}

# ----------------------------------------------------------------------------- 6
install_leo() {
  local apk="$1"
  [[ -f "$apk" ]] || { c_err "No encuentro el APK: $apk"; exit 1; }
  c_info "Instalando LEO…"
  adbc install -r -g "$apk"
  local pkg; pkg=$(adbc shell pm list packages | tr -d '\r' | sed 's/^package://' | grep -i 'leolite' | head -1)
  [[ -n "$pkg" ]] || { c_err "LEO no aparece instalado."; exit 1; }
  echo "$pkg" > "$STATE_FILE"
  c_ok "LEO instalado como paquete: $pkg"
}

# ----------------------------------------------------------------------------- 7
set_location() {
  if ! adbc shell pm list packages | grep -q 'io.appium.settings'; then
    c_info "Instalando proveedor de ubicación fija (Appium Settings, open source)…"
    local tmp; tmp=$(mktemp -d)
    ( cd "$tmp" && npm pack io.appium.settings --silent >/dev/null && tar xzf io.appium.settings-*.tgz )
    local apk; apk=$(find "$tmp/package" -name '*.apk' | head -1)
    [[ -n "$apk" ]] || { c_err "No se encontró el APK de Appium Settings en el paquete npm."; exit 1; }
    adbc install -r -g "$apk"
    rm -rf "$tmp"
  fi
  c_info "Fijando ubicación de la bodega: $LAT, $LNG"
  adbc shell appops set io.appium.settings android:mock_location allow
  adbc shell settings put secure location_mode 3 >/dev/null 2>&1 || true
  adbc shell am start-foreground-service --user 0 -n io.appium.settings/.LocationService \
    --es longitude "$LNG" --es latitude "$LAT" >/dev/null
  sleep 3
  if adbc shell dumpsys location 2>/dev/null | grep -q "${LAT%%.*}\."; then
    c_ok "Ubicación aplicada."
  else
    c_warn "No pude confirmar la ubicación en dumpsys; revísala dentro de LEO."
  fi
}

leo_component() {
  local pkg="$1" comp
  comp=$(adbc shell cmd package resolve-activity --brief -a android.intent.action.MAIN \
           -c android.intent.category.LAUNCHER "$pkg" 2>/dev/null | tr -d '\r' | tail -1 || true)
  # Fallback: la pantalla de inicio declarada en el APK de LEO.
  [[ "$comp" == */* ]] || comp="$pkg/leolite.mainactivity"
  echo "$comp"
}

launch_leo() {
  local pkg; pkg=$(leo_pkg)
  local comp; comp=$(leo_component "$pkg")
  echo "   Abriendo $comp"
  if timeout --foreground -k 5 40 adb -s "$SERIAL" shell am start -W -n "$comp" </dev/null 2>&1 | tr -d '\r' | tee /dev/stderr | grep -qiE '^Error|Exception'; then
    c_warn "Android no pudo abrir LEO (ver arriba). Corre: sudo bash $0 diag"
  else
    c_ok "LEO abierto."
  fi
}

# ----------------------------------------------------------------------------- utilidades
status() {
  adb connect "$SERIAL" >/dev/null 2>&1 || true
  local pkg; pkg=$(leo_pkg)
  local cstate; cstate=$(docker inspect -f '{{.State.Status}}' "$NAME" 2>/dev/null || echo "no-existe")
  local pid; pid=$(adbc shell pidof "$pkg" 2>/dev/null | tr -d '\r' || true)
  local mem; mem=$(docker stats --no-stream --format '{{.MemUsage}}' "$NAME" 2>/dev/null || echo "-")
  printf '%s contenedor=%s leo=%s mem=%s\n' "$(TZ=America/Hermosillo date '+%F %T')" "$cstate" "${pid:+vivo(pid $pid)}${pid:-CERRADO}" "$mem"
}

diag() {
  local out=/tmp/leo-diag.txt
  adb connect "$SERIAL" >/dev/null 2>&1 || true
  local pkg; pkg=$(leo_pkg)
  {
    echo "== status";  status
    echo "== paquete"; echo "${pkg:-NO INSTALADO}"
    echo "== abi";     adbc shell getprop ro.product.cpu.abilist
    echo "== bridge";  adbc shell getprop ro.dalvik.vm.native.bridge
    echo "== ndk lib"; adbc shell ls -l /system/lib64/libndk_translation.so 2>&1
    echo "== instalación"; adbc shell dumpsys package "$pkg" | grep -iE "primaryCpuAbi|versionName|enabled=|stopped=|mainactivity" | head -12 || true
    echo "== pantalla de inicio"; adbc shell cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER "$pkg" 2>&1 | tr -d '\r' || true
    echo "== relanzando LEO y esperando 25 s…"
    adbc logcat -c
    adbc shell am force-stop "$pkg" || true
    launch_leo || true
    sleep 25
    echo "== vivo?";   adbc shell pidof "$pkg" || echo "LEO NO ESTA CORRIENDO"
    echo "== errores"; adbc logcat -d | grep -iE "FATAL EXCEPTION|AndroidRuntime|monodroid|mono-rt|libndk|native.?bridge|tombstone|LeoLite|Abort message" | head -80 || true
    local first; first=$(adbc logcat -d | grep -oE 'Start proc [0-9]+:LeoLiteApp' | head -1 | grep -oE '[0-9]+' || true)
    echo "== primer arranque completo (pid ${first:-?})"
    [[ -n "$first" ]] && { adbc logcat -d | awk -v p="$first" '$3==p' | grep -v 'GREF' | head -120 || true; }
    echo "== buffer de crashes"; adbc logcat -d -b crash | tail -40 || true
    echo "== gms";     adbc logcat -d | grep -A12 "FATAL EXCEPTION" | grep -iE "gms|Exception|Caused by" | head -30 || true
    echo "== actividad en pantalla"; adbc shell dumpsys activity activities | grep -E "mResumedActivity|topResumedActivity" | head -3 || true
  } 2>&1 | tee "$out"
  c_ok "Guardado en $out"
}

monitor() {
  need_root
  local self; self=$(readlink -f "$0")
  cat > /etc/cron.d/leo-piloto <<EOF
*/5 * * * * root SLUG=$SLUG ADB_PORT=$ADB_PORT bash $self status >> $LOG 2>&1
EOF
  c_ok "Monitoreo cada 5 min → $LOG  (quitar: sudo rm /etc/cron.d/leo-piloto)"
}

usage_next() {
  cat <<EOF

=============================================================================
 LISTO. LEO corre en el contenedor $NAME.

 VERLO EN PANTALLA (prueba): entra a PMY → Acceso remoto (escritorio) y en una
 terminal de ese escritorio ejecuta:
     scrcpy -s $SERIAL --window-title "LEO $SLUG"
 Ahí puedes iniciar sesión en LEO y pegar guías (Ctrl+V pega el portapapeles).

 DURANTE LA PRUEBA:
     sudo bash $0 monitor      # registra estado cada 5 min en $LOG
     sudo bash $0 status       # estado ahora
     sudo bash $0 reiniciar    # si LEO se congela
     tail -f $LOG

 Al terminar el día, mándame el contenido de $LOG y cómo se sintió.
=============================================================================
EOF
}

# ----------------------------------------------------------------------------- main
case "${1:-}" in
  status)    status ;;
  diag)      diag ;;
  recrear)   recreate ;;
  monitor)   monitor ;;
  ubicacion) need_root; adb connect "$SERIAL" >/dev/null; set_location ;;
  reiniciar) adb connect "$SERIAL" >/dev/null; adbc shell am force-stop "$(leo_pkg)"; launch_leo ;;
  borrar)    need_root; docker rm -f "$NAME"; c_ok "Contenedor eliminado; datos conservados en $DATA_DIR" ;;
  ""|-h|--help) sed -n '2,26p' "$0" ;;
  *)
    need_root
    APK="$(readlink -f "$1")"
    preflight
    install_deps
    kernel_modules
    build_image
    run_container
    wait_boot
    install_leo "$APK"
    set_location
    launch_leo
    usage_next
    ;;
esac
