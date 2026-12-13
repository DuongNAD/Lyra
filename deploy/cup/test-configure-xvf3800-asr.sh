#!/usr/bin/env bash
set -euo pipefail

# Bộ kiểm thử tự động + đối chứng âm (NC) trên mock xvf_host cho K178 (configure-xvf3800-asr.sh).
# Chạy độc lập trên macOS (bash 3.2+), Linux arm64/x86_64 và Windows Git Bash; 0 chạm phần cứng Pi.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_SCRIPT="${1:-$SCRIPT_DIR/configure-xvf3800-asr.sh}"

if [[ ! -f "$TARGET_SCRIPT" ]]; then
  printf '[FAIL] Không tìm thấy script đích: %s\n' "$TARGET_SCRIPT" >&2
  exit 1
fi

if [[ -d /tmp && -w /tmp ]]; then
  WORK_ROOT="$(mktemp -d /tmp/liva-k178-test.XXXXXX)"
else
  WORK_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/liva-k178-test.XXXXXX")"
fi

# shellcheck disable=SC2317
cleanup() {
  rm -rf "$WORK_ROOT"
}
trap cleanup EXIT

MOCK_BIN="$WORK_ROOT/xvf_host"
MOCK_LOG="$WORK_ROOT/mock_xvf_host.log"

cat >"$MOCK_BIN" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
log_file="${MOCK_XVF_LOG:?}"
printf '%s\n' "$*" >> "$log_file"
case "$*" in
  "VERSION")
    printf 'v3.1.0-mock\n'
    ;;
  "AEC_ASROUTONOFF")
    printf 'AEC_ASROUTONOFF 0\n'
    ;;
  "AEC_ASROUTGAIN")
    printf 'AEC_ASROUTGAIN 1.0\n'
    ;;
  "AUDIO_MGR_OP_L")
    printf 'AUDIO_MGR_OP_L 8 0\n'
    ;;
  "AUDIO_MGR_OP_R")
    printf 'AUDIO_MGR_OP_R 0 0\n'
    ;;
  *)
    printf 'OK %s\n' "$*"
    ;;
esac
EOF
chmod +x "$MOCK_BIN"

PASS_COUNT=0

reset_log() {
  : > "$MOCK_LOG"
}

assert_eq() {
  local label="$1"
  local expected="$2"
  local actual="$3"
  if [[ "$expected" != "$actual" ]]; then
    printf '[FAIL] %s\n  kỳ vọng: %s\n  thực tế: %s\n' "$label" "$expected" "$actual" >&2
    exit 1
  fi
}

assert_file_lines_eq() {
  local label="$1"
  local expected="$2"
  local actual
  actual="$(tr -d '\r' < "$MOCK_LOG")"
  if [[ "$expected" != "$actual" ]]; then
    printf '[FAIL] %s\n--- kỳ vọng ---\n%s\n--- thực tế ---\n%s\n' "$label" "$expected" "$actual" >&2
    exit 1
  fi
}

assert_contains() {
  local label="$1"
  local haystack="$2"
  local needle="$3"
  if [[ "$haystack" != *"$needle"* ]]; then
    printf '[FAIL] %s: không thấy "%s" trong đầu ra:\n%s\n' "$label" "$needle" "$haystack" >&2
    exit 1
  fi
}

mark_pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  printf '[PASS] %s\n' "$1"
}

verify_apply_both_asr() {
  local script_under_test="$1"
  reset_log
  local out
  out="$(MOCK_XVF_LOG="$MOCK_LOG" bash "$script_under_test" --apply --xvf-host "$MOCK_BIN")"
  assert_contains "apply both-asr output" "$out" "routing=both-asr"
  local expected_log
  expected_log="$(printf '%s\n' \
    "VERSION" \
    "AEC_ASROUTONOFF" \
    "AEC_ASROUTGAIN" \
    "AUDIO_MGR_OP_L" \
    "AUDIO_MGR_OP_R" \
    "AEC_ASROUTONOFF 1" \
    "AUDIO_MGR_OP_L 7 3" \
    "AUDIO_MGR_OP_R 7 3")"
  assert_file_lines_eq "apply both-asr mock log" "$expected_log"
}

# T0: Kiểm tra cú pháp bash -n
bash -n "$TARGET_SCRIPT"
mark_pass "T0: bash -n cú pháp hợp lệ"

# T1: --apply --dry-run (và --dry-run đứng riêng) không ghi thiết bị (0 dòng log mock)
reset_log
OUT_T1="$(MOCK_XVF_LOG="$MOCK_LOG" bash "$TARGET_SCRIPT" --apply --dry-run --xvf-host "$MOCK_BIN")"
assert_contains "T1 dry-run AEC_ASROUTONOFF" "$OUT_T1" "AEC_ASROUTONOFF 1"
assert_contains "T1 dry-run L" "$OUT_T1" "AUDIO_MGR_OP_L 7 3"
assert_contains "T1 dry-run R" "$OUT_T1" "AUDIO_MGR_OP_R 7 3"
assert_file_lines_eq "T1 dry-run phải có 0 lệnh gọi xvf_host" ""
OUT_T1B="$(MOCK_XVF_LOG="$MOCK_LOG" LIVA_XVF_HOST_BIN="$MOCK_BIN" bash "$TARGET_SCRIPT" --dry-run)"
assert_contains "T1b standalone dry-run" "$OUT_T1B" "routing=both-asr"
assert_file_lines_eq "T1b standalone dry-run phải có 0 lệnh gọi xvf_host" ""
mark_pass "T1: --apply --dry-run và --dry-run in đúng kế hoạch và 0 ghi thiết bị"

# T2: --apply mặc định (Phương án A: both-asr)
verify_apply_both_asr "$TARGET_SCRIPT"
mark_pass "T2: --apply mặc định (both-asr / Phương án A) gọi đúng chuỗi lệnh"

# T3: --apply --routing right-asr --gain 2.5 (Phương án B + gain + env LIVA_XVF_HOST_BIN)
reset_log
OUT_T3="$(MOCK_XVF_LOG="$MOCK_LOG" LIVA_XVF_HOST_BIN="$MOCK_BIN" bash "$TARGET_SCRIPT" --apply --routing right-asr --gain 2.5)"
assert_contains "T3 output" "$OUT_T3" "routing=right-asr"
EXPECTED_T3="$(printf '%s\n' \
  "VERSION" \
  "AEC_ASROUTONOFF" \
  "AEC_ASROUTGAIN" \
  "AUDIO_MGR_OP_L" \
  "AUDIO_MGR_OP_R" \
  "AEC_ASROUTONOFF 1" \
  "AUDIO_MGR_OP_L 8 0" \
  "AUDIO_MGR_OP_R 7 3" \
  "AEC_ASROUTGAIN 2.5")"
assert_file_lines_eq "T3 right-asr + gain mock log" "$EXPECTED_T3"
mark_pass "T3: --apply --routing right-asr --gain 2.5 (Phương án B) gọi đúng chuỗi lệnh"

# T4: --restore-default
reset_log
OUT_T4="$(MOCK_XVF_LOG="$MOCK_LOG" bash "$TARGET_SCRIPT" --restore-default --xvf-host "$MOCK_BIN")"
assert_contains "T4 output" "$OUT_T4" "khôi phục cấu hình mặc định"
EXPECTED_T4="$(printf '%s\n' \
  "VERSION" \
  "AEC_ASROUTONOFF" \
  "AEC_ASROUTGAIN" \
  "AUDIO_MGR_OP_L" \
  "AUDIO_MGR_OP_R" \
  "AEC_ASROUTONOFF 0" \
  "AUDIO_MGR_OP_L 8 0" \
  "AUDIO_MGR_OP_R 0 0" \
  "AEC_ASROUTGAIN 1.0")"
assert_file_lines_eq "T4 restore-default mock log" "$EXPECTED_T4"
mark_pass "T4: --restore-default khôi phục đúng thanh ghi mặc định"

# T5: --status chỉ đọc
reset_log
OUT_T5="$(MOCK_XVF_LOG="$MOCK_LOG" bash "$TARGET_SCRIPT" --status --xvf-host "$MOCK_BIN")"
assert_contains "T5 version" "$OUT_T5" "v3.1.0-mock"
EXPECTED_T5="$(printf '%s\n' \
  "VERSION" \
  "AEC_ASROUTONOFF" \
  "AEC_ASROUTGAIN" \
  "AUDIO_MGR_OP_L" \
  "AUDIO_MGR_OP_R")"
assert_file_lines_eq "T5 status read-only mock log" "$EXPECTED_T5"
mark_pass "T5: --status chỉ đọc 5 thanh ghi, 0 ghi"

# T6: Thiếu xvf_host báo lỗi rõ ràng, exit 1
reset_log
set +e
OUT_T6="$(bash "$TARGET_SCRIPT" --apply --xvf-host "$WORK_ROOT/missing_xvf_host" 2>&1)"
RC_T6=$?
set -e
assert_eq "T6 missing xvf_host exit code" "1" "$RC_T6"
assert_contains "T6 error message" "$OUT_T6" "Không tìm thấy công cụ xvf_host"
assert_contains "T6 untouched audio note" "$OUT_T6" "không bị thay đổi"
mark_pass "T6: thiếu xvf_host báo lỗi rõ ràng (exit 1) và không chạm dịch vụ âm thanh"

# T7: Từ chối tham số sai / ngoài biên / tiêm cờ (exit 2, 0 lệnh ghi)
for bad_case in \
  "--apply|--routing|invalid" \
  "--apply|--gain|-1" \
  "--apply|--gain|1000.1" \
  "--apply|--gain|nan" \
  "--apply|--asr-route|7;rm" \
  "--apply|--xvf-host|-rf" \
  "--status|--dry-run"; do
  reset_log
  IFS='|' read -r -a bad_args <<< "$bad_case"
  set +e
  MOCK_XVF_LOG="$MOCK_LOG" bash "$TARGET_SCRIPT" "${bad_args[@]}" >/dev/null 2>&1
  bad_rc=$?
  set -e
  assert_eq "T7 bad args ($bad_case) exit code" "2" "$bad_rc"
  assert_file_lines_eq "T7 bad args ($bad_case) 0 mock calls" ""
done
mark_pass "T7: từ chối đủ 7 trường hợp tham số lỗi / biên (exit 2, 0 gọi xvf_host)"

# T8: Đối chứng âm (NC) — cố ý làm hỏng cặp thanh ghi mặc định ASR_ROUTE="7 3" thành raw mic "1 0" trong bản sao tạm
MUTATED_SCRIPT="$WORK_ROOT/configure-xvf3800-asr-mutated.sh"
sed 's/^ASR_ROUTE="7 3"/ASR_ROUTE="1 0"/' "$TARGET_SCRIPT" > "$MUTATED_SCRIPT"
chmod +x "$MUTATED_SCRIPT"

set +e
(verify_apply_both_asr "$MUTATED_SCRIPT") >/dev/null 2>&1
NC_RC=$?
set -e
if [[ "$NC_RC" -eq 0 ]]; then
  printf '[FAIL] T8 (NC): bản đột biến sai mã kênh (1 0 thay vì 7 3) phải bị phát hiện và thất bại!\n' >&2
  exit 1
fi
mark_pass "T8 (NC): đột biến sai mã kênh (ASR_ROUTE=1 0) làm bộ kiểm thử thất bại (exit $NC_RC)"

printf '\n[OK] K178 test-configure-xvf3800-asr.sh: %d/%d bước ĐẠT.\n' "$PASS_COUNT" "$PASS_COUNT"
