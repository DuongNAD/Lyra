/**
 * ld12WidgetLifecycle.test.ts — Đối chứng âm/dương cho LD12-06 và LD12-13
 * - LD12-06: useWidgetTransport bỏ qua kết quả voice_subscribe khi closeTransport đã gọi
 *   trong lúc đang chờ IPC, đồng thời gỡ channel.onmessage và chặn sự kiện trễ sau khi đóng.
 * - LD12-13: useWidgetWindow gỡ listener mousemove/mouseup trên document và dừng zonesInterval
 *   khi component unmount giữa chừng lúc đang kéo thả.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { mount, flushPromises } from '@vue/test-utils';
import type { IPlatformAdapter } from '../../src/platform/IPlatformAdapter';
import { useWidgetTransport, type VoiceIpcEvent } from '../../src/composables/useWidgetTransport';
import { useWidgetWindow } from '../../src/composables/useWidgetWindow';

function makeTauriPlatform(invokeImpl: (cmd: string, args: Record<string, unknown>) => Promise<unknown>): IPlatformAdapter {
  return {
    platformName: 'tauri',
    getWindowSize: () => Promise.resolve({ width: 800, height: 600 }),
    toggleGhostMode: vi.fn(),
    minimizeToTray: vi.fn(),
    quitApp: vi.fn(),
    hasVaultSecret: vi.fn().mockResolvedValue(false),
    storeVaultSecret: vi.fn().mockResolvedValue(undefined),
    deleteVaultSecret: vi.fn().mockResolvedValue(undefined),
    onGatewayReady: vi.fn(),
    invokeBackend: vi.fn(invokeImpl),
  };
}

describe('LD12-06 — useWidgetTransport closeTransport race & channel cleanup', () => {
  it('không gán ws hay gọi onConnected nếu closeTransport được gọi khi voice_subscribe đang treo', async () => {
    let resolveSubscribe!: () => void;
    let capturedChannel: { onmessage: ((ev: VoiceIpcEvent) => void) | null } | null = null;

    const platform = makeTauriPlatform((cmd, args) => {
      if (cmd === 'voice_subscribe') {
        capturedChannel = args.channel as { onmessage: ((ev: VoiceIpcEvent) => void) | null };
        return new Promise<void>((resolve) => {
          resolveSubscribe = resolve;
        });
      }
      return Promise.resolve(null);
    });

    const engineStatus = ref('idle');
    const onConnected = vi.fn();
    const onDisconnected = vi.fn();
    const onJsonMessage = vi.fn();
    const onSpeakerBinary = vi.fn();
    const onFlushBinary = vi.fn();

    let api!: ReturnType<typeof useWidgetTransport>;
    const Host = defineComponent({
      setup() {
        api = useWidgetTransport({
          platform,
          engineStatus,
          onConnected,
          onDisconnected,
          onJsonMessage,
          onSpeakerBinary,
          onFlushBinary,
        });
        return () => h('div');
      },
    });

    const wrapper = mount(Host);
    const connectPromise = api.connectWebSocket();
    await flushPromises();

    expect(capturedChannel).not.toBeNull();
    const staleHandler = capturedChannel!.onmessage;
    expect(typeof staleHandler).toBe('function');

    // Đóng transport trước khi voice_subscribe resolve
    api.closeTransport();
    resolveSubscribe();
    await connectPromise;
    await flushPromises();

    expect(onConnected).not.toHaveBeenCalled();
    expect(api.ws.value).toBeNull();
    // @tauri-apps/api/core Channel._Channel_deliver gọi onmessage.call(this, msg), nên gỡ bằng no-op handler thay vì null
    expect(capturedChannel!.onmessage).not.toBe(staleHandler);
    expect(() => capturedChannel!.onmessage?.({ type: 'flush', data: { seq_id: 8 } })).not.toThrow();

    // Kể cả khi phía Rust còn giữ callback cũ và bắn sự kiện trễ, transport đã đóng phải bỏ qua
    staleHandler?.({ type: 'flush', data: { seq_id: 9 } });
    staleHandler?.({ type: 'text_event', data: { event: 'late_evt', payload: {} } });
    expect(onFlushBinary).not.toHaveBeenCalled();
    expect(onJsonMessage).not.toHaveBeenCalled();

    wrapper.unmount();
  });

  it('gỡ channel.onmessage và bỏ qua sự kiện trễ khi closeTransport được gọi sau khi kết nối', async () => {
    let capturedChannel: { onmessage: ((ev: VoiceIpcEvent) => void) | null } | null = null;
    const platform = makeTauriPlatform((cmd, args) => {
      if (cmd === 'voice_subscribe') {
        capturedChannel = args.channel as { onmessage: ((ev: VoiceIpcEvent) => void) | null };
      }
      return Promise.resolve(null);
    });

    const engineStatus = ref('idle');
    const onConnected = vi.fn();
    const onFlushBinary = vi.fn();
    const onJsonMessage = vi.fn();

    let api!: ReturnType<typeof useWidgetTransport>;
    const Host = defineComponent({
      setup() {
        api = useWidgetTransport({
          platform,
          engineStatus,
          onConnected,
          onDisconnected: vi.fn(),
          onJsonMessage,
          onSpeakerBinary: vi.fn(),
          onFlushBinary,
        });
        return () => h('div');
      },
    });

    const wrapper = mount(Host);
    await api.connectWebSocket();
    await flushPromises();

    expect(onConnected).toHaveBeenCalledTimes(1);
    expect(capturedChannel).not.toBeNull();
    const capturedHandler = capturedChannel!.onmessage;
    expect(typeof capturedHandler).toBe('function');

    api.closeTransport();
    expect(capturedChannel!.onmessage).not.toBe(capturedHandler);
    expect(() => capturedChannel!.onmessage?.({ type: 'flush', data: { seq_id: 41 } })).not.toThrow();

    capturedHandler?.({ type: 'flush', data: { seq_id: 42 } });
    expect(onFlushBinary).not.toHaveBeenCalled();

    wrapper.unmount();
  });
});

describe('LD12-13 — useWidgetWindow gỡ listener kéo thả và zonesInterval khi unmount', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('gỡ mousemove/mouseup khỏi document và dừng zonesInterval khi unmount lúc đang kéo thả', () => {
    vi.useFakeTimers();
    const removeSpy = vi.spyOn(globalThis.document, 'removeEventListener');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

    let winApi!: ReturnType<typeof useWidgetWindow>;
    const Host = defineComponent({
      setup() {
        winApi = useWidgetWindow({
          isCollapsed: ref(false),
          messagesLength: ref(0),
          toolPanel: ref(null),
          chatUIRef: ref(null),
          chatContainer: ref(null),
          miniIconsRef: ref(null),
          toolPanelZoneRef: ref(null),
          engineRef: ref(null),
          platform: null,
        });
        return () => h('div');
      },
    });

    const wrapper = mount(Host);
    winApi.startZonesInterval();
    winApi.onDragStart(new MouseEvent('mousedown', { clientX: 100, clientY: 100 }));
    expect(winApi.isDragging.value).toBe(true);

    // Unmount mà không có mouseup (onDragEnd chưa chạy)
    wrapper.unmount();

    expect(removeSpy).toHaveBeenCalledWith('mousemove', expect.any(Function));
    expect(removeSpy).toHaveBeenCalledWith('mouseup', expect.any(Function));
    expect(clearIntervalSpy).toHaveBeenCalled();
  });
});
