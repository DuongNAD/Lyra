import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';
import type { IPlatformAdapter } from '../../src/platform/IPlatformAdapter';
import type { AvatarEngineApi } from '../../src/composables/useWidgetAvatarControl';
import type { ToolPanelView } from '../../src/types/ui';
import { useWidgetWindow } from '../../src/composables/useWidgetWindow';
import { logger } from '../../src/utils/logger';
import { chatShiftPx } from '../../src/utils/widgetStage';

function makeElementWithRect(rect: { left: number; top: number; width: number; height: number }): HTMLElement {
  return {
    getBoundingClientRect: () => ({
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      x: rect.left,
      y: rect.top,
      toJSON: () => ({}),
    }),
  } as unknown as HTMLElement;
}

function makePlatform(invokeImpl?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>): IPlatformAdapter {
  return {
    type: 'tauri',
    invokeBackend: vi.fn(invokeImpl ?? (async () => undefined)),
    listenEvent: vi.fn().mockResolvedValue(() => {}),
    emitEvent: vi.fn().mockResolvedValue(undefined),
    closeWindow: vi.fn().mockResolvedValue(undefined),
    minimizeWindow: vi.fn().mockResolvedValue(undefined),
    maximizeWindow: vi.fn().mockResolvedValue(undefined),
    startDragging: vi.fn().mockResolvedValue(undefined),
    setIgnoreCursorEvents: vi.fn().mockResolvedValue(undefined),
    openExternalUrl: vi.fn().mockResolvedValue(undefined),
    getAppVersion: vi.fn().mockResolvedValue('1.0.0'),
  } as unknown as IPlatformAdapter;
}

describe('K137 useWidgetWindow — bám mép trái/trên, vùng tương tác extra/avatar, nhịp 150ms↔500ms và lỗi IPC', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(window, 'innerWidth', { value: 1000, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('snapToEdge bám mép trái/phải, toggleCollapse cập nhật top/bottom và onDragMove bỏ qua khi chưa kéo', () => {
    const isCollapsed = ref(true);
    const win = useWidgetWindow({
      isCollapsed,
      messagesLength: ref(0),
      toolPanel: ref<ToolPanelView | null>(null),
      chatUIRef: ref(null),
      chatContainer: ref(null),
      miniIconsRef: ref(null),
      toolPanelZoneRef: ref(null),
      engineRef: ref(null),
      platform: null,
    });

    // Khi isDragging = false, onDragMove không làm thay đổi dragOffset
    win.onDragMove(new MouseEvent('mousemove', { clientX: 50, clientY: 50 }));
    expect(win.dragOffset.value).toEqual({ x: 0, y: 0 });

    // Kéo sang nửa trái màn hình -> snapToEdge phải đặt snapPosition = 'left' và x = 16 - naturalLeft
    const naturalLeft = 1000 - 16 - 48; // 936
    win.dragOffset.value = { x: -700, y: -500 };
    win.snapToEdge();
    expect(win.snapPosition.value).toBe('left');
    expect(win.dragOffset.value.x).toBe(16 - naturalLeft);

    // toggleCollapse với y ở nửa trên (800 - 60 - 500 = 240 < 400) -> 'top'
    win.toggleCollapse();
    expect(isCollapsed.value).toBe(false);
    expect(win.verticalSnapPosition.value).toBe('top');

    // Về nửa dưới (y = 0 -> 740 >= 400) -> 'bottom'
    win.dragOffset.value.y = 0;
    win.toggleCollapse();
    expect(isCollapsed.value).toBe(true);
    expect(win.verticalSnapPosition.value).toBe('bottom');

    // Không có platform -> updateInteractiveZones thoát an toàn
    expect(() => win.updateInteractiveZones()).not.toThrow();
  });

  it('onDragStart/onDragEnd gọi snapToEdge khi đang thu gọn và giữ tọa độ tự do khi đang mở rộng', () => {
    const isCollapsed = ref(true);
    const win = useWidgetWindow({
      isCollapsed,
      messagesLength: ref(0),
      toolPanel: ref<ToolPanelView | null>(null),
      chatUIRef: ref(null),
      chatContainer: ref(null),
      miniIconsRef: ref(null),
      toolPanelZoneRef: ref(null),
      engineRef: ref(null),
      platform: makePlatform(),
    });

    // Kéo sang góc trên-trái khi đang thu gọn
    win.onDragStart(new MouseEvent('mousedown', { clientX: 950, clientY: 750 }));
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 150, clientY: 150 }));
    document.dispatchEvent(new MouseEvent('mouseup'));

    expect(win.isDragging.value).toBe(false);
    expect(win.snapPosition.value).toBe('left');
    expect(win.verticalSnapPosition.value).toBe('top');
    expect(win.dragOffset.value.x).toBe(16 - (1000 - 16 - 48));

    // Khi đang mở rộng, thả ở nửa phải-dưới -> không gọi snapToEdge để ép về 0
    isCollapsed.value = false;
    win.dragOffset.value = { x: -100, y: 0 };
    win.onDragStart(new MouseEvent('mousedown', { clientX: 500, clientY: 500 }));
    document.dispatchEvent(new MouseEvent('mousemove', { clientX: 520, clientY: 520 }));
    document.dispatchEvent(new MouseEvent('mouseup'));

    expect(win.snapPosition.value).toBe('right');
    expect(win.verticalSnapPosition.value).toBe('bottom');
    expect(win.dragOffset.value.x).toBe(-80);
  });

  it('updateInteractiveZones thu thập extraZoneRefs dương, avatarBounds có đệm 12px, chế độ kéo avatar toàn màn hình và ghi log khi IPC lỗi', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const invokeMock = vi.fn().mockResolvedValue(undefined);
    const platform = makePlatform(invokeMock);

    const extraNull = ref<HTMLElement | null>(null);
    const extraZero = ref<HTMLElement | null>(makeElementWithRect({ left: 10, top: 20, width: 0, height: 40 }));
    const extraValid = ref<HTMLElement | null>(
      makeElementWithRect({ left: 10.4, top: 20.6, width: 80.2, height: 30.8 })
    );

    const isDraggingAvatar = { value: false };
    let bounds: { x: number; y: number; width: number; height: number } | null = {
      x: 5,
      y: 8,
      width: 100,
      height: 200,
    };
    const engineRef = ref<AvatarEngineApi | null>({
      getScreenBounds: () => bounds,
      // Đúng hình dạng qua template ref: boolean, không phải ref.
      get isDragging() {
        return isDraggingAvatar.value;
      },
    } as unknown as AvatarEngineApi);

    const win = useWidgetWindow({
      isCollapsed: ref(false),
      messagesLength: ref(0),
      toolPanel: ref<ToolPanelView | null>(null),
      chatUIRef: ref(null),
      chatContainer: ref(null),
      miniIconsRef: ref(null),
      toolPanelZoneRef: ref(null),
      extraZoneRefs: [extraNull, extraZero, extraValid],
      engineRef,
      platform,
    });

    // Lần 1: extraValid + avatarBounds (có pad=12, kẹp x/y >= 0)
    win.updateInteractiveZones();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenLastCalledWith('update_interactive_zones', {
      zones: [
        { x: 10, y: 21, width: 80, height: 31 },
        { x: 0, y: 0, width: 124, height: 224 },
      ],
    });

    // Lần 2: khi đang kéo avatar -> zone toàn màn hình thay cho avatarBounds
    isDraggingAvatar.value = true;
    win.updateInteractiveZones();
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(invokeMock).toHaveBeenLastCalledWith('update_interactive_zones', {
      zones: [
        { x: 10, y: 21, width: 80, height: 31 },
        { x: 0, y: 0, width: 1000, height: 800 },
      ],
    });

    // Lần 3: avatarBounds width = 0 và invokeBackend reject -> ghi cảnh báo logger.warn
    isDraggingAvatar.value = false;
    bounds = { x: 50, y: 60, width: 0, height: 100 };
    const boom = new Error('ipc unavailable');
    invokeMock.mockRejectedValueOnce(boom);
    win.updateInteractiveZones();
    await Promise.resolve();
    expect(warnSpy).toHaveBeenCalledWith('[Widget] Failed to update interactive zones:', boom);
  });

  it('màn ảo cạnh nhân vật: khung chat lùi qua cả màn, nhưng màn không thành vùng bấm', () => {
    const invokeMock = vi.fn().mockResolvedValue(undefined);
    let screen: { x: number; width: number } | null = null;
    const win = useWidgetWindow({
      isCollapsed: ref(false),
      messagesLength: ref(0),
      toolPanel: ref<ToolPanelView | null>(null),
      chatUIRef: ref(null),
      chatContainer: ref(null),
      miniIconsRef: ref(null),
      toolPanelZoneRef: ref(null),
      besideAvatar: () => screen,
      engineRef: ref({
        getScreenBounds: () => ({ x: 680, y: 100, width: 175, height: 400 }),
      } as unknown as AvatarEngineApi),
      platform: makePlatform(invokeMock),
    });
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    win.updateInteractiveZones();
    expect(win.chatShift.value).toBe(0);
    screen = { x: 865, width: 200 };
    // Khung chỉ dời khi cả hai đã đứng yên qua vài lần đo.
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(150);
      win.updateInteractiveZones();
    }
    expect(win.chatShift.value).toBe(chatShiftPx({ x: 680, width: 385 }, 1280));
    expect(win.chatShift.value).toBeGreaterThan(0);
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it.each([['', true], ['đang gõ dở', false]])(
    'màn ảo mở khi con trỏ còn trong ô chat chứa "%s": khung lùi = %s',
    (value, moves) => {
      const chat = document.createElement('div');
      const input = chat.appendChild(document.createElement('input'));
      document.body.appendChild(chat);
      input.value = value;
      input.focus();
      let screen: { x: number; width: number } | null = null;
      const win = useWidgetWindow({
        isCollapsed: ref(false),
        messagesLength: ref(0),
        toolPanel: ref<ToolPanelView | null>(null),
        chatUIRef: ref(chat),
        chatContainer: ref(null),
        miniIconsRef: ref(null),
        toolPanelZoneRef: ref(null),
        besideAvatar: () => screen,
        engineRef: ref({
          getScreenBounds: () => ({ x: 680, y: 100, width: 175, height: 400 }),
        } as unknown as AvatarEngineApi),
        platform: makePlatform(),
      });
      Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
      win.updateInteractiveZones();
      screen = { x: 865, width: 200 };
      for (let i = 0; i < 4; i++) {
        vi.advanceTimersByTime(150);
        win.updateInteractiveZones();
      }
      expect(win.chatShift.value > 0).toBe(moves);
      chat.remove();
    },
  );

  it('startZonesInterval tự hạ nhịp 150ms→500ms khi tĩnh, tăng lại 150ms khi đổi vùng hoặc watch kích hoạt', async () => {
    const invokeMock = vi.fn().mockResolvedValue(undefined);
    const platform = makePlatform(invokeMock);
    let boxWidth = 100;
    const chatUIRef = ref<HTMLElement | null>({
      getBoundingClientRect: () => ({
        left: 10,
        top: 10,
        width: boxWidth,
        height: 50,
        right: 10 + boxWidth,
        bottom: 60,
        x: 10,
        y: 10,
        toJSON: () => ({}),
      }),
    } as unknown as HTMLElement);

    const isCollapsed = ref(false);
    const messagesLength = ref(0);
    const win = useWidgetWindow({
      isCollapsed,
      messagesLength,
      toolPanel: ref<ToolPanelView | null>(null),
      chatUIRef,
      chatContainer: ref(null),
      miniIconsRef: ref(null),
      toolPanelZoneRef: ref(null),
      engineRef: ref(null),
      platform,
    });

    // Gọi 2 lần liên tiếp không được tạo thêm timer song song
    win.startZonesInterval();
    win.startZonesInterval();

    // Tick 1 (150ms): hash mới -> gửi IPC
    vi.advanceTimersByTime(150);
    expect(invokeMock).toHaveBeenCalledTimes(1);

    // Tick 2, 3, 4 (3 × 150ms): không đổi hash -> idleTickCount đạt 3 -> chuyển nhịp sang 500ms
    vi.advanceTimersByTime(450);
    expect(invokeMock).toHaveBeenCalledTimes(1);

    // Đổi kích thước vùng: sau 150ms vẫn chưa được quét vì đang ở nhịp 500ms
    boxWidth = 220;
    vi.advanceTimersByTime(150);
    expect(invokeMock).toHaveBeenCalledTimes(1);

    // Đủ 500ms -> quét thấy hash mới, gửi IPC và gọi setIntervalRate(150) quay về nhịp nhanh
    vi.advanceTimersByTime(350);
    expect(invokeMock).toHaveBeenCalledTimes(2);

    // Đổi tiếp kích thước: chỉ cần 150ms là gửi IPC ngay (chứng tỏ nhịp đã về 150ms)
    boxWidth = 260;
    vi.advanceTimersByTime(150);
    expect(invokeMock).toHaveBeenCalledTimes(3);

    // Cho tĩnh trở lại nhịp 500ms, rồi thay đổi ref được watch -> đưa nhịp về 150ms ngay
    vi.advanceTimersByTime(450);
    boxWidth = 300;
    messagesLength.value = 1;
    await nextTick();
    await nextTick();
    expect(invokeMock).toHaveBeenCalledTimes(4);

    boxWidth = 340;
    vi.advanceTimersByTime(150);
    expect(invokeMock).toHaveBeenCalledTimes(5);

    win.pauseZonesInterval();
  });
});
