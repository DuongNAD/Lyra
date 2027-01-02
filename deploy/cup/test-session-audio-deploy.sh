#!/usr/bin/env bash
# Kiểm tệp triển khai của helper âm thanh phiên người dùng (N89 phần 2) mà không cần Pi/systemd:
# unit user, tmpfiles.d, và việc bridge hệ thống KHÔNG bị nới ProtectHome.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fail=0
check() { # $1 mô tả, $2 lệnh kiểm
  if eval "$2"; then echo "[OK] $1"; else echo "[FAIL] $1" >&2; fail=1; fi
}
USER_UNIT="$SCRIPT_DIR/liva-cup-audio.service"
BRIDGE_UNIT="$SCRIPT_DIR/liva-cup-bridge.service"

check "unit user chạy chế độ helper" "grep -q -- '--session-audio-helper' '$USER_UNIT'"
check "unit user chỉ cho uid của user liva" "grep -q -- '--session-audio-peer-user liva' '$USER_UNIT'"
check "unit user dùng đúng socket mặc định" "grep -q -- '--session-audio-socket /run/liva-cup-audio/audio.sock' '$USER_UNIT'"
check "unit user bật theo default.target" "grep -qx 'WantedBy=default.target' '$USER_UNIT'"
check "unit user không nới quyền" "grep -qx 'NoNewPrivileges=true' '$USER_UNIT'"
# Các chỉ thị sandbox mount dựng user namespace trong systemd --user và làm SO_PEERCRED thành uid 65534.
FORBIDDEN_USER_NS_RE='^(ProtectSystem|ProtectHome|PrivateTmp|PrivateDevices|ReadWritePaths|ReadOnlyPaths|InaccessiblePaths|BindPaths|BindReadOnlyPaths|PrivateUsers|ProtectKernelTunables|ProtectControlGroups|ProtectKernelModules|ProtectProc|TemporaryFileSystem)='
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

check "unit user không dùng chỉ thị dựng user namespace" "! grep -Eq '$FORBIDDEN_USER_NS_RE' '$USER_UNIT'"

# Đối chứng âm: unit chứa ProtectSystem=strict phải bị bộ kiểm phát hiện.
cp "$USER_UNIT" "$TMP/bad-unit.service"
printf '\nProtectSystem=strict\n' >>"$TMP/bad-unit.service"
check "NC: phát hiện được unit user chứa ProtectSystem=strict" "grep -Eq '$FORBIDDEN_USER_NS_RE' '$TMP/bad-unit.service'"

out="$(sed -e 's/@KIOSK_USER@/lyra/g' "$SCRIPT_DIR/liva-cup-audio.tmpfiles.conf" | grep -v '^#')"
check "tmpfiles: thư mục 2770 thuộc user kiosk, nhóm liva" "[[ \"\$out\" == 'd /run/liva-cup-audio 2770 lyra liva -' ]]"
check "tmpfiles: không sót placeholder" "! grep -q '@KIOSK_USER@' <<<\"\$out\""

check "bridge hệ thống vẫn ProtectHome=true" "grep -qx 'ProtectHome=true' '$BRIDGE_UNIT'"
check "bridge hệ thống không bind /run/user" "! grep -Eq '(BindPaths|BindReadOnlyPaths|ReadWritePaths|InaccessiblePaths)=.*/run/user' '$BRIDGE_UNIT'"
check "bridge hệ thống không gọi chế độ helper" "! grep -q -- '--session-audio-helper' '$BRIDGE_UNIT'"

check "install.sh cài unit user và tmpfiles" "grep -q 'liva-cup-audio.service' '$SCRIPT_DIR/install.sh' && grep -q 'liva-cup-audio.tmpfiles.conf' '$SCRIPT_DIR/install.sh'"
check "uninstall.sh gỡ unit user và tmpfiles" "grep -q 'AUDIO_USER_UNIT_DEST' '$SCRIPT_DIR/uninstall.sh' && grep -q 'AUDIO_TMPFILES_DEST' '$SCRIPT_DIR/uninstall.sh'"

if command -v systemd-analyze >/dev/null 2>&1; then
  SA_XDG="${XDG_RUNTIME_DIR:-}"
  if [[ -z "$SA_XDG" || ! -d "$SA_XDG" || ! -w "$SA_XDG" ]]; then
    SA_XDG="$TMP/xdg-run"
    mkdir -p "$SA_XDG"
    chmod 0700 "$SA_XDG"
  fi
  cat >"$TMP/probe.service" <<'PROBE'
[Unit]
Description=probe
[Service]
ExecStart=/bin/true
PROBE
  if ! XDG_RUNTIME_DIR="$SA_XDG" systemd-analyze --user verify "$TMP/probe.service" >"$TMP/sa-probe.err" 2>&1; then
    echo "[skip] systemd-analyze --user verify không chạy được trong môi trường này: $(head -n 1 "$TMP/sa-probe.err")"
  else
    if XDG_RUNTIME_DIR="$SA_XDG" systemd-analyze --user verify "$USER_UNIT" 2>"$TMP/sa-verify.err"; then
      echo "[OK] systemd-analyze --user verify"
    else
      # ExecStart trỏ binary chưa cài ở máy dev: chỉ lỗi thiếu tệp thực thi được bỏ qua.
      if grep -v -e 'is not executable' -e 'No such file' "$TMP/sa-verify.err" | grep -q .; then
        echo "[FAIL] systemd-analyze --user verify" >&2; cat "$TMP/sa-verify.err" >&2; fail=1
      else
        echo "[OK] systemd-analyze --user verify (bỏ qua binary chưa cài)"
      fi
    fi
    # Đối chứng âm: service thiếu ExecStart phải bị systemd-analyze từ chối.
    cat >"$TMP/invalid.service" <<'BAD'
[Unit]
Description=invalid
[Service]
BAD
    if XDG_RUNTIME_DIR="$SA_XDG" systemd-analyze --user verify "$TMP/invalid.service" >"$TMP/sa-nc.err" 2>&1; then
      echo "[FAIL] NC: systemd-analyze --user verify không bắt được unit sai cú pháp" >&2
      fail=1
    elif grep -v -e 'is not executable' -e 'No such file' "$TMP/sa-nc.err" | grep -q .; then
      echo "[OK] NC: systemd-analyze --user verify bắt được unit sai cú pháp"
    else
      echo "[FAIL] NC: systemd-analyze --user verify báo sai lý do" >&2
      cat "$TMP/sa-nc.err" >&2
      fail=1
    fi
  fi
else
  echo "[skip] không có systemd-analyze"
fi
exit "$fail"
