/**
 * cupMicCapture.ts — Thu micro PCM 16 kHz mono cho trang `cup.html` (K156 / K145-2)
 * =================================================================================
 * Thu âm từ `navigator.mediaDevices.getUserMedia` (WebAudio), ưu tiên chạy
 * `AudioWorkletNode` (`cup-mic-processor` trong `cupMicWorklet.ts`) trên luồng âm thanh
 * riêng với bộ lọc FIR chống chồng phổ (`StreamingPcm16Resampler`) để tránh giật khung
 * VRM và giữ nguyên CSP `script-src 'self'` (nạp từ tệp `.js` cùng nguồn, không dùng
 * `blob:` hay `data:`).
 *
 * Khi môi trường không hỗ trợ `AudioWorklet` (ví dụ môi trường test giả lập cũ hoặc
 * dev qua HTTP ngoài localhost), tự động lùi về nhánh dự phòng `ScriptProcessorNode`
 * dùng chung lõi `StreamingPcm16Resampler` và ghi `logger.warn` (phương án Q145-1 (A),
 * chờ chủ dự án xác nhận).
 */

import cupMicWorkletUrl from './cupMicWorklet.ts?worker&url';
import {
  buildCupMicAudioConstraints,
  type CupHardwareAecSource,
} from './cupMicAecPolicy';
import {
  CUP_MIC_RESAMPLER_CHUNK_SAMPLES,
  CUP_MIC_RESAMPLER_TARGET_RATE,
  StreamingPcm16Resampler,
  quantizePcm16Sample,
} from './cupMicResampler';
import {
  CUP_MIC_WORKLET_PROCESSOR_NAME,
  type CupMicWorkletControlMessage,
  type CupMicWorkletPcmMessage,
} from './cupMicWorklet';
import { logger } from '../utils/logger';

export const CUP_MIC_TARGET_SAMPLE_RATE = CUP_MIC_RESAMPLER_TARGET_RATE;
export const CUP_MIC_CHUNK_SAMPLES = CUP_MIC_RESAMPLER_CHUNK_SAMPLES; // 20 ms @ 16 kHz

export type CupMicCaptureEngine = 'audio-worklet' | 'script-processor-fallback';

export interface CupMicCaptureOptions {
  /** Nhận từng khung PCM 16 kHz mono (`samples.length === chunkSamples`). */
  onSamples: (samples: number[], timestampMs: number) => void;
  /** Báo lỗi không ném ra ngoài nếu thiết bị mic hoặc AudioContext thất bại. */
  onError?: (err: unknown) => void;
  /** Số mẫu mỗi khung gửi đi (mặc định 320 = 20 ms @ 16 kHz). */
  chunkSamples?: number;
  /** Tần số lấy mẫu đích (mặc định 16 000 Hz). */
  targetSampleRate?: number;
  /**
   * Nguồn capability `hardware_aec` từ `liva-cup-bridge` (#279) hoặc hàm đọc động
   * mỗi lần `start()` (ví dụ `() => bridgeStatus.value`).
   * Bỏ trống hoặc không rõ → fail-closed, giữ nguyên `echoCancellation: true`.
   */
  hardwareAec?: CupHardwareAecSource | (() => CupHardwareAecSource);
  /**
   * Đường dẫn tệp `.js` AudioWorklet tuỳ chọn (mặc định dùng bundle tĩnh Vite cùng nguồn
   * của `cupMicWorklet.ts`; phải vượt qua kiểm tra `isSafeSameOriginWorkletUrl`).
   */
  workletModuleUrl?: string;
}

export interface CupMicCaptureHandle {
  start(): Promise<boolean>;
  stop(): void;
  isCapturing(): boolean;
  /** Gỡ listener `devicechange` và dừng thu mic an toàn khi tháo component (KA84 / N87). */
  dispose?(): void;
}

/** Kết quả chọn thiết bị thu micro ReSpeaker XVF3800 theo quy tắc fail-closed (KA84 / N87). */
export type Xvf3800MicSelection =
  | { ok: true; deviceId: string; label: string }
  | { ok: false; reason: 'no_labels' | 'not_found' | 'ambiguous'; count: number };

const PSEUDO_DEVICE_IDS = new Set(['default', 'communications']);

/**
 * Quy tắc nhận diện thiết bị micro ReSpeaker XVF3800 duy nhất phía trang Cốc,
 * khớp `deploy/cup/check-pi-audio.sh#matches_xvf3800` và
 * `deploy/cup/51-liva-xvf3800-default.{conf,lua}`.
 */
export function matchesXvf3800MicLabel(label: string): boolean {
  const lower = label.toLowerCase();
  return lower.includes('xvf3800') || lower.includes('respeaker');
}

/**
 * Chọn đúng một thiết bị `audioinput` là ReSpeaker XVF3800 từ `enumerateDevices()`.
 * - Loại bỏ các pseudo-device (`""`, `"default"`, `"communications"`).
 * - Không thấy nhãn nào -> `'no_labels'`.
 * - 0 thiết bị khớp -> `'not_found'`.
 * - ≥ 2 thiết bị khớp -> `'ambiguous'`.
 * - Tuyệt đối không lùi sang mic mặc định hay mic khác.
 */
export function selectXvf3800MicDevice(
  devices: readonly Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>[],
): Xvf3800MicSelection {
  const allAudioInputs = devices.filter((d) => d.kind === 'audioinput');
  if (allAudioInputs.length === 0) {
    return { ok: false, reason: 'not_found', count: 0 };
  }
  if (allAudioInputs.every((d) => d.label.trim().length === 0)) {
    return { ok: false, reason: 'no_labels', count: 0 };
  }
  const concreteInputs = allAudioInputs.filter((d) => {
    const id = d.deviceId.trim();
    return id.length > 0 && !PSEUDO_DEVICE_IDS.has(id);
  });
  if (concreteInputs.length === 0) {
    return { ok: false, reason: 'not_found', count: 0 };
  }
  const matches = concreteInputs.filter((d) => matchesXvf3800MicLabel(d.label));
  if (matches.length === 0) {
    return { ok: false, reason: 'not_found', count: 0 };
  }
  if (matches.length > 1) {
    return { ok: false, reason: 'ambiguous', count: matches.length };
  }
  return {
    ok: true,
    deviceId: matches[0].deviceId,
    label: matches[0].label,
  };
}

/** Thông báo lỗi tiếng Việt rõ ràng khi không chọn được duy nhất mic XVF3800. */
export function describeXvf3800MicSelectionError(selection: Exclude<Xvf3800MicSelection, { ok: true }>): string {
  switch (selection.reason) {
    case 'no_labels':
      return 'Không đọc được nhãn thiết bị micro từ trình duyệt (chưa cấp quyền mic trước khi liệt kê); từ chối thu để tránh mở nhầm mic.';
    case 'ambiguous':
      return `Phát hiện ${selection.count} thiết bị micro khớp ReSpeaker XVF3800 (mơ hồ); từ chối thu để tránh chọn nhầm.`;
    case 'not_found':
      return 'Không tìm thấy micro ReSpeaker XVF3800 trong danh sách thiết bị âm thanh; từ chối lùi sang mic khác.';
  }
}

/**
 * Kiểm tra URL nạp `audioWorklet.addModule(...)` tuân thủ CSP `script-src 'self'`:
 * - Khác rỗng; từ chối mọi ký tự điều khiển (kể cả tab/xuống dòng ở đầu/cuối hay giữa chuỗi) và dấu `\`,
 *   vì trình phân giải URL của trình duyệt bỏ tab/xuống dòng và coi `\` như `/` (ví dụ `/\evil.com/x.js`
 *   hay `/<tab>/evil.com/x.js` thực chất là `//evil.com/...`, tức origin khác).
 * - Tuyệt đối cấm `data:`, `blob:`, `javascript:` và URL bắt đầu bằng `//`.
 * - Phần còn lại không tự đoán bằng tiền tố chuỗi mà PHÂN GIẢI bằng `new URL(url, origin trang)` và chỉ nhận khi
 *   kết quả vẫn cùng giao thức + host với trang. Ngoài trình duyệt (không có `location.origin` dùng được) chỉ nhận
 *   đường dẫn tương đối, phân giải trên một origin giả; URL tuyệt đối khi đó bị từ chối.
 */
export function isSafeSameOriginWorkletUrl(url: string): boolean {
  // Kiểm trên chuỗi gốc (chưa trim): tab/xuống dòng ở hai đầu cũng bị bỏ qua khi phân giải nên phải chặn sớm.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(url)) return false;
  const trimmed = url.trim();
  if (trimmed.length === 0) return false;
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('data:') ||
    lower.startsWith('blob:') ||
    lower.startsWith('javascript:') ||
    lower.startsWith('//')
  ) {
    return false;
  }

  const pageOrigin = globalThis.location?.origin;
  const hasPageOrigin = typeof pageOrigin === 'string' && pageOrigin !== 'null' && pageOrigin !== '';
  const isAbsolute = /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
  if (isAbsolute && !hasPageOrigin) return false;

  try {
    const base = new URL(hasPageOrigin ? pageOrigin : 'https://liva-same-origin.invalid');
    const resolved = new URL(trimmed, base);
    if (resolved.protocol !== base.protocol || resolved.host !== base.host) return false;
    if (resolved.username !== '' || resolved.password !== '') return false;
    return resolved.pathname.startsWith('/');
  } catch {
    return false;
  }
}

/** Trả về URL bundle tĩnh cùng nguồn mặc định cho `cupMicWorklet.ts`. */
export function getCupMicWorkletUrl(): string {
  return cupMicWorkletUrl;
}

function isWorkletPcmMessage(raw: unknown): raw is CupMicWorkletPcmMessage {
  if (typeof raw !== 'object' || raw === null) return false;
  const candidate = raw as { type?: unknown; buffer?: unknown; sampleCount?: unknown };
  return (
    candidate.type === 'pcm' &&
    candidate.buffer instanceof ArrayBuffer &&
    typeof candidate.sampleCount === 'number' &&
    Number.isInteger(candidate.sampleCount) &&
    candidate.sampleCount > 0 &&
    candidate.buffer.byteLength >= candidate.sampleCount * Int16Array.BYTES_PER_ELEMENT
  );
}

/**
 * Nội suy tuyến tính về `targetSampleRate` (mặc định 16 kHz) và lượng tử hoá
 * sang PCM `i16` kẹp trong `[-32768, 32767]`.
 *
 * @deprecated Giữ lại để tương thích ngược với unit test cũ; đường thu mic thực tế
 * (cả `AudioWorklet` lẫn fallback) đều dùng `StreamingPcm16Resampler` có lọc FIR.
 */
export function resampleAndQuantizePcm16(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate: number = CUP_MIC_TARGET_SAMPLE_RATE,
): Int16Array {
  if (input.length === 0 || !Number.isFinite(inputSampleRate) || inputSampleRate <= 0) {
    return new Int16Array(0);
  }
  const safeTarget =
    Number.isFinite(targetSampleRate) && targetSampleRate > 0
      ? targetSampleRate
      : CUP_MIC_TARGET_SAMPLE_RATE;

  if (Math.abs(inputSampleRate - safeTarget) < 1) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      out[i] = quantizePcm16Sample(input[i]);
    }
    return out;
  }

  const ratio = inputSampleRate / safeTarget;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const s0 = input[idx] ?? 0;
    const s1 = input[Math.min(idx + 1, input.length - 1)] ?? s0;
    out[i] = quantizePcm16Sample(s0 + (s1 - s0) * frac);
  }
  return out;
}

/** Cắt đủ các khung có kích thước `chunkSize`, giữ lại phần dư chưa đủ ở `pending`. */
export function drainPcmChunks(
  pending: number[],
  chunkSize: number = CUP_MIC_CHUNK_SAMPLES,
): number[][] {
  if (!Number.isInteger(chunkSize) || chunkSize <= 0 || pending.length < chunkSize) {
    return [];
  }
  const chunks: number[][] = [];
  while (pending.length >= chunkSize) {
    chunks.push(pending.splice(0, chunkSize));
  }
  return chunks;
}

const loadedWorkletContexts = new WeakSet<AudioContext>();

function supportsAudioWorklet(ctx: AudioContext): boolean {
  return (
    Boolean(ctx.audioWorklet) &&
    typeof ctx.audioWorklet.addModule === 'function' &&
    typeof globalThis.AudioWorkletNode === 'function'
  );
}

/** Tạo bộ thu mic loopback-safe cho `CupApp.vue`. */
export function createCupMicCapture(options: CupMicCaptureOptions): CupMicCaptureHandle {
  const chunkSize = options.chunkSamples ?? CUP_MIC_CHUNK_SAMPLES;
  const targetSampleRate = options.targetSampleRate ?? CUP_MIC_TARGET_SAMPLE_RATE;

  let active = false;
  let startGeneration = 0;
  let activeDeviceId: string | null = null;
  let stream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let workletNode: AudioWorkletNode | null = null;
  let processorNode: ScriptProcessorNode | null = null;
  let fallbackResampler: StreamingPcm16Resampler | null = null;
  let muteGainNode: GainNode | null = null;
  let boundMediaDevices: MediaDevices | null = null;

  const handleDeviceChange = (): void => {
    // Tuyệt đối không tự bật mic hoặc thu từ mic khác khi đang tắt.
    if (!active || activeDeviceId === null) return;
    const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!md || typeof md.enumerateDevices !== 'function') {
      startGeneration += 1;
      active = false;
      activeDeviceId = null;
      cleanupResources();
      options.onError?.(new Error('Không thể kiểm tra lại thiết bị micro sau devicechange; đã dừng thu.'));
      return;
    }
    const observedGen = startGeneration;
    const expectedDeviceId = activeDeviceId;
    void md
      .enumerateDevices()
      .then((devices) => {
        if (!active || observedGen !== startGeneration) return;
        const selection = selectXvf3800MicDevice(devices);
        if (!selection.ok || selection.deviceId !== expectedDeviceId) {
          startGeneration += 1;
          active = false;
          activeDeviceId = null;
          cleanupResources();
          options.onError?.(
            new Error(
              selection.ok
                ? 'Thiết bị micro ReSpeaker XVF3800 đang dùng đã thay đổi; đã dừng thu.'
                : describeXvf3800MicSelectionError(selection),
            ),
          );
        }
      })
      .catch((err) => {
        if (!active || observedGen !== startGeneration) return;
        startGeneration += 1;
        active = false;
        activeDeviceId = null;
        cleanupResources();
        options.onError?.(err);
      });
  };

  function ensureDeviceChangeBound(): void {
    const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!md || typeof md.addEventListener !== 'function') return;
    if (boundMediaDevices === md) return;
    if (boundMediaDevices && typeof boundMediaDevices.removeEventListener === 'function') {
      boundMediaDevices.removeEventListener('devicechange', handleDeviceChange);
    }
    md.addEventListener('devicechange', handleDeviceChange);
    boundMediaDevices = md;
  }

  function unbindDeviceChange(): void {
    if (boundMediaDevices && typeof boundMediaDevices.removeEventListener === 'function') {
      boundMediaDevices.removeEventListener('devicechange', handleDeviceChange);
    }
    boundMediaDevices = null;
  }

  ensureDeviceChangeBound();

  function cleanupResources(): void {
    if (workletNode) {
      const node = workletNode;
      workletNode = null;
      try {
        const stopMsg: CupMicWorkletControlMessage = { type: 'stop' };
        node.port.postMessage(stopMsg);
      } catch {
        // Bỏ qua nếu port đã đóng
      }
      try {
        node.port.onmessage = null;
        if (typeof node.port.close === 'function') {
          node.port.close();
        }
      } catch {
        // Bỏ qua
      }
      try {
        node.disconnect();
      } catch {
        // Bỏ qua lỗi disconnect khi node đã tháo
      }
    }
    if (processorNode) {
      processorNode.onaudioprocess = null;
      try {
        processorNode.disconnect();
      } catch {
        // Bỏ qua lỗi disconnect khi node đã tháo
      }
      processorNode = null;
    }
    if (fallbackResampler) {
      fallbackResampler.reset();
      fallbackResampler = null;
    }
    if (sourceNode) {
      try {
        sourceNode.disconnect();
      } catch {
        // Bỏ qua
      }
      sourceNode = null;
    }
    if (muteGainNode) {
      try {
        muteGainNode.disconnect();
      } catch {
        // Bỏ qua
      }
      muteGainNode = null;
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Bỏ qua
        }
      }
      stream = null;
    }
    if (audioCtx) {
      const ctxToClose = audioCtx;
      audioCtx = null;
      if (typeof ctxToClose.close === 'function') {
        void ctxToClose.close().catch(() => {});
      }
    }
  }

  return {
    isCapturing(): boolean {
      return active;
    },

    async start(): Promise<boolean> {
      if (active) return true;
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        return false;
      }
      if (typeof navigator.mediaDevices.enumerateDevices !== 'function') {
        options.onError?.(
          new Error('Trình duyệt thiếu navigator.mediaDevices.enumerateDevices; từ chối mở mic để tránh chọn nhầm.'),
        );
        return false;
      }

      ensureDeviceChangeBound();
      const myGen = ++startGeneration;
      active = true;

      // Tài nguyên của RIÊNG lần start() này. Khi lần start() bị bỏ (stop() rồi start() lại) thức dậy,
      // `stream`/`audioCtx` dùng chung có thể đã thuộc về lần start() mới, nên chỉ dọn khi biến chung
      // vẫn trỏ đúng tài nguyên của mình (stop() đã dọn rồi thì biến chung là null hoặc của lần mới: không đụng).
      let ownStream: MediaStream | null = null;
      let ownCtx: AudioContext | null = null;
      const releaseOwnResources = (): void => {
        if (ownStream && stream === ownStream) {
          for (const track of ownStream.getTracks()) {
            try {
              track.stop();
            } catch {
              // Bỏ qua
            }
          }
          stream = null;
        }
        if (ownCtx && audioCtx === ownCtx) {
          const ctxToClose = ownCtx;
          audioCtx = null;
          if (typeof ctxToClose.close === 'function') {
            void ctxToClose.close().catch(() => {});
          }
        }
      };

      try {
        let devices = await navigator.mediaDevices.enumerateDevices();
        if (!active || myGen !== startGeneration) {
          return false;
        }
        let selection = selectXvf3800MicDevice(devices);
        if (!selection.ok && selection.reason === 'no_labels') {
          // Xin quyền mic đúng một lần để trình duyệt mở khoá nhãn thiết bị;
          // dừng mọi track ngay lập tức, tuyệt đối không nối đồ thị âm thanh hay gửi khung nào.
          let probeStream: MediaStream;
          try {
            probeStream = await navigator.mediaDevices.getUserMedia({ audio: true });
          } catch (probeErr) {
            const detail = probeErr instanceof Error ? probeErr.message : String(probeErr);
            throw new Error(
              `Không được cấp quyền micro để đọc danh sách thiết bị ReSpeaker XVF3800: ${detail}`,
              { cause: probeErr },
            );
          }
          for (const track of probeStream.getTracks()) {
            try {
              track.stop();
            } catch {
              // Bỏ qua
            }
          }
          if (!active || myGen !== startGeneration) {
            return false;
          }
          devices = await navigator.mediaDevices.enumerateDevices();
          if (!active || myGen !== startGeneration) {
            return false;
          }
          selection = selectXvf3800MicDevice(devices);
        }
        if (!selection.ok) {
          throw new Error(describeXvf3800MicSelectionError(selection));
        }
        activeDeviceId = selection.deviceId;

        const hardwareAecSource =
          typeof options.hardwareAec === 'function'
            ? options.hardwareAec()
            : options.hardwareAec;
        const mediaStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            ...buildCupMicAudioConstraints({
              targetSampleRate,
              hardwareAec: hardwareAecSource,
            }),
            deviceId: { exact: selection.deviceId },
          },
        });

        if (!active || myGen !== startGeneration) {
          for (const track of mediaStream.getTracks()) {
            try {
              track.stop();
            } catch {
              // Bỏ qua
            }
          }
          return false;
        }
        stream = mediaStream;
        ownStream = mediaStream;

        const AudioContextCls =
          globalThis.AudioContext ||
          (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!AudioContextCls) {
          throw new Error('AudioContext không khả dụng');
        }

        const ctx = new AudioContextCls();
        audioCtx = ctx;
        ownCtx = ctx;
        if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
          await ctx.resume();
        }
        if (!active || myGen !== startGeneration) {
          releaseOwnResources();
          return false;
        }

        const src = ctx.createMediaStreamSource(mediaStream);
        const muteGain = ctx.createGain();
        muteGain.gain.value = 0;

        if (supportsAudioWorklet(ctx)) {
          const moduleUrl = options.workletModuleUrl ?? getCupMicWorkletUrl();
          if (!isSafeSameOriginWorkletUrl(moduleUrl)) {
            throw new Error(
              `URL AudioWorklet không hợp lệ theo CSP script-src 'self': ${moduleUrl}`,
            );
          }

          if (!loadedWorkletContexts.has(ctx)) {
            await ctx.audioWorklet.addModule(moduleUrl);
            loadedWorkletContexts.add(ctx);
          }

          // Chống race khi stop() được gọi trong lúc đang chờ addModule(...)
          if (!active || myGen !== startGeneration) {
            releaseOwnResources();
            return false;
          }

          const node = new globalThis.AudioWorkletNode(ctx, CUP_MIC_WORKLET_PROCESSOR_NAME, {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [1],
            processorOptions: {
              targetSampleRate,
              chunkSamples: chunkSize,
            },
          });

          node.port.onmessage = (ev: MessageEvent) => {
            if (!active) return;
            const data: unknown = ev.data;
            if (!isWorkletPcmMessage(data)) return;
            const pcm16 = new Int16Array(data.buffer, 0, data.sampleCount);
            options.onSamples(Array.from(pcm16), Date.now());
          };

          src.connect(node);
          node.connect(muteGain);
          muteGain.connect(ctx.destination);

          sourceNode = src;
          workletNode = node;
          muteGainNode = muteGain;
          return true;
        }

        // Nhánh dự phòng Q145-1 (A) khi môi trường thiếu AudioWorklet (chờ chủ dự án xác nhận):
        // dùng chung lõi StreamingPcm16Resampler để vẫn chống chồng phổ và không rơi mẫu.
        logger.warn(
          'CupMic',
          'AudioWorklet không khả dụng; lùi về ScriptProcessorNode dùng StreamingPcm16Resampler (Q145-1 chờ chủ dự án xác nhận).',
        );

        const resampler = new StreamingPcm16Resampler({
          inputSampleRate: ctx.sampleRate,
          targetSampleRate,
          chunkSamples: chunkSize,
        });
        const proc = ctx.createScriptProcessor(1024, 1, 1);

        proc.onaudioprocess = (ev: AudioProcessingEvent) => {
          if (!active) return;
          const channelData = ev.inputBuffer.getChannelData(0);
          const readyFrames = resampler.pushFrames(channelData);
          if (readyFrames.length === 0) return;
          const now = Date.now();
          for (let i = 0; i < readyFrames.length; i += 1) {
            options.onSamples(Array.from(readyFrames[i]), now);
          }
        };

        src.connect(proc);
        proc.connect(muteGain);
        muteGain.connect(ctx.destination);

        sourceNode = src;
        processorNode = proc;
        fallbackResampler = resampler;
        muteGainNode = muteGain;
        return true;
      } catch (err) {
        if (myGen !== startGeneration) {
          // Lần start() đã bị thay thế: chỉ dọn phần của mình, không đụng trạng thái của lần mới.
          releaseOwnResources();
          return false;
        }
        active = false;
        activeDeviceId = null;
        cleanupResources();
        options.onError?.(err);
        return false;
      }
    },

    stop(): void {
      startGeneration += 1;
      active = false;
      activeDeviceId = null;
      cleanupResources();
    },

    dispose(): void {
      startGeneration += 1;
      active = false;
      activeDeviceId = null;
      cleanupResources();
      unbindDeviceChange();
    },
  };
}
