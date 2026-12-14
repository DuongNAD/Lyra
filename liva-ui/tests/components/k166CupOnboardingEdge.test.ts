import { describe, expect, it } from "vitest";
import {
  computeInitialOnboardingStep,
  diagnoseCupNetwork,
  isLoopbackBindAddr,
  isPrivateLanBindAddr,
} from "../../src/components/dashboard/cup/cupOnboarding";
import type { CupStatus } from "../../src/components/dashboard/cup/useCup";

function makeCupStatus(overrides: Partial<CupStatus> = {}): CupStatus {
  return {
    enabled: true,
    running: true,
    connected: false,
    bindAddr: "192.168.1.42:9443",
    startupError: null,
    pairedDevices: [],
    activePairing: null,
    lastPresence: null,
    ...overrides,
  };
}

describe("K166 — cupOnboarding.ts nhánh biên (validate IP, mọi nhánh diagnoseCupNetwork và computeInitialOnboardingStep)", () => {
  it("isPrivateLanBindAddr và isLoopbackBindAddr xử lý null/undefined/rỗng và các dải địa chỉ biên", () => {
    expect(isPrivateLanBindAddr(null)).toBe(false);
    expect(isPrivateLanBindAddr(undefined)).toBe(false);
    expect(isPrivateLanBindAddr("")).toBe(false);
    expect(isPrivateLanBindAddr("   ")).toBe(false);
    expect(isPrivateLanBindAddr(" 10.0.0.5:9443 ")).toBe(true);
    expect(isPrivateLanBindAddr("172.16.0.1")).toBe(true);
    expect(isPrivateLanBindAddr("172.31.255.254:8443")).toBe(true);
    expect(isPrivateLanBindAddr("192.168.1.10:9443")).toBe(true);
    expect(isPrivateLanBindAddr("172.15.0.1:9443")).toBe(false);
    expect(isPrivateLanBindAddr("172.32.0.1:9443")).toBe(false);
    expect(isPrivateLanBindAddr("127.0.0.1:9443")).toBe(false);
    expect(isPrivateLanBindAddr("8.8.8.8:9443")).toBe(false);

    expect(isLoopbackBindAddr(null)).toBe(false);
    expect(isLoopbackBindAddr(undefined)).toBe(false);
    expect(isLoopbackBindAddr("")).toBe(false);
    expect(isLoopbackBindAddr("127.0.0.1")).toBe(true);
    expect(isLoopbackBindAddr(" 127.0.0.1:9443 ")).toBe(true);
    expect(isLoopbackBindAddr("[::1]:9443")).toBe(true);
    expect(isLoopbackBindAddr("LOCALHOST:9443")).toBe(true);
    expect(isLoopbackBindAddr("192.168.1.42:9443")).toBe(false);
  });

  it("diagnoseCupNetwork phân loại chính xác mọi nhánh lỗi startupError, chưa chạy, loopback, private LAN và fallback", () => {
    expect(diagnoseCupNetwork(null)).toMatchObject({
      kind: "unknown",
      severity: "error",
      canProceed: false,
    });

    expect(diagnoseCupNetwork(makeCupStatus({ enabled: false }))).toMatchObject({
      kind: "disabled",
      severity: "error",
      canProceed: false,
    });

    // Nhóm lỗi UAC / tường lửa
    for (const msg of [
      "Win32 ERROR_CANCELLED khi nâng quyền",
      "Người dùng đã huỷ hộp thoại UAC",
      "Không thể tạo quy tắc tường lửa Windows",
      "Firewall rule creation denied",
      "Lệnh netsh advfirewall thất bại",
    ]) {
      const d = diagnoseCupNetwork(makeCupStatus({ running: false, startupError: msg }));
      expect(d.kind).toBe("uac_cancelled");
      expect(d.severity).toBe("error");
      expect(d.canProceed).toBe(false);
    }

    // Nhóm lỗi từ chối wildcard bind
    for (const msg of [
      "Không cho phép lắng nghe 0.0.0.0:9443",
      "Chặn địa chỉ [::]:9443 theo C22",
      "Từ chối bind địa chỉ mở toàn mạng",
    ]) {
      expect(diagnoseCupNetwork(makeCupStatus({ running: false, startupError: msg })).kind).toBe(
        "wildcard_rejected",
      );
    }

    // Nhóm lỗi mạng Public
    for (const msg of [
      "Giao diện đang thuộc mạng Public",
      "Không có card nào thuộc profile Private",
      "Không tìm thấy giao diện IPv4 LAN hợp lệ",
    ]) {
      expect(diagnoseCupNetwork(makeCupStatus({ running: false, startupError: msg })).kind).toBe(
        "public_network",
      );
    }

    // Nhóm lỗi nhiều giao diện Private mơ hồ (đủ cả 3 từ khóa)
    for (const msg of [
      "Tìm thấy nhiều giao diện Private: 192.168.1.2, 10.0.0.5",
      "Hệ thống có nhiều card mạng hoạt động",
      "Ambiguous private interface detected",
    ]) {
      expect(diagnoseCupNetwork(makeCupStatus({ running: false, startupError: msg })).kind).toBe(
        "ambiguous_private",
      );
    }

    // Lỗi khởi động chung không khớp 4 nhóm đặc thù (dòng 162)
    const genericErr = diagnoseCupNetwork(
      makeCupStatus({ running: false, startupError: "Address already in use (os error 10048)" }),
    );
    expect(genericErr).toMatchObject({
      kind: "startup_error",
      severity: "error",
      detail: "Address already in use (os error 10048)",
      canProceed: false,
    });
    expect(genericErr.fixSteps.length).toBeGreaterThan(0);

    // Đã bật, không có startupError nhưng máy chủ chưa chạy (dòng 176–188)
    const notRunning = diagnoseCupNetwork(
      makeCupStatus({ enabled: true, running: false, startupError: "   " }),
    );
    expect(notRunning).toMatchObject({
      kind: "startup_error",
      severity: "error",
      headline: "Máy chủ Body Link chưa chạy.",
      canProceed: false,
    });

    // Loopback (warning nhưng canProceed = true)
    expect(
      diagnoseCupNetwork(makeCupStatus({ running: true, bindAddr: "127.0.0.1:9443" })),
    ).toMatchObject({
      kind: "loopback_only",
      severity: "warning",
      canProceed: true,
    });

    // RFC1918 Private LAN sẵn sàng
    expect(
      diagnoseCupNetwork(makeCupStatus({ running: true, bindAddr: "192.168.1.42:9443" })),
    ).toMatchObject({
      kind: "private_lan_ready",
      severity: "ok",
      fixSteps: [],
      canProceed: true,
    });

    // K172 fail-closed: bindAddr ngoài RFC1918 (vd. CGNAT) trả custom_addr + warning; bindAddr=null trả unknown + warning
    const customBind = diagnoseCupNetwork(
      makeCupStatus({ running: true, bindAddr: "100.64.0.2:9443" }),
    );
    expect(customBind).toMatchObject({
      kind: "custom_addr",
      severity: "warning",
      canProceed: false,
    });
    expect(customBind.headline).toContain("100.64.0.2:9443");

    const nullBind = diagnoseCupNetwork(makeCupStatus({ running: true, bindAddr: null }));
    expect(nullBind).toMatchObject({
      kind: "unknown",
      severity: "warning",
      canProceed: false,
    });
  });

  it("computeInitialOnboardingStep chọn đúng bước 1..4 theo trạng thái thực tế", () => {
    expect(computeInitialOnboardingStep(null)).toBe(1);
    expect(computeInitialOnboardingStep(makeCupStatus({ enabled: false }))).toBe(1);
    expect(
      computeInitialOnboardingStep(makeCupStatus({ running: false, startupError: "Port busy" })),
    ).toBe(2);
    expect(
      computeInitialOnboardingStep(
        makeCupStatus({ running: true, pairedDevices: [], connected: false }),
      ),
    ).toBe(3);
    expect(
      computeInitialOnboardingStep(
        makeCupStatus({ running: true, pairedDevices: [], connected: true }),
      ),
    ).toBe(4);
    expect(
      computeInitialOnboardingStep(
        makeCupStatus({
          running: true,
          connected: false,
          pairedDevices: [
            {
              deviceId: "cup-1",
              label: "Cốc bàn làm việc",
              pairedAt: "2026-12-13T00:00:00Z",
              lastSeenAt: null,
            },
          ],
        }),
      ),
    ).toBe(4);
  });
});
