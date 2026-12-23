/**
 * cupBridgeReconnect.ts — Tự nối lại WebSocket cầu nối cục bộ & làm mới token từ `/cup.html` (KA85 / N84)
 * ======================================================================================================
 * Theo `R13-3` (tài liệu 24) và `B6`:
 * - Bridge sinh token 32 byte ngẫu nhiên (64 ký tự hex) mỗi lần khởi động và chèn vào đúng một
 *   thẻ `<meta name="liva-cup-token" content="...">` trong `/cup.html`.
 * - Khi kết nối WebSocket đóng (ví dụ mất mạng cục bộ hoặc bridge khởi động lại đổi token):
 *   1. Thử nối lại với backoff nhanh có trần rồi chuyển sang thử thưa (không tự reload trang).
 *   2. Luôn giữ tối đa một vòng thử tại một thời điểm (không sinh timer trùng khi đóng lặp).
 *   3. Khi cần làm mới token: `fetch('/cup.html', { cache: 'no-store', redirect: 'error' })`,
 *      giới hạn kích thước đọc, không gắn HTML vào DOM, chỉ chấp nhận **đúng một** thẻ meta
 *      `<meta name="liva-cup-token">` mang 64 ký tự hex.
 *   4. Dựng transport mới theo thế hệ (`generation`), bỏ hoàn toàn sự kiện của thế hệ cũ.
 *   5. Không bao giờ ghi token vào log hay thông báo lỗi, và không tự mở mic / chế độ nói.
 */

import type { BodyLinkEnvelope } from './bodyLinkCodec';
import {
  CUP_SESSION_TOKEN_META_NAME,
  type CupConnectionState,
  type CupControlInbound,
  type CupTransport,
  type Unsubscribe,
} from './CupTransport';

export const CUP_TOKEN_PAGE_PATH = '/cup.html';
export const CUP_TOKEN_PAGE_MAX_BYTES = 256 * 1024;
export const CUP_TOKEN_FETCH_TIMEOUT_MS = 10_000;
export const CUP_DEFAULT_FAST_BACKOFF_MS: readonly number[] = [500, 1000, 2000, 4000, 8000];
export const CUP_DEFAULT_SLOW_BACKOFF_MS = 30_000;

const CUP_TOKEN_HEX_RE = /^[0-9a-f]{64}$/i;
const META_NAME_TOKEN_LOWER = CUP_SESSION_TOKEN_META_NAME.toLowerCase();

export interface FetchCupSessionTokenOptions {
  /** Đường dẫn lấy lại HTML chứa thẻ meta token (mặc định `/cup.html` cùng nguồn). */
  url?: string;
  /** Giới hạn kích thước đọc theo byte (mặc định 256 KiB). */
  maxBytes?: number;
  /** Tiêm hàm `fetch` khi test. */
  fetchImpl?: typeof fetch;
  /** Tín hiệu huỷ khi controller bị dispose. */
  signal?: AbortSignal;
  /** Thời hạn tối đa (ms) cho cả pha fetch lẫn đọc thân `/cup.html` (mặc định 10 000 ms). */
  timeoutMs?: number;
}

export interface CupBridgeReconnectOptions {
  initialTransport: CupTransport;
  initialToken: string;
  /** Bật vòng tự nối lại (chỉ bật cho `WebSocketCupTransport` thật, không bật cho mock/injected). */
  autoReconnect: boolean;
  /** Tạo transport mới khi token thay đổi. */
  createTransport: (token: string) => CupTransport;
  /** Tải token mới từ `/cup.html`. */
  refreshToken: (signal?: AbortSignal) => Promise<string>;
  fastBackoffMs?: readonly number[];
  slowBackoffMs?: number;
  onEnvelope: (envelope: BodyLinkEnvelope) => void;
  onControl: (message: CupControlInbound) => void;
  onStateChange: (state: CupConnectionState) => void;
  onError: (error: Error) => void;
  onConnected?: (transport: CupTransport) => void;
  onConnectFailed?: (error: Error) => void;
  onTransportReplaced?: (next: CupTransport) => void;
  onWarn?: (message: string) => void;
}

export interface CupBridgeReconnectController {
  start(): Promise<void>;
  dispose(): void;
  getTransport(): CupTransport;
  getGeneration(): number;
  isRetryScheduled(): boolean;
}

function validateSameOriginTokenUrl(rawUrl: string): string {
  // Chặn ký tự điều khiển (tab/CR/LF/NUL) và dấu '\' trên chuỗi gốc trước khi trim:
  // trình phân giải URL của trình duyệt bỏ tab/LF và coi '\' như '/' (ví dụ '/\evil.example/cup.html'
  // hay '/\t/evil.example/cup.html' thực chất là '//evil.example/...', tức khác nguồn).
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(rawUrl)) {
    throw new Error('Từ chối URL chứa ký tự điều khiển hoặc dấu gạch chéo ngược khi lấy lại token');
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw new Error('Đường dẫn lấy lại token rỗng');
  }
  if (trimmed.startsWith('//')) {
    throw new Error('Từ chối URL protocol-relative khi lấy lại token');
  }
  const pageOrigin = globalThis.location?.origin;
  const hasPageOrigin = typeof pageOrigin === 'string' && pageOrigin !== 'null' && pageOrigin !== '';
  if (trimmed.startsWith('/')) {
    const base = new URL(hasPageOrigin ? pageOrigin : 'http://127.0.0.1');
    let parsed: URL;
    try {
      parsed = new URL(trimmed, base);
    } catch {
      throw new Error('Đường dẫn lấy lại token không hợp lệ');
    }
    if (parsed.origin !== base.origin || parsed.username !== '' || parsed.password !== '') {
      throw new Error('Từ chối lấy lại token khác nguồn (cross-origin)');
    }
    return trimmed;
  }
  if (hasPageOrigin) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error('Đường dẫn lấy lại token không hợp lệ');
    }
    if (parsed.origin !== pageOrigin || parsed.username !== '' || parsed.password !== '') {
      throw new Error('Từ chối lấy lại token khác nguồn (cross-origin)');
    }
    return parsed.toString();
  }
  throw new Error('Chỉ cho phép đường dẫn cùng nguồn khi lấy lại token');
}

function parseMetaAttributes(tagBody: string): Array<{ name: string; value: string }> {
  const attrs: Array<{ name: string; value: string }> = [];
  let i = 0;
  const len = tagBody.length;
  while (i < len) {
    while (i < len && /\s/.test(tagBody[i])) i += 1;
    if (i >= len || tagBody[i] === '/') break;
    const nameStart = i;
    while (i < len && /[^\s=/>]/.test(tagBody[i])) i += 1;
    const attrName = tagBody.slice(nameStart, i).toLowerCase();
    if (!attrName) {
      i += 1;
      continue;
    }
    while (i < len && /\s/.test(tagBody[i])) i += 1;
    if (tagBody[i] !== '=') {
      attrs.push({ name: attrName, value: '' });
      continue;
    }
    i += 1; // bỏ '='
    while (i < len && /\s/.test(tagBody[i])) i += 1;
    if (i >= len) {
      attrs.push({ name: attrName, value: '' });
      break;
    }
    let value: string;
    const quote = tagBody[i];
    if (quote === '"' || quote === "'") {
      i += 1;
      const valStart = i;
      while (i < len && tagBody[i] !== quote) i += 1;
      value = tagBody.slice(valStart, i);
      if (i < len) i += 1;
    } else {
      const valStart = i;
      while (i < len && /[^\s>]/.test(tagBody[i])) i += 1;
      value = tagBody.slice(valStart, i);
    }
    attrs.push({ name: attrName, value });
  }
  return attrs;
}

/**
 * Tách token phiên từ HTML `/cup.html` thuần văn bản (KHÔNG gắn HTML vào DOM).
 * Fail-closed:
 * - Bắt buộc có **đúng một** thẻ `<meta name="liva-cup-token">`.
 * - Bắt buộc đúng một thuộc tính `content` và khớp đúng 64 ký tự hex (`[0-9a-f]{64}`).
 * - Không bao giờ chèn giá trị token vào thông báo lỗi.
 */
export function extractCupSessionTokenFromHtml(html: string): string {
  const lower = html.toLowerCase();
  const matchedTags: Array<Array<{ name: string; value: string }>> = [];
  let cursor = 0;

  while (cursor < lower.length) {
    const start = lower.indexOf('<meta', cursor);
    if (start === -1) break;
    const afterKeyword = start + 5;
    if (afterKeyword < lower.length && !/[\s/>]/.test(lower[afterKeyword])) {
      cursor = afterKeyword;
      continue;
    }

    // Tìm dấu '>' kết thúc thẻ, tôn trọng dấu nháy đơn/kép để không cắt nhầm.
    let i = afterKeyword;
    let quote: string | null = null;
    while (i < lower.length) {
      const ch = lower[i];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      i += 1;
    }

    if (i >= lower.length) {
      if (lower.slice(start).includes(META_NAME_TOKEN_LOWER)) {
        throw new Error('Thẻ meta liva-cup-token trong /cup.html không hoàn chỉnh');
      }
      break;
    }

    const rawBody = html.slice(afterKeyword, i);
    const rawBodyLower = rawBody.toLowerCase();
    const attrs = parseMetaAttributes(rawBody);
    const hasTokenName = attrs.some(
      (a) => a.name === 'name' && a.value.trim().toLowerCase() === META_NAME_TOKEN_LOWER,
    );
    if (hasTokenName || rawBodyLower.includes(META_NAME_TOKEN_LOWER)) {
      matchedTags.push(attrs);
    }
    cursor = i + 1;
  }

  if (matchedTags.length === 0) {
    throw new Error('Không tìm thấy thẻ meta liva-cup-token trong /cup.html');
  }
  if (matchedTags.length > 1) {
    throw new Error('Phát hiện nhiều hơn một thẻ meta liva-cup-token trong /cup.html');
  }

  const attrs = matchedTags[0];
  const nameAttrs = attrs.filter((a) => a.name === 'name');
  if (nameAttrs.length !== 1 || nameAttrs[0].value.trim().toLowerCase() !== META_NAME_TOKEN_LOWER) {
    throw new Error('Cấu trúc thuộc tính name của thẻ meta liva-cup-token không hợp lệ');
  }

  const contentAttrs = attrs.filter((a) => a.name === 'content');
  if (contentAttrs.length !== 1) {
    throw new Error('Thẻ meta liva-cup-token phải có đúng một thuộc tính content');
  }

  const token = contentAttrs[0].value.trim();
  if (!CUP_TOKEN_HEX_RE.test(token)) {
    throw new Error('Token phiên trong /cup.html không đúng định dạng 64 ký tự hex');
  }
  return token;
}

/**
 * Tải lại `/cup.html` cùng nguồn với `cache: 'no-store'`, `redirect: 'error'` và giới hạn byte.
 * Tuyệt đối không ghi nội dung trang hay token vào thông báo lỗi.
 */
export async function fetchCupSessionToken(
  options: FetchCupSessionTokenOptions = {},
): Promise<string> {
  const url = validateSameOriginTokenUrl(options.url ?? CUP_TOKEN_PAGE_PATH);
  const maxBytes = options.maxBytes ?? CUP_TOKEN_PAGE_MAX_BYTES;
  const timeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : CUP_TOKEN_FETCH_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('Trình duyệt không hỗ trợ fetch để làm mới token phiên');
  }

  const externalSignal = options.signal;
  if (externalSignal?.aborted) {
    throw new Error('Yêu cầu làm mới token phiên đã bị huỷ');
  }

  const internalController = typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false;
  let rejectAbort!: (err: Error) => void;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  // Gắn handler no-op để tránh UnhandledRejection nếu tác vụ chính kết thúc trước khi huỷ.
  void abortPromise.catch(() => {});

  const onExternalAbort = () => {
    const err = new Error('Yêu cầu làm mới token phiên đã bị huỷ');
    internalController?.abort(err);
    rejectAbort(err);
  };
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  const timeoutId = setTimeout(() => {
    timedOut = true;
    const err = new Error(`Quá thời gian làm mới token phiên từ /cup.html (${timeoutMs} ms)`);
    internalController?.abort(err);
    rejectAbort(err);
  }, timeoutMs);

  const raceAbort = <T>(p: Promise<T>): Promise<T> => Promise.race([p, abortPromise]);

  try {
    const response = await raceAbort(
      fetchImpl(url, {
        method: 'GET',
        cache: 'no-store',
        redirect: 'error',
        credentials: 'same-origin',
        signal: internalController?.signal ?? externalSignal,
      }),
    );

    if (response.redirected) {
      throw new Error('Từ chối phản hồi /cup.html bị chuyển hướng');
    }
    if (!response.ok) {
      throw new Error(`Không tải được /cup.html (HTTP ${response.status})`);
    }

    const contentLengthHeader = response.headers?.get?.('content-length');
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new Error('Phản hồi /cup.html vượt quá giới hạn kích thước cho phép');
      }
    }

    let html: string;
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await raceAbort(reader.read());
          if (done) break;
          if (!value) continue;
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            void reader.cancel().catch(() => {});
            throw new Error('Phản hồi /cup.html vượt quá giới hạn kích thước cho phép');
          }
          chunks.push(value);
        }
      } catch (err) {
        void reader.cancel().catch(() => {});
        throw err;
      } finally {
        reader.releaseLock?.();
      }
      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      html = new TextDecoder().decode(merged);
    } else {
      html = await raceAbort(response.text());
      const byteLen = new TextEncoder().encode(html).byteLength;
      if (byteLen > maxBytes) {
        throw new Error('Phản hồi /cup.html vượt quá giới hạn kích thước cho phép');
      }
    }

    return extractCupSessionTokenFromHtml(html);
  } catch (err) {
    if (timedOut) {
      throw new Error(`Quá thời gian làm mới token phiên từ /cup.html (${timeoutMs} ms)`, {
        cause: err,
      });
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

/** Tính độ trễ thử lại: backoff nhanh có trần rồi giữ nhịp thử thưa. */
export function computeCupReconnectDelayMs(
  attempt: number,
  fastBackoffMs: readonly number[] = CUP_DEFAULT_FAST_BACKOFF_MS,
  slowBackoffMs: number = CUP_DEFAULT_SLOW_BACKOFF_MS,
): number {
  const safeAttempt = Math.max(0, Math.floor(attempt));
  if (safeAttempt < fastBackoffMs.length) {
    return fastBackoffMs[safeAttempt];
  }
  return slowBackoffMs;
}

function sanitizeErrorMessage(err: unknown, currentToken: string): Error {
  const raw = err instanceof Error ? err.message : String(err);
  const redacted =
    currentToken.length >= 8 ? raw.split(currentToken).join('[REDACTED]') : raw;
  return new Error(redacted);
}

/**
 * Bộ điều khiển tự nối lại WebSocket cầu nối theo thế hệ (`generation`).
 * Chỉ có tối đa một timer chờ tại một thời điểm và bỏ qua mọi sự kiện từ thế hệ cũ.
 */
export function createCupBridgeReconnectController(
  options: CupBridgeReconnectOptions,
): CupBridgeReconnectController {
  const fastBackoffMs = options.fastBackoffMs ?? CUP_DEFAULT_FAST_BACKOFF_MS;
  const slowBackoffMs = options.slowBackoffMs ?? CUP_DEFAULT_SLOW_BACKOFF_MS;

  let generation = 0;
  let disposed = false;
  let currentTransport = options.initialTransport;
  let currentToken = options.initialToken;
  let transportUnsubs: Unsubscribe[] = [];
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let abortController: AbortController | null = null;
  let attemptInFlight = false;
  let attemptCount = 0;
  let needsTokenRefresh = false;

  function clearRetryTimer(): void {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function detachCurrentTransport(disconnect: boolean): void {
    while (transportUnsubs.length > 0) {
      const unsub = transportUnsubs.pop();
      unsub?.();
    }
    if (disconnect) {
      currentTransport.disconnect();
    }
  }

  function scheduleRetry(): void {
    if (!options.autoReconnect || disposed) return;
    if (retryTimer !== null || attemptInFlight) return;
    const delayMs = computeCupReconnectDelayMs(attemptCount, fastBackoffMs, slowBackoffMs);
    attemptCount += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void runReconnectAttempt();
    }, delayMs);
  }

  function attachTransport(transport: CupTransport): number {
    const gen = ++generation;
    currentTransport = transport;
    transportUnsubs = [
      transport.onEnvelope((envelope) => {
        if (disposed || gen !== generation) return;
        options.onEnvelope(envelope);
      }),
      transport.onControl((message) => {
        if (disposed || gen !== generation) return;
        options.onControl(message);
      }),
      transport.onStateChange((next) => {
        if (disposed || gen !== generation) return;
        options.onStateChange(next);
        if (next === 'connected') {
          attemptCount = 0;
          needsTokenRefresh = false;
          clearRetryTimer();
        } else if (next === 'disconnected' && options.autoReconnect && !attemptInFlight) {
          scheduleRetry();
        }
      }),
      transport.onError((err) => {
        if (disposed || gen !== generation) return;
        options.onError(sanitizeErrorMessage(err, currentToken));
      }),
    ];
    return gen;
  }

  async function runReconnectAttempt(): Promise<void> {
    if (!options.autoReconnect || disposed || attemptInFlight) return;
    if (currentTransport.state === 'connected') return;

    attemptInFlight = true;
    const startGen = generation;
    let connectGen = startGen;
    let shouldScheduleRetry = false;

    try {
      if (needsTokenRefresh) {
        abortController?.abort();
        const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
        abortController = ctrl;
        let nextToken: string;
        try {
          nextToken = await options.refreshToken(ctrl?.signal);
        } catch (err) {
          if (disposed || startGen !== generation) return;
          shouldScheduleRetry = true;
          options.onWarn?.(
            `Không làm mới được token phiên từ /cup.html: ${sanitizeErrorMessage(err, currentToken).message}`,
          );
          return;
        }
        if (disposed || startGen !== generation) return;
        currentToken = nextToken;
        detachCurrentTransport(true);
        const nextTransport = options.createTransport(nextToken);
        connectGen = attachTransport(nextTransport);
        options.onTransportReplaced?.(nextTransport);
      }

      connectGen = generation;
      const targetTransport = currentTransport;
      await targetTransport.connect();
      if (disposed || connectGen !== generation) return;
      attemptCount = 0;
      needsTokenRefresh = false;
      clearRetryTimer();
      options.onConnected?.(targetTransport);
    } catch (err) {
      if (disposed || connectGen !== generation) return;
      // Lần thử bằng token hiện tại thất bại (có thể bridge vừa khởi động lại đổi token) -> lượt sau đọc lại /cup.html.
      needsTokenRefresh = true;
      shouldScheduleRetry = true;
      options.onConnectFailed?.(sanitizeErrorMessage(err, currentToken));
    } finally {
      attemptInFlight = false;
      if (shouldScheduleRetry && !disposed) {
        scheduleRetry();
      }
    }
  }

  attachTransport(currentTransport);

  return {
    async start(): Promise<void> {
      if (disposed || attemptInFlight) return;
      attemptInFlight = true;
      const startGen = generation;
      const targetTransport = currentTransport;
      let shouldScheduleRetry = false;
      try {
        await targetTransport.connect();
        if (disposed || startGen !== generation) return;
        attemptCount = 0;
        needsTokenRefresh = false;
        clearRetryTimer();
        options.onConnected?.(targetTransport);
      } catch (err) {
        if (disposed || startGen !== generation) return;
        needsTokenRefresh = true;
        shouldScheduleRetry = true;
        options.onConnectFailed?.(sanitizeErrorMessage(err, currentToken));
      } finally {
        attemptInFlight = false;
        if (shouldScheduleRetry && !disposed) {
          scheduleRetry();
        }
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      generation += 1;
      clearRetryTimer();
      abortController?.abort();
      abortController = null;
      detachCurrentTransport(true);
    },

    getTransport(): CupTransport {
      return currentTransport;
    },

    getGeneration(): number {
      return generation;
    },

    isRetryScheduled(): boolean {
      return retryTimer !== null;
    },
  };
}
