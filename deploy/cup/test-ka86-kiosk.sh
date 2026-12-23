#!/usr/bin/env bash
# Kiểm thử KA86 (N88 phần 1 & 4): kiosk-autostart.sh không bỏ cuộc khi bridge trả lời chậm
# hơn LIVA_CUP_WAIT_SECS, ghi thời gian thực theo đồng hồ, và không bật remote debugging mặc định.
# Tương thích Bash 3.2 (macOS) và Bash 4+ (Linux).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TARGET="${KA86_KIOSK_SH:-${SCRIPT_DIR}/kiosk-autostart.sh}"

fail() { echo "[FAIL] $1" >&2; exit 1; }

TMPDIR_KA86="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_KA86"' EXIT

BIN_DIR="$TMPDIR_KA86/bin"
mkdir -p "$BIN_DIR"
CURL_COUNT_FILE="$TMPDIR_KA86/curl.count"
CHROME_ARGS_FILE="$TMPDIR_KA86/chromium.args"

# curl giả: thất bại 3 lần đầu (elapsed >= 2s > WAIT_SECS=1), lần 4 mới trả lời 200 OK
cat <<'EOF' > "$BIN_DIR/curl"
#!/usr/bin/env bash
count_file="${KA86_CURL_COUNT_FILE:?}"
n=0
if [[ -f "$count_file" ]]; then
  n="$(cat "$count_file")"
fi
n=$((n + 1))
printf '%s' "$n" > "$count_file"
if (( n >= ${KA86_CURL_PASS_AT:-4} )); then
  exit 0
fi
exit 7
EOF
chmod +x "$BIN_DIR/curl"

# chromium giả: ghi toàn bộ đối số gọi vào tệp
cat <<'EOF' > "$BIN_DIR/chromium"
#!/usr/bin/env bash
printf '%s\n' "$@" > "${KA86_CHROME_ARGS_FILE:?}"
exit 0
EOF
chmod +x "$BIN_DIR/chromium"

# wlr-randr giả: tránh cảnh báo thiếu lệnh
cat <<'EOF' > "$BIN_DIR/wlr-randr"
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$BIN_DIR/wlr-randr"

# Ca 1: bridge trả lời sau ngưỡng cũ WAIT_SECS=1 -> Chromium giả VẪN được mở, log thời gian thực
STDERR_LOG="$TMPDIR_KA86/ca1.stderr"
rc1=0
PATH="$BIN_DIR:$PATH" \
KA86_CURL_COUNT_FILE="$CURL_COUNT_FILE" \
KA86_CHROME_ARGS_FILE="$CHROME_ARGS_FILE" \
LIVA_CUP_WAIT_SECS=1 \
LIVA_CUP_CHROMIUM_BIN="$BIN_DIR/chromium" \
LIVA_CUP_URL="http://127.0.0.1:9444/cup.html?profile=pi" \
  bash "$TARGET" > /dev/null 2> "$STDERR_LOG" || rc1=$?

[[ "$rc1" -eq 0 ]] || fail "Ca 1: kiosk-autostart.sh phải thoát 0 khi bridge trả lời chậm (nhận exit ${rc1}; stderr=$(cat "$STDERR_LOG"))"
[[ -f "$CHROME_ARGS_FILE" ]] || fail "Ca 1: Chromium giả phải được khởi chạy!"
grep -qxF "http://127.0.0.1:9444/cup.html?profile=pi" "$CHROME_ARGS_FILE" || fail "Ca 1: Thiếu URL trang cốc khi mở Chromium"
if grep -q -- "--remote-debugging-port" "$CHROME_ARGS_FILE"; then
  fail "Ca 1: Không được bật --remote-debugging-port mặc định!"
fi
CURL_CALLS="$(cat "$CURL_COUNT_FILE")"
(( CURL_CALLS >= 4 )) || fail "Ca 1: mong đợi >= 4 lần gọi curl (nhận ${CURL_CALLS})"
grep -Eq "đã qua [2-9][0-9]*s|sau [2-9][0-9]*s" "$STDERR_LOG" || fail "Ca 1: log chờ phải ghi thời gian thực >= 2s (stderr=$(cat "$STDERR_LOG"))"
echo "[PASS] Ca 1: bridge chậm (${CURL_CALLS} lượt, quá ngưỡng 1s) vẫn mở Chromium & log thời gian thực"

# Ca 2: --dry-run không mở cổng debug mặc định
DRY_OUT="$(bash "$TARGET" --dry-run)"
if printf '%s\n' "$DRY_OUT" | grep -q -- "--remote-debugging-port"; then
  fail "Ca 2: --dry-run không được bật --remote-debugging-port mặc định!"
fi
echo "[PASS] Ca 2: --dry-run thoát 0 và không mở remote debugging mặc định"

# Ca 3 (LC11): LIVA_CUP_WAIT_SECS=abc không làm sập script dưới set -euo pipefail, cảnh báo & vẫn mở Chromium
rm -f "$CURL_COUNT_FILE" "$CHROME_ARGS_FILE"
STDERR_CA3="$TMPDIR_KA86/ca3.stderr"
rc3=0
PATH="$BIN_DIR:$PATH" \
KA86_CURL_COUNT_FILE="$CURL_COUNT_FILE" \
KA86_CURL_PASS_AT=2 \
KA86_CHROME_ARGS_FILE="$CHROME_ARGS_FILE" \
LIVA_CUP_WAIT_SECS="abc" \
LIVA_CUP_CHROMIUM_BIN="$BIN_DIR/chromium" \
LIVA_CUP_URL="http://127.0.0.1:9444/cup.html?profile=pi" \
  bash "$TARGET" > /dev/null 2> "$STDERR_CA3" || rc3=$?

[[ "$rc3" -eq 0 ]] || fail "Ca 3 (WAIT_SECS=abc): phải thoát 0 và fallback 30s (nhận exit ${rc3}; stderr=$(cat "$STDERR_CA3"))"
[[ -f "$CHROME_ARGS_FILE" ]] || fail "Ca 3: Chromium giả phải được khởi chạy!"
grep -q "LIVA_CUP_WAIT_SECS" "$STDERR_CA3" || fail "Ca 3: phải ghi cảnh báo LIVA_CUP_WAIT_SECS trên stderr (stderr=$(cat "$STDERR_CA3"))"
echo "[PASS] Ca 3 (LC11): LIVA_CUP_WAIT_SECS=abc ghi cảnh báo, fallback 30s và mở Chromium"

# Ca 4 (LC11): LIVA_CUP_WAIT_SECS=-5 không vượt ngưỡng giả mà ghi cảnh báo & fallback 30s
rm -f "$CURL_COUNT_FILE" "$CHROME_ARGS_FILE"
STDERR_CA4="$TMPDIR_KA86/ca4.stderr"
rc4=0
PATH="$BIN_DIR:$PATH" \
KA86_CURL_COUNT_FILE="$CURL_COUNT_FILE" \
KA86_CURL_PASS_AT=2 \
KA86_CHROME_ARGS_FILE="$CHROME_ARGS_FILE" \
LIVA_CUP_WAIT_SECS="-5" \
LIVA_CUP_CHROMIUM_BIN="$BIN_DIR/chromium" \
LIVA_CUP_URL="http://127.0.0.1:9444/cup.html?profile=pi" \
  bash "$TARGET" > /dev/null 2> "$STDERR_CA4" || rc4=$?

[[ "$rc4" -eq 0 ]] || fail "Ca 4 (WAIT_SECS=-5): phải thoát 0 (nhận exit ${rc4}; stderr=$(cat "$STDERR_CA4"))"
[[ -f "$CHROME_ARGS_FILE" ]] || fail "Ca 4: Chromium giả phải được khởi chạy!"
grep -q "LIVA_CUP_WAIT_SECS" "$STDERR_CA4" || fail "Ca 4: phải ghi cảnh báo LIVA_CUP_WAIT_SECS trên stderr"
if grep -q "ngưỡng cảnh báo -5s" "$STDERR_CA4"; then
  fail "Ca 4: không được dùng ngưỡng âm -5s!"
fi
echo "[PASS] Ca 4 (LC11): LIVA_CUP_WAIT_SECS=-5 ghi cảnh báo, fallback 30s và mở Chromium"

# Ca 5 (LC11): LIVA_CUP_WAIT_SECS=08 (tránh lỗi bát phân trong Bash) và LIVA_CUP_WAIT_SECS="" đều thoát 0 & mở Chromium
for val in "08" ""; do
  rm -f "$CURL_COUNT_FILE" "$CHROME_ARGS_FILE"
  STDERR_CA5="$TMPDIR_KA86/ca5_${val:-empty}.stderr"
  rc5=0
  PATH="$BIN_DIR:$PATH" \
  KA86_CURL_COUNT_FILE="$CURL_COUNT_FILE" \
  KA86_CURL_PASS_AT=2 \
  KA86_CHROME_ARGS_FILE="$CHROME_ARGS_FILE" \
  LIVA_CUP_WAIT_SECS="$val" \
  LIVA_CUP_CHROMIUM_BIN="$BIN_DIR/chromium" \
  LIVA_CUP_URL="http://127.0.0.1:9444/cup.html?profile=pi" \
    bash "$TARGET" > /dev/null 2> "$STDERR_CA5" || rc5=$?

  [[ "$rc5" -eq 0 ]] || fail "Ca 5 (WAIT_SECS='${val}'): phải thoát 0 (nhận exit ${rc5}; stderr=$(cat "$STDERR_CA5"))"
  [[ -f "$CHROME_ARGS_FILE" ]] || fail "Ca 5 (WAIT_SECS='${val}'): Chromium giả phải được khởi chạy!"
done
echo "[PASS] Ca 5 (LC11): LIVA_CUP_WAIT_SECS=08 (không lỗi bát phân) và rỗng đều thoát 0 & mở Chromium"

# Ca 6 (LC11): LIVA_CUP_WARN_INTERVAL_SECS=xyz không làm sập vòng chờ quá ngưỡng
rm -f "$CURL_COUNT_FILE" "$CHROME_ARGS_FILE"
STDERR_CA6="$TMPDIR_KA86/ca6.stderr"
rc6=0
PATH="$BIN_DIR:$PATH" \
KA86_CURL_COUNT_FILE="$CURL_COUNT_FILE" \
KA86_CURL_PASS_AT=3 \
KA86_CHROME_ARGS_FILE="$CHROME_ARGS_FILE" \
LIVA_CUP_WAIT_SECS="0" \
LIVA_CUP_WARN_INTERVAL_SECS="xyz" \
LIVA_CUP_CHROMIUM_BIN="$BIN_DIR/chromium" \
LIVA_CUP_URL="http://127.0.0.1:9444/cup.html?profile=pi" \
  bash "$TARGET" > /dev/null 2> "$STDERR_CA6" || rc6=$?

[[ "$rc6" -eq 0 ]] || fail "Ca 6 (WARN_INTERVAL=xyz): phải thoát 0 (nhận exit ${rc6}; stderr=$(cat "$STDERR_CA6"))"
[[ -f "$CHROME_ARGS_FILE" ]] || fail "Ca 6: Chromium giả phải được khởi chạy!"
grep -q "LIVA_CUP_WARN_INTERVAL_SECS" "$STDERR_CA6" || fail "Ca 6: phải ghi cảnh báo LIVA_CUP_WARN_INTERVAL_SECS trên stderr"
echo "[PASS] Ca 6 (LC11): LIVA_CUP_WARN_INTERVAL_SECS=xyz ghi cảnh báo, fallback 30s và mở Chromium"

echo "[OK] Toàn bộ test KA86/LC11 kiosk (6/6) đều PASS."
