#!/usr/bin/env bash
set -euo pipefail

# Trình gỡ cài đặt idempotent cho LIVA Cup Bridge trên Raspberry Pi.
# Mặc định GIỮ NGUYÊN /var/lib/liva-cup-bridge (chứng chỉ/pairing); truyền --purge-state để xoá sạch.

PURGE_STATE=0
NO_SYSTEMCTL=0

SERVICE_NAME="liva-cup-bridge.service"
SERVICE_DEST="/etc/systemd/system/${SERVICE_NAME}"
AUTOSTART_DEST="/etc/xdg/autostart/liva-cup-kiosk.desktop"
BIN_DEST="/usr/local/bin/liva-cup-bridge"
KIOSK_DEST="/usr/local/bin/liva-cup-kiosk"
KIOSK_LAUNCH_DEST="/usr/local/bin/liva-cup-kiosk-launch"
KIOSK_USER_UNIT_DEST="/etc/systemd/user/liva-cup-kiosk.service"
KIOSK_ERROR_UNIT_DEST="/etc/systemd/user/liva-cup-kiosk-error.service"
KIOSK_ERROR_PAGE_DEST="/usr/local/share/liva-cup/kiosk-error.html"
AUDIO_CHECK_DEST="/usr/local/bin/liva-cup-check-audio"
SELFTEST_DEST="/usr/local/bin/liva-cup-selftest"
LOG_COLLECT_DEST="/usr/local/bin/liva-cup-collect-logs"
WIREPLUMBER_LUA_DEST="/etc/wireplumber/main.lua.d/51-liva-xvf3800-default.lua"
WIREPLUMBER_CONF_DEST="/etc/wireplumber/wireplumber.conf.d/51-liva-xvf3800-default.conf"
CHROMIUM_MEDIA_POLICY_DEST="/etc/chromium/policies/managed/liva-cup-media.json"
AUDIO_USER_UNIT_DEST="/etc/systemd/user/liva-cup-audio.service"
AUDIO_TMPFILES_DEST="/etc/tmpfiles.d/liva-cup-audio.conf"
STATE_DIR="/var/lib/liva-cup-bridge"
WEB_ROOT="/opt/liva-cup"
# Phần nhận lệnh ngoại tuyến (KA71, chỉ có khi đã cài --offline-asr); model nằm trong $WEB_ROOT/asr.
ASR_BIN_DEST="/usr/local/bin/liva-cup-asr"
ASR_LIB_DEST="/usr/local/lib/libvosk.so"
SERVICE_DROPIN="/etc/systemd/system/${SERVICE_NAME}.d/20-offline-asr.conf"
# Khối cache Chromium trong RAM do install.sh ghi vào fstab (giữ hai dấu mốc y hệt install.sh).
FSTAB="/etc/fstab"
CHROMIUM_TMPFS_BEGIN="# >>> liva-cup chromium-tmpfs (deploy/cup/install.sh) >>>"
CHROMIUM_TMPFS_END="# <<< liva-cup chromium-tmpfs <<<"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --purge-state)
      PURGE_STATE=1
      shift
      ;;
    --no-systemctl)
      NO_SYSTEMCTL=1
      shift
      ;;
    -h|--help)
      echo "Sử dụng: sudo ./uninstall.sh [--purge-state] [--no-systemctl]"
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

if [[ "$NO_SYSTEMCTL" -eq 0 && -d /run/systemd/system ]] && command -v systemctl >/dev/null 2>&1; then
  systemctl disable --now "$SERVICE_NAME" 2>/dev/null || true
  # Helper âm thanh phiên người dùng (N89): gỡ liên kết bật toàn cục, dừng ở các phiên đang chạy.
  systemctl --global disable liva-cup-audio.service 2>/dev/null || true
  for rt in /run/user/*; do
    [[ -d "$rt" ]] || continue
    uid="${rt##*/}"
    [[ "$uid" =~ ^[0-9]+$ ]] || continue
    user="$(getent passwd "$uid" | cut -d: -f1 || true)"
    [[ -n "$user" ]] && command -v runuser >/dev/null 2>&1 || continue
    runuser -u "$user" -- env "XDG_RUNTIME_DIR=$rt" systemctl --user stop liva-cup-audio.service 2>/dev/null || true
  done
fi

rm -f "$SERVICE_DEST" "$AUTOSTART_DEST" "$BIN_DEST" "$KIOSK_DEST" "$AUDIO_CHECK_DEST" "$SELFTEST_DEST" "$LOG_COLLECT_DEST" "$WIREPLUMBER_LUA_DEST" "$WIREPLUMBER_CONF_DEST" "$CHROMIUM_MEDIA_POLICY_DEST"
rm -f "$AUDIO_USER_UNIT_DEST" "$AUDIO_TMPFILES_DEST"
rm -rf /run/liva-cup-audio
rm -f "$KIOSK_LAUNCH_DEST" "$KIOSK_USER_UNIT_DEST" "$KIOSK_ERROR_UNIT_DEST" "$KIOSK_ERROR_PAGE_DEST"
rmdir "$(dirname "$KIOSK_ERROR_PAGE_DEST")" 2>/dev/null || true
rm -f "$ASR_BIN_DEST" "$ASR_LIB_DEST" "$SERVICE_DROPIN"
rmdir "$(dirname "$SERVICE_DROPIN")" 2>/dev/null || true
rm -rf "$WEB_ROOT"

# In ra stdout fstab đã bỏ khối giữa hai dấu mốc. Thiếu dấu mốc đóng thì trả lỗi, không xoá phần còn lại.
strip_chromium_tmpfs_fstab() {
  awk -v begin="$CHROMIUM_TMPFS_BEGIN" -v end="$CHROMIUM_TMPFS_END" '
    $0 == begin { skip = 1; next }
    skip { if ($0 == end) skip = 0; next }
    { print }
    END { if (skip) exit 3 }
  ' "$1"
}

if [[ -f "$FSTAB" ]] && grep -Fqx "$CHROMIUM_TMPFS_BEGIN" "$FSTAB"; then
  FSTAB_TMP="${FSTAB}.liva-cup.tmp"
  if strip_chromium_tmpfs_fstab "$FSTAB" >"$FSTAB_TMP"; then
    cp -p "$FSTAB" "${FSTAB}.liva-cup.bak"
    chmod 0644 "$FSTAB_TMP"
    mv -f "$FSTAB_TMP" "$FSTAB"
    # Không gỡ gắn ngay: Chromium có thể đang dùng; các tmpfs tự mất ở lần khởi động lại.
    echo "[info] Đã gỡ khối cache Chromium trong RAM khỏi $FSTAB (bản trước: ${FSTAB}.liva-cup.bak); hết hiệu lực sau lần khởi động lại."
  else
    rm -f "$FSTAB_TMP"
    echo "[warn] $FSTAB có dấu mốc mở mà thiếu dấu mốc đóng của liva-cup; để nguyên, sửa tay." >&2
  fi
fi

# Nạp lại systemd SAU khi đã xoá unit và drop-in, để systemd không còn giữ unit đã gỡ.
if [[ "$NO_SYSTEMCTL" -eq 0 && -d /run/systemd/system ]] && command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload || true
fi

if [[ "$PURGE_STATE" -eq 1 ]]; then
  rm -rf "$STATE_DIR"
  if id -u liva >/dev/null 2>&1; then
    userdel liva
  fi
  echo "[OK] Đã gỡ toàn bộ LIVA Cup Bridge, xoá trạng thái tại $STATE_DIR và gỡ user hệ thống liva (nếu tồn tại)."
else
  echo "[OK] Đã gỡ LIVA Cup Bridge (giữ nguyên dữ liệu ghép đôi tại $STATE_DIR)."
fi
