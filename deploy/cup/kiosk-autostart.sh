#!/usr/bin/env bash
set -euo pipefail

# LIVA Cup Chromium Kiosk autostart script for Raspberry Pi 5 (Pi OS Bookworm Wayland / labwc).
# Applies 180-degree display rotation per CR7, waits for liva-cup-bridge localhost HTTP,
# and starts Chromium in kiosk mode pointed at http://127.0.0.1:9444/cup.html?profile=pi.

DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run)
      DRY_RUN=1
      ;;
    -h|--help)
      echo "Sử dụng: $0 [--dry-run]"
      exit 0
      ;;
    *)
      echo "Tham số không hỗ trợ: $arg" >&2
      exit 2
      ;;
  esac
done

BRIDGE_URL="${LIVA_CUP_URL:-http://127.0.0.1:9444/cup.html?profile=pi}"
DISPLAY_OUTPUT="${LIVA_CUP_DISPLAY_OUTPUT:-HDMI-A-1}"
WAIT_SECS="${LIVA_CUP_WAIT_SECS:-30}"
if [[ ! "$WAIT_SECS" =~ ^[0-9]+$ ]]; then
  echo "[warn] LIVA_CUP_WAIT_SECS không hợp lệ ('$WAIT_SECS'); dùng mặc định 30s" >&2
  WAIT_SECS=30
else
  WAIT_SECS="${WAIT_SECS#"${WAIT_SECS%%[!0]*}"}"
  WAIT_SECS="${WAIT_SECS:-0}"
  if (( ${#WAIT_SECS} > 9 )); then
    echo "[warn] LIVA_CUP_WAIT_SECS quá lớn ('$WAIT_SECS'); dùng mặc định 30s" >&2
    WAIT_SECS=30
  fi
fi
# Cổng gỡ lỗi DevTools từ xa (M47): MẶC ĐỊNH TẮT (rỗng). Chỉ mở trên 127.0.0.1 khi
# đặt tường minh LIVA_CUP_REMOTE_DEBUG_PORT=9222 để nối đường hầm SSH từ Windows.
REMOTE_DEBUG_PORT="${LIVA_CUP_REMOTE_DEBUG_PORT:-}"
# Backend ANGLE tuỳ chọn khi WebGL2 không tăng tốc phần cứng (chỉ nhận: gles, gl, vulkan).
# Tuyệt đối KHÔNG bật --ignore-gpu-blocklist hay --use-gl=egl.
USE_ANGLE_BACKEND="${LIVA_CUP_USE_ANGLE:-}"

rotate_display_180() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[dry-run] wlr-randr --output \"$DISPLAY_OUTPUT\" --transform 180"
    return 0
  fi

  if ! command -v wlr-randr >/dev/null 2>&1; then
    echo "[warn] Không tìm thấy wlr-randr; bỏ qua bước xoay màn hình 180°" >&2
    return 0
  fi

  if wlr-randr --output "$DISPLAY_OUTPUT" --transform 180 2>/dev/null; then
    return 0
  fi

  local first_output
  first_output="$(wlr-randr 2>/dev/null | awk '/^[^[:space:]]/ {print $1; exit}' || true)"
  if [[ -n "$first_output" ]]; then
    wlr-randr --output "$first_output" --transform 180 2>/dev/null || \
      echo "[warn] Không áp dụng được wlr-randr --transform 180 cho '$first_output'" >&2
  else
    echo "[warn] Không phát hiện output Wayland để xoay 180° (headless?)" >&2
  fi
}

wait_for_bridge() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[dry-run] curl -fsS --max-time 2 \"$BRIDGE_URL\""
    return 0
  fi

  local start_ts now_ts elapsed last_warn_ts=0 warned_past_threshold=0
  local retry_sleep=1
  local warn_interval="${LIVA_CUP_WARN_INTERVAL_SECS:-30}"
  if [[ ! "$warn_interval" =~ ^[0-9]+$ ]]; then
    echo "[warn] LIVA_CUP_WARN_INTERVAL_SECS không hợp lệ ('$warn_interval'); dùng mặc định 30s" >&2
    warn_interval=30
  else
    warn_interval="${warn_interval#"${warn_interval%%[!0]*}"}"
    warn_interval="${warn_interval:-0}"
    if (( ${#warn_interval} > 9 || warn_interval < 1 )); then
      echo "[warn] LIVA_CUP_WARN_INTERVAL_SECS không hợp lệ ('${LIVA_CUP_WARN_INTERVAL_SECS:-}'); dùng mặc định 30s" >&2
      warn_interval=30
    fi
  fi
  start_ts="$(date +%s)"

  while true; do
    if curl -fsS --max-time 2 "$BRIDGE_URL" >/dev/null 2>&1; then
      now_ts="$(date +%s)"
      elapsed=$(( now_ts - start_ts ))
      if (( warned_past_threshold == 1 )); then
        echo "[info] liva-cup-bridge đã sẵn sàng sau ${elapsed}s tại $BRIDGE_URL" >&2
      fi
      return 0
    fi

    now_ts="$(date +%s)"
    elapsed=$(( now_ts - start_ts ))
    if (( elapsed >= WAIT_SECS )); then
      if (( warned_past_threshold == 0 || (now_ts - last_warn_ts) >= warn_interval )); then
        echo "[warn] Chờ liva-cup-bridge tại $BRIDGE_URL đã qua ${elapsed}s (ngưỡng cảnh báo ${WAIT_SECS}s) — tiếp tục chờ cho tới khi sẵn sàng" >&2
        warned_past_threshold=1
        last_warn_ts="$now_ts"
      fi
      retry_sleep=2
    fi

    sleep "$retry_sleep"
  done
}

find_chromium() {
  if [[ -n "${LIVA_CUP_CHROMIUM_BIN:-}" ]]; then
    echo "$LIVA_CUP_CHROMIUM_BIN"
    return 0
  fi
  if command -v chromium >/dev/null 2>&1; then
    echo "chromium"
    return 0
  fi
  if command -v chromium-browser >/dev/null 2>&1; then
    echo "chromium-browser"
    return 0
  fi
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "chromium"
    return 0
  fi
  echo "[error] Không tìm thấy trình duyệt chromium / chromium-browser" >&2
  return 1
}

rotate_display_180
wait_for_bridge
CHROMIUM_BIN="$(find_chromium)"

CHROMIUM_ARGS=(
  --kiosk
  --ozone-platform=wayland
  --noerrdialogs
  --disable-infobars
  --disable-session-crashed-bubble
  --autoplay-policy=no-user-gesture-required
  --check-for-update-interval=31536000
  --password-store=basic
  # Trang cốc lang="vi" nhưng chữ ít: Chromium tưởng tiếng khác và bật bong bóng "Dịch trang này?"
  # che góc màn (gặp trên Pi 5 thật 09/12/2026, K74). Kiosk không có ai bấm tắt nên tắt hẳn.
  --disable-features=Translate
)

if [[ -n "$USE_ANGLE_BACKEND" ]]; then
  case "$USE_ANGLE_BACKEND" in
    gles|gl|vulkan)
      CHROMIUM_ARGS+=("--use-angle=${USE_ANGLE_BACKEND}")
      ;;
    *)
      echo "[error] LIVA_CUP_USE_ANGLE không hợp lệ: '$USE_ANGLE_BACKEND' (chỉ chấp nhận: gles, gl, vulkan)" >&2
      exit 2
      ;;
  esac
fi

if [[ -n "$REMOTE_DEBUG_PORT" ]]; then
  if [[ ! "$REMOTE_DEBUG_PORT" =~ ^[1-9][0-9]{3,4}$ ]] || (( 10#$REMOTE_DEBUG_PORT < 1024 || 10#$REMOTE_DEBUG_PORT > 65535 )); then
    echo "[error] LIVA_CUP_REMOTE_DEBUG_PORT phải là cổng 1024–65535 (nhận: '$REMOTE_DEBUG_PORT')" >&2
    exit 2
  fi
  # Chỉ nghe loopback 127.0.0.1 để bắt buộc đi qua đường hầm SSH (ssh -L 9222:localhost:9222)
  CHROMIUM_ARGS+=(
    --remote-debugging-address=127.0.0.1
    "--remote-debugging-port=${REMOTE_DEBUG_PORT}"
  )
fi

CHROMIUM_ARGS+=("$BRIDGE_URL")

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] exec $CHROMIUM_BIN ${CHROMIUM_ARGS[*]}"
  exit 0
fi

exec "$CHROMIUM_BIN" "${CHROMIUM_ARGS[@]}"
