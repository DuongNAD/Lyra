/**
 * qrScanWorker.ts — Web Worker tải lười `jsqr` để giải mã QR ghép đôi Cốc Lyra (K251)
 * ====================================================================================
 * - Chỉ được khởi tạo khi Cốc `unpaired` nhận `pairing_camera_open` (`QD-K251-CAM-1412`).
 * - Nạp động `await import('jsqr')` (chunk `vendor-qr`) nên khi đã ghép đôi tải 0 byte mã QR.
 * - Không giữ lại bộ đệm ảnh sau mỗi khung, không ghi log nội dung QR/PIN ra console.
 */

export interface JsQrDecodedResult {
  readonly data: string;
}

export type JsQrDecodeFn = (
  data: Uint8ClampedArray,
  width: number,
  height: number,
  options?: { inversionAttempts?: 'dontInvert' | 'onlyInvert' | 'attemptBoth' | 'invertFirst' },
) => JsQrDecodedResult | null;

export type QrScanWorkerInMessage =
  | {
      readonly type: 'SCAN_FRAME';
      readonly frameId: number;
      readonly buffer: ArrayBuffer;
      readonly width: number;
      readonly height: number;
    }
  | { readonly type: 'DISPOSE' };

export type QrScanWorkerOutMessage =
  | { readonly type: 'QR_RESULT'; readonly frameId: number; readonly raw: string | null }
  | {
      readonly type: 'QR_ERROR';
      readonly frameId: number;
      readonly code: 'invalid_frame' | 'decoder_unavailable' | 'decode_failed';
    };

export interface QrScanWorkerScopeLike {
  postMessage(message: QrScanWorkerOutMessage): void;
  onmessage: ((event: MessageEvent<QrScanWorkerInMessage>) => void) | null;
  close(): void;
}

export interface QrScanHandlerDeps {
  readonly loadDecoder?: () => Promise<JsQrDecodeFn>;
}

/** Nạp lười `jsqr` từ chunk `vendor-qr` (tương thích cả ESM default export lẫn CJS). */
export async function loadJsQrDecoder(): Promise<JsQrDecodeFn> {
  const mod = (await import('jsqr')) as unknown as {
    default?: JsQrDecodeFn | { default?: JsQrDecodeFn };
  };
  if (typeof mod.default === 'function') {
    return mod.default;
  }
  if (mod.default && typeof mod.default.default === 'function') {
    return mod.default.default;
  }
  throw new Error('jsqr_default_missing');
}

export function createQrScanMessageHandler(
  scope: Pick<QrScanWorkerScopeLike, 'postMessage' | 'close'>,
  deps: QrScanHandlerDeps = {},
): (event: MessageEvent<QrScanWorkerInMessage>) => Promise<void> {
  const loader = deps.loadDecoder ?? loadJsQrDecoder;
  let decoderPromise: Promise<JsQrDecodeFn> | null = null;
  let disposed = false;

  const getDecoder = (): Promise<JsQrDecodeFn> => {
    if (!decoderPromise) {
      decoderPromise = loader();
    }
    return decoderPromise;
  };

  return async (event: MessageEvent<QrScanWorkerInMessage>): Promise<void> => {
    const msg = event?.data;
    if (!msg || disposed) return;

    if (msg.type === 'DISPOSE') {
      disposed = true;
      decoderPromise = null;
      scope.close();
      return;
    }

    if (msg.type !== 'SCAN_FRAME') {
      return;
    }

    const { frameId, buffer, width, height } = msg;
    const expectedBytes = width * height * 4;
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width <= 0 ||
      height <= 0 ||
      !(buffer instanceof ArrayBuffer) ||
      buffer.byteLength < expectedBytes
    ) {
      scope.postMessage({ type: 'QR_ERROR', frameId, code: 'invalid_frame' });
      return;
    }

    let decode: JsQrDecodeFn;
    try {
      decode = await getDecoder();
    } catch {
      decoderPromise = null;
      if (!disposed) {
        scope.postMessage({ type: 'QR_ERROR', frameId, code: 'decoder_unavailable' });
      }
      return;
    }

    if (disposed) return;

    try {
      const pixels = new Uint8ClampedArray(buffer, 0, expectedBytes);
      const decoded = decode(pixels, width, height, {
        inversionAttempts: 'attemptBoth',
      });
      scope.postMessage({
        type: 'QR_RESULT',
        frameId,
        raw: decoded && typeof decoded.data === 'string' ? decoded.data : null,
      });
    } catch {
      scope.postMessage({ type: 'QR_ERROR', frameId, code: 'decode_failed' });
    }
  };
}

/**
 * Gắn bộ xử lý tin nhắn QR vào scope Worker (chỉ kích hoạt khi chạy trong WorkerGlobalScope).
 * Tách thành hàm công khai để kiểm thử vòng đời gắn global mà không tạo side-effect trong jsdom.
 */
export function bindQrScanWorkerGlobal(
  scope: Partial<QrScanWorkerScopeLike> & { WorkerGlobalScope?: unknown },
  deps: QrScanHandlerDeps = {},
): boolean {
  if (
    typeof scope.WorkerGlobalScope === 'undefined' ||
    typeof scope.postMessage !== 'function' ||
    typeof scope.close !== 'function'
  ) {
    return false;
  }
  const boundPost = scope.postMessage.bind(scope);
  const boundClose = scope.close.bind(scope);
  const handler = createQrScanMessageHandler({ postMessage: boundPost, close: boundClose }, deps);
  scope.onmessage = (event: MessageEvent<QrScanWorkerInMessage>) => {
    void handler(event);
  };
  return true;
}

bindQrScanWorkerGlobal(
  globalThis as unknown as Partial<QrScanWorkerScopeLike> & { WorkerGlobalScope?: unknown },
);
