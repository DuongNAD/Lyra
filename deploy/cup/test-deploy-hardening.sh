#!/usr/bin/env bash
set -euo pipefail

# Bộ kiểm thử hồi quy cho các sửa gia cố script triển khai Cốc (C8):
#   1. selftest.sh: kiểm chặt --button-timeout (số nguyên dương) và --temp-max-c (số dương).
#   2. update.sh: phân tích --port và --health-timeout theo cơ số 10 (080, 08 không lỗi bát phân).
#   3. install.sh: curl có --connect-timeout và --max-time; cài lại không cờ --offline-asr
#      chỉ xoá drop-in 20-offline-asr.conf do install.sh sinh (giữ nguyên tệp tự viết và symlink).
#   4. soak.sh: tệp trạng thái CPU nằm trong thư mục mktemp -d 0700; từ chối --out là symlink/thư mục;
#      đường dẫn CSV mặc định tạo an toàn bằng mktemp.
#   5. collect-logs.sh: che Authorization: Basic và scheme://user:pass@host ở cả nhánh Python và Perl;
#      từ chối --out là thư mục và dùng mv -T (khi GNU mv có sẵn).
#
# Tương thích bash 3.2+.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$SCRIPT_DIR"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

PASS=0
FAIL=0

ok() {
  PASS=$((PASS + 1))
  echo "[PASS] $1"
}

bad() {
  FAIL=$((FAIL + 1))
  echo "[FAIL] $1" >&2
}

# ── 1) selftest.sh: --button-timeout và --temp-max-c ──────────────────────────
test_selftest_args() {
  local val rc
  for val in "abc" "0" "-5" "1.5"; do
    rc=0
    bash "$DEPLOY_DIR/selftest.sh" --non-interactive --button-timeout "$val" >"$WORK/st.log" 2>&1 || rc=$?
    if [[ "$rc" -eq 2 ]]; then
      ok "selftest --button-timeout '$val' -> exit 2"
    else
      bad "selftest --button-timeout '$val' -> exit $rc (mong 2)"
    fi
  done
  for val in "abc" "0" "-10" "0.0" "75abc"; do
    rc=0
    bash "$DEPLOY_DIR/selftest.sh" --non-interactive --temp-max-c "$val" >"$WORK/st.log" 2>&1 || rc=$?
    if [[ "$rc" -eq 2 ]]; then
      ok "selftest --temp-max-c '$val' -> exit 2"
    else
      bad "selftest --temp-max-c '$val' -> exit $rc (mong 2)"
    fi
  done
}

# ── 2) update.sh: cơ số 10 cho --port và --health-timeout ─────────────────────
test_update_base10() {
  local mock_bin="$WORK/upd-bin"
  mkdir -p "$mock_bin"
  cat >"$mock_bin/ssh" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${MOCK_SSH_LOG}"
exit 0
EOF
  cat >"$mock_bin/scp" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
  chmod +x "$mock_bin/ssh" "$mock_bin/scp"

  local ssh_log="$WORK/upd-ssh.log"
  : >"$ssh_log"
  local rc=0
  PATH="$mock_bin:$PATH" MOCK_SSH_LOG="$ssh_log" \
    bash "$DEPLOY_DIR/update.sh" \
      --host 192.168.1.50 --port 080 --health-timeout 08 --rollback >"$WORK/upd.log" 2>&1 || rc=$?
  if [[ "$rc" -eq 0 ]] && grep -qE -- '-p 80( |$)' "$ssh_log"; then
    ok "update.sh chấp nhận --port 080 và --health-timeout 08 (chuẩn hoá thập phân -p 80)"
  else
    bad "update.sh --port 080 --health-timeout 08 thất bại (rc=$rc): $(cat "$WORK/upd.log" "$ssh_log" 2>/dev/null)"
  fi

  local arg_rc
  for bad_args in "--port 0" "--port 65536" "--port abc" "--health-timeout 0" "--health-timeout 601" "--health-timeout xyz"; do
    arg_rc=0
    # shellcheck disable=SC2086
    PATH="$mock_bin:$PATH" MOCK_SSH_LOG="$ssh_log" \
      bash "$DEPLOY_DIR/update.sh" --host 192.168.1.50 $bad_args --rollback >"$WORK/upd-bad.log" 2>&1 || arg_rc=$?
    if [[ "$arg_rc" -ne 0 ]]; then
      ok "update.sh từ chối '$bad_args'"
    else
      bad "update.sh không từ chối '$bad_args'"
    fi
  done
}

# ── 3) install.sh: curl timeout + gỡ drop-in cũ do chính install.sh sinh ──────
test_install_hardening() {
  if grep -E '^[[:space:]]*curl ' "$DEPLOY_DIR/install.sh" | grep -q -- '--connect-timeout' \
    && grep -E '^[[:space:]]*curl ' "$DEPLOY_DIR/install.sh" | grep -q -- '--max-time'; then
    ok "install.sh curl có --connect-timeout và --max-time"
  else
    bad "install.sh curl thiếu --connect-timeout hoặc --max-time"
  fi

  sed -n '/^cleanup_stale_offline_asr_dropin() {/,/^}/p' "$DEPLOY_DIR/install.sh" >"$WORK/inst-fn.sh"
  if [[ ! -s "$WORK/inst-fn.sh" ]]; then
    bad "install.sh thiếu hàm cleanup_stale_offline_asr_dropin"
    return 0
  fi
  if ! grep -q 'cleanup_stale_offline_asr_dropin' "$DEPLOY_DIR/install.sh"; then
    bad "install.sh không gọi cleanup_stale_offline_asr_dropin"
    return 0
  fi
  # shellcheck disable=SC1091
  source "$WORK/inst-fn.sh"

  local ddir="$WORK/dropin.d"
  mkdir -p "$ddir"
  local gen="$ddir/20-offline-asr.conf"
  printf '# Sinh bởi install.sh --offline-asr (KA71).\n[Service]\nExecStart=\n' >"$gen"
  SERVICE_DROPIN_DIR="$ddir" SERVICE_DROPIN="$gen" cleanup_stale_offline_asr_dropin >"$WORK/inst1.log" 2>&1
  if [[ ! -e "$gen" && ! -d "$ddir" ]]; then
    ok "install.sh gỡ drop-in 20-offline-asr.conf do chính install.sh sinh"
  else
    bad "install.sh không gỡ drop-in do chính install.sh sinh"
  fi

  mkdir -p "$ddir"
  printf '# Tệp tự viết tay của quản trị viên\n[Service]\n' >"$gen"
  SERVICE_DROPIN_DIR="$ddir" SERVICE_DROPIN="$gen" cleanup_stale_offline_asr_dropin >"$WORK/inst2.log" 2>&1
  if [[ -f "$gen" ]]; then
    ok "install.sh giữ nguyên 20-offline-asr.conf tự viết tay"
  else
    bad "install.sh xoá nhầm 20-offline-asr.conf tự viết tay"
  fi

  rm -f "$gen"
  printf '# Sinh bởi install.sh --offline-asr (KA71).\n' >"$WORK/sym-target.conf"
  ln -s "$WORK/sym-target.conf" "$gen"
  SERVICE_DROPIN_DIR="$ddir" SERVICE_DROPIN="$gen" cleanup_stale_offline_asr_dropin >"$WORK/inst3.log" 2>&1
  if [[ -L "$gen" && -f "$WORK/sym-target.conf" ]]; then
    ok "install.sh không xoá symlink 20-offline-asr.conf"
  else
    bad "install.sh đã động vào symlink 20-offline-asr.conf"
  fi
}

# ── 4) soak.sh: symlink OUT_CSV + mktemp -d 0700 cho CPU state ────────────────
test_soak_hardening() {
  local mock_bin="$WORK/soak-bin"
  local tmp_sub="$WORK/soak-tmp"
  mkdir -p "$mock_bin" "$tmp_sub"
  cat >"$mock_bin/vcgencmd" <<'EOF'
#!/usr/bin/env bash
case "${1:-}" in
  measure_temp) echo "temp=45.0'C" ;;
  get_throttled) echo "throttled=0x0" ;;
  measure_clock) echo "frequency(46)=910000000" ;;
  *) exit 1 ;;
esac
EOF
  cat >"$mock_bin/ps" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
  chmod +x "$mock_bin/vcgencmd" "$mock_bin/ps"

  local target="$WORK/victim.txt"
  printf 'KEEP_ME\n' >"$target"
  local sym="$WORK/out.csv"
  ln -s "$target" "$sym"
  local rc=0
  PATH="$mock_bin:$PATH" TMPDIR="$tmp_sub" \
    bash "$DEPLOY_DIR/soak.sh" --samples 1 --interval 1 --output "$sym" >"$WORK/soak-sym.log" 2>&1 || rc=$?
  if [[ "$rc" -ne 0 && "$(cat "$target")" == "KEEP_ME" ]]; then
    ok "soak.sh từ chối --output là symlink và giữ nguyên tệp đích"
  else
    bad "soak.sh ghi đè qua symlink --output (rc=$rc, target='$(cat "$target")')"
  fi

  local out_dir="$WORK/out-dir"
  mkdir -p "$out_dir"
  rc=0
  PATH="$mock_bin:$PATH" TMPDIR="$tmp_sub" \
    bash "$DEPLOY_DIR/soak.sh" --samples 1 --interval 1 --output "$out_dir" >"$WORK/soak-dir.log" 2>&1 || rc=$?
  if [[ "$rc" -ne 0 ]]; then
    ok "soak.sh từ chối --output là thư mục"
  else
    bad "soak.sh không từ chối --output là thư mục"
  fi

  local real_csv="$WORK/soak-ok.csv"
  rc=0
  PATH="$mock_bin:$PATH" TMPDIR="$tmp_sub" \
    bash "$DEPLOY_DIR/soak.sh" --samples 2 --interval 1 --output "$real_csv" >"$WORK/soak-ok.log" 2>&1 || rc=$?
  if [[ "$rc" -eq 0 ]] && grep -q 'mktemp -d' "$DEPLOY_DIR/soak.sh" && ! grep -q '\$CPU_STATE_FILE\.cur' "$DEPLOY_DIR/soak.sh"; then
    ok "soak.sh dùng thư mục tạm mktemp -d thay vì tệp cạnh .cur/.prev"
  else
    bad "soak.sh chưa chuyển trạng thái CPU sang mktemp -d (rc=$rc)"
  fi

  if grep -q 'mktemp "/var/tmp/liva-cup-soak-' "$DEPLOY_DIR/soak.sh"; then
    ok "soak.sh tạo CSV mặc định trong /var/tmp bằng mktemp nguyên tử"
  else
    bad "soak.sh vẫn tự dựng tên CSV cố định trong /var/tmp"
  fi
}

# ── 5) collect-logs.sh: che Basic + URL user:pass@host + mv -T / từ chối dir ─
test_collect_logs_hardening() {
  local case_dir="$WORK/cl"
  local soak_dir="$case_dir/soak"
  local fake_state="$case_dir/state"
  local mock_bin="$case_dir/bin"
  mkdir -p "$soak_dir" "$fake_state" "$mock_bin"

  # Tách chuỗi bí mật giả khi tạo fixture để tránh cảnh báo bộ quét tĩnh.
  cat >"$mock_bin/mock-bridge" <<'EOF'
#!/usr/bin/env bash
echo "version 0.1.0-mock"
printf 'auth_basic: Authorization: %s %s\n' "Bas""ic" "dXNlcjpw""YXNz"
printf 'url_cred: https://%s:%s@example.local/api\n' "ali""ce" "s3cr""3t"
printf 'url_cred2: http://%s:%s@192.168.1.5:8080/x\n' "bo""b" "pw""99"
printf 'url_plain: https://example.local/public\n'
printf 'auth_bearer: Authorization: %s %s\n' "Bear""er" "tok_""xyz"
printf 'meta_a: <meta name="liva-cup-token" content="%s">\n' "tok_meta""_1"
printf 'meta_b: <meta content="%s" name="liva-cup-token">\n' "tok_meta""_2"
printf 'pin_line: PIN code: %s-%s\n' "123" "456"
exit 0
EOF
  chmod +x "$mock_bin/mock-bridge"

  # (a) Nhánh Python (mặc định)
  local tar_py="$case_dir/logs-py.tar.gz"
  if bash "$DEPLOY_DIR/collect-logs.sh" \
    --out "$tar_py" --soak-dir "$soak_dir" --state-dir "$fake_state" \
    --bridge-bin "$mock_bin/mock-bridge" >"$case_dir/py.log" 2>&1; then
    local ex_py="$case_dir/ex-py"
    mkdir -p "$ex_py"
    tar -xzf "$tar_py" -C "$ex_py"
    local txt_py
    txt_py="$(find "$ex_py" -name '04-bridge-health.txt' -exec cat {} +)"
    local leaked=0 missing_lbl=0 leak expected
    for leak in "dXNlcjpwYXNz" "s3cr3t" "pw99" "tok_xyz" "tok_meta_1" "tok_meta_2" "123-456"; do
      if printf '%s\n' "$txt_py" | grep -Fq "$leak"; then
        leaked=1
        bad "collect-logs.sh (Python) lọt bí mật '$leak'"
      fi
    done
    for expected in \
      "https://[REDACTED_CREDENTIALS]@example.local/api" \
      "http://[REDACTED_CREDENTIALS]@192.168.1.5:8080/x" \
      "Authorization: Basic [REDACTED_TOKEN]" \
      "Authorization: Bearer [REDACTED_TOKEN]" \
      '<meta name="liva-cup-token" content="[REDACTED_TOKEN]">' \
      '<meta content="[REDACTED_TOKEN]" name="liva-cup-token">' \
      "PIN code: [REDACTED_PIN]" \
      "https://example.local/public"; do
      if ! printf '%s\n' "$txt_py" | grep -Fq "$expected"; then
        missing_lbl=1
        bad "collect-logs.sh (Python) làm mất phần đầu/nhãn che: '$expected'"
      fi
    done
    if [[ "$leaked" -eq 0 && "$missing_lbl" -eq 0 ]]; then
      ok "collect-logs.sh (Python) che đủ bí mật và giữ nguyên phần đầu URL, meta, PIN"
    fi
  else
    bad "collect-logs.sh (Python) chạy thất bại"
  fi

  # (b) Nhánh Perl dự phòng
  if command -v perl >/dev/null 2>&1; then
    local no_py="$case_dir/no-py"
    mkdir -p "$no_py"
    local tool tpath
    for tool in bash env cat chmod cp cut date df dirname find grep gzip head id mkdir mktemp mv perl rm sed sort stat tar touch tr uname uptime wc; do
      tpath="$(command -v "$tool" 2>/dev/null || true)"
      if [[ -n "$tpath" ]]; then
        ln -sf "$tpath" "$no_py/$tool"
      fi
    done
    local tar_pl="$case_dir/logs-pl.tar.gz"
    if PATH="$no_py" bash "$DEPLOY_DIR/collect-logs.sh" \
      --out "$tar_pl" --soak-dir "$soak_dir" --state-dir "$fake_state" \
      --bridge-bin "$mock_bin/mock-bridge" >"$case_dir/pl.log" 2>&1; then
      local ex_pl="$case_dir/ex-pl"
      mkdir -p "$ex_pl"
      tar -xzf "$tar_pl" -C "$ex_pl"
      local txt_pl
      txt_pl="$(find "$ex_pl" -name '04-bridge-health.txt' -exec cat {} +)"
      local leaked_pl=0 missing_lbl_pl=0
      for leak in "dXNlcjpwYXNz" "s3cr3t" "pw99" "tok_xyz" "tok_meta_1" "tok_meta_2" "123-456"; do
        if printf '%s\n' "$txt_pl" | grep -Fq "$leak"; then
          leaked_pl=1
          bad "collect-logs.sh (Perl) lọt bí mật '$leak'"
        fi
      done
      for expected in \
        "https://[REDACTED_CREDENTIALS]@example.local/api" \
        "http://[REDACTED_CREDENTIALS]@192.168.1.5:8080/x" \
        "Authorization: Basic [REDACTED_TOKEN]" \
        "Authorization: Bearer [REDACTED_TOKEN]" \
        '<meta name="liva-cup-token" content="[REDACTED_TOKEN]">' \
        '<meta content="[REDACTED_TOKEN]" name="liva-cup-token">' \
        "PIN code: [REDACTED_PIN]" \
        "https://example.local/public"; do
        if ! printf '%s\n' "$txt_pl" | grep -Fq "$expected"; then
          missing_lbl_pl=1
          bad "collect-logs.sh (Perl) làm mất phần đầu/nhãn che: '$expected'"
        fi
      done
      if [[ "$leaked_pl" -eq 0 && "$missing_lbl_pl" -eq 0 ]]; then
        ok "collect-logs.sh (Perl) che đủ bí mật và giữ nguyên phần đầu URL, meta, PIN"
      fi
    else
      bad "collect-logs.sh (Perl) chạy thất bại"
    fi
  else
    echo "[skip] không có perl để kiểm nhánh dự phòng collect-logs.sh"
  fi

  # (c) Từ chối --out là thư mục đã tồn tại (không move tarball vào trong thư mục)
  local existing_dir="$case_dir/out-dir"
  mkdir -p "$existing_dir"
  local rc=0
  bash "$DEPLOY_DIR/collect-logs.sh" \
    --out "$existing_dir" --soak-dir "$soak_dir" --state-dir "$fake_state" \
    --bridge-bin "$mock_bin/mock-bridge" >"$case_dir/dir.log" 2>&1 || rc=$?
  if [[ "$rc" -ne 0 ]] && [[ -z "$(ls -A "$existing_dir")" ]]; then
    ok "collect-logs.sh từ chối --out là thư mục và không ghi gì vào đó"
  else
    bad "collect-logs.sh không chặn --out là thư mục (rc=$rc)"
  fi

  if grep -q 'mv -f -T --' "$DEPLOY_DIR/collect-logs.sh"; then
    ok "collect-logs.sh dùng mv -f -T -- (khi GNU mv hỗ trợ)"
  else
    bad "collect-logs.sh thiếu mv -f -T --"
  fi
}

test_selftest_args
test_update_base10
test_install_hardening
test_soak_hardening
test_collect_logs_hardening

echo "------------------------------------------------------------------------"
echo "TỔNG KẾT test-deploy-hardening.sh: PASS=${PASS}, FAIL=${FAIL}"
echo "------------------------------------------------------------------------"
[[ "$FAIL" -eq 0 ]]
