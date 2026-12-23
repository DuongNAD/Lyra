#!/usr/bin/env bash
set -euo pipefail

# Điểm vào của autostart labwc (liva-cup-kiosk.desktop) cho kiosk cốc (N88 phần 2).
# Chuyển môi trường Wayland sang systemd --user rồi bật liva-cup-kiosk.service (giám sát Chromium).
# Nếu không có systemd --user thì chạy thẳng kiosk-autostart.sh như trước (không giám sát).

DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    -h|--help) echo "Sử dụng: $0 [--dry-run]"; exit 0 ;;
    *) echo "Tham số không hỗ trợ: $arg" >&2; exit 2 ;;
  esac
done

UNIT="liva-cup-kiosk.service"
ERROR_UNIT="liva-cup-kiosk-error.service"
KIOSK_BIN="${LIVA_CUP_KIOSK_BIN:-/usr/local/bin/liva-cup-kiosk}"

# Chỉ chuyển biến đang có; thiếu WAYLAND_DISPLAY thì Chromium trong unit không có màn.
ENV_VARS=()
for v in WAYLAND_DISPLAY XDG_RUNTIME_DIR XDG_CURRENT_DESKTOP XDG_SESSION_TYPE LIVA_CUP_URL LIVA_CUP_DISPLAY_OUTPUT LIVA_CUP_WAIT_SECS LIVA_CUP_USE_ANGLE LIVA_CUP_REMOTE_DEBUG_PORT LIVA_CUP_CHROMIUM_BIN LIVA_CUP_PROFILE_DIR LIVA_CUP_FRAME_CHECK_SECS; do
  if [[ -n "${!v:-}" ]]; then
    ENV_VARS+=("$v")
  fi
done

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] systemctl --user import-environment ${ENV_VARS[*]:-}"
  echo "[dry-run] systemctl --user reset-failed $UNIT $ERROR_UNIT"
  echo "[dry-run] systemctl --user start $UNIT"
  echo "[dry-run] fallback: exec $KIOSK_BIN"
  exit 0
fi

if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  if [[ "${#ENV_VARS[@]}" -gt 0 ]]; then
    systemctl --user import-environment "${ENV_VARS[@]}" || true
  fi
  if command -v dbus-update-activation-environment >/dev/null 2>&1; then
    dbus-update-activation-environment --systemd WAYLAND_DISPLAY XDG_CURRENT_DESKTOP 2>/dev/null || true
  fi
  # Phiên mới: xoá trạng thái failed và bộ đếm hạn mức của lần trước (nếu có).
  systemctl --user reset-failed "$UNIT" "$ERROR_UNIT" 2>/dev/null || true
  if systemctl --user start "$UNIT"; then
    exit 0
  fi
  echo "[warn] Không bật được $UNIT; chạy thẳng kiosk (không giám sát)" >&2
else
  echo "[warn] Không có systemd --user; chạy thẳng kiosk (không giám sát)" >&2
fi

exec "$KIOSK_BIN"
