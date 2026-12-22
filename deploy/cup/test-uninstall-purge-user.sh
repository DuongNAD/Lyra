#!/usr/bin/env bash
# Thử hành vi gỡ user hệ thống `liva` của uninstall.sh bằng PATH stub (không đụng hệ thống thật).
# Đạt khi:
#   1) không có --purge-state: không gọi userdel, không xoá /var/lib/liva-cup-bridge;
#   2) có --purge-state và user liva tồn tại: gọi `userdel liva` và xoá /var/lib/liva-cup-bridge;
#   3) có --purge-state nhưng user liva không tồn tại: không gọi userdel, thoát 0 (idempotent).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/bin"

cat >"$TMP/bin/id" <<'STUB'
#!/usr/bin/env bash
if [[ "${1:-}" == "-u" && $# -eq 1 ]]; then
  echo 0
  exit 0
fi
if [[ "${1:-}" == "-u" && "${2:-}" == "liva" ]]; then
  if [[ "${MOCK_LIVA_USER_EXISTS:-0}" -eq 1 ]]; then
    echo 999
    exit 0
  fi
  exit 1
fi
echo "[stub-id] tham số bất ngờ: $*" >&2
exit 99
STUB

cat >"$TMP/bin/rm" <<'STUB'
#!/usr/bin/env bash
printf 'rm %s\n' "$*" >>"$MOCK_LOG"
exit 0
STUB

cat >"$TMP/bin/rmdir" <<'STUB'
#!/usr/bin/env bash
printf 'rmdir %s\n' "$*" >>"$MOCK_LOG"
exit 0
STUB

cat >"$TMP/bin/systemctl" <<'STUB'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >>"$MOCK_LOG"
exit 0
STUB

cat >"$TMP/bin/userdel" <<'STUB'
#!/usr/bin/env bash
printf 'userdel %s\n' "$*" >>"$MOCK_LOG"
exit 0
STUB

chmod +x "$TMP/bin/id" "$TMP/bin/rm" "$TMP/bin/rmdir" "$TMP/bin/systemctl" "$TMP/bin/userdel"

fail=0
check_contains() { # tên, tệp, chuỗi
  if grep -Fqx "$3" "$2"; then
    echo "[ok]   $1"
  else
    echo "[FAIL] $1: không thấy '$3' trong $2"
    cat "$2"
    fail=1
  fi
}
check_not_contains() { # tên, tệp, mẫu
  if grep -Fq "$3" "$2"; then
    echo "[FAIL] $1: thấy '$3' ngoài ý muốn trong $2"
    cat "$2"
    fail=1
  else
    echo "[ok]   $1"
  fi
}

# Ca 1: Không truyền --purge-state, user liva tồn tại -> giữ user và state dir.
LOG1="$TMP/case1.log"
: >"$LOG1"
PATH="$TMP/bin:$PATH" MOCK_LOG="$LOG1" MOCK_LIVA_USER_EXISTS=1 \
  bash "$HERE/uninstall.sh" --no-systemctl >/dev/null
check_not_contains "không --purge-state -> không gọi userdel" "$LOG1" "userdel"
check_not_contains "không --purge-state -> không xoá /var/lib/liva-cup-bridge" "$LOG1" "/var/lib/liva-cup-bridge"

# Ca 2: Có --purge-state và user liva tồn tại -> phải gọi `userdel liva` và xoá state dir.
LOG2="$TMP/case2.log"
: >"$LOG2"
PATH="$TMP/bin:$PATH" MOCK_LOG="$LOG2" MOCK_LIVA_USER_EXISTS=1 \
  bash "$HERE/uninstall.sh" --purge-state --no-systemctl >/dev/null
check_contains "--purge-state + có user liva -> gọi userdel liva" "$LOG2" "userdel liva"
check_contains "--purge-state + có user liva -> xoá /var/lib/liva-cup-bridge" "$LOG2" "rm -rf /var/lib/liva-cup-bridge"

# Ca 3: Có --purge-state nhưng user liva không tồn tại -> không gọi userdel (idempotent).
LOG3="$TMP/case3.log"
: >"$LOG3"
PATH="$TMP/bin:$PATH" MOCK_LOG="$LOG3" MOCK_LIVA_USER_EXISTS=0 \
  bash "$HERE/uninstall.sh" --purge-state --no-systemctl >/dev/null
check_not_contains "--purge-state + thiếu user liva -> không gọi userdel" "$LOG3" "userdel"
check_contains "--purge-state + thiếu user liva -> vẫn xoá /var/lib/liva-cup-bridge" "$LOG3" "rm -rf /var/lib/liva-cup-bridge"

exit "$fail"
