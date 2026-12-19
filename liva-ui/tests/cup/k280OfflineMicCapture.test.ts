/**
 * k280OfflineMicCapture.test.ts — Test UI đầu-cuối cho N44 PR 2 (`K280`)
 * ======================================================================
 * Xác minh đường nối thật:
 *   `BridgeControlEvent::OfflineModeStatus` (`offline_mode_status`)
 *   → `CupTransport` (`WebSocketCupTransport` / `MockCupTransport`)
 *   → `CupApp.vue#handleControl` (`offlineModeStatus`)
 *   → `cupOfflineMicPolicy` (`resolveCupOfflineMicEnabled` mặc định TẮT, `shouldCaptureCupMic`)
 *   → `cupMicCapture` (`getUserMedia` + `ScriptProcessor`)
 *   → `activeTransport.sendFrame(..., { type: 'mic_in', ... })`.
 */

import { defineComponent, h, nextTick } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isCupControlInbound,
  MockCupTransport,
  WebSocketCupTransport,
  type CupControlInbound,
} from '../../src/cup/CupTransport';
import {
  CUP_OFFLINE_MIC_META_NAME,
  DEFAULT_CUP_OFFLINE_MIC_ENABLED,
  parseCupOfflineMicFlag,
  resolveCupOfflineMicEnabled,
  shouldCaptureCupMic,
} from '../../src/cup/cupOfflineMicPolicy';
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

async function toggleTalkViaSpace(): Promise<void> {
  window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true }));
  window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space', bubbles: true }));
  await flushMicrotasks();
}

describe('K280 — Chính sách cupOfflineMicPolicy & schema CupTransport', () => {
  it('resolveCupOfflineMicEnabled: mặc định TẮT; tôn trọng thứ tự prop > URL > meta', () => {
    expect(DEFAULT_CUP_OFFLINE_MIC_ENABLED).toBe(false);
    expect(parseCupOfflineMicFlag(null)).toBeNull();
    expect(parseCupOfflineMicFlag(undefined)).toBeNull();
    expect(parseCupOfflineMicFlag('invalid')).toBeNull();
    expect(parseCupOfflineMicFlag('1')).toBe(true);
    expect(parseCupOfflineMicFlag('true')).toBe(true);
    expect(parseCupOfflineMicFlag('on')).toBe(true);
    expect(parseCupOfflineMicFlag('0')).toBe(false);
    expect(parseCupOfflineMicFlag('false')).toBe(false);
    expect(parseCupOfflineMicFlag('off')).toBe(false);

    expect(resolveCupOfflineMicEnabled({ search: '', doc: null })).toBe(false);
    expect(resolveCupOfflineMicEnabled({ search: '?offlineMic=1', doc: null })).toBe(true);
    expect(resolveCupOfflineMicEnabled({ prop: false, search: '?offlineMic=1', doc: null })).toBe(false);
    expect(resolveCupOfflineMicEnabled({ prop: true, search: '?offlineMic=0', doc: null })).toBe(true);

    const docWithMeta = document.implementation.createHTMLDocument('cup');
    const meta = docWithMeta.createElement('meta');
    meta.setAttribute('name', CUP_OFFLINE_MIC_META_NAME);
    meta.setAttribute('content', 'true');
    docWithMeta.head.appendChild(meta);
    expect(resolveCupOfflineMicEnabled({ search: '', doc: docWithMeta })).toBe(true);
    expect(resolveCupOfflineMicEnabled({ search: '?offlineMic=off', doc: docWithMeta })).toBe(false);

    const docWithBadMeta = document.implementation.createHTMLDocument('cup-bad');
    const badMeta = docWithBadMeta.createElement('meta');
    badMeta.setAttribute('name', CUP_OFFLINE_MIC_META_NAME);
    badMeta.setAttribute('content', 'maybe');
    docWithBadMeta.head.appendChild(badMeta);
    expect(resolveCupOfflineMicEnabled({ search: '?offlineMic=maybe', doc: docWithBadMeta })).toBe(false);
  });

  it('shouldCaptureCupMic: phủ đủ các nhánh online, offline, mute, mất WS và sidecar tắt', () => {
    // Muted luôn chặn cả online lẫn offline
    expect(
      shouldCaptureCupMic({
        effectiveMicMode: 'muted',
        bridgeConnectionState: 'reconnecting',
        transportState: 'connected',
        isSleeping: true,
        offlineMicFlagEnabled: true,
        offlineModeStatus: { active: true, sidecar_running: true },
      }),
    ).toEqual({ capture: false, mode: 'stopped' });

    // WS cục bộ chưa nối luôn chặn
    expect(
      shouldCaptureCupMic({
        effectiveMicMode: 'idle',
        bridgeConnectionState: 'reconnecting',
        transportState: 'disconnected',
        isSleeping: true,
        offlineMicFlagEnabled: true,
        offlineModeStatus: { active: true, sidecar_running: true },
      }),
    ).toEqual({ capture: false, mode: 'stopped' });

    // PC đang nối: giữ nguyên đường online (idle không thu dù offlineModeStatus còn sót)
    expect(
      shouldCaptureCupMic({
        effectiveMicMode: 'idle',
        bridgeConnectionState: 'connected',
        transportState: 'connected',
        isSleeping: false,
        offlineMicFlagEnabled: true,
        offlineModeStatus: { active: true, sidecar_running: true },
      }),
    ).toEqual({ capture: false, mode: 'stopped' });

    expect(
      shouldCaptureCupMic({
        effectiveMicMode: 'talking',
        bridgeConnectionState: 'connected',
        transportState: 'connected',
        isSleeping: false,
        offlineMicFlagEnabled: false,
        offlineModeStatus: null,
      }),
    ).toEqual({ capture: true, mode: 'online' });

    // PC mất nối + cờ bật + active & sidecar_running = true -> thu offline
    expect(
      shouldCaptureCupMic({
        effectiveMicMode: 'idle',
        bridgeConnectionState: 'reconnecting',
        transportState: 'connected',
        isSleeping: true,
        offlineMicFlagEnabled: true,
        offlineModeStatus: { active: true, sidecar_running: true },
      }),
    ).toEqual({ capture: true, mode: 'offline' });

    // PC mất nối nhưng sidecar chưa chạy -> không thu (fail-closed)
    expect(
      shouldCaptureCupMic({
        effectiveMicMode: 'idle',
        bridgeConnectionState: 'reconnecting',
        transportState: 'connected',
        isSleeping: true,
        offlineMicFlagEnabled: true,
        offlineModeStatus: { active: true, sidecar_running: false },
      }),
    ).toEqual({ capture: false, mode: 'stopped' });
  });

  it('isCupControlInbound & WebSocketCupTransport: nhận diện offline_mode_status / offline_command_result và chặn gói hỏng', async () => {
    expect(
      isCupControlInbound({
        type: 'offline_mode_status',
        active: true,
        sidecar_running: true,
      }),
    ).toBe(true);
    expect(
      isCupControlInbound({
        type: 'offline_mode_status',
        active: false,
        sidecar_running: false,
        reason: 'pc_connected',
      }),
    ).toBe(true);
    expect(
      isCupControlInbound({
        type: 'offline_mode_status',
        active: 'yes',
        sidecar_running: true,
      }),
    ).toBe(false);
    expect(
      isCupControlInbound({
        type: 'offline_mode_status',
        active: false,
        sidecar_running: false,
        reason: 123,
      }),
    ).toBe(false);
    expect(
      isCupControlInbound({
        type: 'offline_command_result',
        kind: 'get_time',
        ok: true,
        text: 'Bây giờ là 15 giờ 00.',
        spoken_time_hm: '15:00',
      }),
    ).toBe(true);
    expect(
      isCupControlInbound({
        type: 'offline_command_result',
        kind: 'get_time',
        ok: 'true',
        text: 'bad',
      }),
    ).toBe(false);

    let fakeSocket: {
      binaryType: string;
      protocol: string;
      readyState: number;
      onopen: (() => void) | null;
      onmessage: ((ev: MessageEvent) => void) | null;
      onerror: (() => void) | null;
      onclose: (() => void) | null;
      send: ReturnType<typeof vi.fn>;
      close: ReturnType<typeof vi.fn>;
    } | null = null;

    const wsTransport = new WebSocketCupTransport({
      url: 'ws://127.0.0.1:9444/ws',
      token: 'k280-test-token',
      webSocketFactory: () => {
        fakeSocket = {
          binaryType: 'blob',
          protocol: 'liva-cup-v1',
          readyState: 1,
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
          send: vi.fn(),
          close: vi.fn(),
        };
        queueMicrotask(() => fakeSocket?.onopen?.());
        return fakeSocket as unknown as WebSocket;
      },
    });

    const received: CupControlInbound[] = [];
    const errors: Error[] = [];
    wsTransport.onControl((m) => received.push(m));
    wsTransport.onError((e) => errors.push(e));

    await wsTransport.connect();
    fakeSocket!.onmessage?.(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'offline_mode_status',
          active: true,
          sidecar_running: true,
        }),
      }),
    );
    fakeSocket!.onmessage?.(
      new MessageEvent('message', {
        data: JSON.stringify({
          type: 'offline_command_result',
          kind: 'timer',
          ok: true,
          text: 'Đã hẹn giờ 5 phút.',
          timer_remaining_secs: 300,
          timer_state: 'running',
        }),
      }),
    );

    expect(errors).toHaveLength(0);
    expect(received).toHaveLength(2);
    expect(received[0]).toEqual({
      type: 'offline_mode_status',
      active: true,
      sidecar_running: true,
    });
    expect(received[1].type).toBe('offline_command_result');
    wsTransport.disconnect();
  });
});

describe('K280 (N44-PR2-CUPAPP): CupApp.vue thu khung MIC_IN khi ngoại tuyến', () => {
  const mountedWrappers: VueWrapper[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    while (mountedWrappers.length > 0) {
      mountedWrappers.pop()?.unmount();
    }
    vi.unstubAllGlobals();
  });

  function mountCup(
    transport: MockCupTransport,
    extraProps: { offlineMicEnabled?: boolean } = {},
  ): VueWrapper {
    const wrapper = mount(CupApp, {
      props: { transport, ...extraProps },
      global: {
        stubs: {
          VRMEngine: VRMEngineStub,
        },
      },
    });
    mountedWrappers.push(wrapper);
    return wrapper;
  }

  it('cờ mặc định TẮT: nhận offline_mode_status active=true không mở mic và không gửi MIC_IN', async () => {
    const { getUserMedia, pushAudioBuffer } = installMockAudioPipeline();
    const transport = new MockCupTransport();
    mountCup(transport);
    await flushMicrotasks();

    transport.emitControl({
      type: 'status',
      connection: 'reconnecting',
      paired: true,
      mic_muted: false,
    });
    transport.emitControl({
      type: 'offline_mode_status',
      active: true,
      sidecar_running: true,
    });
    await flushMicrotasks();
    pushAudioBuffer();

    expect(getUserMedia).not.toHaveBeenCalled();
    expect(transport.sentFrames.filter((f) => f.message.type === 'mic_in')).toHaveLength(0);
  });

  it('cờ BẬT: bật ngoại tuyến thì gửi MIC_IN, tắt ngoại tuyến hoặc khoá mic cứng thì ngừng ngay', async () => {
    const { getUserMedia, stopTrack, pushAudioBuffer } = installMockAudioPipeline();
    const transport = new MockCupTransport();
    mountCup(transport, { offlineMicEnabled: true });
    await flushMicrotasks();

    // 1. Mất kết nối PC, cầu nối báo bật chế độ ngoại tuyến -> bắt đầu thu & gửi MIC_IN
    transport.emitControl({
      type: 'status',
      connection: 'reconnecting',
      paired: true,
      mic_muted: false,
    });
    transport.emitControl({
      type: 'offline_mode_status',
      active: true,
      sidecar_running: true,
    });
    await flushMicrotasks();

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    pushAudioBuffer(0.3);
    const micFramesActive = transport.sentFrames.filter((f) => f.message.type === 'mic_in');
    expect(micFramesActive.length).toBeGreaterThanOrEqual(1);
    if (micFramesActive[0].message.type === 'mic_in') {
      expect(micFramesActive[0].message.data.samples.length).toBeGreaterThan(0);
    }

    // 2. Cầu nối báo tắt chế độ ngoại tuyến -> ngừng thu & không gửi thêm MIC_IN
    const countBeforeStop = micFramesActive.length;
    transport.emitControl({
      type: 'offline_mode_status',
      active: false,
      sidecar_running: false,
      reason: 'sidecar_exited',
    });
    await flushMicrotasks();

    expect(stopTrack).toHaveBeenCalledTimes(1);
    pushAudioBuffer(0.3);
    expect(transport.sentFrames.filter((f) => f.message.type === 'mic_in')).toHaveLength(
      countBeforeStop,
    );

    // 3. Bật lại ngoại tuyến rồi ấn nút khoá mic cứng trên cầu nối -> phải ngừng ngay lập tức
    transport.emitControl({
      type: 'offline_mode_status',
      active: true,
      sidecar_running: true,
    });
    await flushMicrotasks();
    expect(getUserMedia).toHaveBeenCalledTimes(2);

    transport.emitControl({
      type: 'status',
      connection: 'reconnecting',
      paired: true,
      mic_muted: true,
    });
    await flushMicrotasks();
    expect(stopTrack).toHaveBeenCalledTimes(2);
    const countAfterMute = transport.sentFrames.filter((f) => f.message.type === 'mic_in').length;
    pushAudioBuffer(0.3);
    expect(transport.sentFrames.filter((f) => f.message.type === 'mic_in')).toHaveLength(
      countAfterMute,
    );
  });

  it('PC nối lại: dừng thu ngoại tuyến ngay và quay về 100% đường mic online cũ', async () => {
    const { getUserMedia, stopTrack, pushAudioBuffer } = installMockAudioPipeline();
    const transport = new MockCupTransport();
    mountCup(transport, { offlineMicEnabled: true });
    await flushMicrotasks();

    // Bật thu ngoại tuyến khi mất nối PC
    transport.emitControl({
      type: 'status',
      connection: 'reconnecting',
      paired: true,
      mic_muted: false,
    });
    transport.emitControl({
      type: 'offline_mode_status',
      active: true,
      sidecar_running: true,
    });
    await flushMicrotasks();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    pushAudioBuffer(0.25);
    const offlineFrameCount = transport.sentFrames.filter((f) => f.message.type === 'mic_in').length;
    expect(offlineFrameCount).toBeGreaterThanOrEqual(1);

    // PC kết nối lại -> phải tắt thu ngoại tuyến ngay (chưa bấm nói thì 0 khung mới)
    transport.emitControl({
      type: 'status',
      connection: 'connected',
      paired: true,
      mic_muted: false,
    });
    await flushMicrotasks();
    expect(stopTrack).toHaveBeenCalledTimes(1);
    pushAudioBuffer(0.25);
    expect(transport.sentFrames.filter((f) => f.message.type === 'mic_in')).toHaveLength(
      offlineFrameCount,
    );

    // Dù gói offline_mode_status sót đến lúc PC đang nối cũng không tự bật mic
    transport.emitControl({
      type: 'offline_mode_status',
      active: true,
      sidecar_running: true,
    });
    await flushMicrotasks();
    expect(getUserMedia).toHaveBeenCalledTimes(1);

    // Bấm Space để nói online -> hoạt động bình thường theo đường cũ
    await toggleTalkViaSpace();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    pushAudioBuffer(0.25);
    const onlineFrameCount = transport.sentFrames.filter((f) => f.message.type === 'mic_in').length;
    expect(onlineFrameCount).toBeGreaterThan(offlineFrameCount);

    // Tắt nói online -> ngừng gửi khung
    await toggleTalkViaSpace();
    expect(stopTrack).toHaveBeenCalledTimes(2);

    // Rớt WS cục bộ tới cầu nối -> dọn trạng thái ngoại tuyến sạch (fail-closed)
    transport.disconnect();
    await flushMicrotasks();
  });
});
