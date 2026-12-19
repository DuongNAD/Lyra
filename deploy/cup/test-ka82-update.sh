#!/usr/bin/env bash
# Kiểm thử KA82 (N91): swap_payload tường minh + quay lui khi mv web lỗi,
# quay lui khi systemctl restart lỗi ở bước [5/5], và install.sh dọn cả tệp ẩn.
# Tương thích cả macOS Bash 3.2 lẫn Linux Bash >= 4.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TARGET_UPDATE="${KA82_UPDATE_SH:-${SCRIPT_DIR}/update.sh}"
TARGET_INSTALL="${KA82_INSTALL_SH:-${SCRIPT_DIR}/install.sh}"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/ka82-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

fail() {
  echo "[FAIL] $1" >&2
  exit 1
}

extract_fn() {
  local file="$1" fn="$2"
  awk "/^${fn}\\(\\) \\{/ {p=1} p {print} p && /^\\}$/ {exit}" "$file"
}

run_root() { "$@"; }

# ── Test 1: mv web mới vào WEB_DEST lỗi SAU KHI đã dời web cũ sang .prev ─────
echo "[Test 1] swap_payload lỗi khi mv web mới -> trả != 0, quay lui khôi phục web cũ"
T1="${TMP}/t1"
mkdir -p "${T1}/web-old" "${T1}/web-stage" "${T1}/bin"
echo "OLD_CUP" >"${T1}/web-old/cup.html"
echo "NEW_CUP" >"${T1}/web-stage/cup.html"
HAS_BIN=0
HAS_WEB=1
WEB_DEST="${T1}/web-old"
WEB_PREV="${WEB_DEST}.prev"
WEB_STAGE_DIR="${T1}/web-stage"
BIN_DEST="${T1}/bin/liva-cup-bridge"
BIN_PREV="${BIN_DEST}.prev"
BIN_HAD_OLD=0
WEB_HAD_OLD=0
BIN_SWAPPED=0
WEB_SWAPPED=0
SERVICE_NAME="liva-cup-bridge"
HEALTH_TIMEOUT=1
wait_healthy() { return 0; }

REAL_MV="$(command -v mv)"
mv() {
  if [[ "$1" == "${WEB_DEST}.new."* && "$2" == "$WEB_DEST" ]]; then
    return 1
  fi
  "$REAL_MV" "$@"
}
chown() { return 0; }

eval "$(extract_fn "$TARGET_UPDATE" rollback_auto)"
eval "$(extract_fn "$TARGET_UPDATE" swap_payload)"

swap_rc=0
if ! swap_payload; then
  swap_rc=1
  rollback_auto
fi
unset -f mv chown

[[ "$swap_rc" -ne 0 ]] || fail "swap_payload phải trả khác 0 khi mv web mới lỗi (swap_rc=${swap_rc})"
[[ -f "${WEB_DEST}/cup.html" ]] || fail "rollback_auto chưa khôi phục ${WEB_DEST}/cup.html"
grep -q "OLD_CUP" "${WEB_DEST}/cup.html" || fail "nội dung web sau quay lui không phải OLD_CUP"
echo "[PASS] Test 1"

# ── Test 1b: mv WEB_DEST -> WEB_PREV lỗi -> rollback_auto KHÔNG được xoá web cũ ──
echo "[Test 1b] swap_payload lỗi khi mv WEB_DEST -> WEB_PREV -> giữ nguyên web cũ và thoát != 0"
T1B="${TMP}/t1b"
mkdir -p "${T1B}/web-old" "${T1B}/web-stage" "${T1B}/bin"
echo "LIVE_CUP" >"${T1B}/web-old/cup.html"
echo "NEW_CUP" >"${T1B}/web-stage/cup.html"
HAS_BIN=0
HAS_WEB=1
WEB_DEST="${T1B}/web-old"
WEB_PREV="${WEB_DEST}.prev"
WEB_STAGE_DIR="${T1B}/web-stage"
BIN_DEST="${T1B}/bin/liva-cup-bridge"
BIN_PREV="${BIN_DEST}.prev"
BIN_HAD_OLD=0
WEB_HAD_OLD=0
BIN_SWAPPED=0
WEB_SWAPPED=0
SERVICE_NAME="liva-cup-bridge"
HEALTH_TIMEOUT=1
wait_healthy() { return 0; }

REAL_MV="$(command -v mv)"
mv() {
  if [[ "$1" == "$WEB_DEST" && "$2" == "$WEB_PREV" ]]; then
    return 1
  fi
  "$REAL_MV" "$@"
}
chown() { return 0; }

swap1b_rc=0
if ! swap_payload; then
  swap1b_rc=1
  rollback_auto
fi
unset -f mv chown

[[ "$swap1b_rc" -ne 0 ]] || fail "swap_payload phải trả khác 0 khi mv WEB_DEST -> WEB_PREV lỗi"
[[ -f "${WEB_DEST}/cup.html" ]] || fail "rollback_auto đã xoá mất web đang chạy khi mv WEB_DEST -> WEB_PREV lỗi!"
grep -q "LIVE_CUP" "${WEB_DEST}/cup.html" || fail "nội dung web đang chạy bị đổi sau quay lui!"
echo "[PASS] Test 1b"

# ── Test 2: bước [5/5] systemctl restart lỗi -> gọi rollback_auto và exit 1 ──
echo "[Test 2] bước [5/5] systemctl restart lỗi -> quay lui và thoát mã 1"
BLOCK_5="$(awk '/echo "\[5\/5\] Khởi động lại/,/^else$/' "$TARGET_UPDATE" | sed '$d')"
[[ -n "$BLOCK_5" ]] || fail "không trích được khối [5/5] từ update.sh"
echo "$BLOCK_5" | grep -q '|| true' && fail "bước [5/5] vẫn còn '|| true'!"
# Thực thi thử khối [5/5] trong subshell với systemctl giả luôn lỗi
t2_rc=0
T2_MARKER="${TMP}/t2_rolled_back"
(
  SERVICE_NAME="liva-cup-bridge"
  HEALTH_TIMEOUT=1
  run_root() { return 1; }
  rollback_auto() { echo "ROLLED_BACK" >"$T2_MARKER"; }
  eval "$BLOCK_5"
) || t2_rc=$?
[[ "$t2_rc" -eq 1 ]] || fail "bước [5/5] phải thoát mã 1 khi restart lỗi (rc=${t2_rc})"
[[ -f "$T2_MARKER" ]] || fail "bước [5/5] chưa gọi rollback_auto khi restart lỗi"
echo "[PASS] Test 2"

# ── Test 3: install.sh dọn sạch cả tệp ẩn trong WEB_DEST ─────────────────────
echo "[Test 3] install.sh dọn cả tệp ẩn (.old-hidden) khi cài gói web mới"
T3="${TMP}/t3"
mkdir -p "${T3}/web-old" "${T3}/web-src"
echo "old" >"${T3}/web-old/old.txt"
echo "secret-dot" >"${T3}/web-old/.old-hidden"
echo "<!doctype html>" >"${T3}/web-src/cup.html"
CLEAN_CMD="$(grep -E '(rm -rf|find) "\$\{WEB_DEST:\?\}"' "$TARGET_INSTALL" | head -n 1)"
[[ -n "$CLEAN_CMD" ]] || fail "không tìm thấy lệnh dọn WEB_DEST trong install.sh"
WEB_DEST="${T3}/web-old"
eval "$CLEAN_CMD"
cp -a "${T3}/web-src"/. "$WEB_DEST"/
[[ -f "${WEB_DEST}/cup.html" ]] || fail "thiếu cup.html sau khi chép web mới"
[[ ! -e "${WEB_DEST}/old.txt" ]] || fail "old.txt chưa bị xoá"
[[ ! -e "${WEB_DEST}/.old-hidden" ]] || fail "tệp ẩn .old-hidden vẫn còn trong WEB_DEST!"
echo "[PASS] Test 3"

echo "[OK] Toàn bộ test KA82 (3/3) đều PASS."
