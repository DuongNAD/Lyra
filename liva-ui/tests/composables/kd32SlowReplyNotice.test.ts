/**
 * kd32SlowReplyNotice.test.ts — KD32 (CHO-CO-BAO)
 * ================================================
 * Kiểm tra thông báo chờ phản hồi sau 1,5 giây trên máy yếu:
 * 1. Pure composable `useSlowReplyNotice`: ngưỡng đúng 1 500 ms, không chớp khi
 *    phản hồi nhanh, ẩn ngay khi có chữ/tiếng, phân biệt lượt đầu vs lượt sau,
 *    huỷ sạch timer khi ngắt hoặc unmount.
 * 2. Tích hợp `WidgetApp.vue` qua kênh Tauri thật (`voice:state`, `Speaker`,
 *    `native_ipc_call_stream` / `ipc-stream:<reqId>`): kiểm cả widget thu gọn
 *    (lượt nói rảnh tay) lẫn khung chat mở (lượt gõ chữ, kể cả mảnh thought).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref } from 'vue';
import {
  SLOW_REPLY_NOTICE_DELAY_MS,
  useSlowReplyNotice,
} from '../../src/composables/useSlowReplyNotice';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
  voiceChannel: null as { onmessage: ((msg: unknown) => void) | null } | null,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: tauri.invoke,
  Channel: class {
    onmessage: ((message: unknown) => void) | null = null;
  },
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: tauri.listen,
}));

vi.mock('../../src/composables/useGateway', () => ({
  useGateway: () => ({
    userProfile: ref({ name: 'Minh An', language: 'vi-VN' }),
    isConnected: ref(true),
    systemStatus: ref({}),
    configData: ref({}),
    sendMsg: vi.fn(),
    init: vi.fn(),
    saveUserProfile: vi.fn(),
    registerCallback: vi.fn(),
    unregisterCallback: vi.fn(),
  }),
}));

vi.mock('../../src/composables/useVoicePipeline', () => ({
  useVoicePipeline: () => ({
    startPipeline: vi.fn().mockResolvedValue(undefined),
    stopPipeline: vi.fn().mockResolvedValue(undefined),
    interrupt: vi.fn().mockResolvedValue(undefined),
    setPassive: vi.fn(),
    setProcessing: vi.fn(),
    keepAlive: vi.fn(),
    setLanguage: vi.fn(),
    setTtsVoice: vi.fn(),
    setWakeWordThreshold: vi.fn(),
    toggleVoice: vi.fn(),
    onWakeWordDetected: vi.fn(),
    muteWakeWord: vi.fn(),
    unmuteWakeWord: vi.fn(),
    muteWakeWordFor: vi.fn(),
    activateWebSpeechFallback: vi.fn(),
    deactivateWebSpeechFallback: vi.fn(),
    setVoiceRoute: vi.fn(),
    state: ref('PASSIVE'),
    isReady: ref(true),
    pipelineState: ref('IDLE'),
    isSpeaking: ref(false),
    userSpeaking: ref(false),
    transcript: ref(''),
    aiResponse: ref(''),
    audioLevel: ref(0),
    volumeLevel: ref(0),
    wakeWordThreshold: ref(0.015),
    wakeProbeFeedback: ref({ outcome: 'idle', score: null, transcript: '' }),
    diagnosticsPanelRef: ref(null),
    isSupported: ref(true),
    pipelineError: ref(''),
    pipelineErrorKind: ref('none'),
    voiceRoute: ref<'desktop' | 'cup'>('desktop'),
    cupRouteDeviceId: ref<string | null>(null),
  }),
}));

const speakerMock = vi.hoisted(() => ({
  stop: vi.fn(),
  flush: vi.fn(),
  close: vi.fn(),
  unblock: vi.fn(),
  isBlocked: vi.fn(() => false),
  isPlaying: vi.fn(() => false),
  hasActiveSources: vi.fn(() => false),
  setMasterVolume: vi.fn(),
  setUserVolume: vi.fn(),
  enqueueSpeakerPayload: vi.fn(),
  enqueueEncodedAudio: vi.fn().mockResolvedValue(undefined),
  getContext: vi.fn(() => ({ currentTime: 0 })),
  getAnalyser: vi.fn(() => null),
}));

vi.mock('../../src/composables/useSpeakerPlayback', () => ({
  useSpeakerPlayback: () => speakerMock,
}));

vi.mock('../../src/composables/use3DModel', () => ({
  use3DModel: () => ({
    vrm: ref(null),
    currentModelFormat: ref(null),
    loadModel: vi.fn(),
    initRenderer: vi.fn(),
    startRenderLoop: vi.fn(),
    stopRenderLoop: vi.fn(),
    dispose: vi.fn(),
    updateLookAt: vi.fn(),
    updateExpressions: vi.fn(),
    setThinking: vi.fn(),
  }),
}));

vi.mock('../../src/composables/useFaceTracking', () => ({
  useFaceTracking: () => ({
    isActive: ref(false),
    startTracking: vi.fn(),
    stopTracking: vi.fn(),
    expressions: ref({}),
    lookAt: ref({ x: 0, y: 0, z: 0 }),
  }),
}));

const engineStub = defineComponent({
  name: 'VRMEngine',
  setup(_, { expose }) {
    expose({
      setThinking: vi.fn(),
      setListening: vi.fn(),
      setSpeaking: vi.fn(),
      setPending: vi.fn(),
      setWander: vi.fn(),
      stopMoving: vi.fn(),
      clearInspection: vi.fn(),
      flush: vi.fn(),
      onBargeIn: vi.fn(),
      notifyTurnYield: vi.fn(),
      getScreenBounds: () => null,
    });
    return () => h('div', { class: 'engine-stub' });
  },
});

import WidgetApp from '../../src/WidgetApp.vue';

describe('KD32 — useSlowReplyNotice (unit)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('ẩn trước 1 500 ms, hiện đúng tại 1 500 ms và ẩn ngay khi có output đầu tiên', () => {
    const notice = useSlowReplyNotice();
    expect(SLOW_REPLY_NOTICE_DELAY_MS).toBe(1500);
    expect(notice.visible.value).toBe(false);
    expect(notice.kind.value).toBe('first');

    notice.beginWaiting();
    vi.advanceTimersByTime(1499);
    expect(notice.visible.value).toBe(false);

    vi.advanceTimersByTime(1);
    expect(notice.visible.value).toBe(true);
    expect(notice.kind.value).toBe('first');

    notice.markFirstOutput();
    expect(notice.visible.value).toBe(false);
    expect(notice.isWaiting.value).toBe(false);
    expect(notice.kind.value).toBe('subsequent');

    notice.dispose();
  });

  it('không chớp thông báo nếu phản hồi tới sớm hơn 1,5 giây và giữ nguyên lần đầu khi bị huỷ trước khi trả lời', () => {
    const notice = useSlowReplyNotice();

    // Lượt đầu bị STT rỗng / huỷ sau 800 ms -> không hiện, vẫn giữ kind='first'
    notice.beginWaiting();
    vi.advanceTimersByTime(800);
    notice.cancelWaiting();
    vi.advanceTimersByTime(5000);
    expect(notice.visible.value).toBe(false);
    expect(notice.kind.value).toBe('first');

    // Lượt trả lời nhanh 600 ms -> không bao giờ hiện, nhưng đánh dấu đã hoàn tất lượt đầu
    notice.beginWaiting();
    vi.advanceTimersByTime(600);
    notice.markFirstOutput();
    vi.advanceTimersByTime(5000);
    expect(notice.visible.value).toBe(false);
    expect(notice.kind.value).toBe('subsequent');

    // Lượt sau chậm > 1,5 giây -> hiện câu lượt tiếp theo
    notice.beginWaiting();
    vi.advanceTimersByTime(1500);
    expect(notice.visible.value).toBe(true);
    expect(notice.kind.value).toBe('subsequent');

    notice.dispose();
    expect(notice.visible.value).toBe(false);
  });

  it('gọi beginWaiting lặp lại trong cùng lượt không reset đồng hồ', () => {
    const notice = useSlowReplyNotice();
    notice.beginWaiting();
    vi.advanceTimersByTime(1000);
    notice.beginWaiting(); // duplicate event in same turn
    vi.advanceTimersByTime(500);
    expect(notice.visible.value).toBe(true);
    notice.dispose();
  });
});

describe('KD32 — WidgetApp.vue hiển thị câu báo chờ sau 1,5 giây và ẩn ngay khi có chữ hoặc tiếng', () => {
  let wrapper: VueWrapper | null = null;
  let pendingStreamResolve: ((val: { text: string; done: boolean }) => void) | null = null;
  let activeStreamReqId: string | null = null;

  const mountWidget = async () => {
    tauri.listeners.clear();
    tauri.voiceChannel = null;
    pendingStreamResolve = null;
    activeStreamReqId = null;

    tauri.listen.mockImplementation(
      async (event: string, cb: (ev: { payload: unknown }) => void) => {
        tauri.listeners.set(event, cb);
        return () => {
          tauri.listeners.delete(event);
        };
      },
    );

    const invokeBackend = vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === 'voice_subscribe') {
        tauri.voiceChannel = args.channel as { onmessage: ((msg: unknown) => void) | null };
        return { success: true };
      }
      if (cmd === 'native_ipc_call_stream') {
        activeStreamReqId = String(args.reqId ?? '');
        return new Promise((resolve) => {
          pendingStreamResolve = resolve as (val: { text: string; done: boolean }) => void;
        });
      }
      if (cmd === 'native_ipc_call') {
        const sub = args.command;
        if (sub === 'get_user_profile') return { name: 'Minh An', language: 'vi-VN' };
        if (sub === 'get_config') return { ai: { provider: 'local' }, ui: { avatarMode: '3D' } };
        if (sub === 'message:pending') return { drafts: [] };
        if (sub === 'smart_drive:pending') return { plans: [] };
        if (sub === 'consent:get') return { granted: false, active: false };
        if (sub === 'memory:history') return { messages: [], hasMore: false };
        return { ok: true };
      }
      return null;
    });

    tauri.invoke.mockImplementation(invokeBackend);

    const platform = {
      platformName: 'tauri' as const,
      invokeBackend,
      hasVaultSecret: vi.fn().mockResolvedValue(false),
      storeVaultSecret: vi.fn().mockResolvedValue(undefined),
      deleteVaultSecret: vi.fn().mockResolvedValue(undefined),
      toggleGhostMode: vi.fn().mockResolvedValue(undefined),
      onGatewayReady: vi.fn(() => () => {}),
      minimizeToTray: vi.fn(),
      quitApp: vi.fn(),
      getWindowSize: vi.fn(() => ({ width: 1280, height: 720 })),
    };

    wrapper = mount(WidgetApp, {
      global: {
        provide: { platform },
        stubs: {
          Live2DEngine: true,
          VRMEngine: engineStub,
          ResourceMeter: true,
        },
      },
    });
    await flushPromises();
    await nextTick();
    return wrapper;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.setItem('liva_wake_by_name', '0');
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('lượt nói khi widget thu gọn: hiện câu báo sau 1,5 giây và ẩn ngay khi nhận gói âm thanh Speaker hoặc voice:state=speaking', async () => {
    const w = await mountWidget();
    expect(tauri.voiceChannel?.onmessage).toBeTypeOf('function');

    // Người dùng vừa nói xong -> lõi phát voice:state = thinking
    tauri.voiceChannel!.onmessage!({
      type: 'TextEvent',
      data: { event: 'voice:state', payload: { turn_epoch: 1, state: 'thinking' } },
    });
    await nextTick();

    // Trước 1,5 giây chưa hiện câu báo
    vi.advanceTimersByTime(1499);
    await nextTick();
    expect(w.find('[data-testid="slow-reply-notice"]').exists()).toBe(false);

    // Đúng 1,5 giây: hiện câu báo cho lượt đầu, giữ pointer-events-none (Ghost Mode)
    vi.advanceTimersByTime(1);
    await nextTick();
    const pill = w.find('[data-testid="slow-reply-notice"]');
    expect(pill.exists()).toBe(true);
    expect(pill.text()).toContain('Lyra đang nghĩ, lần đầu hơi lâu một chút');
    expect(pill.classes()).toContain('pointer-events-none');

    // Nhận gói âm thanh Speaker đầu tiên -> ẩn ngay lập tức
    tauri.voiceChannel!.onmessage!({
      type: 'Speaker',
      data: { turn_epoch: 1, sample_rate: 24000, samples: [0.05, -0.05, 0.02] },
    });
    await nextTick();
    expect(w.find('[data-testid="slow-reply-notice"]').exists()).toBe(false);
  });

  it('lượt nói rỗng hoặc lỗi (voice:state=idle) tự ẩn thông báo chờ ngay lập tức', async () => {
    const w = await mountWidget();

    tauri.voiceChannel!.onmessage!({
      type: 'TextEvent',
      data: { event: 'voice:state', payload: { turn_epoch: 2, state: 'thinking' } },
    });
    vi.advanceTimersByTime(1600);
    await nextTick();
    expect(w.find('[data-testid="slow-reply-notice"]').exists()).toBe(true);

    // STT rỗng -> lõi về idle
    tauri.voiceChannel!.onmessage!({
      type: 'TextEvent',
      data: { event: 'voice:state', payload: { turn_epoch: 2, state: 'idle', reason: 'done' } },
    });
    await nextTick();
    expect(w.find('[data-testid="slow-reply-notice"]').exists()).toBe(false);
  });

  it('lượt gõ chữ khi mở khung chat: giữ câu báo qua mảnh thought, ẩn ngay khi chữ trả lời thật đầu tiên tới và đổi câu ở lượt 2', async () => {
    const w = await mountWidget();

    // Mở khung chat từ nút thu gọn
    await w.get('.collapsed-capsule button').trigger('click');
    await nextTick();

    // Gửi câu hỏi lượt 1
    const input = w.get('input.chat-input');
    await input.setValue('Hôm nay trời thế nào?');
    await input.trigger('keyup.enter');
    await flushPromises();
    await nextTick();
    expect(activeStreamReqId).toBeTruthy();

    // Quá 1,5 giây chưa có chữ -> hiện câu lượt đầu
    vi.advanceTimersByTime(1500);
    await nextTick();
    const notice1 = w.find('[data-testid="slow-reply-notice"]');
    expect(notice1.exists()).toBe(true);
    expect(notice1.text()).toContain('Lyra đang nghĩ, lần đầu hơi lâu một chút');

    // Mảnh thought nội bộ tới -> vẫn chưa có chữ trả lời thật nên giữ câu báo
    const streamCb1 = tauri.listeners.get(`ipc-stream:${activeStreamReqId}`);
    expect(streamCb1).toBeTypeOf('function');
    streamCb1!({ payload: { data: { textChunk: 'đang suy luận...', isThought: true } } });
    await nextTick();
    expect(w.find('[data-testid="slow-reply-notice"]').exists()).toBe(true);

    // Mảnh chữ trả lời thật đầu tiên tới -> ẩn ngay lập tức
    streamCb1!({ payload: { data: { textChunk: 'Hôm nay trời mát mẻ.', isThought: false } } });
    await nextTick();
    expect(w.find('[data-testid="slow-reply-notice"]').exists()).toBe(false);

    // Kết thúc lượt 1
    pendingStreamResolve?.({ text: 'Hôm nay trời mát mẻ.', done: true });
    await flushPromises();
    await nextTick();

    // Gửi câu hỏi lượt 2 và chờ > 1,5 giây -> hiện câu ngắn cho lượt tiếp theo
    await input.setValue('Còn ngày mai thì sao?');
    await input.trigger('keyup.enter');
    await flushPromises();
    vi.advanceTimersByTime(1500);
    await nextTick();
    const notice2 = w.find('[data-testid="slow-reply-notice"]');
    expect(notice2.exists()).toBe(true);
    expect(notice2.text()).toContain('Lyra đang nghĩ, chờ một chút nhé');

    // Dọn lượt 2
    pendingStreamResolve?.({ text: 'Ngày mai có nắng nhẹ.', done: true });
    await flushPromises();
  });
});
