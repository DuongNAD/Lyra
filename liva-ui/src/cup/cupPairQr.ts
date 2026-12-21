/**
 * cupPairQr.ts — Kiểm định URI QR ghép đôi `liva-pair://v1` & chốt an ninh camera K251
 * =====================================================================================
 * Thực thi các bất biến theo `DECISIONS.md#QD-K251-CAM-1412`:
 * - Kiểm nghiêm ngặt URI `liva-pair://v1?host=...&port=...&fp=<64-hex>&code=<6-digits>`.
 * - Kẹp trần thời lượng mở tạm camera `<= 120 000 ms` (fail-closed nếu `<= 0` hoặc NaN).
 * - Chốt fail-closed: từ chối mở camera nếu không phải `unpaired`, đã ghép đôi, mic đang tắt,
 *   hoặc nắp che camera đang đóng.
 * - Tuyệt đối không đưa mã PIN hoặc chuỗi URI thô vào thông báo lỗi / log.
 */

import type { CupBridgeConnectionStatus } from './CupTransport';

export const PAIRING_QR_SCHEME = 'liva-pair';
export const PAIRING_QR_VERSION = 'v1';
export const PAIRING_QR_MAX_RAW_LENGTH = 512;

export const PAIRING_ARM_DEFAULT_TTL_MS = 5_000;
export const PAIRING_ARM_MAX_TTL_MS = 10_000;
export const MAX_PAIRING_CAMERA_TTL_MS = 120_000;

export const PAIRING_CAMERA_SOURCES = ['wake_double_clap', 'wrist_button'] as const;
export type PairingCameraSource = (typeof PAIRING_CAMERA_SOURCES)[number];

export const PAIRING_CAMERA_CLOSE_REASONS = [
  'timeout',
  'paired',
  'mic_muted',
  'cancelled',
  'unarmed',
] as const;
export type PairingCameraCloseReason = (typeof PAIRING_CAMERA_CLOSE_REASONS)[number];

const PAIRING_CAMERA_SOURCE_SET: ReadonlySet<string> = new Set(PAIRING_CAMERA_SOURCES);
const PAIRING_CAMERA_CLOSE_REASON_SET: ReadonlySet<string> = new Set(PAIRING_CAMERA_CLOSE_REASONS);
const ALLOWED_QR_PARAMS: ReadonlySet<string> = new Set(['host', 'port', 'fp', 'code']);

const HOST_NAME_ALLOWED_RE = /^[A-Za-z0-9._-]+$/;
const IPV6_CHARS_RE = /^[0-9a-fA-F:.]+$/;
const WHITESPACE_RE = /\s/;
const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const PIN_PLAIN_RE = /^[0-9]{6}$/;
const PIN_HYPHEN_RE = /^([0-9]{3})-([0-9]{3})$/;
const PORT_DIGITS_RE = /^[0-9]{1,5}$/;
const PAIR_URI_SECRET_RE = /liva-pair:\/\/[^\s'"]+/gi;
const CODE_PARAM_SECRET_RE = /(code=)[0-9]{3}-?[0-9]{3}/gi;
const STANDALONE_PIN_RE = /\b[0-9]{3}-?[0-9]{3}\b/g;

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export interface ParsedPairingQr {
  readonly host: string;
  readonly port: number;
  readonly serverFp: string;
  readonly code: string;
}

export type PairingQrErrorCode =
  | 'empty'
  | 'too_long'
  | 'invalid_uri'
  | 'unsupported_scheme'
  | 'unsupported_version'
  | 'unexpected_param'
  | 'missing_host'
  | 'invalid_host'
  | 'missing_port'
  | 'invalid_port'
  | 'missing_fp'
  | 'invalid_fp'
  | 'missing_code'
  | 'invalid_code';

export type PairingQrParseResult =
  | { readonly ok: true; readonly value: ParsedPairingQr }
  | { readonly ok: false; readonly errorCode: PairingQrErrorCode };

export type PairingCameraGateRejection =
  | 'not_unpaired'
  | 'already_paired'
  | 'mic_muted'
  | 'shutter_closed'
  | 'invalid_ttl';

export interface PairingCameraGateInput {
  readonly connectionState: CupBridgeConnectionStatus | 'connecting' | 'disconnected' | string;
  readonly paired: boolean;
  readonly micMuted: boolean;
  readonly shutterClosed: boolean;
  readonly ttlMs: number;
}

export type PairingCameraGateResult =
  | { readonly allowed: true; readonly ttlMs: number }
  | { readonly allowed: false; readonly reason: PairingCameraGateRejection };

export function isPairingCameraSource(value: unknown): value is PairingCameraSource {
  return typeof value === 'string' && PAIRING_CAMERA_SOURCE_SET.has(value);
}

export function isPairingCameraCloseReason(value: unknown): value is PairingCameraCloseReason {
  return typeof value === 'string' && PAIRING_CAMERA_CLOSE_REASON_SET.has(value);
}

/**
 * Kẹp cứng thời lượng mở tạm camera về `[0, 120_000]` ms (fail-closed).
 * Trả `0` cho mọi giá trị không hữu hạn hoặc `<= 0`.
 */
export function clampPairingCameraTtlMs(ttlMs: number): number {
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    return 0;
  }
  return Math.min(Math.floor(ttlMs), MAX_PAIRING_CAMERA_TTL_MS);
}

/** Kẹp cứng thời lượng cửa sổ chờ vỗ tay sau từ đánh thức về `[0, 10_000]` ms. */
export function clampPairingArmTtlMs(ttlMs: number): number {
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
    return 0;
  }
  return Math.min(Math.floor(ttlMs), PAIRING_ARM_MAX_TTL_MS);
}

/**
 * Chốt fail-closed duy nhất quyết định trang Cốc có được phép mở camera ghép đôi hay không.
 * Camera luôn tắt cứng trừ khi: chưa ghép đôi (`unpaired` & `!paired`), mic không khoá,
 * nắp che camera không đóng, và `ttlMs` dương (đã kẹp trần `<= 120 000 ms`).
 */
export function evaluatePairingCameraGate(input: PairingCameraGateInput): PairingCameraGateResult {
  if (input.paired) {
    return { allowed: false, reason: 'already_paired' };
  }
  if (input.connectionState !== 'unpaired') {
    return { allowed: false, reason: 'not_unpaired' };
  }
  if (input.micMuted) {
    return { allowed: false, reason: 'mic_muted' };
  }
  if (input.shutterClosed) {
    return { allowed: false, reason: 'shutter_closed' };
  }
  const clamped = clampPairingCameraTtlMs(input.ttlMs);
  if (clamped <= 0) {
    return { allowed: false, reason: 'invalid_ttl' };
  }
  return { allowed: true, ttlMs: clamped };
}

const IPV6_HEX_GROUP_RE = /^[0-9a-fA-F]{1,4}$/;
const IPV4_OCTET_RE = /^(?:0|[1-9][0-9]{0,2})$/;

function isValidIpv4Literal(raw: string): boolean {
  const parts = raw.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!IPV4_OCTET_RE.test(part)) return false;
    const n = Number(part);
    return n >= 0 && n <= 255;
  });
}

function isValidIpv6Literal(inner: string): boolean {
  if (inner.length === 0 || !inner.includes(':') || !IPV6_CHARS_RE.test(inner)) {
    return false;
  }
  const doubleColonParts = inner.split('::');
  if (doubleColonParts.length > 2) {
    return false;
  }
  const hasCompression = doubleColonParts.length === 2;
  const leftGroups = doubleColonParts[0] ? doubleColonParts[0].split(':') : [];
  const rightGroups = hasCompression && doubleColonParts[1] ? doubleColonParts[1].split(':') : [];

  let totalGroups = 0;
  const allGroups = [...leftGroups, ...rightGroups];
  for (let i = 0; i < allGroups.length; i += 1) {
    const group = allGroups[i];
    if (group.includes('.')) {
      if (i !== allGroups.length - 1 || !isValidIpv4Literal(group)) {
        return false;
      }
      totalGroups += 2;
    } else if (IPV6_HEX_GROUP_RE.test(group)) {
      totalGroups += 1;
    } else {
      return false;
    }
  }
  return hasCompression ? totalGroups < 8 : totalGroups === 8;
}

/** Kiểm định host IP/hostname máy chạy LIVA (khớp `crates/liva-body-link/src/pairing.rs` & `scripts/cup-pair.mjs`). */
export function normalizePairingHost(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const host = raw.trim();
  if (host.length === 0 || host.length > 253) return null;
  if (hasControlChar(host) || WHITESPACE_RE.test(host)) return null;
  if (
    host.includes('://') ||
    host.includes('/') ||
    host.includes('@') ||
    host.includes('?') ||
    host.includes('#') ||
    host.includes('..') ||
    host.startsWith('-')
  ) {
    return null;
  }
  if (host.startsWith('[') || host.endsWith(']')) {
    if (!host.startsWith('[') || !host.endsWith(']')) return null;
    const inner = host.slice(1, -1);
    return isValidIpv6Literal(inner) ? `[${inner}]` : null;
  }
  if (host.includes(':')) {
    return isValidIpv6Literal(host) ? `[${host}]` : null;
  }
  if (!HOST_NAME_ALLOWED_RE.test(host)) return null;
  return host;
}

/** Kiểm định cổng TCP `1..=65535`. */
export function parsePairingPort(raw: string | number): number | null {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 1 && raw <= 65535 ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!PORT_DIGITS_RE.test(trimmed)) return null;
  const port = Number(trimmed);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

/** Kiểm định vân tay chứng chỉ SHA-256 đúng 64 ký tự hex và chuẩn hoá về chữ thường. */
export function normalizePairingFingerprint(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!HEX_64_RE.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

/** Chuẩn hoá mã PIN 6 chữ số (`XXXXXX` hoặc `XXX-XXX`) về 6 chữ số ASCII. */
export function normalizePairingCode(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (PIN_PLAIN_RE.test(trimmed)) {
    return trimmed;
  }
  const hyphen = PIN_HYPHEN_RE.exec(trimmed);
  if (hyphen) {
    return `${hyphen[1]}${hyphen[2]}`;
  }
  return null;
}

/**
 * Phân tích và kiểm định nghiêm ngặt chuỗi QR `liva-pair://v1?host=...&port=...&fp=...&code=...`.
 * Không bao giờ phản hồi lại mã PIN hay chuỗi URI thô trong kết quả lỗi.
 */
export function parsePairingQrUri(raw: string): PairingQrParseResult {
  if (typeof raw !== 'string') {
    return { ok: false, errorCode: 'empty' };
  }
  if (hasControlChar(raw)) {
    return { ok: false, errorCode: 'invalid_uri' };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, errorCode: 'empty' };
  }
  if (trimmed.length > PAIRING_QR_MAX_RAW_LENGTH) {
    return { ok: false, errorCode: 'too_long' };
  }
  if (WHITESPACE_RE.test(trimmed)) {
    return { ok: false, errorCode: 'invalid_uri' };
  }

  const schemeSep = trimmed.indexOf('://');
  if (schemeSep <= 0) {
    return { ok: false, errorCode: 'unsupported_scheme' };
  }
  const scheme = trimmed.slice(0, schemeSep).toLowerCase();
  if (scheme !== PAIRING_QR_SCHEME) {
    return { ok: false, errorCode: 'unsupported_scheme' };
  }

  const rest = trimmed.slice(schemeSep + 3);
  if (rest.includes('#')) {
    return { ok: false, errorCode: 'invalid_uri' };
  }

  const queryIndex = rest.indexOf('?');
  if (queryIndex < 0) {
    return { ok: false, errorCode: 'invalid_uri' };
  }

  const authorityAndPath = rest.slice(0, queryIndex);
  const queryStr = rest.slice(queryIndex + 1);
  if (authorityAndPath.includes('@')) {
    return { ok: false, errorCode: 'invalid_uri' };
  }

  const normalizedAuthority = authorityAndPath.endsWith('/')
    ? authorityAndPath.slice(0, -1)
    : authorityAndPath;
  if (normalizedAuthority.toLowerCase() !== PAIRING_QR_VERSION) {
    return { ok: false, errorCode: 'unsupported_version' };
  }

  if (queryStr.length === 0) {
    return { ok: false, errorCode: 'invalid_uri' };
  }

  const seen = new Map<string, string>();
  const segments = queryStr.split('&');
  for (const segment of segments) {
    if (segment.length === 0) {
      return { ok: false, errorCode: 'invalid_uri' };
    }
    const eqIndex = segment.indexOf('=');
    if (eqIndex <= 0) {
      return { ok: false, errorCode: 'invalid_uri' };
    }
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(segment.slice(0, eqIndex));
      value = decodeURIComponent(segment.slice(eqIndex + 1));
    } catch {
      return { ok: false, errorCode: 'invalid_uri' };
    }
    if (!ALLOWED_QR_PARAMS.has(key)) {
      return { ok: false, errorCode: 'unexpected_param' };
    }
    if (seen.has(key)) {
      return { ok: false, errorCode: 'invalid_uri' };
    }
    seen.set(key, value);
  }

  const rawHost = seen.get('host');
  if (rawHost === undefined || rawHost.trim().length === 0) {
    return { ok: false, errorCode: 'missing_host' };
  }
  const host = normalizePairingHost(rawHost);
  if (!host) {
    return { ok: false, errorCode: 'invalid_host' };
  }

  const rawPort = seen.get('port');
  if (rawPort === undefined || rawPort.trim().length === 0) {
    return { ok: false, errorCode: 'missing_port' };
  }
  const port = parsePairingPort(rawPort);
  if (port === null) {
    return { ok: false, errorCode: 'invalid_port' };
  }

  const rawFp = seen.get('fp');
  if (rawFp === undefined || rawFp.trim().length === 0) {
    return { ok: false, errorCode: 'missing_fp' };
  }
  const serverFp = normalizePairingFingerprint(rawFp);
  if (!serverFp) {
    return { ok: false, errorCode: 'invalid_fp' };
  }

  const rawCode = seen.get('code');
  if (rawCode === undefined || rawCode.trim().length === 0) {
    return { ok: false, errorCode: 'missing_code' };
  }
  const code = normalizePairingCode(rawCode);
  if (!code) {
    return { ok: false, errorCode: 'invalid_code' };
  }

  return {
    ok: true,
    value: {
      host,
      port,
      serverFp,
      code,
    },
  };
}

/**
 * Che mọi chuỗi bí mật ghép đôi (URI `liva-pair://...`, tham số `code=...`, mã PIN 6 số)
 * trước khi ghi log hoặc hiển thị thông báo lỗi.
 */
export function redactPairingSecrets(
  text: string,
  extraSecrets: ReadonlyArray<string | null | undefined> = [],
): string {
  let out = String(text ?? '');
  out = out.replace(PAIR_URI_SECRET_RE, '[REDACTED_PAIR_URI]');
  out = out.replace(CODE_PARAM_SECRET_RE, '$1[REDACTED]');
  out = out.replace(STANDALONE_PIN_RE, '[REDACTED]');

  const expanded = new Set<string>();
  for (const item of extraSecrets) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length >= 4) {
      expanded.add(trimmed);
    }
    if (PIN_PLAIN_RE.test(trimmed)) {
      expanded.add(`${trimmed.slice(0, 3)}-${trimmed.slice(3)}`);
    }
    const hyphen = PIN_HYPHEN_RE.exec(trimmed);
    if (hyphen) {
      expanded.add(`${hyphen[1]}${hyphen[2]}`);
    }
  }
  for (const secret of expanded) {
    out = out.split(secret).join('[REDACTED]');
  }
  return out;
}
