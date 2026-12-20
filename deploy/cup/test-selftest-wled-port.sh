#!/usr/bin/env bash
# Thử kiểm cổng của validate_wled_url (selftest.sh): số 0 đứng đầu/ngoài dải phải bị từ chối, không in lỗi bash.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
SRC="${1:-$HERE/selftest.sh}"
ALLOW_LOOPBACK_FOR_TEST=0
sed -n '/^is_rfc1918_ipv4() {/,/^}/p;/^validate_wled_url() {/,/^}/p' "$SRC" >"$TMP/fn.sh"
# shellcheck disable=SC1091
source "$TMP/fn.sh"

fail=0
expect() { # cổng, mã mong đợi (0 = nhận, 1 = từ chối)
  local err rc
  err="$(validate_wled_url "http://192.168.1.50:$1" 2>&1 >/dev/null)"; rc=$?
  if [[ "$rc" -eq "$2" && -z "$err" ]]; then
    echo "[ok]   :$1 -> $rc"
  else
    echo "[FAIL] :$1 -> $rc (mong $2), stderr='$err'"; fail=1
  fi
}
expect 80 0
expect 8080 0
expect 65535 0
expect 65536 1
expect 0080 1
expect 099999 1
expect 0 1
expect abc 1
expect 99999 1
exit "$fail"
