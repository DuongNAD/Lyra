#!/usr/bin/env bash
# Kiểm thử KA84 (N87): check-pi-audio.sh kiểm nguồn thu mặc định là XVF3800.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TARGET="${KA84_CHECK_AUDIO_SH:-${SCRIPT_DIR}/check-pi-audio.sh}"

fail() { echo "[FAIL] $1" >&2; exit 1; }

# Ca 1: cả loa lẫn mic mặc định là XVF3800 -> exit 0
LIVA_AUDIO_MOCK_DEFAULT_SINK="reSpeaker XVF3800 4-Mic Array Analog Stereo" \
LIVA_AUDIO_MOCK_DEFAULT_SOURCE="alsa_input.usb-Seeed_Studio_reSpeaker_XVF3800-00.mono-fallback" \
LIVA_AUDIO_MOCK_CAPTURE="card 1: ArrayUAC10 [reSpeaker XVF3800 4-Mic Array]" \
  bash "$TARGET" >/dev/null || fail "Ca 1 (cả hai đúng XVF3800) phải thoát 0"
echo "[PASS] Ca 1: loa và mic đều là XVF3800"

# Ca 2: loa đúng XVF3800 nhưng mic mặc định là mic khác -> exit != 0
rc2=0
LIVA_AUDIO_MOCK_DEFAULT_SINK="reSpeaker XVF3800 4-Mic Array Analog Stereo" \
LIVA_AUDIO_MOCK_DEFAULT_SOURCE="alsa_input.usb-Generic_USB_Mic-00.mono-fallback" \
LIVA_AUDIO_MOCK_CAPTURE="card 1: ArrayUAC10 [reSpeaker XVF3800 4-Mic Array]" \
  bash "$TARGET" >/dev/null 2>&1 || rc2=$?
[[ "$rc2" -ne 0 ]] || fail "Ca 2 (loa đúng mic sai) phải thoát khác 0!"
echo "[PASS] Ca 2: loa đúng mic sai bị chặn (exit ${rc2})"

# Ca 3: không có XVF3800 -> exit != 0
rc3=0
LIVA_AUDIO_MOCK_DEFAULT_SINK="alsa_output.platform-107c701400.hdmi.hdmi-stereo" \
LIVA_AUDIO_MOCK_DEFAULT_SOURCE="alsa_input.usb-Generic_USB_Mic-00.mono-fallback" \
LIVA_AUDIO_MOCK_CAPTURE="card 0: Generic [Generic USB Mic]" \
  bash "$TARGET" >/dev/null 2>&1 || rc3=$?
[[ "$rc3" -ne 0 ]] || fail "Ca 3 (không có XVF3800) phải thoát khác 0!"
echo "[PASS] Ca 3: không có XVF3800 bị chặn (exit ${rc3})"

echo "[OK] Toàn bộ test KA84 audio (3/3) đều PASS."
