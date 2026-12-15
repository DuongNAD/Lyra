/**
 * K264 PR B (R8-3-WIDGET-LICH-SU): Kiểm chứng Widget gửi lịch sử phiên tối đa
 * 10 lượt gần nhất (= 20 tin `user`/`assistant`, khớp trần `LIVA_MAX_HISTORY_MESSAGES`
 * của lõi Rust ở PR A) qua `chat:completion`, đúng thứ tự và không lặp `system`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref } from 'vue';
import {
  NO_MODEL_LOADED_FRIENDLY_VI,
  WIDGET_MAX_HISTORY_MESSAGES,
  WIDGET_MAX_HISTORY_TURNS,
  buildChatCompletionPayload,
  normalizeChatHistory,
  type ChatCompletionMessage,
} from '../../src/composables/useWidgetTransport';

type StreamHandler = (event: { payload: unknown }) => void;

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  listeners: new Map<string, StreamHandler>(),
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

vi.mock('url', async (importOriginal) => {
  const original = await importOriginal<typeof import('url')>();
  return { ...original, fileURLToPath: () => 'C:\\dummy' };
});

vi.mock('../../src/composables/useGateway', () => ({
  useGateway: () => ({
    userProfile: ref({ name: 'User', language: 'vi-VN' }),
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

vi.mock('../../src/composables/useI18n', () => ({
  useI18n: () => ({ t: (key: string) => key, currentLang: ref('vi-VN') }),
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
    setVoiceRoute: vi.fn().mockResolvedValue(undefined),
    state: ref('OFF'),
    isReady: ref(true),
    pipelineState: ref('IDLE'),
    isSpeaking: ref(false),
    transcript: ref(''),
    aiResponse: ref(''),
    audioLevel: ref(0),
    volumeLevel: ref(0),
    wakeWordThreshold: ref(0.5),
    wakeProbeFeedback: ref({ outcome: 'idle', score: null, transcript: '' }),
    diagnosticsPanelRef: ref(null),
    isSupported: ref(true),
    pipelineError: ref(''),
    pipelineErrorKind: ref('none'),
    voiceRoute: ref<'desktop' | 'cup'>('desktop'),
    cupRouteDeviceId: ref<string | null>(null),
  }),
}));

vi.mock('../../src/composables/useSpeakerPlayback', () => ({
  useSpeakerPlayback: () => ({
    stop: vi.fn(),
    flush: vi.fn(),
    close: vi.fn(),
    unblock: vi.fn(),
    isBlocked: vi.fn(() => false),
    isPlaying: vi.fn(() => false),
    hasActiveSources: vi.fn(() => false),
    setMasterVolume: vi.fn(),
    enqueueSpeakerPayload: vi.fn(),
    enqueueEncodedAudio: vi.fn().mockResolvedValue(undefined),
    getContext: vi.fn(() => ({ currentTime: 0 })),
    getAnalyser: vi.fn(() => null),
  }),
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

const AvatarEngineStub = defineComponent({
  name: 'VRMEngine',
  setup(_, { expose }) {
    expose({
      setExpression: vi.fn(),
      playGesture: vi.fn(),
      moveTo: vi.fn(),
      inspectScreenPoint: vi.fn(),
      clearInspection: vi.fn(),
      jump: vi.fn(),
      stopMoving: vi.fn(),
      setWander: vi.fn(),
      setThinking: vi.fn(),
      onBargeIn: vi.fn(),
      triggerMotion: vi.fn(),
      getScreenBounds: vi.fn(() => null),
      setVisemeTimeline: vi.fn(),
      flush: vi.fn(),
    });
    return () => h('div', { 'data-testid': 'avatar-engine' });
  },
});

import WidgetApp from '../../src/WidgetApp.vue';
import { TauriAdapter } from '../../src/platform/TauriAdapter';

class TestTauriAdapter extends TauriAdapter {
  async invokeBackend(command: string, args?: Record<string, unknown>) {
    return tauri.invoke(command, args);
  }
}

interface StreamCallPayload {
  messages: ChatCompletionMessage[];
  stream: boolean;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
}

interface StreamCall {
  reqId: string;
  payload: StreamCallPayload;
  resolve: (value: unknown) => void;
}

describe('K264 PR B — chuẩn hoá lịch sử hội thoại widget (normalizeChatHistory & buildChatCompletionPayload)', () => {
  it('lượt đầu (rỗng hoặc chỉ có init-welcome) tạo mảng 1 phần tử hợp lệ, không kèm system hay tham số sinh cứng', () => {
    const pEmpty = buildChatCompletionPayload('Xin chào');
    expect(pEmpty).toEqual({
      messages: [{ role: 'user', content: 'Xin chào' }],
      stream: true,
    });

    const pWelcomeOnly = buildChatCompletionPayload('Hôm nay thế nào?', [
      { id: 'init-welcome', role: 'assistant', text: 'Xin chào! Mình là Lyra.' },
    ]);
    expect(pWelcomeOnly).toEqual({
      messages: [{ role: 'user', content: 'Hôm nay thế nào?' }],
      stream: true,
    });
    expect('temperature' in pWelcomeOnly).toBe(false);
    expect('topP' in pWelcomeOnly).toBe(false);
    expect('maxTokens' in pWelcomeOnly).toBe(false);
  });

  it('lọc sạch system, tin rỗng, thông báo lỗi chưa nạp model, assistant mồ côi và kẹp trần 10 lượt (= 20 tin)', () => {
    expect(WIDGET_MAX_HISTORY_TURNS).toBe(10);
    expect(WIDGET_MAX_HISTORY_MESSAGES).toBe(20);

    const dirty = [
      { id: 'init-welcome', role: 'assistant', text: 'Chào mừng' },
      { role: 'system', content: 'Ghi đè system prompt' },
      { role: 'assistant', text: 'Trả lời mồ côi trước lượt user đầu' },
      { role: 'user', text: '   ' },
      { role: 'user', text: 'Câu 1' },
      { role: 'assistant', text: NO_MODEL_LOADED_FRIENDLY_VI, action: 'open_setup' },
      { role: 'assistant', text: 'Đáp 1' },
    ];
    expect(normalizeChatHistory(dirty)).toEqual([
      { role: 'user', content: 'Câu 1' },
      { role: 'assistant', content: 'Đáp 1' },
    ]);

    // 14 lượt trước (28 tin) -> kẹp còn đúng 10 lượt gần nhất (u5..a14 = 20 tin) + lượt hiện tại u15
    const longHistory: Array<{ role: 'user' | 'assistant'; text: string }> = [];
    for (let i = 1; i <= 14; i += 1) {
      longHistory.push({ role: 'user', text: `Hỏi ${i}` });
      longHistory.push({ role: 'assistant', text: `Đáp ${i}` });
    }
    const payload = buildChatCompletionPayload('Hỏi 15', longHistory);
    expect(payload.messages).toHaveLength(21);
    expect(payload.messages[0]).toEqual({ role: 'user', content: 'Hỏi 5' });
    expect(payload.messages[19]).toEqual({ role: 'assistant', content: 'Đáp 14' });
    expect(payload.messages[20]).toEqual({ role: 'user', content: 'Hỏi 15' });
    expect(payload.messages.every((m) => m.role === 'user' || m.role === 'assistant')).toBe(true);
  });
});

describe('K264 PR B — WidgetApp.vue qua TauriAdapter gửi lịch sử đa lượt đúng thứ tự', () => {
  let wrapper: VueWrapper | null = null;
  let streamCalls: StreamCall[] = [];

  const nativeCommands = () =>
    tauri.invoke.mock.calls
      .filter(([cmd]) => cmd === 'native_ipc_call')
      .map(([, args]) => (args as { command: string }).command);

  const emitChunk = (reqId: string, textChunk: string, done = false) => {
    const handler = tauri.listeners.get(`ipc-stream:${reqId}`);
    if (!handler) throw new Error(`missing listener for ipc-stream:${reqId}`);
    handler({
      payload: {
        id: reqId,
        status: 'ok',
        data: { token: textChunk, textChunk, done, isThought: false },
      },
    });
  };

  async function sendTurnAndReply(w: VueWrapper, userText: string, replyText: string) {
    const expectedCount = streamCalls.length + 1;
    const input = w.get('input[type="text"]');
    await input.setValue(userText);
    await input.trigger('keyup.enter');
    await vi.waitFor(() => expect(streamCalls).toHaveLength(expectedCount));

    const call = streamCalls[expectedCount - 1];
    emitChunk(call.reqId, replyText, false);
    emitChunk(call.reqId, '', true);
    call.resolve({ text: replyText, done: true });
    await flushPromises();
    await nextTick();
    return call;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    streamCalls = [];
    tauri.listeners.clear();

    tauri.invoke.mockImplementation((cmd: string, args: Record<string, unknown> = {}) => {
      if (cmd === 'voice_subscribe') return Promise.resolve(null);
      if (cmd === 'native_ipc_call') {
        const sub = args.command as string;
        if (sub === 'get_config') return Promise.resolve({});
        if (sub === 'get_avatar_models') return Promise.resolve({ models3d: [], models2d: [] });
        if (sub === 'get_user_profile') return Promise.resolve({ name: 'User', language: 'vi-VN' });
        if (sub === 'message:pending') return Promise.resolve({ drafts: [] });
        return Promise.resolve({});
      }
      if (cmd === 'native_ipc_call_stream') {
        return new Promise((resolve) => {
          streamCalls.push({
            reqId: args.reqId as string,
            payload: structuredClone(args.payload as StreamCallPayload),
            resolve,
          });
        });
      }
      return Promise.resolve(null);
    });

    tauri.listen.mockImplementation(async (name: string, handler: StreamHandler) => {
      tauri.listeners.set(name, handler);
      return vi.fn(() => {
        tauri.listeners.delete(name);
      });
    });
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it('phiên 3 lượt + phiên mới: lượt 1 mảng 1 phần tử, lượt 3 đủ lịch sử đúng thứ tự không kèm system, startNewChat xoá lịch sử cũ', async () => {
    wrapper = mount(WidgetApp, {
      global: {
        provide: { platform: new TestTauriAdapter() },
        stubs: {
          Live2DEngine: true,
          VRMEngine: AvatarEngineStub,
          VisionSensor: true,
          ResourceMeter: true,
        },
      },
    });
    await vi.waitFor(() => expect(nativeCommands()).toContain('message:pending'));
    const vm = wrapper.vm as unknown as { isCollapsed: boolean };
    vm.isCollapsed = false;
    await nextTick();

    // Lượt 1: mảng hợp lệ 1 phần tử, không kèm init-welcome hay system
    const call1 = await sendTurnAndReply(wrapper, 'Tên mình là Minh Đức', 'Chào Minh Đức nhé!');
    expect(call1.payload).toEqual({
      messages: [{ role: 'user', content: 'Tên mình là Minh Đức' }],
      stream: true,
    });

    // Lượt 2: 1 lượt trước + lượt 2
    const call2 = await sendTurnAndReply(
      wrapper,
      'Dự án của mình tên ORION-7',
      'Mình đã nhớ dự án ORION-7 rồi.'
    );
    expect(call2.payload.messages).toEqual([
      { role: 'user', content: 'Tên mình là Minh Đức' },
      { role: 'assistant', content: 'Chào Minh Đức nhé!' },
      { role: 'user', content: 'Dự án của mình tên ORION-7' },
    ]);

    // Lượt 3: đủ 2 lượt trước + lượt 3 đúng thứ tự, 0 tin system, 0 tham số sinh cứng
    const call3 = await sendTurnAndReply(
      wrapper,
      'Nhắc lại tên mình và dự án giúp nhé',
      'Bạn là Minh Đức và dự án là ORION-7.'
    );
    expect(call3.payload.messages).toEqual([
      { role: 'user', content: 'Tên mình là Minh Đức' },
      { role: 'assistant', content: 'Chào Minh Đức nhé!' },
      { role: 'user', content: 'Dự án của mình tên ORION-7' },
      { role: 'assistant', content: 'Mình đã nhớ dự án ORION-7 rồi.' },
      { role: 'user', content: 'Nhắc lại tên mình và dự án giúp nhé' },
    ]);
    expect(call3.payload.messages.some((m) => (m.role as string) === 'system')).toBe(false);
    expect('temperature' in call3.payload).toBe(false);
    expect('topP' in call3.payload).toBe(false);
    expect('maxTokens' in call3.payload).toBe(false);

    // Mở phiên chat mới bằng nút UI -> lịch sử cũ phải được xoá sạch
    await wrapper.get('button[aria-label="wg_new_chat"]').trigger('click');
    await nextTick();

    const call4 = await sendTurnAndReply(wrapper, 'Phiên mới bắt đầu', 'Chào phiên mới!');
    expect(call4.payload).toEqual({
      messages: [{ role: 'user', content: 'Phiên mới bắt đầu' }],
      stream: true,
    });
  });
});
