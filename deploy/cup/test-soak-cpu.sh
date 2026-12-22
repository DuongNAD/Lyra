#!/usr/bin/env bash
# Thử hàm tính %CPU theo delta của soak.sh bằng /proc giả và `ps` giả (không cần Pi).
# Đạt khi: delta 0 -> 0%; tăng 100 tick (CLK_TCK=100) trong 1s -> ~100%; pcpu giả cao nhưng delta 0 -> ~0.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Nạp riêng khối hàm giữa hai dấu mốc, không chạy phần còn lại của soak.sh.
sed -n '/^# BEGIN cpu-delta/,/^# END cpu-delta/p' "$HERE/soak.sh" >"$TMP/lib.sh"
export PROC_ROOT="$TMP/proc"
# shellcheck disable=SC1091
source "$TMP/lib.sh"

fail=0
check() { # tên, thực tế, mong đợi
  if [[ "$2" == "$3" ]]; then echo "[ok]   $1: $2"; else echo "[FAIL] $1: nhận '$2', mong '$3'"; fail=1; fi
}

mkdir -p "$PROC_ROOT/4242" "$PROC_ROOT/4343"
# Tên tiến trình có khoảng trắng và ngoặc để thử cách cắt sau dấu ")" cuối.
write_stat() { # pid utime stime
  printf '%s (Web Content (x)) S 1 1 1 0 -1 0 0 0 0 0 %s %s 0 0 20 0 1 0 1 1 1\n' "$1" "$2" "$3" >"$PROC_ROOT/$1/stat"
}
# `ps` giả trong PATH: pcpu lẽ ra cao (99.9) nhưng soak.sh không còn đọc cột đó.
mkdir -p "$TMP/bin"
cat >"$TMP/bin/ps" <<'PS'
#!/usr/bin/env bash
printf '4242 1000 chromium /usr/bin/chromium --kiosk\n'
printf '4343 2000 liva-cup-bridge /usr/bin/liva-cup-bridge\n'
PS
chmod +x "$TMP/bin/ps"
export PATH="$TMP/bin:$PATH"

write_stat 4242 5000 5000; write_stat 4343 100 100
snapshot_proc_ticks >"$TMP/s1"
check "snapshot chromium" "$(grep '^ch' "$TMP/s1" | tr -s ' ')" "ch 4242 10000 1000"
check "snapshot bridge"   "$(grep '^br' "$TMP/s1" | tr -s ' ')" "br 4343 200 2000"

snapshot_proc_ticks >"$TMP/s2"
check "delta 0 -> 0%" "$(cpu_pct_delta "$TMP/s1" "$TMP/s2" 10 100)" "0.0 0.0"

write_stat 4242 5050 5050   # +100 tick = 1s CPU
write_stat 4343 125 125     # +50 tick
snapshot_proc_ticks >"$TMP/s3"
check "1s CPU / 1s thực -> 100%" "$(cpu_pct_delta "$TMP/s2" "$TMP/s3" 1 100)" "100.0 50.0"
check "1s CPU / 10s thực -> 10%" "$(cpu_pct_delta "$TMP/s2" "$TMP/s3" 10 100)" "10.0 5.0"
check "elapsed 0 -> 0%" "$(cpu_pct_delta "$TMP/s2" "$TMP/s3" 0 100)" "0.0 0.0"

# Mẫu trước rỗng (chưa có mốc cho PID 9999): bỏ qua thay vì cộng tick tích luỹ thành đỉnh giả.
: >"$TMP/empty"
printf 'ch 9999 50000 1000\n' >"$TMP/c1"
check "mẫu trước rỗng -> bỏ qua PID không có mốc (0.0)" "$(cpu_pct_delta "$TMP/empty" "$TMP/c1" 1 100)" "0.0 0.0"

# Mẫu trước thiếu một PID (hụt đọc /proc/<pid>/stat hoặc PID mới): bỏ qua PID thiếu, vẫn tính đúng PID có mốc.
printf 'ch 4242 100 1000\n' >"$TMP/prev_missing"
{
  printf 'ch 4242 200 1000\n'
  printf 'ch 8888 50000 1000\n'
  printf 'br 7777 40000 2000\n'
} >"$TMP/cur_missing"
check "prev thiếu PID -> không đỉnh giả, giữ delta PID có mốc" "$(cpu_pct_delta "$TMP/prev_missing" "$TMP/cur_missing" 1 100)" "100.0 0.0"

exit "$fail"
