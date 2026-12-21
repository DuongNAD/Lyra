#!/usr/bin/env bash
# Kiểm khối cache Chromium trong RAM mà install.sh ghi vào /etc/fstab và uninstall.sh gỡ ra.
# Không cần root, docker hay systemd: trích hàm từ hai script rồi chạy trên tệp fstab tạm.
# Có findmnt (Linux) thì kiểm thêm cú pháp fstab sinh ra bằng findmnt --verify.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

extract() { # tệp script, mẫu sed
  sed -n "$2" "$1"
}
{
  extract "$SCRIPT_DIR/install.sh" '/^CHROMIUM_TMPFS_BEGIN=/p'
  extract "$SCRIPT_DIR/install.sh" '/^CHROMIUM_TMPFS_END=/p'
  extract "$SCRIPT_DIR/install.sh" '/^CHROMIUM_TMPFS_DIRS=(/,/^)/p'
  extract "$SCRIPT_DIR/install.sh" '/^render_chromium_tmpfs_fstab() {/,/^}/p'
} >"$TMP/install-fn.sh"
{
  extract "$SCRIPT_DIR/uninstall.sh" '/^CHROMIUM_TMPFS_BEGIN=/s/^CHROMIUM_TMPFS_BEGIN=/U_BEGIN=/p'
  extract "$SCRIPT_DIR/uninstall.sh" '/^CHROMIUM_TMPFS_END=/s/^CHROMIUM_TMPFS_END=/U_END=/p'
  extract "$SCRIPT_DIR/uninstall.sh" '/^strip_chromium_tmpfs_fstab() {/,/^}/p'
} >"$TMP/uninstall-fn.sh"

fail=0
check() { # tên, lệnh
  if eval "$2"; then
    echo "[ok]   $1"
  else
    echo "[FAIL] $1"
    fail=1
  fi
}

# shellcheck source=/dev/null
source "$TMP/install-fn.sh"
# shellcheck source=/dev/null
source "$TMP/uninstall-fn.sh"

check "install.sh có hàm render_chromium_tmpfs_fstab" "declare -F render_chromium_tmpfs_fstab >/dev/null"
check "uninstall.sh có hàm strip_chromium_tmpfs_fstab" "declare -F strip_chromium_tmpfs_fstab >/dev/null"
if [[ "$fail" -ne 0 ]]; then
  exit 1
fi
check "hai script dùng cùng dấu mốc mở" "[[ \"\$CHROMIUM_TMPFS_BEGIN\" == \"\$U_BEGIN\" ]]"
check "hai script dùng cùng dấu mốc đóng" "[[ \"\$CHROMIUM_TMPFS_END\" == \"\$U_END\" ]]"
check "install.sh có cờ --no-chromium-tmpfs" "grep -q -- '--no-chromium-tmpfs)' '$SCRIPT_DIR/install.sh'"

HOME_K="/home/kiosk"
render() { render_chromium_tmpfs_fstab "$1" "$HOME_K" 1000 1000 "${CHROMIUM_TMPFS_DIRS[@]}"; }

# Ca 1: fstab bình thường của Raspberry Pi OS.
cat >"$TMP/base" <<'EOF'
proc            /proc           proc    defaults          0       0
PARTUUID=0a1b2c3d-01  /boot/firmware  vfat    defaults          0       2
PARTUUID=0a1b2c3d-02  /               ext4    defaults,noatime  0       1
tmpfs /tmp tmpfs rw,nosuid,nodev,size=256M 0 0
# chú thích của chủ máy
EOF
render "$TMP/base" >"$TMP/r1"
check "giữ nguyên mọi dòng cũ, kể cả tmpfs /tmp và chú thích" "head -n 5 '$TMP/r1' | cmp -s - '$TMP/base'"
check "thêm đúng ${#CHROMIUM_TMPFS_DIRS[@]} dòng tmpfs trong khối" "[[ \$(sed -n '/^# >>> liva-cup/,/^# <<< liva-cup/p' '$TMP/r1' | grep -c '^tmpfs ') -eq ${#CHROMIUM_TMPFS_DIRS[@]} ]]"
check "có cache đĩa ~/.cache/chromium" "grep -q '^tmpfs $HOME_K/.cache/chromium tmpfs ' '$TMP/r1'"
check "có GPUCache của profile Default" "grep -q '^tmpfs $HOME_K/.config/chromium/Default/GPUCache tmpfs ' '$TMP/r1'"
check "không đưa Local Storage vào RAM" "! grep -q 'Local Storage' '$TMP/r1'"
check "mọi dòng có nofail, noexec, uid/gid, mode 0700" "! grep '^tmpfs $HOME_K/' '$TMP/r1' | grep -v 'nofail' | grep -q . && ! grep '^tmpfs $HOME_K/' '$TMP/r1' | grep -v 'noexec,noatime,nofail,size=[0-9]*M,uid=1000,gid=1000,mode=0700 0 0\$' | grep -q ."

# Ca 2: chạy lại ra đúng nội dung cũ.
render "$TMP/r1" >"$TMP/r2"
check "idempotent: chạy lần 2 không đổi gì" "cmp -s '$TMP/r1' '$TMP/r2'"

# Ca 3: Pi đã có dòng gắn tay cho cùng điểm gắn (không dấu mốc) -> thay, không nhân đôi.
{
  cat "$TMP/base"
  echo "tmpfs $HOME_K/.cache/chromium tmpfs rw,size=100M 0 0"
  echo "tmpfs $HOME_K/.config/chromium/GPUPersistentCache tmpfs rw,size=10M 0 0"
} >"$TMP/manual"
render "$TMP/manual" >"$TMP/r3"
check "dòng gắn tay cùng điểm gắn bị thay, mỗi điểm gắn còn đúng 1 dòng" "[[ \$(grep -c ' $HOME_K/.cache/chromium ' '$TMP/r3') -eq 1 && \$(grep -c ' $HOME_K/.config/chromium/GPUPersistentCache ' '$TMP/r3') -eq 1 ]]"
check "kết quả giống ca không có dòng gắn tay" "cmp -s '$TMP/r1' '$TMP/r3'"

# Ca 4: dấu mốc mở không có dấu mốc đóng -> báo lỗi, không đoán.
{
  cat "$TMP/base"
  echo "$CHROMIUM_TMPFS_BEGIN"
  echo "/dev/sda1 /data ext4 defaults 0 2"
} >"$TMP/broken"
check "install: thiếu dấu mốc đóng thì trả lỗi" "! render '$TMP/broken' >/dev/null"
check "uninstall: thiếu dấu mốc đóng thì trả lỗi" "! strip_chromium_tmpfs_fstab '$TMP/broken' >/dev/null"

# Ca 5: uninstall gỡ khối, trả lại fstab ban đầu.
strip_chromium_tmpfs_fstab "$TMP/r1" >"$TMP/stripped"
check "uninstall gỡ khối, còn lại đúng fstab ban đầu" "cmp -s '$TMP/base' '$TMP/stripped'"

# Ca 6: cú pháp fstab (chỉ khi có findmnt). findmnt --verify đòi điểm gắn có thật, như install.sh tạo sẵn.
if command -v findmnt >/dev/null 2>&1; then
  for entry in "${CHROMIUM_TMPFS_DIRS[@]}"; do
    mkdir -p "$TMP/home/${entry%:*}"
  done
  printf 'tmpfs /tmp tmpfs rw,nosuid,nodev,size=256M 0 0\n' >"$TMP/min"
  render_chromium_tmpfs_fstab "$TMP/min" "$TMP/home" 1000 1000 "${CHROMIUM_TMPFS_DIRS[@]}" >"$TMP/r6"
  check "findmnt --verify chấp nhận fstab sinh ra" "findmnt --verify --tab-file '$TMP/r6' >/dev/null 2>&1"
else
  echo "[skip] không có findmnt (không phải Linux): bỏ qua findmnt --verify"
fi

if [[ "$fail" -ne 0 ]]; then
  echo "[FAIL] test-chromium-tmpfs.sh"
  exit 1
fi
echo "[OK] test-chromium-tmpfs.sh"
