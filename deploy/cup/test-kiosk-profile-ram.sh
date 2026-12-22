#!/usr/bin/env bash
# Kiểm hồ sơ Chromium của kiosk nằm trong RAM (không ghi thẻ nhớ). Không cần Pi, root hay systemd:
# chạy kiosk-autostart.sh với curl, wlr-randr và Chromium giả, rồi đọc đối số Chromium nhận được.
# Tương thích Bash 3.2 (macOS) và Bash 4+ (Linux).
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KIOSK="${KIOSK_SH:-$SCRIPT_DIR/kiosk-autostart.sh}"
UNIT="${KIOSK_UNIT:-$SCRIPT_DIR/liva-cup-kiosk.service}"
POLICY="${KIOSK_POLICY:-$SCRIPT_DIR/chromium-policies/liva-cup-media.json}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fail=0
check() { # tên, lệnh
  if eval "$2"; then
    echo "[ok]   $1"
  else
    echo "[FAIL] $1"
    fail=1
  fi
}

mkdir -p "$TMP/bin" "$TMP/xdg"
printf '#!/bin/sh\nexit 0\n' >"$TMP/bin/curl"
cp "$TMP/bin/curl" "$TMP/bin/wlr-randr"
# shellcheck disable=SC2016 # $@ và $ARGS_FILE do Chromium giả tự khai triển
printf '#!/bin/sh\nprintf "%%s\\n" "$@" >"$ARGS_FILE"\n' >"$TMP/bin/chromium"
chmod +x "$TMP/bin/"*

run() { # tệp nhận đối số, rồi các biến môi trường của ca
  local out="$1"
  shift
  env -u LIVA_CUP_PROFILE_DIR -u RUNTIME_DIRECTORY -u XDG_RUNTIME_DIR \
    PATH="$TMP/bin:$PATH" ARGS_FILE="$out" LIVA_CUP_CHROMIUM_BIN="$TMP/bin/chromium" "$@" \
    bash "$KIOSK" >/dev/null 2>"$out.err"
}

run "$TMP/unit" RUNTIME_DIRECTORY=/run/user/1000/liva-cup-kiosk XDG_RUNTIME_DIR="$TMP/xdg"
check "chạy từ unit: hồ sơ nằm trong RuntimeDirectory" "grep -qx -- '--user-data-dir=/run/user/1000/liva-cup-kiosk/chromium' '$TMP/unit'"
check "có trần cache đĩa 64 MB" "grep -qx -- '--disk-cache-size=67108864' '$TMP/unit'"
check "URL trang cốc vẫn là đối số cuối" "tail -n 1 '$TMP/unit' | grep -qx 'http://127.0.0.1:9444/cup.html?profile=pi'"
for flag in --disable-extensions --disable-component-update --disable-renderer-accessibility --no-first-run; do
  check "có cờ $flag" "grep -qx -- '$flag' '$TMP/unit'"
done
check "chỉ một dòng --disable-features (Chromium chỉ nhận dòng cuối)" "[[ \$(grep -c -- '^--disable-features=' '$TMP/unit') -eq 1 ]]"

run "$TMP/xdgcase" XDG_RUNTIME_DIR="$TMP/xdg"
check "chạy thẳng, không có unit: dùng XDG_RUNTIME_DIR" "grep -qx -- '--user-data-dir=$TMP/xdg/liva-cup-chromium' '$TMP/xdgcase'"

run "$TMP/manual" LIVA_CUP_PROFILE_DIR=/dat/tay RUNTIME_DIRECTORY=/run/x
check "LIVA_CUP_PROFILE_DIR được ưu tiên" "grep -qx -- '--user-data-dir=/dat/tay' '$TMP/manual'"

run "$TMP/none" LIVA_CUP_WAIT_SECS=30
check "không có thư mục RAM: vẫn mở Chromium, không có --user-data-dir" "[[ -s '$TMP/none' ]] && ! grep -q -- '--user-data-dir' '$TMP/none'"
check "không có thư mục RAM: có cảnh báo" "grep -q 'Không có thư mục RAM' '$TMP/none.err'"

check "unit: RuntimeDirectory riêng, quyền 0700" "grep -qx 'RuntimeDirectory=liva-cup-kiosk' '$UNIT' && grep -qx 'RuntimeDirectoryMode=0700' '$UNIT'"
check "unit: không giữ hồ sơ qua lần mở lại" "! grep -q '^RuntimeDirectoryPreserve=' '$UNIT'"
check "chính sách: JSON hợp lệ, tắt dịch trang, vẫn cho mic và camera của trang cốc" "python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
u = [\"http://127.0.0.1:9444\"]
sys.exit(not (d[\"TranslateEnabled\"] is False and d[\"AudioCaptureAllowedUrls\"] == u and d[\"VideoCaptureAllowedUrls\"] == u))
' '$POLICY'"

if [[ "$fail" -ne 0 ]]; then
  echo "[FAIL] test-kiosk-profile-ram.sh"
  exit 1
fi
echo "[OK] test-kiosk-profile-ram.sh"
