/**
 * Micro thu thẳng từ core trên macOS.
 *
 * `getUserMedia` trên macOS làm nhỏ tiếng mọi app khác (khi bật khử vọng) và giữ loa khiến
 * "Hey Siri" không nghe được (kể cả khi tắt). Core chỉ mở đầu vào nên không có hai lỗi đó.
 */

/** Khung 16 ms @ 16 kHz, khớp `FRAME_SAMPLES` trong `webrtc/mic_capture.rs`. */
export const NATIVE_MIC_FRAME_SAMPLES = 256;

export interface NativeMic {
  deviceName: string;
  stop: () => Promise<void>;
}

export type NativeMicFailureKind = 'permission' | 'no-device' | 'failure';

export class NativeMicStartError extends Error {
  readonly kind: NativeMicFailureKind;

  constructor(kind: NativeMicFailureKind, message: string) {
    super(message);
    this.kind = kind;
    this.name = 'NativeMicStartError';
  }
}

// Core bỏ qua lần mở có số nhỏ hơn, nên số phải tăng cả khi trang được nạp lại.
let lastSession = Math.floor(Date.now() / 1000);

export function isMacWebView(): boolean {
  return typeof navigator !== 'undefined' && /Macintosh/.test(navigator.userAgent);
}

/** Mức cho thanh âm lượng: −60 dBFS trở xuống là 0, 0 dBFS là 1. */
export function rmsToMeterLevel(rms: number): number {
  if (!(rms > 0)) return 0;
  return Math.min(1, Math.max(0, (20 * Math.log10(rms) + 60) / 60));
}

/** Tách khung từ core: nửa đầu là âm thô, nửa sau đã khử ồn. */
export function decodeMicFrame(
  data: unknown
): { raw: Float32Array; clean: Float32Array } | null {
  if (!(data instanceof ArrayBuffer)) return null;
  if (data.byteLength !== NATIVE_MIC_FRAME_SAMPLES * 2 * Float32Array.BYTES_PER_ELEMENT) {
    return null;
  }
  const samples = new Float32Array(data);
  return {
    raw: samples.subarray(0, NATIVE_MIC_FRAME_SAMPLES),
    clean: samples.subarray(NATIVE_MIC_FRAME_SAMPLES),
  };
}

/**
 * Mở micro từ core. Trả `null` khi core không hỗ trợ (giao diện dùng `getUserMedia`);
 * ném {@link NativeMicStartError} khi micro thật sự có vấn đề.
 */
export async function startNativeMic(
  deviceName: string | null,
  onFrame: (raw: Float32Array, clean: Float32Array) => void
): Promise<NativeMic | null> {
  const { Channel, invoke } = await import('@tauri-apps/api/core');
  const session = (lastSession = (lastSession + 1) >>> 0);
  const channel = new Channel<unknown>();
  let stopped = false;
  channel.onmessage = (data) => {
    const frame = stopped ? null : decodeMicFrame(data);
    if (frame) onFrame(frame.raw, frame.clean);
  };

  try {
    const name = await invoke<unknown>('voice_mic_start', {
      session,
      deviceName,
      onFrame: channel,
    });
    if (typeof name !== 'string') return null;
    return {
      deviceName: name,
      stop: async () => {
        if (stopped) return;
        stopped = true;
        await invoke('voice_mic_stop', { session }).catch(() => {});
      },
    };
  } catch (err: unknown) {
    stopped = true;
    const { kind, message } = (err ?? {}) as { kind?: unknown; message?: unknown };
    if (kind === 'permission' || kind === 'no-device' || kind === 'failure') {
      throw new NativeMicStartError(kind, String(message ?? ''));
    }
    return null;
  }
}
