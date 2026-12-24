/**
 * N96 (R17-2): widget vẫn dùng được khi không hiện được nhân vật 3D.
 * Chạy WidgetApp + VRMEngine + useAvatarWorkerBridge thật; chỉ giả ranh giới WebGL (use3DModel/Worker).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { nextTick, ref } from 'vue';

const h = vi.hoisted(() => ({
  fns: new Map<string, ReturnType<typeof vi.fn>>(),
  speaker: { options: null as null | { onPlaybackStarted: () => void; onQueueDrained: () => void } },
  voiceState: null as unknown as { value: string },
}));

const fn = (name: string) => {
  let f = h.fns.get(name);
  if (!f) {
    f = vi.fn();
    h.fns.set(name, f);
  }
  return f;
};

/** Mọi phương thức là vi.fn theo tên; `then` phải vắng để Promise không coi đây là thenable. */
const autoStub = (base: Record<string, unknown>) =>
  new Proxy(base, {
    get: (target, prop) => {
      if (prop === 'then') return undefined;
      return prop in target ? target[prop as string] : fn(String(prop));
    },
  });

vi.mock('../../src/composables/use3DModel', () => ({
  use3DModel: () => autoStub({ currentModelFormat: ref('vrm'), vrm: ref(null) }),
}));
vi.mock('../../src/composables/useFaceTracking', () => ({
  useFaceTracking: () => ({
    faceData: ref({ isDetected: false }),
    isTracking: ref(false),
    startTracking: vi.fn(),
    stopTracking: vi.fn(),
    captureFrame: vi.fn(),
  }),
}));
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
vi.mock('../../src/composables/useVoicePipeline', async () => {
  const { ref: r } = await import('vue');
  const state = r('OFF');
  h.voiceState = state;
  const base: Record<string, unknown> = {
    state,
    isReady: r(false),
    volumeLevel: r(0),
    wakeWordThreshold: r(0.5),
    wakeProbeFeedback: r({ outcome: 'idle', score: null, transcript: '' }),
    diagnosticsPanelRef: r(null),
    pipelineError: r(''),
    pipelineErrorKind: r('none'),
    voiceRoute: r('desktop'),
    isSupported: r(true),
  };
  return {
    useVoicePipeline: () =>
      new Proxy(base, {
        get: (target, prop) => {
          if (prop === 'then') return undefined;
          if (!(prop in target)) target[prop as string] = vi.fn().mockResolvedValue(undefined);
          return target[prop as string];
        },
      }),
  };
});
vi.mock('../../src/composables/useSpeakerPlayback', () => ({
  useSpeakerPlayback: (options: NonNullable<typeof h.speaker.options>) => {
    h.speaker.options = options;
    return autoStub({ getContext: () => null, getAnalyser: () => null });
  },
}));

import WidgetApp from '../../src/WidgetApp.vue';

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static last: MockWebSocket | null = null;
  readyState = MockWebSocket.CONNECTING;
  binaryType: BinaryType = 'blob';
  onopen: ((event: Event) => void) | null = null;
  onmessage = null;
  onerror = null;
  onclose = null;
  send = vi.fn();
  close = vi.fn();
  constructor() {
    MockWebSocket.last = this;
  }
}

const invokeBackend = vi.fn().mockResolvedValue(null);
let wrapper: VueWrapper | null = null;

async function settle() {
  for (let i = 0; i < 4; i += 1) {
    await vi.dynamicImportSettled();
    await flushPromises();
    await nextTick();
  }
}

async function mountWidget() {
  wrapper = mount(WidgetApp, {
    global: {
      provide: { platform: { platformName: 'web', invokeBackend } },
      stubs: { ResourceMeter: true },
    },
  });
  await settle();
  return wrapper;
}

const fallbackOf = (w: VueWrapper) => w.find('[data-testid="avatar-fallback"]');
const loadedPaths = () => fn('loadModel').mock.calls.map((c) => c[0] as string);
const missAll = () => fn('loadModel').mockRejectedValue(new Error('404 Not Found'));

const canvasOf = (w: VueWrapper) =>
  w.find('.vrm-container canvas').element as HTMLCanvasElement;

type Reply = (event: MessageEvent | ErrorEvent) => void;
type Script = (msg: { type: string }, reply: Reply) => void;
interface StubWorker {
  onmessage: ((ev: MessageEvent) => void) | null;
  onerror: ((ev: ErrorEvent) => void) | null;
}

const workerMessage = (data: object) => new MessageEvent('message', { data });
const workerError = (message: string) => workerMessage({ type: 'ERROR', message });
const healthyWorker: Script = (msg, reply) => {
  if (msg.type === 'LOAD_MODEL') reply(workerMessage({ type: 'MODEL_LOADED', format: 'vrm' }));
  if (msg.type === 'LOAD_ANIMATIONS') {
    reply(workerMessage({ type: 'ANIMATIONS_LOADED', loaded: [], failures: {} }));
  }
};

/** Bật đường Worker + OffscreenCanvas; `construct` cho phép giả lỗi tạo worker. */
async function withWorker(
  script: Script,
  run: (workers: StubWorker[]) => Promise<void>,
  construct?: () => void
) {
  const workers: StubWorker[] = [];
  class Stub implements StubWorker {
    onmessage: StubWorker['onmessage'] = null;
    onerror: StubWorker['onerror'] = null;
    terminate = vi.fn();
    constructor() {
      construct?.();
      workers.push(this);
    }
    postMessage = (msg: { type: string }) =>
      script(msg, (event) =>
        queueMicrotask(() => {
          if (event instanceof ErrorEvent) this.onerror?.(event);
          else this.onmessage?.(event);
        })
      );
  }
  const original = HTMLCanvasElement.prototype.transferControlToOffscreen;
  vi.stubGlobal('Worker', Stub);
  vi.stubGlobal('OffscreenCanvas', class {});
  HTMLCanvasElement.prototype.transferControlToOffscreen = vi.fn(() => ({}) as OffscreenCanvas);
  try {
    await run(workers);
  } finally {
    wrapper?.unmount();
    wrapper = null;
    HTMLCanvasElement.prototype.transferControlToOffscreen = original;
  }
}

beforeEach(() => {
  h.fns.clear();
  fn('loadModel').mockResolvedValue(undefined);
  fn('loadAnimationClips').mockResolvedValue({ loaded: [], failures: {} });
  invokeBackend.mockClear();
  if (h.voiceState) h.voiceState.value = 'OFF';
  vi.stubGlobal('WebSocket', MockWebSocket);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.unstubAllGlobals();
});

describe('N96: thiếu nhân vật 3D', () => {
  it('thiếu cả năm ứng viên: hiện diện thay thế bằng tiếng Việt, không lộ lỗi kỹ thuật', async () => {
    missAll();
    const w = await mountWidget();

    expect(loadedPaths()).toHaveLength(6);
    const fallback = fallbackOf(w);
    expect(fallback.exists()).toBe(true);
    expect(fallback.attributes('data-kind')).toBe('missing-model');
    expect(fallback.text()).toContain('Mình chưa hiện được nhân vật 3D');
    expect(w.find('.vrm-error').exists()).toBe(false);
    expect(w.text()).not.toContain('Model load failed');
    expect(w.text()).not.toContain('404');
    const canvas = w.find('.vrm-container canvas').element as HTMLCanvasElement;
    expect(canvas.style.visibility).toBe('hidden');
    expect(canvas.style.pointerEvents).toBe('none');
  });

  it('chỉ có ứng viên cuối: nạp bình thường, không hiện trạng thái thay thế', async () => {
    fn('loadModel').mockImplementation(async (path: string) => {
      if (path !== '/models/vrm/Liva.vrm') throw new Error('404 Not Found');
    });
    const w = await mountWidget();

    expect(loadedPaths().at(-1)).toBe('/models/vrm/Liva.vrm');
    expect(loadedPaths()).toHaveLength(6);
    expect(fallbackOf(w).exists()).toBe(false);
    const canvas = w.find('.vrm-container canvas').element as HTMLCanvasElement;
    expect(canvas.style.visibility).toBe('visible');
    expect(canvas.style.pointerEvents).toBe('auto');
  });

  it('WebGL hỏng ở main thread: thông báo đồ hoạ, kể cả khi ứng viên sau nạp được', async () => {
    fn('initRenderer').mockImplementation(() => {
      throw new Error('Error creating WebGL context.');
    });
    const w = await mountWidget();

    const fallback = fallbackOf(w);
    expect(fallback.attributes('data-kind')).toBe('render');
    expect(fallback.text()).toContain('Máy chưa vẽ được đồ hoạ 3D');
    expect(w.text()).not.toContain('chưa hiện được nhân vật');
    expect(w.text()).not.toContain('WebGL context');
  });

  it('WebGL hỏng trong worker (INIT thất bại) không bị báo thành thiếu nhân vật', async () => {
    await withWorker(
      (msg, reply) => {
        if (msg.type === 'INIT') reply(workerError('Worker INIT failed: no GPU'));
        if (msg.type === 'LOAD_MODEL') reply(workerError('LOAD_MODEL failed: 404'));
      },
      async () => {
        const w = await mountWidget();
        expect(fallbackOf(w).attributes('data-kind')).toBe('render');
      }
    );
  });

  it('INIT của worker hỏng thì model parse được vẫn không xoá thông báo đồ hoạ', async () => {
    await withWorker(
      (msg, reply) => {
        if (msg.type === 'INIT') reply(workerError('Worker INIT failed: no GPU'));
        healthyWorker(msg, reply);
      },
      async () => {
        const w = await mountWidget();
        expect(fallbackOf(w).attributes('data-kind')).toBe('render');
        expect(canvasOf(w).style.visibility).toBe('hidden');
      }
    );
  });

  it('initRenderer ném lỗi không nhắc WebGL vẫn là lỗi đồ hoạ dù model nạp được', async () => {
    fn('initRenderer').mockImplementation(() => {
      throw new TypeError('cannot read properties of null');
    });
    const w = await mountWidget();
    expect(fallbackOf(w).attributes('data-kind')).toBe('render');
  });

  it('lỗi worker chung sau khi nhân vật đã hiện chỉ ghi log, không ẩn nhân vật', async () => {
    await withWorker(healthyWorker, async (workers) => {
      const w = await mountWidget();
      expect(fallbackOf(w).exists()).toBe(false);

      workers[0].onerror?.(new ErrorEvent('error', { message: 'bad animation message' }));
      await settle();

      expect(fallbackOf(w).exists()).toBe(false);
      expect(canvasOf(w).style.visibility).toBe('visible');
      expect(w.find('.vrm-error').exists()).toBe(false);
    });
  });

  it('lỗi worker chung trong lúc nạp được gỡ khi nhân vật nạp xong', async () => {
    let fail = true;
    await withWorker(
      (msg, reply) => {
        if (msg.type === 'LOAD_MODEL' && fail) {
          fail = false;
          reply(new ErrorEvent('error', { message: 'bad animation message' }));
          return;
        }
        healthyWorker(msg, reply);
      },
      async () => {
        const w = await mountWidget();
        expect(fallbackOf(w).exists()).toBe(false);
        expect(canvasOf(w).style.visibility).toBe('visible');
      }
    );
  });

  it('không tạo được worker nhưng main thread vẽ được thì vẫn hiện nhân vật', async () => {
    const attempted = vi.fn();
    await withWorker(
      healthyWorker,
      async () => {
        const w = await mountWidget();
        expect(attempted).toHaveBeenCalled();
        expect(fn('initRenderer')).toHaveBeenCalled();
        expect(fallbackOf(w).exists()).toBe(false);
        expect(canvasOf(w).style.visibility).toBe('visible');
      },
      () => {
        attempted();
        throw new Error('Worker blocked by CSP');
      }
    );
  });

  it('trạng thái thay thế đổi theo nghe, nghĩ, nói rồi về rảnh', async () => {
    missAll();
    const w = await mountWidget();
    const state = () => [
      fallbackOf(w).attributes('data-state'),
      fallbackOf(w).find('.avatar-fallback-state').text(),
    ];

    expect(state()).toEqual(['idle', 'Sẵn sàng']);
    h.voiceState.value = 'ACTIVE';
    await nextTick();
    expect(state()).toEqual(['listen', 'Đang nghe']);
    h.voiceState.value = 'PROCESSING';
    await nextTick();
    expect(state()).toEqual(['think', 'Đang nghĩ']);
    h.speaker.options?.onPlaybackStarted();
    await nextTick();
    expect(state()).toEqual(['speak', 'Đang trả lời']);
    h.voiceState.value = 'OFF';
    h.speaker.options?.onQueueDrained();
    await nextTick();
    expect(state()).toEqual(['idle', 'Sẵn sàng']);
  });

  it('vẫn gửi được tin và mở được cài đặt khi đang ở trạng thái thay thế', async () => {
    missAll();
    const w = await mountWidget();
    const socket = MockWebSocket.last as MockWebSocket;
    socket.readyState = MockWebSocket.OPEN;
    socket.onopen?.(new Event('open'));
    await settle();

    await w.find('button[aria-label="Mở rộng khung trò chuyện"]').trigger('click');
    const input = w.find('input.chat-input');
    await input.setValue('chào bạn');
    await input.trigger('keyup.enter');
    expect(socket.send.mock.calls.map((c) => String(c[0])).join()).toContain('chào bạn');

    await w.find('button[aria-label="Cài đặt"]').trigger('click');
    expect(invokeBackend).toHaveBeenCalledWith('open_dashboard');
    expect(fallbackOf(w).exists()).toBe(true);
  });
});
