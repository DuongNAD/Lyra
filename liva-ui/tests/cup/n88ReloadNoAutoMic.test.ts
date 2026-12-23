/**
 * n88ReloadNoAutoMic.test.ts — N88 điều kiện (4): nạp lại trang `cup.html` hoặc mở lại Chromium
 * KHÔNG tự mở mic và KHÔNG tự vào chế độ nói.
 * ===========================================================================================
 * "Nạp lại" được mô phỏng bằng unmount trang cũ rồi mount một `CupApp` mới với transport mới
 * (mọi `ref` trong trang mất sạch, như một lần tải trang mới). Khoá ba điều:
 *   1. Mic đã từng mở (đang nói) ở trang cũ: trang mới vẫn `idle`, 0 lần `getUserMedia`, 0 khung `MIC_IN`,
 *      và trang không ghi trạng thái mic vào `localStorage` / `sessionStorage` để khôi phục sau nạp lại.
 *   2. Cờ thu mic ngoại tuyến mặc định TẮT: dù cầu nối báo `offline_mode_status` đang bật, trang nạp lại không mở mic.
 *   3. Cờ BẬT: mic chỉ mở sau khi cầu nối nói rõ `active && sidecar_running` và chưa khoá mic; trước đó thì không,
 *      và khoá mic cứng (`mic_muted: true`) thắng mọi điều kiện khác.
 */

import { defineComponent, h, nextTick } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockCupTransport } from '../../src/cup/CupTransport';
import CupApp from '../../src/cup/CupApp.vue';

const speakerMock = {
  flush: vi.fn(),
  stop: vi.fn(),
  close: vi.fn(),
  enqueueSpeakerPayload: vi.fn().mockResolvedValue(undefined),
  getContext: vi.fn(() => ({ currentTime: 0 } as unknown as AudioContext)),
  getAnalyser: vi.fn(() => ({ fftSize: 256 } as unknown as AnalyserNode)),
};

vi.mock('../../src/composables/useSpeakerPlayback', () => ({
  useSpeakerPlayback: () => speakerMock,
}));

const VRMEngineStub = defineComponent({
  name: 'VRMEngine',
  props: ['modelConfig', 'fullScreen', 'screenPos', 'avatarScale'],
  setup(_, { expose }) {
    expose({
      startAudioLipSync: vi.fn(),
      stopAudioLipSync: vi.fn(),
      onBargeIn: vi.fn(),
      setThinking: vi.fn(),
      setListening: vi.fn(),
      setSpeaking: vi.fn(),
      setExpression: vi.fn(),
      setVisemeTimeline: vi.fn(),
      scheduleChunk: vi.fn(),
      syncClock: vi.fn(),
      flush: vi.fn(),
    });
    return () => h('div', { 'data-testid': 'cup-vrm-engine' });
  },
});

interface MockProcessorNode {
  onaudioprocess: ((event: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null;
  connect: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
}

function installMockAudioPipeline() {
  const stopTrack = vi.fn();
  const getUserMedia = vi.fn().mockImplementation(async () => ({
    getTracks: () => [{ stop: stopTrack }],
  }));

  const processors: MockProcessorNode[] = [];

  vi.stubGlobal('navigator', {
    mediaDevices: {
      enumerateDevices: vi.fn().mockResolvedValue([
        { kind: 'audioinput', deviceId: 'xvf3800-id', label: 'reSpeaker XVF3800 4-Mic Array' },
      ]),
      getUserMedia,
    },
  });

  vi.stubGlobal(
    'AudioContext',
    vi.fn(function MockAudioContext() {
      return {
        sampleRate: 16_000,
        state: 'running',
        resume: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
        destination: {},
        createMediaStreamSource: vi.fn(() => ({
          connect: vi.fn(),
          disconnect: vi.fn(),
        })),
        createScriptProcessor: vi.fn(() => {
          const proc: MockProcessorNode = {
            onaudioprocess: null,
            connect: vi.fn(),
            disconnect: vi.fn(),
          };
          processors.push(proc);
          return proc;
        }),
        createGain: vi.fn(() => ({
          gain: { value: 1 },
          connect: vi.fn(),
          disconnect: vi.fn(),
        })),
      };
    }),
  );

  function pushAudioBuffer(amplitude = 0.25): void {
    const active = processors[processors.length - 1];
    if (!active?.onaudioprocess) return;
    const pcm = new Float32Array(1024);
    for (let i = 0; i < pcm.length; i += 1) {
      pcm[i] = amplitude * Math.sin((2 * Math.PI * 440 * i) / 16_000);
    }
    active.onaudioprocess({
      inputBuffer: {
        getChannelData: () => pcm,
      },
    });
  }

  return { getUserMedia, stopTrack, processors, pushAudioBuffer };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await nextTick();
  await Promise.resolve();
  await nextTick();
}


async function tapTalkViaSpace(): Promise<void> {
  window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true }));
  window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space', bubbles: true }));
  await flushMicrotasks();
}

type CupVm = { micMode: string };

function micFrames(transport: MockCupTransport): number {
  return transport.sentFrames.filter((f) => f.message.type === 'mic_in').length;
}

/** Các mục storage có khoá hoặc giá trị nói về chế độ mic (`micMode`, `talking`). */
function storedMicState(storage: Storage): string[] {
  const hits: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i) ?? '';
    const value = storage.getItem(key) ?? '';
    if (/mic|talking/i.test(key) || /talking|micMode/i.test(value)) hits.push(key);
  }
  return hits;
}

describe('N88 (4) — nạp lại trang / mở lại Chromium không tự mở mic', () => {
  const wrappers: VueWrapper[] = [];

  function mountPage(transport: MockCupTransport, props: { offlineMicEnabled?: boolean } = {}): VueWrapper {
    const wrapper = mount(CupApp, {
      props: { transport, ...props },
      global: { stubs: { VRMEngine: VRMEngineStub } },
    });
    wrappers.push(wrapper);
    return wrapper;
  }

  function reload(wrapper: VueWrapper): void {
    wrapper.unmount();
    wrappers.splice(wrappers.indexOf(wrapper), 1);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, '', '/cup.html?profile=pi');
  });

  afterEach(() => {
    while (wrappers.length > 0) wrappers.pop()?.unmount();
    vi.unstubAllGlobals();
    window.history.replaceState({}, '', '/');
  });

  it('đang nói ở trang cũ, nạp lại khi PC vẫn nối: trang mới idle, 0 getUserMedia mới, 0 MIC_IN, không lưu trạng thái mic', async () => {
    const { getUserMedia, pushAudioBuffer } = installMockAudioPipeline();
    const connectedStatus = { type: 'status', connection: 'connected', paired: true, mic_muted: false } as const;

    const t1 = new MockCupTransport();
    const page1 = mountPage(t1);
    await flushMicrotasks();
    t1.emitControl(connectedStatus);
    await flushMicrotasks();
    await tapTalkViaSpace();
    expect((page1.vm as unknown as CupVm).micMode).toBe('talking');
    expect(getUserMedia).toHaveBeenCalledTimes(1);

    reload(page1);
    // Không có gì ghi lại chế độ mic để trang mới khôi phục (cài đặt khác được phép tồn tại).
    expect(storedMicState(window.localStorage)).toEqual([]);
    expect(storedMicState(window.sessionStorage)).toEqual([]);

    const t2 = new MockCupTransport();
    const page2 = mountPage(t2);
    await flushMicrotasks();
    t2.emitControl(connectedStatus);
    await flushMicrotasks();
    pushAudioBuffer();

    expect((page2.vm as unknown as CupVm).micMode).toBe('idle');
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(micFrames(t2)).toBe(0);
  });

  it('cờ ngoại tuyến mặc định TẮT: nạp lại khi PC mất nối và cầu nối báo ngoại tuyến đang chạy vẫn không mở mic', async () => {
    const { getUserMedia, pushAudioBuffer } = installMockAudioPipeline();
    const transport = new MockCupTransport();
    const page = mountPage(transport);
    await flushMicrotasks();
    transport.emitControl({ type: 'status', connection: 'reconnecting', paired: true, mic_muted: false });
    transport.emitControl({ type: 'offline_mode_status', active: true, sidecar_running: true });
    await flushMicrotasks();
    pushAudioBuffer();

    expect((page.vm as unknown as CupVm).micMode).toBe('idle');
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(micFrames(transport)).toBe(0);
  });

  it('cờ BẬT: trang nạp lại không mở mic trước khi cầu nối báo active+sidecar_running; khoá mic cứng thắng', async () => {
    const { getUserMedia } = installMockAudioPipeline();

    // Chưa có offline_mode_status nào (trang vào muộn chưa nhận ảnh chụp) -> không mở.
    const t1 = new MockCupTransport();
    mountPage(t1, { offlineMicEnabled: true });
    await flushMicrotasks();
    t1.emitControl({ type: 'status', connection: 'reconnecting', paired: true, mic_muted: false });
    await flushMicrotasks();
    expect(getUserMedia).not.toHaveBeenCalled();

    // Sidecar chưa chạy -> không mở.
    t1.emitControl({ type: 'offline_mode_status', active: true, sidecar_running: false });
    await flushMicrotasks();
    expect(getUserMedia).not.toHaveBeenCalled();

    // Nút cứng đã khoá mic: dù ngoại tuyến đang chạy cũng không mở.
    const t2 = new MockCupTransport();
    mountPage(t2, { offlineMicEnabled: true });
    await flushMicrotasks();
    t2.emitControl({ type: 'status', connection: 'reconnecting', paired: true, mic_muted: true });
    t2.emitControl({ type: 'offline_mode_status', active: true, sidecar_running: true });
    await flushMicrotasks();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(micFrames(t2)).toBe(0);
  });
});
