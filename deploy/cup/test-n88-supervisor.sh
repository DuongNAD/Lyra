#!/usr/bin/env bash
# Kiểm thử N88 phần 2: giám sát Chromium bằng dịch vụ systemd --user.
# Không cần systemd thật: kiểm nội dung unit, trình khởi chạy (có systemctl giả) và danh sách tệp
# install.sh / uninstall.sh. `systemd-analyze --user verify` chạy riêng trên Pi.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail=0
check() { # $1 mô tả, $2 lệnh kiểm
  if eval "$2"; then echo "[OK] $1"; else echo "[FAIL] $1" >&2; fail=1; fi
}

UNIT="$SCRIPT_DIR/liva-cup-kiosk.service"
ERR="$SCRIPT_DIR/liva-cup-kiosk-error.service"
PAGE="$SCRIPT_DIR/kiosk-error.html"
LAUNCH="$SCRIPT_DIR/kiosk-launch.sh"

# 1) Nội dung unit giám sát.
check "unit: ExecStart là liva-cup-kiosk" "grep -qx 'ExecStart=/usr/local/bin/liva-cup-kiosk' '$UNIT'"
check "unit: Restart=always" "grep -qx 'Restart=always' '$UNIT'"
check "unit: có RestartSec, RestartSteps, RestartMaxDelaySec" "grep -q '^RestartSec=' '$UNIT' && grep -q '^RestartSteps=' '$UNIT' && grep -q '^RestartMaxDelaySec=' '$UNIT'"
check "unit: có StartLimitIntervalSec và StartLimitBurst" "grep -q '^StartLimitIntervalSec=[1-9]' '$UNIT' && grep -q '^StartLimitBurst=[1-9]' '$UNIT'"
check "unit: OnFailure bật màn báo lỗi" "grep -qx 'OnFailure=liva-cup-kiosk-error.service' '$UNIT'"
check "unit: KillMode=control-group" "grep -qx 'KillMode=control-group' '$UNIT'"
check "unit: không có WantedBy (không enable)" "! grep -q '^WantedBy=' '$UNIT'"
check "unit: không có remote debugging" "! grep -qi 'remote-debugging' '$UNIT' '$ERR'"
check "unit: không đặt cờ mic/URL" "! grep -qiE 'use-fake|auto-?select|mic' '$UNIT'"

# 2) Màn báo lỗi: tĩnh, cục bộ, không tự lặp.
check "lỗi: Restart=no" "grep -qx 'Restart=no' '$ERR'"
check "lỗi: mở trang file://" "grep -q 'file:///usr/local/share/liva-cup/kiosk-error.html' '$ERR'"
check "lỗi: không URL http" "! grep -q 'http' '$ERR'"
check "trang lỗi: nền đen" "grep -q 'background: #000' '$PAGE'"
check "trang lỗi: không script, không tài nguyên ngoài" "! grep -qiE '<script|src=|href=|https?://' '$PAGE'"

# 3) Trình khởi chạy: --dry-run, và hành vi với systemctl giả.
DRY="$(bash "$LAUNCH" --dry-run)"
check "launch --dry-run: có import-environment và start" "printf '%s\n' \"\$DRY\" | grep -q 'import-environment' && printf '%s\n' \"\$DRY\" | grep -q 'start liva-cup-kiosk.service'"
check "launch --dry-run: có đường dự phòng" "printf '%s\n' \"\$DRY\" | grep -q 'fallback'"

BIN="$TMP/bin"; mkdir -p "$BIN"
cat >"$BIN/systemctl" <<'FAKE'
#!/usr/bin/env bash
echo "$*" >>"${N88_LOG:?}"
if [[ "$*" == *show-environment* && "${N88_NO_USER_MANAGER:-0}" == 1 ]]; then exit 1; fi
exit 0
FAKE
chmod +x "$BIN/systemctl"
cat >"$TMP/fake-kiosk" <<'FAKE'
#!/usr/bin/env bash
echo "kiosk-direct" >>"${N88_LOG:?}"
FAKE
chmod +x "$TMP/fake-kiosk"

N88_LOG="$TMP/a.log" PATH="$BIN:$PATH" WAYLAND_DISPLAY=wayland-0 XDG_RUNTIME_DIR=/run/user/1000 \
  LIVA_CUP_KIOSK_BIN="$TMP/fake-kiosk" bash "$LAUNCH"
check "launch: import-environment WAYLAND_DISPLAY XDG_RUNTIME_DIR" "grep -q 'import-environment WAYLAND_DISPLAY XDG_RUNTIME_DIR' '$TMP/a.log'"
check "launch: start dịch vụ giám sát" "grep -qx -- '--user start liva-cup-kiosk.service' '$TMP/a.log'"
check "launch: không chạy kiosk trực tiếp khi có systemd --user" "! grep -q kiosk-direct '$TMP/a.log'"

N88_LOG="$TMP/b.log" N88_NO_USER_MANAGER=1 PATH="$BIN:$PATH" LIVA_CUP_KIOSK_BIN="$TMP/fake-kiosk" bash "$LAUNCH" 2>/dev/null
check "launch: không có systemd --user thì chạy kiosk trực tiếp" "grep -q kiosk-direct '$TMP/b.log' && ! grep -q 'start liva-cup-kiosk' '$TMP/b.log'"

# 4) autostart .desktop gọi trình khởi chạy; install/uninstall liệt kê đủ tệp mới.
check "desktop: Exec là liva-cup-kiosk-launch" "grep -qx 'Exec=/usr/local/bin/liva-cup-kiosk-launch' '$SCRIPT_DIR/liva-cup-kiosk.desktop'"
for f in kiosk-launch.sh liva-cup-kiosk.service liva-cup-kiosk-error.service kiosk-error.html; do
  check "install.sh cài $f" "grep -q '\$SCRIPT_DIR/$f' '$SCRIPT_DIR/install.sh'"
done
for v in KIOSK_LAUNCH_DEST KIOSK_USER_UNIT_DEST KIOSK_ERROR_UNIT_DEST KIOSK_ERROR_PAGE_DEST; do
  check "uninstall.sh gỡ $v" "grep -q 'rm -f .*\$$v' '$SCRIPT_DIR/uninstall.sh'"
done
check "install.sh không enable dịch vụ người dùng" "! grep -q 'enable.*liva-cup-kiosk' '$SCRIPT_DIR/install.sh'"

# 5) Canh khung hình: trang sập hay treo mà Chromium còn sống (N88 mục 3).
check "unit: WatchdogSec=60, NotifyAccess=all, SIGKILL" "grep -qx 'WatchdogSec=60' '$UNIT' && grep -qx 'NotifyAccess=all' '$UNIT' && grep -qx 'WatchdogSignal=SIGKILL' '$UNIT'"
KIOSK="${KIOSK_SH:-$SCRIPT_DIR/kiosk-autostart.sh}"
W="$TMP/watch"; mkdir -p "$W/bin"
printf '#!/bin/sh\nexit 0\n' >"$W/bin/curl"; 
# wlr-randr và wlopm giả in RANDR_OUT / WLOPM_OUT; RANDR_RC=1 là không nối được labwc.
# shellcheck disable=SC2016
printf '#!/bin/sh\nprintf "%%s" "${RANDR_OUT:-}"\nexit "${RANDR_RC:-0}"\n' >"$W/bin/wlr-randr"
# shellcheck disable=SC2016
printf '#!/bin/sh\nprintf "%%s" "${WLOPM_OUT:-}"\n' >"$W/bin/wlopm"
# macOS không có `timeout`; bản giả chỉ bỏ số giây rồi chạy lệnh.
# shellcheck disable=SC2016
printf '#!/bin/sh\nshift\nexec "$@"\n' >"$W/bin/timeout"
# shellcheck disable=SC2016 # biến do các lệnh giả tự khai triển
printf '#!/bin/sh\necho "$*" >>"$KICKS"\n' >"$W/bin/systemd-notify"
# Chromium giả: sống 4 giây; mỗi 0,2 giây cộng STEP lượt vẽ vào tệp số liệu GPU giả.
# shellcheck disable=SC2016
printf '#!/bin/sh\nn=0; i=0\nwhile [ $i -lt 20 ]; do n=$((n+STEP)); printf "queue t jobs ns\\nrender 0 %%s 0\\n" "$n" >"$GPU.tmp"; mv "$GPU.tmp" "$GPU"; sleep 0.2; i=$((i+1)); done\n' >"$W/bin/chromium"
chmod +x "$W/bin/"*
watch_case() { # tên ca, số lượt vẽ mỗi 0,2 giây, tệp GPU, [biến thêm]
  local name="$1" step="$2" gpu="$3"; shift 3
  : >"$W/$name.kicks"
  printf 'render 0 0 0\n' >"$W/$name.gpu"
  env PATH="$W/bin:$PATH" NOTIFY_SOCKET=/gia KICKS="$W/$name.kicks" GPU="$W/$name.gpu" STEP="$step" \
    LIVA_CUP_GPU_STATS="$gpu" LIVA_CUP_FRAME_CHECK_SECS=1 LIVA_CUP_CHROMIUM_BIN="$W/bin/chromium" \
    LIVA_CUP_PROFILE_DIR="$W/p" "$@" bash "$KIOSK" >/dev/null 2>"$W/$name.err"
}
kicks() { grep -c WATCHDOG=1 "$W/$1.kicks" || true; }
ON=$'HDMI-A-1 "man"\n  Enabled: yes'; NONE=$'HDMI-A-1 "man"\n  Enabled: no'
watch_case alive 20 "$W/alive.gpu" RANDR_OUT="$ON" WLOPM_OUT="HDMI-A-1 on" &
watch_case frozen 0 "$W/frozen.gpu" RANDR_OUT="$ON" WLOPM_OUT="HDMI-A-1 on" &
watch_case blind 0 "$W/blind.gpu" RANDR_RC=1 &
watch_case panel 1 "$W/panel.gpu" RANDR_OUT="$ON" &
watch_case nogpu 0 "$W/khong-co-tep" RANDR_OUT="$ON" &
watch_case off 0 "$W/off.gpu" RANDR_OUT="$ON" WLOPM_OUT="HDMI-A-1 off" &
watch_case disabled 0 "$W/disabled.gpu" RANDR_OUT="$NONE" &
watch_case unplugged 0 "$W/unplugged.gpu" RANDR_OUT="" &
watch_case badsecs 0 "$W/badsecs.gpu" RANDR_OUT="$ON" LIVA_CUP_FRAME_CHECK_SECS=abc &
wait
# Mỗi ca luôn có đúng 1 lần báo lúc mở Chromium; các lần sau đến từ bộ canh.
check "canh: trang đang vẽ thì báo còn sống đều" "[[ \$(kicks alive) -ge 3 ]]"
check "canh: không có khung mới thì ngừng báo và ghi cảnh báo" "[[ \$(kicks frozen) -eq 1 ]] && grep -q 'không có khung hình mới' '$W/frozen.err'"
check "canh: vài lượt vẽ của thanh tác vụ không bị tính là trang sống" "[[ \$(kicks panel) -eq 1 ]]"
check "canh: máy không có số liệu GPU thì không mở lại oan" "[[ \$(kicks nogpu) -ge 3 ]]"
check "canh: màn bị tắt chủ động thì không mở lại oan" "[[ \$(kicks off) -ge 3 ]]"
check "canh: output còn đó nhưng bị tắt thì không mở lại oan" "[[ \$(kicks disabled) -ge 3 ]]"
check "canh: rút cáp (wlr-randr in rỗng, thoát 0) thì không mở lại oan" "[[ \$(kicks unplugged) -ge 3 ]]"
check "canh: không hỏi được labwc thì vẫn bắt được trang treo" "[[ \$(kicks blind) -eq 1 ]] && grep -q 'không có khung hình mới' '$W/blind.err'"
check "canh: LIVA_CUP_FRAME_CHECK_SECS sai thì về 15 giây, vòng canh không chết" "grep -q 'LIVA_CUP_FRAME_CHECK_SECS không hợp lệ' '$W/badsecs.err'"
LIVA_CUP_PROFILE_DIR=/x bash "$LAUNCH" --dry-run >"$TMP/env.log"
check "launch: chuyển LIVA_CUP_PROFILE_DIR vào dịch vụ" "grep -q 'import-environment.*LIVA_CUP_PROFILE_DIR' '$TMP/env.log'"

# 6) Phiên màn hình sập thì tự đăng nhập lại.
ENDED="$SCRIPT_DIR/session-ended.sh"
RELOGIN="$SCRIPT_DIR/liva-cup-relogin.service"
E="$TMP/ended"; mkdir -p "$E"
# shellcheck disable=SC2016
printf '#!/bin/sh\necho "$*" >>"$SC_LOG"\n[ "$1" = is-active ] && exit "$LIGHTDM_RC"\nexit 0\n' >"$E/systemctl"; chmod +x "$E/systemctl"
: >"$E/crash"; : >"$E/stop"
PATH="$E:$PATH" SC_LOG="$E/crash" LIGHTDM_RC=0 bash "$ENDED"
PATH="$E:$PATH" SC_LOG="$E/stop" LIGHTDM_RC=3 bash "$ENDED"
check "phiên: labwc sập thì nhờ systemd đăng nhập lại" "grep -q 'start liva-cup-relogin.service' '$E/crash'"
check "phiên: LightDM đang dừng hay mở lại thì không làm gì (không lặp)" "! grep -q 'start' '$E/stop'"
check "phiên: có hạn mức 5 lần/600 giây, không enable" "grep -qx 'StartLimitBurst=5' '$RELOGIN' && grep -qx 'StartLimitIntervalSec=600' '$RELOGIN' && ! grep -q '^WantedBy=' '$RELOGIN'"
check "phiên: LightDM trỏ đúng script" "grep -qx 'session-cleanup-script=/usr/local/bin/liva-cup-session-ended' '$SCRIPT_DIR/50-liva-cup-lightdm.conf'"
for f in session-ended.sh liva-cup-relogin.service 50-liva-cup-lightdm.conf; do
  check "install.sh cài $f" "grep -q '\$SCRIPT_DIR/$f' '$SCRIPT_DIR/install.sh'"
done
for v in SESSION_ENDED_DEST RELOGIN_UNIT_DEST LIGHTDM_CONF_DEST; do
  check "uninstall.sh gỡ $v" "grep -q 'rm -f .*\$$v' '$SCRIPT_DIR/uninstall.sh'"
done

# 7) Công cụ ngoài (nếu có).
for s in install.sh uninstall.sh kiosk-launch.sh kiosk-autostart.sh session-ended.sh test-n88-supervisor.sh; do
  check "bash -n $s" "bash -n '$SCRIPT_DIR/$s'"
done
# systemd-analyze --user verify chạy trên Pi (xem tài liệu chạy N88); máy dev thường không có.
if command -v shellcheck >/dev/null 2>&1; then
  check "shellcheck" "shellcheck '$LAUNCH' '$SCRIPT_DIR/test-n88-supervisor.sh'"
else
  echo "[skip] không có shellcheck"
fi

if [[ "$fail" -eq 0 ]]; then echo "[OK] Toàn bộ test N88 giám sát đều PASS."; fi
exit "$fail"
