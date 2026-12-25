import { beforeEach, describe, expect, it, vi } from 'vitest';

const invoke = vi.fn();
const channels: { onmessage?: (data: unknown) => void }[] = [];

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invoke(...args),
  Channel: class {
    onmessage?: (data: unknown) => void;
    constructor() {
      channels.push(this);
    }
  },
}));

import {
  decodeMicFrame,
  NATIVE_MIC_FRAME_SAMPLES,
  NativeMicStartError,
  rmsToMeterLevel,
  startNativeMic,
} from '../../src/utils/nativeMic';

function frame(raw: number, clean: number): ArrayBuffer {
  const samples = new Float32Array(NATIVE_MIC_FRAME_SAMPLES * 2);
  samples.fill(raw, 0, NATIVE_MIC_FRAME_SAMPLES);
  samples.fill(clean, NATIVE_MIC_FRAME_SAMPLES);
  return samples.buffer;
}

describe('nativeMic', () => {
  beforeEach(() => {
    invoke.mockReset();
    channels.length = 0;
  });

  it('tách đúng nửa âm thô và nửa đã khử ồn, bỏ khung sai cỡ', () => {
    const decoded = decodeMicFrame(frame(0.5, 0.25));
    expect(decoded?.raw).toHaveLength(NATIVE_MIC_FRAME_SAMPLES);
    expect(decoded?.raw[0]).toBe(0.5);
    expect(decoded?.clean[0]).toBe(0.25);
    expect(decodeMicFrame(new ArrayBuffer(16))).toBeNull();
    expect(decodeMicFrame('x')).toBeNull();
  });

  it('đổi mức âm sang thanh âm lượng', () => {
    expect(rmsToMeterLevel(0)).toBe(0);
    expect(rmsToMeterLevel(0.0001)).toBe(0);
    expect(rmsToMeterLevel(0.1)).toBeCloseTo(2 / 3, 5);
    expect(rmsToMeterLevel(2)).toBe(1);
  });

  it('dừng đúng lần mở của mình và ngừng nhận khung', async () => {
    invoke.mockResolvedValueOnce('Micrô MacBook Air').mockResolvedValue(undefined);
    const onFrame = vi.fn();
    const mic = await startNativeMic(null, onFrame);
    expect(mic?.deviceName).toBe('Micrô MacBook Air');
    const { session } = invoke.mock.calls[0][1] as { session: number };

    channels[0].onmessage?.(frame(0.1, 0.1));
    expect(onFrame).toHaveBeenCalledTimes(1);

    await mic?.stop();
    await mic?.stop();
    expect(invoke.mock.calls.slice(1)).toEqual([['voice_mic_stop', { session }]]);
    channels[0].onmessage?.(frame(0.1, 0.1));
    expect(onFrame).toHaveBeenCalledTimes(1);
  });

  it('core không hỗ trợ thì trả null, thiếu quyền thì ném lỗi có loại', async () => {
    invoke.mockRejectedValueOnce({ kind: 'unsupported', message: '' });
    expect(await startNativeMic(null, vi.fn())).toBeNull();
    invoke.mockResolvedValueOnce(undefined);
    expect(await startNativeMic(null, vi.fn())).toBeNull();
    invoke.mockRejectedValueOnce({ kind: 'permission', message: 'chưa cấp quyền' });
    await expect(startNativeMic(null, vi.fn())).rejects.toMatchObject({
      name: 'NativeMicStartError',
      kind: 'permission',
      message: 'chưa cấp quyền',
    });
    expect(new NativeMicStartError('failure', 'x')).toBeInstanceOf(Error);
  });
});
