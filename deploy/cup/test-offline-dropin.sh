#!/usr/bin/env bash
# Kiểm drop-in 20-offline-asr.conf do install.sh sinh: ExecStart phải lấy nguyên văn từ unit gốc.
# Không cần docker/systemd: chỉ trích hàm render_offline_asr_dropin từ install.sh rồi chạy trên unit tạm.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

ASR_BIN_DEST="/usr/local/bin/liva-cup-asr"
ASR_MODEL_DIR="/opt/liva-cup/asr/model"
ASR_MODEL_SHA256="$(printf 'a%.0s' $(seq 1 64))"
ASR_ROOT="/opt/liva-cup/asr"

# Trích hàm (từ dòng khai báo đến dấu } đầu dòng kế tiếp).
sed -n '/^render_offline_asr_dropin() {/,/^}/p' "$SCRIPT_DIR/install.sh" >"$TMP/fn.sh"
[[ -s "$TMP/fn.sh" ]] || { echo "[FAIL] không trích được render_offline_asr_dropin" >&2; exit 1; }
# shellcheck disable=SC1091
source "$TMP/fn.sh"

fail=0
check() { # $1 mô tả, $2 lệnh kiểm
  if eval "$2"; then echo "[OK] $1"; else echo "[FAIL] $1" >&2; fail=1; fi
}

# 1) Unit thật trong repo.
render_offline_asr_dropin "$SCRIPT_DIR/liva-cup-bridge.service" >"$TMP/real.conf"
check "có ExecStart= rỗng trước" "grep -qx 'ExecStart=' '$TMP/real.conf'"
check "giữ --session-token-file của unit gốc" "grep -q -- '--session-token-file /var/lib/liva-cup-bridge/session.token' '$TMP/real.conf'"
check "thêm cờ --offline-asr-model-sha256" "grep -q -- '--offline-asr-model-sha256 $ASR_MODEL_SHA256' '$TMP/real.conf'"
check "đúng một ExecStart có lệnh" "[[ \$(grep -c '^ExecStart=/' '$TMP/real.conf') -eq 1 ]]"

# 2) Unit đã đổi cờ: drop-in phải theo (ca từng lệch khi chép tay).
sed -e 's#127.0.0.1:9444#127.0.0.1:9555#' -e 's#--web-dir /opt/liva-cup/web#--web-dir /opt/liva-cup/web2#' \
  "$SCRIPT_DIR/liva-cup-bridge.service" >"$TMP/changed.service"
render_offline_asr_dropin "$TMP/changed.service" >"$TMP/changed.conf"
check "theo cổng mới của unit" "grep -q -- '--ws-bind 127.0.0.1:9555' '$TMP/changed.conf'"
check "theo --web-dir mới của unit" "grep -q -- '--web-dir /opt/liva-cup/web2' '$TMP/changed.conf'"
check "không còn cổng cũ" "! grep -q 9444 '$TMP/changed.conf'"

# 3) Unit không có ExecStart: phải báo lỗi, không sinh drop-in rỗng.
printf '[Service]\nType=simple\n' >"$TMP/bad.service"
check "unit thiếu ExecStart thì thất bại" "! render_offline_asr_dropin '$TMP/bad.service' >/dev/null 2>&1"

exit "$fail"
