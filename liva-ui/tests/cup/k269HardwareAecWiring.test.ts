/**
 * k269HardwareAecWiring.test.ts — Test tích hợp đầu-cuối N42 (`K269`)
 * ===================================================================
 * Xác minh đường nối thật:
 *   `BridgeControlEvent::Status` (JSON `hardware_aec` / `capabilities`)
 *   → `CupTransport` (`WebSocketCupTransport` / `MockCupTransport`)
 *   → `CupApp.vue#handleControl` (`bridgeStatus`)
 *   → `createCupMicCapture({ hardwareAec: () => bridgeStatus.value })`
 *   → `buildCupMicAudioConstraints`
 *   → `navigator.mediaDevices.getUserMedia({ audio: ... })`.
 *
 * Lưu ý: KHÔNG mock `cupMicCapture` hay `cupMicAecPolicy` — chỉ giả lập Web Audio /
 * `getUserMedia` / `WebSocket` của trình duyệt để khoá đúng đường nối thực tế.
 */

import { defineComponent, h, markRaw, nextTick } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MockCupTransport,
  WebSocketCupTransport,
  type CupControlStatusInbound,
} from '../../src/cup/CupTransport';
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

function installMockAudioEnv() {
  const stopTrack = vi.fn();
  const getUserMedia = vi.fn().mockImplementation(async () => ({
    getTracks: () => [{ stop: stopTrack }],
  }));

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
        sampleRate: 48_000,
        state: 'running',
        resume: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
        destination: {},
        createMediaStreamSource: vi.fn(() => ({
          connect: vi.fn(),
          disconnect: vi.fn(),
        })),
        createScriptProcessor: vi.fn(() => ({
          onaudioprocess: null,
          connect: vi.fn(),
          disconnect: vi.fn(),
        })),
        createGain: vi.fn(() => ({
          gain: { value: 1 },
          connect: vi.fn(),
          disconnect: vi.fn(),
        })),
      };
    }),
  );

  return { getUserMedia, stopTrack };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

async function startTalkingViaSpaceKey(): Promise<void> {
  window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true }));
  window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space', bubbles: true }));
  await flushMicrotasks();
}

describe('K269 (N42-HARDWAREAEC-UI): nối hardware_aec từ CupTransport -> CupApp -> cupMicCapture -> getUserMedia', () => {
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

  function mountCup(transport: MockCupTransport | WebSocketCupTransport): VueWrapper {
    const wrapper = mount(CupApp, {
      props: { transport },
      global: {
        stubs: {
          VRMEngine: VRMEngineStub,
        },
      },
    });
    mountedWrappers.push(wrapper);
    return wrapper;
  }

  it('sự kiện status có hardware_aec: true tắt hoàn toàn AEC/NS/AGC trình duyệt khi mở mic', async () => {
    const { getUserMedia } = installMockAudioEnv();
    const transport = new MockCupTransport();
    mountCup(transport);
    await flushMicrotasks();

    const status: CupControlStatusInbound = {
      type: 'status',
      connection: 'connected',
      paired: true,
      mic_muted: false,
      hardware_aec: true,
      capabilities: ['mic_in', 'speaker_out', 'hardware_aec'],
    };
    transport.emitControl(status);
    await flushMicrotasks();

    await startTalkingViaSpaceKey();

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        channelCount: 1,
        sampleRate: 16_000,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        deviceId: { exact: 'xvf3800-id' },
      },
    });
  });

  it('sự kiện status có hardware_aec: false giữ bật echoCancellation của trình duyệt (fail-closed)', async () => {
    const { getUserMedia } = installMockAudioEnv();
    const transport = new MockCupTransport();
    mountCup(transport);
    await flushMicrotasks();

    transport.emitControl({
      type: 'status',
      connection: 'connected',
      paired: true,
      mic_muted: false,
      hardware_aec: false,
      capabilities: ['mic_in', 'hardware_aec'], // cờ boolean false phải thắng mảng capabilities
    });
    await flushMicrotasks();

    await startTalkingViaSpaceKey();

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        channelCount: 1,
        sampleRate: 16_000,
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: false,
        deviceId: { exact: 'xvf3800-id' },
      },
    });
  });

  it('sự kiện status thiếu trường hardware_aec và capabilities giữ bật echoCancellation (fail-closed)', async () => {
    const { getUserMedia } = installMockAudioEnv();
    const transport = new MockCupTransport();
    mountCup(transport);
    await flushMicrotasks();

    transport.emitControl({
      type: 'status',
      connection: 'connected',
      paired: true,
      mic_muted: false,
    });
    await flushMicrotasks();

    await startTalkingViaSpaceKey();

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        channelCount: 1,
        sampleRate: 16_000,
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: false,
        deviceId: { exact: 'xvf3800-id' },
      },
    });
  });

  it('sự kiện status chỉ gửi capabilities chứa hardware_aec vẫn tắt AEC/NS/AGC trình duyệt', async () => {
    const { getUserMedia } = installMockAudioEnv();
    const transport = new MockCupTransport();
    mountCup(transport);
    await flushMicrotasks();

    transport.emitControl({
      type: 'status',
      connection: 'connected',
      paired: true,
      mic_muted: false,
      capabilities: ['mic_in', 'hardware_aec'],
    });
    await flushMicrotasks();

    await startTalkingViaSpaceKey();

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        channelCount: 1,
        sampleRate: 16_000,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        deviceId: { exact: 'xvf3800-id' },
      },
    });
  });

  it('khi hardware_aec đổi từ false sang true lúc mic đang mở, CupApp mở lại mic với ràng buộc mới', async () => {
    const { getUserMedia, stopTrack } = installMockAudioEnv();
    const transport = new MockCupTransport();
    mountCup(transport);
    await flushMicrotasks();

    transport.emitControl({
      type: 'status',
      connection: 'connected',
      paired: true,
      mic_muted: false,
      hardware_aec: false,
    });
    await flushMicrotasks();
    await startTalkingViaSpaceKey();

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenNthCalledWith(1, {
      audio: {
        channelCount: 1,
        sampleRate: 16_000,
        echoCancellation: true,
        noiseSuppression: false,
        autoGainControl: false,
        deviceId: { exact: 'xvf3800-id' },
      },
    });

    // Cầu nối gửi status mới bật hardware_aec trong lúc đang nói -> dừng track cũ & mở lại mic tắt AEC trình duyệt
    transport.emitControl({
      type: 'status',
      connection: 'connected',
      paired: true,
      mic_muted: false,
      hardware_aec: true,
      capabilities: ['mic_in', 'hardware_aec'],
    });
    await flushMicrotasks();

    expect(stopTrack).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(getUserMedia).toHaveBeenNthCalledWith(2, {
      audio: {
        channelCount: 1,
        sampleRate: 16_000,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        deviceId: { exact: 'xvf3800-id' },
      },
    });
  });

  it('luồng WebSocketCupTransport thật nhận JSON BridgeControlEvent::Status với hardware_aec: true tắt AEC/NS/AGC ở getUserMedia', async () => {
    const { getUserMedia } = installMockAudioEnv();

    let createdSocket: {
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

    class FakeWebSocket {
      static readonly OPEN = 1;
      binaryType = 'blob';
      protocol = 'liva-cup-v1';
      readyState = FakeWebSocket.OPEN;
      onopen: (() => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      send = vi.fn();
      close = vi.fn();

      constructor(_url: string, _protocols?: string | string[]) {
        createdSocket = this;
      }
    }

    const wsTransport = markRaw(
      new WebSocketCupTransport({
        url: 'ws://127.0.0.1:9444/ws',
        token: 'k269-session-token-1234',
        webSocketFactory: (url, protocols) =>
          new FakeWebSocket(url, protocols) as unknown as WebSocket,
      }),
    );

    mountCup(wsTransport);
    await flushMicrotasks();
    expect(createdSocket).not.toBeNull();
    createdSocket?.onopen?.();
    await flushMicrotasks();
    expect(wsTransport.state).toBe('connected');

    // Phát đúng JSON do `crates/liva-cup-bridge/src/protocol.rs#BridgeControlEvent::Status` tuần tự hoá
    createdSocket?.onmessage?.({
      data: JSON.stringify({
        type: 'status',
        connection: 'connected',
        paired: true,
        server_host: '127.0.0.1',
        server_port: 9443,
        server_fp: 'aa:bb',
        attempt: 0,
        backoff_ms: 0,
        mic_muted: false,
        hardware_aec: true,
        capabilities: ['mic_in', 'speaker_out', 'hardware_aec'],
      }),
    } as MessageEvent);
    await flushMicrotasks();

    await startTalkingViaSpaceKey();

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        channelCount: 1,
        sampleRate: 16_000,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        deviceId: { exact: 'xvf3800-id' },
      },
    });
  });
});
