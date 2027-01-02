#!/usr/bin/env bash
# Kiểm bước 7 của selftest.sh với mã thoát của `--health` (KA82): cốc chưa ghép đôi, chưa có định danh
# là SKIP khi chưa cài dịch vụ, FAIL khi dịch vụ đã cài; định danh hay tệp trạng thái hỏng vẫn là FAIL. Truyền BRIDGE=<đường_dẫn binary> để thử thêm
# với binary thật trên thư mục trạng thái trống.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
sed -n '/^step_7_bridge_health() {/,/^}/p' "${1:-$HERE/selftest.sh}" >"$TMP/fn.sh"
# shellcheck disable=SC1091
source "$TMP/fn.sh"

STEP_TITLES=(1 2 3 4 5 6 7)
STATE_DIR="$TMP/state"
SERVICE_USER=liva
WLED_URL=""
SKIP_LED=1
WLED_VALIDATED=0
ALLOW_LOOPBACK_FOR_TEST=0
RESULT=""
record_step() { RESULT="$2"; }

cat >"$TMP/fake-bridge" <<'FAKE'
#!/usr/bin/env bash
cat "$FAKE_OUT"
exit "$FAKE_RC"
FAKE
chmod +x "$TMP/fake-bridge"
export FAKE_OUT="$TMP/out" FAKE_RC=0

fail=0
run() { # tên, mong đợi
  RESULT=""
  step_7_bridge_health >/dev/null 2>&1
  if [[ "$RESULT" == "$2" ]]; then
    echo "[ok]   $1 -> $RESULT"
  else
    echo "[FAIL] $1 -> ${RESULT:-trống} (mong $2)"
    fail=1
  fi
}
# systemctl giả: SVC_ENABLED / SVC_ACTIVE = 1|0 (mặc định: chưa cài dịch vụ).
SVC_ENABLED=0
SVC_ACTIVE=0
systemctl() {
  case "$1" in
    is-enabled) [[ "$SVC_ENABLED" -eq 1 ]] ;;
    is-active) [[ "$SVC_ACTIVE" -eq 1 ]] ;;
    *) return 1 ;;
  esac
}
# id giả để chạy ổn định dưới cả user thường lẫn root (unshare -r); NC riêng thử FAKE_UID=0.
FAKE_UID=1000
id() {
  if [[ "${1:-}" == "-u" && $# -eq 1 ]]; then
    echo "$FAKE_UID"
    return 0
  fi
  if [[ "${1:-}" == "-u" && "${2:-}" == "$SERVICE_USER" ]]; then
    return 1
  fi
  command id "$@"
}
report() { # present, paired, dòng thêm
  printf 'version              : 0\ncup_identity_present : %s\npaired               : %s\n%s\n' "$1" "$2" "${3:-}" >"$FAKE_OUT"
}

BRIDGE_BIN="$TMP/fake-bridge"
FAKE_RC=1
report no no
run "cốc mới, chưa ghép đôi" SKIP
report yes no
run "định danh hỏng" FAIL
report no "error (paired_server.json hỏng định dạng)"
run "ghép đôi hỏng" FAIL
report no no "mic_muted_saved      : corrupt_fail_closed"
run "tệp mic hỏng" FAIL
report no no "wled                 : invalid_config (x)"
run "WLED sai cấu hình" FAIL
report no no
FAKE_RC=2
run "mã thoát lạ" FAIL
FAKE_RC=0
report yes no
run "đã có định danh, chưa ghép đôi" PASS

# Đã cài dịch vụ: không chạy hoặc chết trước khi sinh định danh là FAIL, không phải SKIP.
FAKE_RC=1
report no no
SVC_ENABLED=1
run "đã bật, chết trước khi sinh định danh" FAIL
SVC_ACTIVE=1
run "đang chạy nhưng không có định danh" FAIL
SVC_ENABLED=0
run "chạy tay (chưa bật), không có định danh" FAIL
FAKE_RC=0
report yes no
SVC_ENABLED=1
run "dịch vụ bật và chạy, có định danh" PASS
SVC_ACTIVE=0
run "đã bật nhưng không chạy, định danh còn" FAIL
SVC_ENABLED=0
FAKE_RC=1
report no no

# Đối chứng âm (SEC-A2-08): chạy với uid 0 mà thiếu user liva thì phải FAIL (fail-closed).
FAKE_UID=0
FAKE_RC=0
report yes no
run "NC: uid 0 thiếu user liva phải fail-closed" FAIL
FAKE_UID=1000
FAKE_RC=1
report no no

if [[ -n "${BRIDGE:-}" ]]; then
  BRIDGE_BIN="$BRIDGE"
  mkdir -p "$STATE_DIR"
  run "binary thật, thư mục trạng thái trống" SKIP
fi
exit "$fail"
