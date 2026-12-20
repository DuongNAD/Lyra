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

# 5) Công cụ ngoài (nếu có).
for s in install.sh uninstall.sh kiosk-launch.sh kiosk-autostart.sh test-n88-supervisor.sh; do
  check "bash -n $s" "bash -n '$SCRIPT_DIR/$s'"
done
# systemd-analyze --user verify chạy trên Pi (xem tài liệu chạy N88); máy dev thường không có.
if command -v shellcheck >/dev/null 2>&1; then
  check "shellcheck" "shellcheck '$LAUNCH' '$SCRIPT_DIR/test-n88-supervisor.sh'"
fi

if [[ "$fail" -eq 0 ]]; then echo "[OK] Toàn bộ test N88 giám sát đều PASS."; fi
exit "$fail"
