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
  const t: CupDiagTranslateFn = translate ?? useI18n().t;

  if (!status) {
    return {
      kind: 'unknown',
      severity: 'error',
      headline: t('cup_diag_unknown_headline'),
      detail: t('cup_diag_unknown_detail'),
      fixSteps: [
        t('cup_diag_unknown_fix1'),
        t('cup_diag_unknown_fix2'),
      ],
      canProceed: false,
    };
  }

  if (!status.enabled) {
    return {
      kind: 'disabled',
      severity: 'error',
      headline: t('cup_diag_disabled_headline'),
      detail: t('cup_diag_disabled_detail'),
      fixSteps: [
        t('cup_diag_disabled_fix1'),
        t('cup_diag_disabled_fix2'),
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
        headline: t('cup_diag_uac_headline'),
        detail: errRaw,
        fixSteps: [
          t('cup_diag_uac_fix1'),
          t('cup_diag_uac_fix2'),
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
        headline: t('cup_diag_wildcard_rej_headline'),
        detail: errRaw,
        fixSteps: [
          t('cup_diag_wildcard_rej_fix1'),
          t('cup_diag_wildcard_rej_fix2'),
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
        headline: t('cup_diag_public_headline'),
        detail: errRaw,
        fixSteps: [
          t('cup_diag_public_fix1'),
          t('cup_diag_public_fix2'),
          t('cup_diag_public_fix3'),
          t('cup_diag_public_fix4'),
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
        headline: t('cup_diag_ambiguous_headline'),
        detail: errRaw,
        fixSteps: [
          t('cup_diag_ambiguous_fix1'),
          t('cup_diag_ambiguous_fix2'),
        ],
        canProceed: false,
      };
    }

    return {
      kind: 'startup_error',
      severity: 'error',
      headline: t('cup_diag_startup_headline'),
      detail: errRaw,
      fixSteps: [
        t('cup_diag_startup_fix1'),
        t('cup_diag_startup_fix2'),
        t('cup_diag_startup_fix3'),
      ],
      canProceed: false,
    };
  }

  if (!status.running) {
    return {
      kind: 'startup_error',
      severity: 'error',
      headline: t('cup_diag_not_running_headline'),
      detail: t('cup_diag_not_running_detail'),
      fixSteps: [
        t('cup_diag_not_running_fix1'),
        t('cup_diag_not_running_fix2'),
      ],
      canProceed: false,
    };
  }

  if (isLoopbackBindAddr(status.bindAddr)) {
    return {
      kind: 'loopback_only',
      severity: 'warning',
      headline: t('cup_diag_loopback_headline', { addr: status.bindAddr ?? '' }),
      detail: t('cup_diag_loopback_detail'),
      fixSteps: [
        t('cup_diag_loopback_fix1'),
        t('cup_diag_loopback_fix2'),
      ],
      canProceed: true,
    };
  }

  if (isPrivateLanBindAddr(status.bindAddr)) {
    return {
      kind: 'private_lan_ready',
      severity: 'ok',
      headline: t('cup_diag_private_ready_headline', { addr: status.bindAddr ?? '' }),
      detail: t('cup_diag_private_ready_detail'),
      fixSteps: [],
      canProceed: true,
    };
  }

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
