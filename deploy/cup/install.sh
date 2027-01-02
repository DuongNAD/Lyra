#!/usr/bin/env bash
set -euo pipefail

# Trình cài đặt idempotent cho LIVA Cup Bridge trên Raspberry Pi OS Trixie (đường chính) và Bookworm (arm64).
# Chạy với quyền root (sudo ./install.sh --bin ... [--web-dir ...]).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

BIN_PATH=""
WEB_SRC_DIR=""
ALLOW_PLACEHOLDER_WEB=0
NO_SYSTEMCTL=0
OFFLINE_ASR=0
ASR_BIN_PATH=""
ASR_CACHE_DIR=""
KIOSK_USER=""

SERVICE_NAME="liva-cup-bridge.service"
SERVICE_DEST="/etc/systemd/system/${SERVICE_NAME}"
AUTOSTART_DEST="/etc/xdg/autostart/liva-cup-kiosk.desktop"
BIN_DEST="/usr/local/bin/liva-cup-bridge"
KIOSK_DEST="/usr/local/bin/liva-cup-kiosk"
# Giám sát Chromium (N88 phần 2): dịch vụ người dùng + trang báo lỗi tĩnh + trình khởi chạy từ autostart labwc.
KIOSK_LAUNCH_DEST="/usr/local/bin/liva-cup-kiosk-launch"
USER_UNIT_DIR="/etc/systemd/user"
KIOSK_USER_UNIT_DEST="${USER_UNIT_DIR}/liva-cup-kiosk.service"
KIOSK_ERROR_UNIT_DEST="${USER_UNIT_DIR}/liva-cup-kiosk-error.service"
KIOSK_ERROR_PAGE_DEST="/usr/local/share/liva-cup/kiosk-error.html"
# Phiên màn hình sập thì tự đăng nhập lại: LightDM gọi script, script nhờ systemd mở lại LightDM.
SESSION_ENDED_DEST="/usr/local/bin/liva-cup-session-ended"
RELOGIN_UNIT_DEST="/etc/systemd/system/liva-cup-relogin.service"
LIGHTDM_CONF_DEST="/etc/lightdm/lightdm.conf.d/50-liva-cup.conf"
AUDIO_CHECK_DEST="/usr/local/bin/liva-cup-check-audio"
SELFTEST_DEST="/usr/local/bin/liva-cup-selftest"
LOG_COLLECT_DEST="/usr/local/bin/liva-cup-collect-logs"
WIREPLUMBER_LUA_DEST="/etc/wireplumber/main.lua.d/51-liva-xvf3800-default.lua"
WIREPLUMBER_CONF_DEST="/etc/wireplumber/wireplumber.conf.d/51-liva-xvf3800-default.conf"
CHROMIUM_MEDIA_POLICY_DEST="/etc/chromium/policies/managed/liva-cup-media.json"
# Helper âm thanh trong phiên người dùng (N89 phần 2): unit systemd --user + thư mục socket tmpfiles.d.
AUDIO_USER_UNIT_DEST="/etc/systemd/user/liva-cup-audio.service"
AUDIO_TMPFILES_DEST="/etc/tmpfiles.d/liva-cup-audio.conf"
AUDIO_SOCKET_DIR="/run/liva-cup-audio"
STATE_DIR="/var/lib/liva-cup-bridge"
WEB_DEST="/opt/liva-cup/web"

# Nhận lệnh ngoại tuyến N44 (KA71): chỉ cài khi truyền --offline-asr (mặc định TẮT).
# Hai gói tải theo SHA-256 cố định; lệch hash thì dừng, không cài gì của phần này (fail-closed).
ASR_BIN_DEST="/usr/local/bin/liva-cup-asr"
ASR_LIB_DEST="/usr/local/lib/libvosk.so"
ASR_ROOT="/opt/liva-cup/asr"
ASR_MODEL_NAME="vosk-model-small-vn-0.4"
ASR_MODEL_DIR="${ASR_ROOT}/${ASR_MODEL_NAME}"
SERVICE_DROPIN_DIR="/etc/systemd/system/${SERVICE_NAME}.d"
SERVICE_DROPIN="${SERVICE_DROPIN_DIR}/20-offline-asr.conf"
# libvosk 0.3.45 aarch64 (Apache-2.0, https://github.com/alphacep/vosk-api)
VOSK_LIB_ZIP="vosk-linux-aarch64-0.3.45.zip"
VOSK_LIB_URL="https://github.com/alphacep/vosk-api/releases/download/v0.3.45/${VOSK_LIB_ZIP}"
VOSK_LIB_SHA256="45e95d37755deb07568e79497d7feba8c03aee5a9e071df29961aa023fd94541"
# Model tiếng Việt nhỏ (Apache-2.0, https://alphacephei.com/vosk/models), 33 656 337 byte
VOSK_MODEL_ZIP="${ASR_MODEL_NAME}.zip"
VOSK_MODEL_URL="https://alphacephei.com/vosk/models/${VOSK_MODEL_ZIP}"
VOSK_MODEL_SHA256="efe5c8494212110471a79befc48c79da679e5b1fc52a4ffb500222ff86d622e5"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --bin)
      BIN_PATH="${2:-}"
      shift 2
      ;;
    --web-dir)
      WEB_SRC_DIR="${2:-}"
      shift 2
      ;;
    --allow-placeholder-web)
      ALLOW_PLACEHOLDER_WEB=1
      shift
      ;;
    --no-systemctl)
      NO_SYSTEMCTL=1
      shift
      ;;
    --kiosk-user)
      KIOSK_USER="${2:-}"
      shift 2
      ;;
    --offline-asr)
      OFFLINE_ASR=1
      shift
      ;;
    --asr-bin)
      ASR_BIN_PATH="${2:-}"
      shift 2
      ;;
    --asr-cache-dir)
      ASR_CACHE_DIR="${2:-}"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
Sử dụng: sudo ./install.sh [--bin <đường_dẫn_liva-cup-bridge>] [--web-dir <liva-ui/dist>] [--allow-placeholder-web] [--no-systemctl] [--kiosk-user <tên>]
                           [--offline-asr [--asr-bin <đường_dẫn_liva-cup-asr>] [--asr-cache-dir <thư_mục_zip_tải_sẵn>]]

--kiosk-user    User chạy phiên kiosk (labwc) và PipeWire; helper âm thanh N89 chạy trong phiên của user này.
                Mặc định: người gọi sudo (SUDO_USER) nếu không phải root/liva, nếu không thì user uid 1000.
--offline-asr   Bật nhận lệnh ngoại tuyến (N44, mặc định TẮT): cài liva-cup-asr, libvosk 0.3.45 aarch64 và
                model vosk-model-small-vn-0.4 (tải theo SHA-256 cố định), thêm drop-in systemd 20-offline-asr.conf.
--asr-cache-dir Thư mục có sẵn hai tệp zip (cài không cần mạng); vẫn kiểm SHA-256.
EOF
      exit 0
      ;;
    *)
      echo "[error] Tham số không hỗ trợ: $1" >&2
      exit 2
      ;;
  esac
done

if [[ "$(id -u)" -ne 0 ]]; then
  echo "[error] Cần chạy với quyền root (sudo)." >&2
  exit 1
fi

# User kiosk: nơi chạy helper âm thanh trong phiên (PipeWire của phiên nằm ở /run/user/<uid>, 0700).
if [[ -z "$KIOSK_USER" ]]; then
  if [[ -n "${SUDO_USER:-}" && "$SUDO_USER" != "root" && "$SUDO_USER" != "liva" ]]; then
    KIOSK_USER="$SUDO_USER"
  else
    KIOSK_USER="$(getent passwd 1000 | cut -d: -f1 || true)"
  fi
fi
if [[ -z "$KIOSK_USER" ]] || ! id -u "$KIOSK_USER" >/dev/null 2>&1 || [[ "$KIOSK_USER" == "liva" ]]; then
  echo "[error] Không xác định được user kiosk (truyền --kiosk-user <tên>, user phải tồn tại và khác 'liva')." >&2
  exit 1
fi
KIOSK_UID="$(id -u "$KIOSK_USER")"

if [[ -n "$BIN_PATH" ]]; then
  if [[ ! -f "$BIN_PATH" ]]; then
    echo "[error] Không thấy binary nguồn tại: $BIN_PATH" >&2
    exit 1
  fi
  install -D -m 0755 "$BIN_PATH" "$BIN_DEST"
elif [[ ! -x "$BIN_DEST" ]]; then
  echo "[error] Cần truyền --bin <path> cho lần cài đầu (chưa có $BIN_DEST)." >&2
  exit 1
fi

if ! id -u liva >/dev/null 2>&1; then
  NOLOGIN_BIN="/usr/sbin/nologin"
  if [[ ! -x "$NOLOGIN_BIN" ]]; then
    NOLOGIN_BIN="/sbin/nologin"
  fi
  useradd --system --no-create-home --shell "$NOLOGIN_BIN" --home-dir "$STATE_DIR" liva
fi

# Cho user `liva` vào nhóm `gpio` (idempotent) để đọc nút tắt mic phần mềm /dev/gpiochip* (M34).
if getent group gpio >/dev/null 2>&1; then
  if ! id -nG liva | tr ' ' '\n' | grep -qx gpio; then
    usermod -aG gpio liva
  fi
else
  echo "[info] Chưa thấy nhóm 'gpio' trên hệ thống; bỏ qua usermod -aG gpio liva."
fi

install -d -m 0700 "$STATE_DIR"
chown liva:liva "$STATE_DIR"
chmod 0700 "$STATE_DIR"

install -d -m 0755 "$WEB_DEST"
if [[ -n "$WEB_SRC_DIR" ]]; then
  if [[ ! -d "$WEB_SRC_DIR" || ! -f "$WEB_SRC_DIR/cup.html" ]]; then
    echo "[error] --web-dir phải chứa file cup.html: $WEB_SRC_DIR" >&2
    exit 1
  fi
  find "${WEB_DEST:?}" -mindepth 1 -delete
  cp -a "$WEB_SRC_DIR"/. "$WEB_DEST"/
  chown -R root:root "$WEB_DEST"
  find "$WEB_DEST" -type d -exec chmod 0755 {} +
  find "$WEB_DEST" -type f -exec chmod 0644 {} +
elif [[ "$ALLOW_PLACEHOLDER_WEB" -eq 1 && ! -f "$WEB_DEST/cup.html" ]]; then
  cat >"$WEB_DEST/cup.html" <<'HTML'
<!doctype html>
<html lang="vi">
<head><meta charset="utf-8"><title>LIVA Cup Placeholder</title></head>
<body><h1>LIVA Cup Bridge Active</h1></body>
</html>
HTML
  chmod 0644 "$WEB_DEST/cup.html"
fi

detect_wireplumber_format() {
  # Ưu tiên đọc phiên bản thật từ `wireplumber --version`:
  #   - 0.5+ (Trixie, wireplumber 0.5.8): SPA-JSON (.conf) tại /etc/wireplumber/wireplumber.conf.d/
  #   - 0.4.x (Bookworm, wireplumber 0.4.13): Lua (.lua) tại /etc/wireplumber/main.lua.d/
  if command -v wireplumber >/dev/null 2>&1; then
    local wp_ver="" major="" minor=""
    wp_ver="$(wireplumber --version 2>&1 | sed -nE 's/.*libwireplumber[[:space:]]+([0-9]+)\.([0-9]+).*/\1.\2/p' | head -n 1)"
    if [[ -z "$wp_ver" ]]; then
      wp_ver="$(wireplumber --version 2>&1 | sed -nE 's/.*([0-9]+)\.([0-9]+)\.[0-9]+.*/\1.\2/p' | head -n 1)"
    fi
    if [[ "$wp_ver" =~ ^([0-9]+)\.([0-9]+)$ ]]; then
      major="${BASH_REMATCH[1]}"
      minor="${BASH_REMATCH[2]}"
      if (( major > 0 || (major == 0 && minor >= 5) )); then
        printf 'conf\n'
        return 0
      fi
      printf 'lua\n'
      return 0
    fi
  fi

  # Dự phòng khi chưa cài gói wireplumber (ví dụ container tối giản): đọc /etc/os-release.
  local codename=""
  if [[ -r /etc/os-release ]]; then
    codename="$(sed -nE 's/^VERSION_CODENAME="?([^"]+)"?$/\1/p' /etc/os-release | head -n 1)"
  fi
  case "$codename" in
    bookworm|bullseye)
      printf 'lua\n'
      ;;
    *)
      printf 'conf\n'
      ;;
  esac
}

install -D -m 0755 "$SCRIPT_DIR/kiosk-autostart.sh" "$KIOSK_DEST"
install -D -m 0755 "$SCRIPT_DIR/kiosk-launch.sh" "$KIOSK_LAUNCH_DEST"
install -D -m 0644 "$SCRIPT_DIR/liva-cup-kiosk.service" "$KIOSK_USER_UNIT_DEST"
install -D -m 0644 "$SCRIPT_DIR/liva-cup-kiosk-error.service" "$KIOSK_ERROR_UNIT_DEST"
install -D -m 0644 "$SCRIPT_DIR/kiosk-error.html" "$KIOSK_ERROR_PAGE_DEST"
install -D -m 0755 "$SCRIPT_DIR/session-ended.sh" "$SESSION_ENDED_DEST"
install -D -m 0644 "$SCRIPT_DIR/liva-cup-relogin.service" "$RELOGIN_UNIT_DEST"
install -D -m 0644 "$SCRIPT_DIR/50-liva-cup-lightdm.conf" "$LIGHTDM_CONF_DEST"
install -D -m 0755 "$SCRIPT_DIR/check-pi-audio.sh" "$AUDIO_CHECK_DEST"
install -D -m 0755 "$SCRIPT_DIR/selftest.sh" "$SELFTEST_DEST"
install -D -m 0755 "$SCRIPT_DIR/collect-logs.sh" "$LOG_COLLECT_DEST"
WP_FORMAT="$(detect_wireplumber_format)"
if [[ "$WP_FORMAT" == "conf" ]]; then
  install -D -m 0644 "$SCRIPT_DIR/51-liva-xvf3800-default.conf" "$WIREPLUMBER_CONF_DEST"
  rm -f "$WIREPLUMBER_LUA_DEST"
  echo "[info] Đã cài quy tắc WirePlumber 0.5+ (SPA-JSON): $WIREPLUMBER_CONF_DEST"
else
  install -D -m 0644 "$SCRIPT_DIR/51-liva-xvf3800-default.lua" "$WIREPLUMBER_LUA_DEST"
  rm -f "$WIREPLUMBER_CONF_DEST"
  echo "[info] Đã cài quy tắc WirePlumber 0.4 (Lua): $WIREPLUMBER_LUA_DEST"
fi
install -D -m 0644 "$SCRIPT_DIR/liva-cup-bridge.service" "$SERVICE_DEST"
install -D -m 0644 "$SCRIPT_DIR/liva-cup-kiosk.desktop" "$AUTOSTART_DEST"
render_audio_tmpfiles() {
  sed -e "s/@KIOSK_USER@/$1/g" "$SCRIPT_DIR/liva-cup-audio.tmpfiles.conf"
}

install -D -m 0644 "$SCRIPT_DIR/liva-cup-audio.service" "$AUDIO_USER_UNIT_DEST"
install -d -m 0755 "$(dirname "$AUDIO_TMPFILES_DEST")"
render_audio_tmpfiles "$KIOSK_USER" >"${AUDIO_TMPFILES_DEST}.tmp"
chmod 0644 "${AUDIO_TMPFILES_DEST}.tmp"
mv -f "${AUDIO_TMPFILES_DEST}.tmp" "$AUDIO_TMPFILES_DEST"
install -D -m 0644 "$SCRIPT_DIR/chromium-policies/liva-cup-media.json" "$CHROMIUM_MEDIA_POLICY_DEST"

# Lấy một tệp zip đã ghim SHA-256: dùng bản trong --asr-cache-dir nếu có, không thì tải HTTPS. Lệch hash là dừng.
fetch_pinned_zip() {
  local name="$1" url="$2" sha="$3" dest_dir="$4"
  local out="$dest_dir/$name"
  if [[ -n "$ASR_CACHE_DIR" && -f "$ASR_CACHE_DIR/$name" ]]; then
    cp -f "$ASR_CACHE_DIR/$name" "$out"
  else
    if ! command -v curl >/dev/null 2>&1; then
      echo "[error] Cần curl để tải $name (hoặc truyền --asr-cache-dir)." >&2
      return 1
    fi
    curl -fsSL --proto '=https' --tlsv1.2 --connect-timeout 15 --max-time 300 -o "$out" "$url"
  fi
  if ! echo "$sha  $out" | sha256sum -c --status -; then
    echo "[error] Sai SHA-256 của $name (mong đợi $sha). Không cài nhận lệnh ngoại tuyến." >&2
    return 1
  fi
}

unzip_to() {
  local zip="$1" dest="$2"
  if command -v unzip >/dev/null 2>&1; then
    unzip -q -o "$zip" -d "$dest"
  else
    python3 -m zipfile -e "$zip" "$dest"
  fi
}

# In drop-in `20-offline-asr.conf` ra stdout. `ExecStart=` đầu tiên để trống là cách systemd xoá dòng
# ExecStart của unit gốc; dòng thứ hai là nguyên văn ExecStart của unit gốc ($1) cộng ba cờ `--offline-asr-*`.
# Nhờ vậy khi unit gốc đổi cờ (cổng, thư mục, tệp token...) thì drop-in tự theo sau mỗi lần chạy lại install.sh.
render_offline_asr_dropin() {
  local unit_file="$1"
  local exec_start
  exec_start="$(awk '
    /^ExecStart=/ { on = 1 }
    on { print; if ($0 !~ /\\[[:space:]]*$/) exit }
  ' "$unit_file")"
  if [[ -z "$exec_start" ]]; then
    echo "[error] Không thấy ExecStart trong $unit_file để dựng drop-in." >&2
    return 1
  fi
  cat <<DROPIN_EOF
# Sinh bởi install.sh --offline-asr (KA71). Gỡ tệp này (hoặc chạy uninstall.sh) để tắt nhận lệnh ngoại tuyến.
[Service]
ExecStart=
${exec_start} \\
  --offline-asr-sidecar ${ASR_BIN_DEST} \\
  --offline-asr-model-dir ${ASR_MODEL_DIR} \\
  --offline-asr-model-sha256 ${ASR_MODEL_SHA256}
ReadOnlyPaths=${ASR_ROOT}
DROPIN_EOF
}

cleanup_stale_offline_asr_dropin() {
  if [[ ! -e "$SERVICE_DROPIN" && ! -L "$SERVICE_DROPIN" ]]; then
    return 0
  fi
  if [[ -L "$SERVICE_DROPIN" || ! -f "$SERVICE_DROPIN" ]]; then
    echo "[warn] Giữ nguyên $SERVICE_DROPIN (không phải tệp thường do install.sh sinh)." >&2
    return 0
  fi
  if grep -Fq '# Sinh bởi install.sh --offline-asr' "$SERVICE_DROPIN"; then
    rm -f "$SERVICE_DROPIN"
    rmdir "$SERVICE_DROPIN_DIR" 2>/dev/null || true
    echo "[info] Đã gỡ drop-in nhận lệnh ngoại tuyến do install.sh sinh trước đó: $SERVICE_DROPIN"
  else
    echo "[warn] Giữ nguyên $SERVICE_DROPIN (không có dấu hiệu do install.sh sinh)." >&2
  fi
}

if [[ "$OFFLINE_ASR" -eq 1 ]]; then
  if [[ -n "$ASR_BIN_PATH" ]]; then
    if [[ ! -f "$ASR_BIN_PATH" ]]; then
      echo "[error] Không thấy liva-cup-asr tại: $ASR_BIN_PATH" >&2
      exit 1
    fi
  elif [[ ! -x "$ASR_BIN_DEST" ]]; then
    echo "[error] --offline-asr cần --asr-bin <liva-cup-asr> cho lần cài đầu." >&2
    exit 1
  fi
  ASR_TMP="$(mktemp -d)"
  trap 'rm -rf "$ASR_TMP"' EXIT
  fetch_pinned_zip "$VOSK_LIB_ZIP" "$VOSK_LIB_URL" "$VOSK_LIB_SHA256" "$ASR_TMP" || exit 1
  fetch_pinned_zip "$VOSK_MODEL_ZIP" "$VOSK_MODEL_URL" "$VOSK_MODEL_SHA256" "$ASR_TMP" || exit 1
  unzip_to "$ASR_TMP/$VOSK_LIB_ZIP" "$ASR_TMP/lib"
  unzip_to "$ASR_TMP/$VOSK_MODEL_ZIP" "$ASR_TMP/model"
  if [[ ! -f "$ASR_TMP/lib/vosk-linux-aarch64-0.3.45/libvosk.so" || ! -d "$ASR_TMP/model/$ASR_MODEL_NAME" ]]; then
    echo "[error] Gói Vosk không đúng cấu trúc mong đợi." >&2
    exit 1
  fi
  # libvosk cần thư viện hệ thống (ví dụ libatomic.so.1 từ gói libatomic1). Thiếu thì dừng trước khi cài gì.
  ASR_MISSING_LIBS="$(ldd "$ASR_TMP/lib/vosk-linux-aarch64-0.3.45/libvosk.so" 2>/dev/null | awk '/not found/ {print $1}' | tr '\n' ' ')"
  if [[ -n "${ASR_MISSING_LIBS// /}" ]]; then
    echo "[error] libvosk thiếu thư viện hệ thống: ${ASR_MISSING_LIBS}. Cài trước (ví dụ: sudo apt install libatomic1) rồi chạy lại." >&2
    exit 1
  fi
  if [[ -n "$ASR_BIN_PATH" ]]; then
    install -D -m 0755 "$ASR_BIN_PATH" "$ASR_BIN_DEST"
  fi
  install -D -m 0644 "$ASR_TMP/lib/vosk-linux-aarch64-0.3.45/libvosk.so" "$ASR_LIB_DEST"
  rm -rf "$ASR_MODEL_DIR"
  install -d -m 0755 "$ASR_ROOT"
  cp -a "$ASR_TMP/model/$ASR_MODEL_NAME" "$ASR_MODEL_DIR"
  chown -R root:root "$ASR_ROOT"
  find "$ASR_ROOT" -type d -exec chmod 0755 {} +
  find "$ASR_ROOT" -type f -exec chmod 0644 {} +
  ASR_MODEL_SHA256="$("$BIN_DEST" --print-offline-model-sha256 "$ASR_MODEL_DIR")"
  if [[ ! "$ASR_MODEL_SHA256" =~ ^[0-9a-f]{64}$ ]]; then
    echo "[error] Không tính được SHA-256 thư mục model: $ASR_MODEL_SHA256" >&2
    exit 1
  fi
  install -d -m 0755 "$SERVICE_DROPIN_DIR"
  # Drop-in lấy ExecStart từ chính unit gốc đang cài (không chép tay) nên không lệch khi unit đổi.
  # Ghi qua tệp tạm rồi mv: render lỗi (unit thiếu ExecStart) thì không để lại drop-in rỗng hay dở dang.
  render_offline_asr_dropin "$SCRIPT_DIR/liva-cup-bridge.service" >"${SERVICE_DROPIN}.tmp"
  chmod 0644 "${SERVICE_DROPIN}.tmp"
  mv -f "${SERVICE_DROPIN}.tmp" "$SERVICE_DROPIN"
  echo "[info] Đã bật nhận lệnh ngoại tuyến: $ASR_BIN_DEST + $ASR_LIB_DEST + $ASR_MODEL_DIR (SHA-256 thư mục $ASR_MODEL_SHA256)."
else
  cleanup_stale_offline_asr_dropin
fi

if [[ "$NO_SYSTEMCTL" -eq 0 && -d /run/systemd/system ]] && command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload
  # Thư mục socket helper-bridge phải có TRƯỚC khi helper và bridge chạy.
  systemd-tmpfiles --create "$AUDIO_TMPFILES_DEST"
  # Bật helper cho mọi phiên của user kiosk; nếu phiên đang chạy thì khởi động ngay (không đụng Chromium).
  systemctl --global enable liva-cup-audio.service
  if [[ -d "/run/user/${KIOSK_UID}" ]] && command -v runuser >/dev/null 2>&1; then
    runuser -u "$KIOSK_USER" -- env "XDG_RUNTIME_DIR=/run/user/${KIOSK_UID}" systemctl --user daemon-reload || true
    runuser -u "$KIOSK_USER" -- env "XDG_RUNTIME_DIR=/run/user/${KIOSK_UID}" systemctl --user restart liva-cup-audio.service \
      || echo "[warn] Không khởi động được liva-cup-audio trong phiên của ${KIOSK_USER}; sẽ chạy ở lần đăng nhập kế." >&2
  else
    echo "[info] Chưa có phiên người dùng của ${KIOSK_USER}: helper âm thanh sẽ tự chạy khi phiên kiosk bắt đầu."
  fi
  systemctl enable --now "$SERVICE_NAME"
else
  echo "[info] Bỏ qua systemctl enable/start (container không chạy systemd PID 1 hoặc --no-systemctl)."
fi

echo "[info] Đã cài giám sát kiosk (systemd --user): $KIOSK_USER_UNIT_DEST. Dịch vụ KHÔNG enable; autostart labwc gọi $KIOSK_LAUNCH_DEST để bật. Phiên đang chạy: đăng xuất/đăng nhập lại (hoặc reboot), hoặc chạy 'systemctl --user daemon-reload' trong phiên đó."

echo "[OK] Đã cài đặt LIVA Cup Bridge (idempotent)."
