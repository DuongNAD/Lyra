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

# Báo systemd là kiosk còn sống (WatchdogSec= trong liva-cup-kiosk.service). Không chạy dưới systemd thì bỏ qua.
kick_watchdog() {
  if [[ -n "${NOTIFY_SOCKET:-}" ]] && command -v systemd-notify >/dev/null 2>&1; then
    systemd-notify WATCHDOG=1 2>/dev/null || true
  fi
}

# Tổng số lượt vẽ GPU đã xong từ lúc bật máy (hàng đợi `render` của V3D). Không đọc được thì in rỗng.
gpu_render_jobs() {
  local f
  for f in ${LIVA_CUP_GPU_STATS:-/sys/devices/platform/axi/*.v3d/gpu_stats /sys/devices/platform/soc*/*.v3d/gpu_stats}; do
    if [[ -r "$f" ]]; then
      awk '$1 == "render" { print $3; exit }' "$f" 2>/dev/null || true
      return 0
    fi
  done
}

# Không có màn nào đang hiện: rút cáp (labwc không còn output nào bật) hoặc màn bị tắt bằng `wlopm --off`.
# Khi đó Chromium ngừng vẽ là đúng (đo trên Pi 5: 0 lượt/15 s ở cả hai ca), không phải trang treo. Hỏi labwc chứ
# không đọc /sys/class/drm, vì Pi chạy màn ảo (NOOP-1) thì mọi cổng HDMI đều "disconnected" mà trang vẫn phải vẽ.
# Rút cáp thật thì labwc bỏ hẳn output nên wlr-randr in rỗng mà vẫn thoát 0; không nối được labwc thì thoát 1.
# Không hỏi được thì trả về "đang hiện" để bộ canh vẫn làm việc.
no_screen_showing() {
  local out
  if out="$(timeout 5 wlr-randr 2>/dev/null)" && ! grep -q 'Enabled: yes' <<<"$out"; then
    return 0
  fi
  if command -v wlopm >/dev/null 2>&1 && out="$(timeout 5 wlopm 2>/dev/null)" && [[ -n "$out" ]] \
    && ! grep -qE ' on$' <<<"$out"; then
    return 0
  fi
  return 1
}

# Chạy nền cạnh Chromium: chỉ báo "còn sống" khi màn hình thật sự có khung mới. Trang sập ("Aw, Snap!") hay
# treo thì tiến trình trình duyệt vẫn sống nên Restart=always không thấy; ở đây số lượt vẽ đứng yên, systemd
# hết hạn WatchdogSec rồi mở lại kiosk. Trang cốc luôn có nền hạt chuyển động, kể cả lúc ngủ hay mất nối LIVA.
# Mốc 20 lượt mỗi kỳ để đồng hồ trên thanh tác vụ của labwc (vài lượt mỗi phút) không bị tính là trang sống.
watch_frames() {
  local period="${LIVA_CUP_FRAME_CHECK_SECS:-15}" last now
  # Phải ngắn hơn WatchdogSec (60 s): số sai hay quá lớn sẽ làm systemd mở lại kiosk mãi.
  if [[ ! "$period" =~ ^[1-9][0-9]?$ ]] || (( period > 30 )); then
    echo "[warn] LIVA_CUP_FRAME_CHECK_SECS không hợp lệ ('$period', cần 1-30); dùng mặc định 15s" >&2
    period=15
  fi
  last="$(gpu_render_jobs)"
  # `$$` là pid của Chromium sau lệnh `exec` bên dưới: trình duyệt thoát thì vòng này thoát theo.
  while sleep "$period" && kill -0 "$$" 2>/dev/null; do
    now="$(gpu_render_jobs)"
    if [[ ! "$now" =~ ^[0-9]+$ || ! "$last" =~ ^[0-9]+$ ]]; then
      # Máy không có số liệu GPU: không đoán, coi như còn sống (giống trước khi có bộ canh này).
      kick_watchdog
    elif (( now - last >= 20 )) || no_screen_showing; then
      kick_watchdog
    else
      echo "[warn] Kiosk không có khung hình mới trong ${period}s ($(( now - last )) lượt vẽ)" >&2
    fi
    last="$now"
  done
}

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

    kick_watchdog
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

# Hồ sơ Chromium (cache, số liệu nội bộ, cơ sở dữ liệu) nằm trọn trong RAM: trang cốc không lưu gì cần giữ,
# quyền mic/camera đến từ policy managed. Để trên thẻ thì Chromium ghi ~50 MB/giờ suốt ngày (đo trên Pi 5
# 21-22/12/2026), và rút điện giữa chừng có thể làm hỏng hồ sơ. Mỗi lần mở lại kiosk là một hồ sơ sạch.
# Thứ tự: LIVA_CUP_PROFILE_DIR (đặt tay) > RUNTIME_DIRECTORY (liva-cup-kiosk.service) > XDG_RUNTIME_DIR.
# Không có thư mục RAM nào thì in rỗng: Chromium dùng hồ sơ mặc định trên thẻ như trước.
chromium_profile_dir() {
  if [[ -n "${LIVA_CUP_PROFILE_DIR:-}" ]]; then
    echo "$LIVA_CUP_PROFILE_DIR"
  elif [[ -n "${RUNTIME_DIRECTORY:-}" ]]; then
    echo "${RUNTIME_DIRECTORY%%:*}/chromium"
  elif [[ -n "${XDG_RUNTIME_DIR:-}" && -w "${XDG_RUNTIME_DIR}" ]]; then
    echo "${XDG_RUNTIME_DIR}/liva-cup-chromium"
  fi
}

rotate_display_180
wait_for_bridge
CHROMIUM_BIN="$(find_chromium)"

CHROMIUM_ARGS=(
  --kiosk
  --force-dark-mode # nền chờ của Chromium màu đen, không chớp trắng lúc mở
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
  --no-first-run
  # Kiosk chỉ mở trang cốc nội bộ: không cần tiện ích Pi OS cài sẵn (chặn quảng cáo, h264ify) và không tải
  # thành phần phụ của trình duyệt lúc đang chạy (Chromium vẫn được cập nhật qua apt).
  --disable-extensions
  --disable-component-update
  # Pi OS bật --force-renderer-accessibility cho mọi trang: dựng cây trợ năng mà kiosk không ai đọc.
  --disable-renderer-accessibility
)

PROFILE_DIR="$(chromium_profile_dir)"
if [[ -n "$PROFILE_DIR" ]]; then
  # Trần cache đĩa 64 MB: thư mục RAM này dùng chung với PipeWire và Wayland của phiên, không được để đầy.
  CHROMIUM_ARGS+=("--user-data-dir=${PROFILE_DIR}" --disk-cache-size=67108864)
else
  echo "[warn] Không có thư mục RAM cho hồ sơ Chromium; dùng hồ sơ mặc định trên thẻ nhớ" >&2
fi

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

if [[ -n "${NOTIFY_SOCKET:-}" ]]; then
  kick_watchdog
  watch_frames &
  unset NOTIFY_SOCKET WATCHDOG_USEC WATCHDOG_PID
fi

exec "$CHROMIUM_BIN" "${CHROMIUM_ARGS[@]}"
