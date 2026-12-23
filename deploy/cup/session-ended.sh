#!/usr/bin/env bash
# LightDM gọi script này (quyền root) khi một phiên màn hình kết thúc, qua session-cleanup-script.
# Tự đăng nhập của LightDM chỉ chạy một lần lúc bật máy: labwc sập thì cốc đứng ở màn đăng nhập mãi (gặp trên
# Pi 5 ngày 22/12/2026). Ở đây ta nhờ systemd mở lại LightDM để tự đăng nhập chạy lại.
set -u
# LightDM đang bị dừng hay mở lại (tắt máy, apt, chính dịch vụ bên dưới) thì trạng thái là "deactivating":
# không làm gì, nếu không sẽ lặp mãi.
if systemctl is-active --quiet lightdm.service; then
  systemctl --no-block start liva-cup-relogin.service || true
fi
exit 0
