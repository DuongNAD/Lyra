/**
 * Pure 5-step onboarding state and C22 network diagnostic logic for LIVA Cup (D26).
 *
 * Stacked on PR #69 (`useCup.ts`) and PR #72 (`liva-native-core/src/cup/win_net.rs`).
 * Classifies `cup:status` (`enabled`, `running`, `bindAddr`, `startupError`) into
 * actionable diagnostic states so each onboarding step displays exact errors and fixes.
 */

import type { CupStatus } from './useCup';
import { useI18n } from '../../../composables/useI18n';

export type CupOnboardingStep = 1 | 2 | 3 | 4 | 5;

export type CupNetworkKind =
  | 'unknown'
  | 'disabled'
  | 'private_lan_ready'
  | 'loopback_only'
  | 'custom_addr'
  | 'public_network'
  | 'uac_cancelled'
  | 'wildcard_rejected'
  | 'ambiguous_private'
  | 'startup_error';

export type DiagnosticSeverity = 'ok' | 'warning' | 'error';

export interface CupNetworkDiagnostic {
  kind: CupNetworkKind;
  severity: DiagnosticSeverity;
  headline: string;
  detail: string;
  fixSteps: string[];
  canProceed: boolean;
}

const IPV4_OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';

const RFC1918_IPV4_RE = new RegExp(
  `^(?:10\\.${IPV4_OCTET}\\.${IPV4_OCTET}\\.${IPV4_OCTET}|172\\.(?:1[6-9]|2\\d|3[0-1])\\.${IPV4_OCTET}\\.${IPV4_OCTET}|192\\.168\\.${IPV4_OCTET}\\.${IPV4_OCTET})(?::(\\d{1,5}))?$`,
);

const LOOPBACK_RE = /^(?:127\.0\.0\.1|\[::1\]|localhost)(?::(\d{1,5}))?$/i;

const WILDCARD_RE = /^(?:0\.0\.0\.0|\[::\]|::)(?::(\d{1,5}))?$/;

function isValidOptionalPort(portStr: string | undefined): boolean {
  if (portStr === undefined) return true;
  const port = Number(portStr);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function isPrivateLanBindAddr(bindAddr: string | null | undefined): boolean {
  if (!bindAddr) return false;
  const match = RFC1918_IPV4_RE.exec(bindAddr.trim());
  return Boolean(match && isValidOptionalPort(match[1]));
}

export function isLoopbackBindAddr(bindAddr: string | null | undefined): boolean {
  if (!bindAddr) return false;
  const match = LOOPBACK_RE.exec(bindAddr.trim());
  return Boolean(match && isValidOptionalPort(match[1]));
}

export function isWildcardBindAddr(bindAddr: string | null | undefined): boolean {
  if (!bindAddr) return false;
  const match = WILDCARD_RE.exec(bindAddr.trim());
  return Boolean(match && isValidOptionalPort(match[1]));
}

export type CupDiagTranslateFn = (key: string, params?: Record<string, string | number>) => string;

/**
 * Classifies C22 Windows network / firewall status from `CupStatus`.
 */
export function diagnoseCupNetwork(
  status: CupStatus | null,
  translate?: CupDiagTranslateFn,
): CupNetworkDiagnostic {
  if (!status) {
    return {
      kind: 'unknown',
      severity: 'error',
      headline: 'Chưa đọc được trạng thái mạng Body Link từ lõi.',
      detail: 'Không nhận được phản hồi cup:status từ LIVA Core.',
      fixSteps: [
        'Đảm bảo LIVA Core đang chạy ở nền.',
        'Nhấn "Kiểm tra lại" để đọc trạng thái mới nhất.',
      ],
      canProceed: false,
    };
  }

  if (!status.enabled) {
    return {
      kind: 'disabled',
      severity: 'error',
      headline: 'Tính năng Cốc đang tắt — chưa thể kiểm tra mạng LAN.',
      detail: 'Hãy hoàn tất Bước 1 để bật máy chủ Body Link trước.',
      fixSteps: [
        'Đặt LIVA_CUP_ENABLE=true và LIVA_CUP_BIND=lan:9443.',
        'Khởi động lại Lyra rồi quay lại kiểm tra mạng.',
      ],
      canProceed: false,
    };
  }

  const errRaw = (status.startupError ?? '').trim();
  const errLower = errRaw.toLowerCase();

  if (errRaw) {
    if (
      errLower.includes('error_cancelled') ||
      errLower.includes('uac') ||
      errLower.includes('tường lửa') ||
      errLower.includes('firewall') ||
      errLower.includes('netsh')
    ) {
      return {
        kind: 'uac_cancelled',
        severity: 'error',
        headline: 'Chưa cấp quy tắc Windows Firewall cho mạng Private (UAC bị huỷ hoặc thiếu quyền).',
        detail: errRaw,
        fixSteps: [
          'Bật lại tính năng Cốc và bấm "Yes" khi hộp thoại UAC hỏi tạo quy tắc "LIVA Body Link (Private LAN)" (chỉ profile=private, remoteip=localsubnet, edge=no).',
          'Hoặc mở PowerShell/Terminal bằng quyền Administrator để chạy lệnh netsh được lõi gợi ý, sau đó nhấn "Kiểm tra lại".',
        ],
        canProceed: false,
      };
    }

    if (
      errLower.includes('0.0.0.0') ||
      errLower.includes('[::]') ||
      errLower.includes('từ chối bind')
    ) {
      return {
        kind: 'wildcard_rejected',
        severity: 'error',
        headline: 'Địa chỉ bind 0.0.0.0 bị chặn theo chính sách an toàn Private-only (C22).',
        detail: errRaw,
        fixSteps: [
          'Đổi LIVA_CUP_BIND thành lan:9443 (tự chọn card Wi-Fi Private) hoặc IP LAN Private cụ thể (VD: 192.168.1.42:9443).',
          'Khởi động lại Lyra và nhấn "Kiểm tra lại".',
        ],
        canProceed: false,
      };
    }

    if (
      errLower.includes('public') ||
      errLower.includes('profile private') ||
      errLower.includes('không tìm thấy giao diện ipv4 lan')
    ) {
      return {
        kind: 'public_network',
        severity: 'error',
        headline: 'Mạng Wi-Fi hiện tại đang ở chế độ Public — LIVA từ chối mở cổng LAN.',
        detail: errRaw,
        fixSteps: [
          'Mở Windows Settings → Network & internet → Wi-Fi (hoặc Ethernet).',
          'Chọn mạng Wi-Fi gia đình đang kết nối.',
          'Ở mục "Network profile type", đổi từ Public sang Private network.',
          'Khởi động lại Lyra rồi nhấn "Kiểm tra lại".',
        ],
        canProceed: false,
      };
    }

    if (
      errLower.includes('nhiều giao diện') ||
      errLower.includes('nhiều card') ||
      errLower.includes('ambiguous')
    ) {
      return {
        kind: 'ambiguous_private',
        severity: 'error',
        headline: 'Phát hiện nhiều giao diện mạng Private cùng hoạt động.',
        detail: errRaw,
        fixSteps: [
          'Xem danh sách IP trong thông báo lỗi và chọn đúng IP cùng mạng Wi-Fi với Cốc.',
          'Đặt LIVA_CUP_BIND=<ip-lan-cua-ban>:9443 rồi khởi động lại Lyra.',
        ],
        canProceed: false,
      };
    }

    return {
      kind: 'startup_error',
      severity: 'error',
      headline: 'Máy chủ Body Link gặp lỗi khởi động mạng.',
      detail: errRaw,
      fixSteps: [
        'Kiểm tra cổng TCP 9443 không bị ứng dụng khác chiếm.',
        'Đảm bảo LIVA_CUP_BIND=lan:9443 và mạng Wi-Fi đang ở chế độ Private.',
        'Khởi động lại Lyra rồi nhấn "Kiểm tra lại".',
      ],
      canProceed: false,
    };
  }

  if (!status.running) {
    return {
      kind: 'startup_error',
      severity: 'error',
      headline: 'Máy chủ Body Link chưa chạy.',
      detail: 'Tính năng Cốc đã bật nhưng máy chủ chưa lắng nghe kết nối.',
      fixSteps: [
        'Khởi động lại Lyra để khởi tạo máy chủ Body Link.',
        'Nhấn "Kiểm tra lại" sau khi lõi sẵn sàng.',
      ],
      canProceed: false,
    };
  }

  if (isLoopbackBindAddr(status.bindAddr)) {
    return {
      kind: 'loopback_only',
      severity: 'warning',
      headline: `Đang chỉ lắng nghe nội bộ (${status.bindAddr}) — Cốc qua Wi-Fi chưa nối được.`,
      detail:
        'Chế độ mặc định 127.0.0.1 chỉ dùng để thử mô phỏng trên cùng máy tính. Để kết nối Cốc thật qua Wi-Fi nhà, cần chế độ LAN Private.',
      fixSteps: [
        'Đổi mạng Wi-Fi nhà sang chế độ Private trong Windows Settings → Network & internet → Wi-Fi → Network profile type.',
        'Đặt LIVA_CUP_BIND=lan:9443 rồi khởi động lại Lyra để mở cổng chỉ trên mạng LAN Private.',
      ],
      canProceed: true,
    };
  }

  if (isPrivateLanBindAddr(status.bindAddr)) {
    return {
      kind: 'private_lan_ready',
      severity: 'ok',
      headline: `Mạng LAN Private đã sẵn sàng (${status.bindAddr}).`,
      detail:
        'Máy chủ Body Link đang lắng nghe trên địa chỉ LAN Private và được bảo vệ bằng TLS 1.3 + quy tắc tường lửa Private.',
      fixSteps: [],
      canProceed: true,
    };
  }

  const t: CupDiagTranslateFn = translate ?? useI18n().t;
  const trimmedAddr = (status.bindAddr ?? '').trim();

  if (!trimmedAddr) {
    return {
      kind: 'unknown',
      severity: 'warning',
      headline: t('cup_diag_missing_addr_headline'),
      detail: t('cup_diag_missing_addr_detail'),
      fixSteps: [
        t('cup_diag_missing_addr_fix1'),
        t('cup_diag_missing_addr_fix2'),
      ],
      canProceed: false,
    };
  }

  if (isWildcardBindAddr(trimmedAddr)) {
    return {
      kind: 'custom_addr',
      severity: 'warning',
      headline: t('cup_diag_wildcard_headline', { addr: trimmedAddr }),
      detail: t('cup_diag_wildcard_detail'),
      fixSteps: [
        t('cup_diag_wildcard_fix1'),
        t('cup_diag_wildcard_fix2'),
      ],
      canProceed: false,
    };
  }

  return {
    kind: 'custom_addr',
    severity: 'warning',
    headline: t('cup_diag_custom_addr_headline', { addr: trimmedAddr }),
    detail: t('cup_diag_custom_addr_detail'),
    fixSteps: [
      t('cup_diag_custom_addr_fix1'),
      t('cup_diag_custom_addr_fix2'),
    ],
    canProceed: false,
  };
}

/**
 * Picks the natural starting step of the onboarding wizard based on live `CupStatus`.
 */
export function computeInitialOnboardingStep(status: CupStatus | null): CupOnboardingStep {
  if (!status || !status.enabled) return 1;
  const net = diagnoseCupNetwork(status);
  if (net.severity === 'error') return 2;
  if (status.pairedDevices.length === 0 && !status.connected) return 3;
  return 4;
}
