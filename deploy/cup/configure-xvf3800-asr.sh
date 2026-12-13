#!/usr/bin/env bash
set -euo pipefail

# Cấu hình kênh ASR của ReSpeaker XVF3800 USB trên Raspberry Pi 5 (K178 / R8-14).
#
# Tham chiếu kỹ thuật XMOS XVF3800 (XM-014888-PC, mục Automatic Speech Recognition):
#   - AEC_ASROUTONOFF 1    : chuyển kênh ASR sang đầu ra beamformer tự chọn sau AEC,
#                            bỏ qua bộ xử lý hậu kỳ phi tuyến (NS/AGC) để tránh giảm độ chính xác ASR.
#   - AUDIO_MGR_OP_L/R 7 3 : định tuyến đầu ra AEC ASR (category 7, source 3) ra kênh USB Trái/Phải.
#   - AUDIO_MGR_OP_L 8 0   : đầu ra hội thoại đã hậu xử lý mặc định (category 8, source 0).
#   - AUDIO_MGR_OP_R 0 0   : mặc định kênh Phải tắt tiếng (category 0, source 0).
#   - AEC_ASROUTGAIN <f>   : hệ số khuếch đại tuyến tính cho kênh ASR (0.0 .. 1000.0, mặc định 1.0).
#
# Lưu ý về 2 phương án định tuyến (câu 2 mục 5 trong test_runs/liva-dell_K175_PLAN.md):
#   - both-asr  (Phương án A — mặc định khuyến nghị, ĐANG CHỜ CHỦ DỰ ÁN XÁC NHẬN):
#       đặt cả L và R = kênh ASR (7 3) để tránh lỗi trộn mono (L+R)/2 hoặc đọc nhầm ch 0
#       khi Chromium mở getUserMedia với channelCount: 1 (cupMicAecPolicy.ts / cupMicCapture.ts).
#   - right-asr (Phương án B):
#       giữ L = đầu ra hội thoại (8 0), đặt R = kênh ASR (7 3); cần tách riêng kênh Phải ở PipeWire/UI.
#
# Lưu ý vận hành:
#   - Script này KHÔNG sửa dịch vụ PipeWire/WirePlumber hay liva-cup-bridge.
#   - Thanh ghi XVF3800 ghi qua xvf_host thường không bền qua chu kỳ rút nguồn USB; cần kiểm chứng
#     trên phần cứng Pi 5 + bo XVF3800 thật (QD-PI-0812) trước khi gắn tự chạy lúc khởi động.

ACTION=""
DRY_RUN=0
ROUTING="both-asr"
GAIN=""
ASR_ROUTE="7 3"
LEFT_DEFAULT="8 0"
RIGHT_DEFAULT="0 0"
XVF_HOST_BIN="${LIVA_XVF_HOST_BIN:-}"

usage() {
  cat <<'EOF'
Sử dụng: ./deploy/cup/configure-xvf3800-asr.sh <hành-động> [tuỳ chọn]

Hành động (chọn một):
  --status                  Đọc phiên bản firmware và thanh ghi ASR/routing hiện tại (chỉ đọc)
  --apply                   Bật kênh ASR (AEC_ASROUTONOFF 1) và áp dụng định tuyến đã chọn
  --restore-default         Khôi phục mặc định (AEC_ASROUTONOFF 0, L=8 0, R=0 0, gain=1.0)
  --dry-run                 Mô phỏng không ghi thiết bị (nếu đứng riêng sẽ mô phỏng --apply)

Tuỳ chọn:
  --routing <both-asr|right-asr>
                            Phương án định tuyến kênh USB L/R khi dùng --apply:
                              both-asr  (mặc định — Phương án A, chờ chủ dự án xác nhận): L=ASR, R=ASR
                              right-asr (Phương án B): L=hội thoại (8 0), R=ASR
  --gain <số thực>          Đặt AEC_ASROUTGAIN trong khoảng [0.0, 1000.0] (bỏ trống = giữ nguyên)
  --asr-route "<cat> <src>" Cặp category/source kênh ASR (mặc định: "7 3")
  --left-default "<c> <s>"  Cặp category/source mặc định kênh Trái (mặc định: "8 0")
  --right-default "<c> <s>" Cặp category/source mặc định kênh Phải (mặc định: "0 0")
  --xvf-host <đường_dẫn>    Đường dẫn tới binary xvf_host (hoặc đặt biến LIVA_XVF_HOST_BIN)
  -h, --help                In hướng dẫn này

Ví dụ:
  ./deploy/cup/configure-xvf3800-asr.sh --status
  ./deploy/cup/configure-xvf3800-asr.sh --apply --dry-run
  ./deploy/cup/configure-xvf3800-asr.sh --apply --routing both-asr --gain 1.5
  ./deploy/cup/configure-xvf3800-asr.sh --apply --routing right-asr
  ./deploy/cup/configure-xvf3800-asr.sh --restore-default
EOF
}

die_usage() {
  printf '[LỖI] %s\n' "$1" >&2
  exit 2
}

set_action() {
  local requested="$1"
  if [[ -n "$ACTION" && "$ACTION" != "$requested" ]]; then
    die_usage "Chỉ chọn một hành động duy nhất (--status, --apply, hoặc --restore-default)."
  fi
  ACTION="$requested"
}

validate_pair() {
  local label="$1"
  local value="$2"
  if [[ ! "$value" =~ ^[0-9]+[[:space:]]+[0-9]+$ ]]; then
    die_usage "$label phải gồm đúng 2 số nguyên không âm (ví dụ \"7 3\"), nhận: '$value'"
  fi
}

validate_gain() {
  local value="$1"
  if [[ ! "$value" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
    die_usage "--gain phải là số thực không âm trong [0.0, 1000.0], nhận: '$value'"
  fi
  if ! awk -v g="$value" 'BEGIN { exit !(g >= 0.0 && g <= 1000.0) }'; then
    die_usage "--gain vượt phạm vi cho phép [0.0, 1000.0]: '$value'"
  fi
}

validate_routing() {
  case "$1" in
    both-asr|right-asr) ;;
    *)
      die_usage "--routing chỉ nhận 'both-asr' (Phương án A) hoặc 'right-asr' (Phương án B), nhận: '$1'"
      ;;
  esac
}

validate_xvf_host_arg() {
  local value="$1"
  if [[ -z "$value" ]]; then
    die_usage "--xvf-host không được rỗng."
  fi
  case "$value" in
    -*)
      die_usage "--xvf-host không được bắt đầu bằng '-': '$value'"
      ;;
  esac
}

resolve_xvf_host() {
  if [[ -n "$XVF_HOST_BIN" ]]; then
    if [[ "$XVF_HOST_BIN" == */* ]]; then
      if [[ -f "$XVF_HOST_BIN" && -x "$XVF_HOST_BIN" ]]; then
        printf '%s\n' "$XVF_HOST_BIN"
        return 0
      fi
      return 1
    fi
    if command -v "$XVF_HOST_BIN" >/dev/null 2>&1; then
      command -v "$XVF_HOST_BIN"
      return 0
    fi
    return 1
  fi

  if command -v xvf_host >/dev/null 2>&1; then
    command -v xvf_host
    return 0
  fi

  local candidate
  for candidate in \
    "/usr/local/bin/xvf_host" \
    "/opt/xvf3800/xvf_host" \
    "${HOME:-}/host_control/rpi_64bit/xvf_host"; do
    if [[ -f "$candidate" && -x "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done

  return 1
}

read_register() {
  local bin="$1"
  local reg="$2"
  local out
  if out="$("$bin" "$reg" 2>&1)"; then
    printf '  %-18s : %s\n' "$reg" "$out"
  else
    printf '[LỖI] Đọc thanh ghi %s thất bại: %s\n' "$reg" "$out" >&2
    return 1
  fi
}

run_status() {
  local bin="$1"
  printf '[INFO] Đọc trạng thái ReSpeaker XVF3800 qua %s (chỉ đọc):\n' "$bin"
  read_register "$bin" "VERSION"
  read_register "$bin" "AEC_ASROUTONOFF"
  read_register "$bin" "AEC_ASROUTGAIN"
  read_register "$bin" "AUDIO_MGR_OP_L"
  read_register "$bin" "AUDIO_MGR_OP_R"
}

run_xvf_write() {
  local bin="$1"
  local arg
  shift
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[dry-run] %s' "$bin"
    for arg in "$@"; do
      printf ' %s' "$arg"
    done
    printf '\n'
    return 0
  fi

  printf '[apply] %s' "$bin"
  for arg in "$@"; do
    printf ' %s' "$arg"
  done
  printf '\n'
  "$bin" "$@"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --status)
      set_action "status"
      shift
      ;;
    --apply)
      set_action "apply"
      shift
      ;;
    --restore-default)
      set_action "restore-default"
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --routing)
      [[ $# -ge 2 ]] || die_usage "--routing cần giá trị ('both-asr' hoặc 'right-asr')."
      ROUTING="$2"
      shift 2
      ;;
    --gain)
      [[ $# -ge 2 ]] || die_usage "--gain cần giá trị số thực."
      GAIN="$2"
      shift 2
      ;;
    --asr-route)
      [[ $# -ge 2 ]] || die_usage "--asr-route cần chuỗi \"<cat> <src>\"."
      ASR_ROUTE="$2"
      shift 2
      ;;
    --left-default)
      [[ $# -ge 2 ]] || die_usage "--left-default cần chuỗi \"<cat> <src>\"."
      LEFT_DEFAULT="$2"
      shift 2
      ;;
    --right-default)
      [[ $# -ge 2 ]] || die_usage "--right-default cần chuỗi \"<cat> <src>\"."
      RIGHT_DEFAULT="$2"
      shift 2
      ;;
    --xvf-host)
      [[ $# -ge 2 ]] || die_usage "--xvf-host cần đường dẫn binary."
      validate_xvf_host_arg "$2"
      XVF_HOST_BIN="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die_usage "Tham số không hỗ trợ: $1"
      ;;
  esac
done

if [[ -n "$XVF_HOST_BIN" ]]; then
  validate_xvf_host_arg "$XVF_HOST_BIN"
fi
validate_routing "$ROUTING"
validate_pair "--asr-route" "$ASR_ROUTE"
validate_pair "--left-default" "$LEFT_DEFAULT"
validate_pair "--right-default" "$RIGHT_DEFAULT"
if [[ -n "$GAIN" ]]; then
  validate_gain "$GAIN"
fi

if [[ -z "$ACTION" ]]; then
  if [[ "$DRY_RUN" -eq 1 ]]; then
    ACTION="apply"
  else
    die_usage "Cần chọn một hành động: --status, --apply, --restore-default hoặc --dry-run (xem --help)."
  fi
fi

if [[ "$ACTION" == "status" && "$DRY_RUN" -eq 1 ]]; then
  die_usage "--status vốn chỉ đọc; không kết hợp --status với --dry-run."
fi

RESOLVED_BIN=""
if RESOLVED_BIN="$(resolve_xvf_host)"; then
  :
elif [[ "$DRY_RUN" -eq 1 ]]; then
  RESOLVED_BIN="${XVF_HOST_BIN:-xvf_host}"
  printf '[warn] Không tìm thấy binary xvf_host trên máy này; chỉ in kế hoạch --dry-run (không ghi thiết bị).\n'
else
  printf '[LỖI] Không tìm thấy công cụ xvf_host (%s).\n' "${XVF_HOST_BIN:-PATH / /usr/local/bin/xvf_host}" >&2
  printf 'Dịch vụ âm thanh hệ thống (PipeWire/WirePlumber/liva-cup-bridge) không bị thay đổi.\n' >&2
  printf 'Khắc phục trên Pi 5: tải bộ host_control/rpi_64bit/xvf_host từ kho Seeed ReSpeaker XVF3800,\n' >&2
  printf 'cấp quyền chmod +x và truyền --xvf-host <đường_dẫn> (hoặc biến LIVA_XVF_HOST_BIN).\n' >&2
  exit 1
fi

read -r ASR_CAT ASR_SRC <<< "$ASR_ROUTE"
read -r LEFT_DEF_CAT LEFT_DEF_SRC <<< "$LEFT_DEFAULT"
read -r RIGHT_DEF_CAT RIGHT_DEF_SRC <<< "$RIGHT_DEFAULT"

case "$ACTION" in
  status)
    run_status "$RESOLVED_BIN"
    ;;
  apply)
    if [[ "$DRY_RUN" -eq 1 ]]; then
      printf '[dry-run] Kế hoạch bật kênh ASR XVF3800 (routing=%s, không ghi thiết bị):\n' "$ROUTING"
      printf '[dry-run] (Khi chạy thật sẽ đọc VERSION và trạng thái thanh ghi hiện tại trước khi ghi.)\n'
    else
      run_status "$RESOLVED_BIN"
      printf '[INFO] Áp dụng cấu hình kênh ASR XVF3800 (routing=%s):\n' "$ROUTING"
    fi

    run_xvf_write "$RESOLVED_BIN" "AEC_ASROUTONOFF" "1"
    if [[ "$ROUTING" == "both-asr" ]]; then
      run_xvf_write "$RESOLVED_BIN" "AUDIO_MGR_OP_L" "$ASR_CAT" "$ASR_SRC"
      run_xvf_write "$RESOLVED_BIN" "AUDIO_MGR_OP_R" "$ASR_CAT" "$ASR_SRC"
    else
      run_xvf_write "$RESOLVED_BIN" "AUDIO_MGR_OP_L" "$LEFT_DEF_CAT" "$LEFT_DEF_SRC"
      run_xvf_write "$RESOLVED_BIN" "AUDIO_MGR_OP_R" "$ASR_CAT" "$ASR_SRC"
    fi

    if [[ -n "$GAIN" ]]; then
      run_xvf_write "$RESOLVED_BIN" "AEC_ASROUTGAIN" "$GAIN"
    fi

    if [[ "$DRY_RUN" -eq 1 ]]; then
      printf '[OK] --dry-run hoàn tất (0 lệnh ghi thiết bị).\n'
    else
      printf '[OK] Đã áp dụng cấu hình kênh ASR XVF3800 (routing=%s).\n' "$ROUTING"
    fi
    ;;
  restore-default)
    if [[ "$DRY_RUN" -eq 1 ]]; then
      printf '[dry-run] Kế hoạch khôi phục mặc định XVF3800 (không ghi thiết bị):\n'
    else
      run_status "$RESOLVED_BIN"
      printf '[INFO] Khôi phục cấu hình mặc định XVF3800:\n'
    fi

    run_xvf_write "$RESOLVED_BIN" "AEC_ASROUTONOFF" "0"
    run_xvf_write "$RESOLVED_BIN" "AUDIO_MGR_OP_L" "$LEFT_DEF_CAT" "$LEFT_DEF_SRC"
    run_xvf_write "$RESOLVED_BIN" "AUDIO_MGR_OP_R" "$RIGHT_DEF_CAT" "$RIGHT_DEF_SRC"
    run_xvf_write "$RESOLVED_BIN" "AEC_ASROUTGAIN" "${GAIN:-1.0}"

    if [[ "$DRY_RUN" -eq 1 ]]; then
      printf '[OK] --dry-run khôi phục hoàn tất (0 lệnh ghi thiết bị).\n'
    else
      printf '[OK] Đã khôi phục cấu hình mặc định XVF3800.\n'
    fi
    ;;
esac
