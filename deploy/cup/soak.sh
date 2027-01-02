#!/usr/bin/env bash
set -euo pipefail

# Script đo độ bền nhiệt độ, throttle, CPU và RAM cho Raspberry Pi 5 "Lyra trong cốc" (Thẻ M36).
# Chạy trực tiếp trên Raspberry Pi 5 (hoặc thử nghiệm trong container arm64 với vcgencmd giả trong PATH).
# Lưu ý: script chỉ thu thập số liệu & in tóm tắt; chưa chạy trên phần cứng Pi 5 thật.

MINUTES=30
INTERVAL=10
SAMPLES_OVERRIDE=""
OUT_CSV=""
FAIL_ON_THROTTLE=0

usage() {
  cat <<'EOF'
Sử dụng: ./deploy/cup/soak.sh [tuỳ chọn]

Thu thập định kỳ nhiệt độ SoC, nhiệt PMIC (`measure_temp pmic`), xung GPU V3D
(`measure_clock v3d`), cờ throttle/under-voltage (`get_throttled`, đạt khi `0x0`),
%CPU & RSS của chromium và liva-cup-bridge, và RAM trống ra tệp CSV rồi in tóm tắt.
Lưu ý: lần nghiệm thu 30 phút cần chạy khi Pi 5 đặt TRONG VỎ CỐC ĐÓNG NẮP.

Tuỳ chọn:
  --minutes N         Thời lượng đo theo phút (số nguyên dương, mặc định: 30)
  --interval S        Chu kỳ lấy mẫu theo giây (số nguyên dương, mặc định: 10)
  --samples N         Ghi đè trực tiếp số mẫu cần lấy (tuỳ chọn, hữu ích khi thử nhanh)
  --output <path>     Đường dẫn tệp CSV đầu ra (mặc định: /var/tmp/liva-cup-soak-<YYYYMMDD-HHMMSS>.csv)
  --fail-on-throttle  Thoát mã 3 nếu có bất kỳ bit under-voltage hoặc throttle nào bật trong lượt đo
  -h, --help          Hiển thị hướng dẫn này
EOF
}

is_positive_int() {
  [[ "$1" =~ ^[1-9][0-9]*$ ]]
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --minutes)
      if [[ $# -lt 2 || ! $(is_positive_int "${2:-}" && echo ok) ]]; then
        echo "[error] --minutes phải là số nguyên dương (nhận: '${2:-}')." >&2
        exit 2
      fi
      MINUTES="$2"
      shift 2
      ;;
    --interval)
      if [[ $# -lt 2 || ! $(is_positive_int "${2:-}" && echo ok) ]]; then
        echo "[error] --interval phải là số nguyên dương (nhận: '${2:-}')." >&2
        exit 2
      fi
      INTERVAL="$2"
      shift 2
      ;;
    --samples)
      if [[ $# -lt 2 || ! $(is_positive_int "${2:-}" && echo ok) ]]; then
        echo "[error] --samples phải là số nguyên dương (nhận: '${2:-}')." >&2
        exit 2
      fi
      SAMPLES_OVERRIDE="$2"
      shift 2
      ;;
    --output)
      if [[ $# -lt 2 || -z "${2:-}" ]]; then
        echo "[error] --output cần đường dẫn tệp CSV." >&2
        exit 2
      fi
      OUT_CSV="$2"
      shift 2
      ;;
    --fail-on-throttle)
      FAIL_ON_THROTTLE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[error] Tham số không hỗ trợ: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if ! command -v vcgencmd >/dev/null 2>&1; then
  echo "[error] Không tìm thấy 'vcgencmd' trong PATH (cần chạy trên Raspberry Pi OS hoặc gắn mock vcgencmd vào PATH)." >&2
  exit 1
fi
if ! command -v awk >/dev/null 2>&1; then
  echo "[error] Không tìm thấy 'awk' trong PATH." >&2
  exit 1
fi
if ! command -v ps >/dev/null 2>&1; then
  echo "[error] Không tìm thấy 'ps' trong PATH." >&2
  exit 1
fi

if [[ -n "$SAMPLES_OVERRIDE" ]]; then
  TOTAL_SAMPLES="$SAMPLES_OVERRIDE"
else
  TOTAL_SAMPLES=$(( (MINUTES * 60 + INTERVAL - 1) / INTERVAL ))
  if [[ "$TOTAL_SAMPLES" -lt 1 ]]; then
    TOTAL_SAMPLES=1
  fi
fi

CSV_HEADER="timestamp_utc,sample_idx,temp_c,throttled_hex,under_voltage_now,arm_freq_capped_now,throttled_now,soft_temp_limit_now,under_voltage_occurred,arm_freq_capped_occurred,throttled_occurred,soft_temp_limit_occurred,chromium_cpu_pct,chromium_rss_kib,bridge_cpu_pct,bridge_rss_kib,mem_available_mib,mem_free_mib,v3d_clock_mhz,pmic_temp_c"
if [[ -z "$OUT_CSV" ]]; then
  STAMP="$(date +%Y%m%d-%H%M%S)"
  mkdir -p /var/tmp
  OUT_CSV="$(mktemp "/var/tmp/liva-cup-soak-${STAMP}.XXXXXX")"
  chmod 0600 "$OUT_CSV"
  printf '%s\n' "$CSV_HEADER" >"$OUT_CSV"
else
  if [[ -L "$OUT_CSV" || -d "$OUT_CSV" ]]; then
    echo "[error] Từ chối ghi CSV vào symlink hoặc thư mục: ${OUT_CSV}" >&2
    exit 1
  fi
  if [[ -e "$OUT_CSV" && ! -f "$OUT_CSV" ]]; then
    echo "[error] Đường dẫn --output không phải tệp thường: ${OUT_CSV}" >&2
    exit 1
  fi
  mkdir -p "$(dirname "$OUT_CSV")"
  if [[ -f "$OUT_CSV" ]]; then
    printf '%s\n' "$CSV_HEADER" >"$OUT_CSV"
  else
    (set -C; printf '%s\n' "$CSV_HEADER" >"$OUT_CSV")
  fi
fi

read_temp_c() {
  local raw
  raw="$(vcgencmd measure_temp 2>/dev/null || true)"
  # Chuẩn Pi OS: temp=54.2'C
  printf '%s\n' "$raw" | sed -nE "s/.*temp=([0-9]+(\.[0-9]+)?).*/\1/p" | head -n 1
}

read_pmic_temp_c() {
  local raw val
  raw="$(vcgencmd measure_temp pmic 2>/dev/null || true)"
  # Chuẩn Pi 5: temp=58.2'C (trả NA nếu không có cảm biến PMIC hoặc mock cũ)
  val="$(printf '%s\n' "$raw" | sed -nE "s/.*temp=([0-9]+(\.[0-9]+)?).*/\1/p" | head -n 1)"
  printf '%s\n' "${val:-NA}"
}

read_v3d_clock_mhz() {
  local raw hz
  raw="$(vcgencmd measure_clock v3d 2>/dev/null || true)"
  # Chuẩn Pi OS: frequency(46)=910000000 hoặc frequency(0)=910000000 (Hz -> MHz)
  hz="$(printf '%s\n' "$raw" | sed -nE 's/.*frequency\([^)]*\)=([0-9]+).*/\1/p' | head -n 1)"
  if [[ -n "$hz" ]]; then
    awk -v h="$hz" 'BEGIN { printf "%.1f\n", h / 1000000.0 }'
  else
    printf 'NA\n'
  fi
}

read_throttled_hex() {
  local raw
  raw="$(vcgencmd get_throttled 2>/dev/null || true)"
  # Chuẩn Pi OS: throttled=0x50005
  printf '%s\n' "$raw" | sed -nE 's/.*throttled=(0[xX][0-9a-fA-F]+).*/\1/p' | head -n 1
}

read_mem_mib() {
  if [[ -r /proc/meminfo ]]; then
    awk '
      /^MemAvailable:/ { avail = int($2 / 1024) }
      /^MemFree:/      { free  = int($2 / 1024) }
      END {
        if (avail == "") avail = 0
        if (free  == "") free  = 0
        printf "%d %d\n", avail, free
      }
    ' /proc/meminfo
  elif command -v free >/dev/null 2>&1; then
    free -m | awk '/^Mem:/ { printf "%d %d\n", ($7 != "" ? $7 : $4), $4 }'
  else
    printf '0 0\n'
  fi
}

# BEGIN cpu-delta
# %CPU theo DELTA giữa hai mẫu liên tiếp. Cột `pcpu` của `ps` là trung bình TRỌN ĐỜI tiến trình
# (cputime / thời gian chạy), nên Chromium chạy nhiều ngày rồi vọt 100% CPU vài phút vẫn báo thấp.
# Ở đây ta đọc utime+stime (tick) từ /proc/<pid>/stat, lấy hiệu giữa hai mẫu chia cho thời gian thật
# giữa hai mẫu. Thang đo giữ như `ps`: phần trăm của MỘT nhân (tổng nhiều luồng có thể > 100), không chia cho số nhân.

# Đường dẫn gốc /proc, cho phép trỏ sang thư mục giả khi thử (xem test-soak-cpu.sh).
PROC_ROOT="${PROC_ROOT:-/proc}"

# In ra các dòng "nhóm pid tick rss" (nhóm: ch = chromium, br = liva-cup-bridge).
# Loại trừ chính tiến trình soak.sh / awk. Không đọc được /proc/<pid>/stat thì tick = 0.
snapshot_proc_ticks() {
  ps -eo pid=,rss=,comm=,args= 2>/dev/null | awk -v self_pid="$$" -v proc_root="$PROC_ROOT" '
    function read_ticks(pid,   path, line, i, rest, f) {
      path = proc_root "/" pid "/stat"
      line = ""
      if ((getline line < path) <= 0) { close(path); return 0 }
      close(path)
      # Tên tiến trình nằm trong ngoặc và có thể chứa khoảng trắng/ngoặc: cắt sau dấu ")" cuối cùng.
      i = match(line, /\)[^)]*$/)
      if (i == 0) return 0
      rest = substr(line, i + 2)
      split(rest, f, " ")
      # f[1] là state (trường 3); utime = trường 14 = f[12], stime = trường 15 = f[13].
      return (f[12] + 0) + (f[13] + 0)
    }
    {
      pid = $1
      rss = $2 + 0
      comm = $3
      $1 = ""; $2 = ""; $3 = ""
      args = $0
      if (pid == self_pid) next
      if (comm == "awk" || comm == "soak.sh") next

      lcomm = tolower(comm)
      largs = tolower(args)

      if (lcomm ~ /^liva-cup-bridge/ || largs ~ /(^|[[:space:]\/])liva-cup-bridge([[:space:]]|$)/) {
        printf "br %s %d %d\n", pid, read_ticks(pid), rss
      } else if (lcomm ~ /^chrom(ium|e)/ || largs ~ /(^|[[:space:]\/])chrom(ium|ium-browser|e)([[:space:]]|$)/) {
        printf "ch %s %d %d\n", pid, read_ticks(pid), rss
      }
    }
  '
}

# Tính %CPU theo delta. Tham số: tệp snapshot trước, tệp snapshot sau, giây thật giữa hai mẫu, CLK_TCK.
# In "ch_cpu br_cpu". PID không có mốc ở snapshot trước (hụt đọc /proc/<pid>/stat hoặc tiến trình mới)
# bị bỏ qua ở mẫu đó thay vì cộng toàn bộ tick tích luỹ thành đỉnh CPU giả.
cpu_pct_delta() {
  local prev_file="$1" cur_file="$2" elapsed="$3" hz="$4"
  awk -v elapsed="$elapsed" -v hz="$hz" -v prev_file="$prev_file" '
    # Không dùng `FNR == NR`: khi mẫu trước rỗng (chưa có tiến trình nào) awk sẽ coi cả mẫu sau là mẫu trước.
    FILENAME == prev_file { prev[$2] = $3; next }
    {
      if (!($2 in prev)) next
      d = $3 - prev[$2]
      if (d < 0) d = 0
      if ($1 == "ch") ch += d
      else if ($1 == "br") br += d
    }
    END {
      if (elapsed + 0 <= 0 || hz + 0 <= 0) { printf "0.0 0.0\n"; exit }
      printf "%.1f %.1f\n", ch / hz / elapsed * 100, br / hz / elapsed * 100
    }
  ' "$prev_file" "$cur_file"
}

# Giây thật đơn điệu (ưu tiên /proc/uptime, lùi về date +%s).
now_seconds() {
  if [[ -r /proc/uptime ]]; then
    awk '{ print $1 }' /proc/uptime
  else
    date +%s
  fi
}
# END cpu-delta

# Thư mục tạm 0700 lưu mẫu trước để tính delta (read_proc_stats chạy trong $(...) nên không giữ được biến).
CPU_STATE_DIR=""
CPU_STATE_FILE=""
cleanup_cpu_state() {
  if [[ -n "$CPU_STATE_DIR" ]]; then
    rm -rf "$CPU_STATE_DIR"
  fi
}

read_proc_stats() {
  # In "ch_cpu ch_rss br_cpu br_rss": %CPU theo delta so với lần gọi trước (mẫu đầu tiên: 0.0),
  # RSS (KiB) tổng theo hai nhóm chromium* và liva-cup-bridge.
  # CPU_STATE_DIR phải được tạo ở phạm vi chính trước vòng lặp (gán trong $(...) sẽ mất).
  local cur="${CPU_STATE_DIR}/cur"
  local prev="${CPU_STATE_DIR}/prev"
  snapshot_proc_ticks >"$cur"
  local now hz elapsed ch_cpu=0.0 br_cpu=0.0 prev_ts
  now="$(now_seconds)"
  hz="$(getconf CLK_TCK 2>/dev/null || echo 100)"
  if [[ -s "$CPU_STATE_FILE" ]]; then
    prev_ts="$(head -n 1 "$CPU_STATE_FILE")"
    tail -n +2 "$CPU_STATE_FILE" >"$prev"
    elapsed="$(awk -v a="$now" -v b="$prev_ts" 'BEGIN { printf "%.3f", a - b }')"
    read -r ch_cpu br_cpu <<<"$(cpu_pct_delta "$prev" "$cur" "$elapsed" "$hz")"
  fi
  { printf '%s\n' "$now"; cat "$cur"; } >"$CPU_STATE_FILE"
  awk -v ch_cpu="$ch_cpu" -v br_cpu="$br_cpu" '
    $1 == "ch" { ch_rss += $4 }
    $1 == "br" { br_rss += $4 }
    END { printf "%.1f %d %.1f %d\n", ch_cpu + 0, ch_rss + 0, br_cpu + 0, br_rss + 0 }
  ' "$cur"
}

SUMMARY_PRINTED=0
ANY_THROTTLE_OR_UV=0

print_summary() {
  if [[ "$SUMMARY_PRINTED" -eq 1 ]]; then
    return 0
  fi
  SUMMARY_PRINTED=1

  local summary_out
  summary_out="$(awk -F',' '
    function p95(arr, n,   i, j, tmp, idx) {
      if (n <= 0) return 0
      # Insertion sort (N ~ 180)
      for (i = 2; i <= n; i++) {
        tmp = arr[i]
        j = i - 1
        while (j >= 1 && arr[j] > tmp) {
          arr[j + 1] = arr[j]
          j--
        }
        arr[j + 1] = tmp
      }
      idx = int((n * 95 + 99) / 100)
      if (idx < 1) idx = 1
      if (idx > n) idx = n
      return arr[idx]
    }
    NR == 1 { next }
    {
      n++
      temp = $3 + 0
      if (n == 1 || temp > max_temp) max_temp = temp
      if (n == 1 || temp < min_temp) min_temp = temp
      sum_temp += temp

      if ($5 + 0)  uv_now = 1
      if ($6 + 0)  cap_now = 1
      if ($7 + 0)  thr_now = 1
      if ($8 + 0)  soft_now = 1
      if ($9 + 0)  uv_occ = 1
      if ($10 + 0) cap_occ = 1
      if ($11 + 0) thr_occ = 1
      if ($12 + 0) soft_occ = 1

      ch_cpu[n] = $13 + 0
      if ($14 + 0 > max_ch_rss) max_ch_rss = $14 + 0
      br_cpu[n] = $15 + 0
      if ($16 + 0 > max_br_rss) max_br_rss = $16 + 0

      avail = $17 + 0
      if (n == 1 || avail < min_avail) min_avail = avail

      if ($19 != "" && $19 != "NA") {
        v3d = $19 + 0
        v3d_n++
        if (v3d_n == 1 || v3d < min_v3d) min_v3d = v3d
        if (v3d_n == 1 || v3d > max_v3d) max_v3d = v3d
        sum_v3d += v3d
      }
      if ($20 != "" && $20 != "NA") {
        pmic = $20 + 0
        pmic_n++
        if (pmic_n == 1 || pmic < min_pmic) min_pmic = pmic
        if (pmic_n == 1 || pmic > max_pmic) max_pmic = pmic
        sum_pmic += pmic
      }
    }
    END {
      if (n == 0) {
        print "SAMPLES=0"
        print "ANY_FLAG=0"
        exit 0
      }
      any_uv = (uv_now || uv_occ) ? 1 : 0
      any_thr = (cap_now || thr_now || soft_now || cap_occ || thr_occ || soft_occ) ? 1 : 0
      any_flag = (any_uv || any_thr) ? 1 : 0

      flags = ""
      if (uv_now)   flags = flags " under_voltage_now(bit0)"
      if (cap_now)  flags = flags " arm_freq_capped_now(bit1)"
      if (thr_now)  flags = flags " throttled_now(bit2)"
      if (soft_now) flags = flags " soft_temp_limit_now(bit3)"
      if (uv_occ)   flags = flags " under_voltage_occurred(bit16)"
      if (cap_occ)  flags = flags " arm_freq_capped_occurred(bit17)"
      if (thr_occ)  flags = flags " throttled_occurred(bit18)"
      if (soft_occ) flags = flags " soft_temp_limit_occurred(bit19)"
      if (flags == "") flags = " none"

      printf "SAMPLES=%d\n", n
      printf "MIN_TEMP=%.1f\n", min_temp
      printf "AVG_TEMP=%.1f\n", sum_temp / n
      printf "MAX_TEMP=%.1f\n", max_temp
      if (pmic_n > 0) {
        printf "PMIC_SUMMARY=%.1f°C / %.1f°C / %.1f°C\n", min_pmic, sum_pmic / pmic_n, max_pmic
      } else {
        print "PMIC_SUMMARY=NA"
      }
      if (v3d_n > 0) {
        printf "V3D_SUMMARY=%.1f / %.1f / %.1f MHz\n", min_v3d, sum_v3d / v3d_n, max_v3d
      } else {
        print "V3D_SUMMARY=NA"
      }
      printf "ANY_UV=%d\n", any_uv
      printf "ANY_THR=%d\n", any_thr
      printf "ANY_FLAG=%d\n", any_flag
      printf "FLAGS=%s\n", substr(flags, 2)
      printf "P95_CH_CPU=%.1f\n", p95(ch_cpu, n)
      printf "MAX_CH_RSS_MIB=%.1f\n", max_ch_rss / 1024.0
      printf "P95_BR_CPU=%.1f\n", p95(br_cpu, n)
      printf "MAX_BR_RSS_MIB=%.1f\n", max_br_rss / 1024.0
      printf "MIN_AVAIL_MIB=%d\n", min_avail
    }
  ' "$OUT_CSV")"

  local samples=0 min_temp=0 avg_temp=0 max_temp=0 pmic_summary="NA" v3d_summary="NA"
  local any_uv=0 any_thr=0 any_flag=0 flags="none"
  local p95_ch=0 max_ch_mib=0 p95_br=0 max_br_mib=0 min_avail=0
  while IFS='=' read -r k v; do
    case "$k" in
      SAMPLES) samples="$v" ;;
      MIN_TEMP) min_temp="$v" ;;
      AVG_TEMP) avg_temp="$v" ;;
      MAX_TEMP) max_temp="$v" ;;
      PMIC_SUMMARY) pmic_summary="$v" ;;
      V3D_SUMMARY) v3d_summary="$v" ;;
      ANY_UV) any_uv="$v" ;;
      ANY_THR) any_thr="$v" ;;
      ANY_FLAG) any_flag="$v" ;;
      FLAGS) flags="$v" ;;
      P95_CH_CPU) p95_ch="$v" ;;
      MAX_CH_RSS_MIB) max_ch_mib="$v" ;;
      P95_BR_CPU) p95_br="$v" ;;
      MAX_BR_RSS_MIB) max_br_mib="$v" ;;
      MIN_AVAIL_MIB) min_avail="$v" ;;
    esac
  done <<<"$summary_out"

  ANY_THROTTLE_OR_UV="$any_flag"

  echo ""
  echo "========================================================================"
  echo "TÓM TẮT ĐO BỀN NHIỆT & TẢI CỐC LYRA (soak.sh)"
  echo "========================================================================"
  echo "Tệp CSV                      : $OUT_CSV"
  echo "Số mẫu đã ghi                : $samples / $TOTAL_SAMPLES (chu kỳ ${INTERVAL}s)"
  echo "Nhiệt độ SoC (min/avg/max)   : ${min_temp}°C / ${avg_temp}°C / ${max_temp}°C"
  echo "Nhiệt độ PMIC (min/avg/max)  : ${pmic_summary}"
  echo "Xung GPU V3D (min/avg/max)   : ${v3d_summary}"
  if [[ "$any_flag" -eq 1 ]]; then
    echo "Cảnh báo throttle/under-volt : CÓ — KHÔNG ĐẠT 0x0 (under_voltage=${any_uv}, throttle=${any_thr}; bit: ${flags})"
  else
    echo "Cảnh báo throttle/under-volt : KHÔNG (get_throttled=0x0 suốt lượt đo)"
  fi
  echo "chromium p95 %CPU / max RSS  : ${p95_ch}% / ${max_ch_mib} MiB"
  echo "bridge   p95 %CPU / max RSS  : ${p95_br}% / ${max_br_mib} MiB"
  echo "RAM khả dụng thấp nhất       : ${min_avail} MiB"
  echo "========================================================================"
}

# shellcheck disable=SC2317
on_interrupt() {
  echo ""
  echo "[warn] Nhận tín hiệu dừng sớm; in tóm tắt các mẫu đã thu thập."
  print_summary
  exit 130
}
trap on_interrupt INT TERM
trap cleanup_cpu_state EXIT

CPU_STATE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/liva-soak-cpu.XXXXXX")"
chmod 0700 "$CPU_STATE_DIR"
CPU_STATE_FILE="${CPU_STATE_DIR}/state"

echo "[soak] Bắt đầu đo bền: ${TOTAL_SAMPLES} mẫu (minutes=${MINUTES}, interval=${INTERVAL}s) -> ${OUT_CSV}"

for ((idx = 1; idx <= TOTAL_SAMPLES; idx++)); do
  ts_utc="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  temp_c="$(read_temp_c)"
  if [[ -z "$temp_c" ]]; then
    echo "[error] Không đọc được nhiệt độ từ 'vcgencmd measure_temp' ở mẫu $idx" >&2
    exit 1
  fi

  thr_hex="$(read_throttled_hex)"
  if [[ -z "$thr_hex" ]]; then
    echo "[error] Không đọc được cờ throttle từ 'vcgencmd get_throttled' ở mẫu $idx" >&2
    exit 1
  fi

  thr_val=$((thr_hex))
  uv_now=$(( (thr_val & 0x1) != 0 ? 1 : 0 ))
  cap_now=$(( (thr_val & 0x2) != 0 ? 1 : 0 ))
  thr_now=$(( (thr_val & 0x4) != 0 ? 1 : 0 ))
  soft_now=$(( (thr_val & 0x8) != 0 ? 1 : 0 ))
  uv_occ=$(( (thr_val & 0x10000) != 0 ? 1 : 0 ))
  cap_occ=$(( (thr_val & 0x20000) != 0 ? 1 : 0 ))
  thr_occ=$(( (thr_val & 0x40000) != 0 ? 1 : 0 ))
  soft_occ=$(( (thr_val & 0x80000) != 0 ? 1 : 0 ))

  v3d_mhz="$(read_v3d_clock_mhz)"
  pmic_c="$(read_pmic_temp_c)"

  read -r ch_cpu ch_rss br_cpu br_rss <<<"$(read_proc_stats)"
  read -r mem_avail mem_free <<<"$(read_mem_mib)"

  printf '%s,%d,%s,%s,%d,%d,%d,%d,%d,%d,%d,%d,%s,%s,%s,%s,%s,%s,%s,%s\n' \
    "$ts_utc" "$idx" "$temp_c" "$thr_hex" \
    "$uv_now" "$cap_now" "$thr_now" "$soft_now" \
    "$uv_occ" "$cap_occ" "$thr_occ" "$soft_occ" \
    "$ch_cpu" "$ch_rss" "$br_cpu" "$br_rss" \
    "$mem_avail" "$mem_free" "$v3d_mhz" "$pmic_c" >>"$OUT_CSV"

  printf '[soak %3d/%d] %s temp=%sC pmic=%sC v3d=%sMHz thr=%s chromium=%s%%(%sKiB) bridge=%s%%(%sKiB) mem_avail=%sMiB\n' \
    "$idx" "$TOTAL_SAMPLES" "$ts_utc" "$temp_c" "$pmic_c" "$v3d_mhz" "$thr_hex" \
    "$ch_cpu" "$ch_rss" "$br_cpu" "$br_rss" "$mem_avail"

  if [[ "$idx" -lt "$TOTAL_SAMPLES" ]]; then
    sleep "$INTERVAL"
  fi
done

print_summary

if [[ "$FAIL_ON_THROTTLE" -eq 1 && "$ANY_THROTTLE_OR_UV" -ne 0 ]]; then
  echo "[FAIL] Phát hiện cờ throttle/under-voltage (--fail-on-throttle)." >&2
  exit 3
fi

exit 0
