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
if (( n >= 4 )); then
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

echo "[OK] Toàn bộ test KA86 kiosk (2/2) đều PASS."
