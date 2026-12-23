import { effectScope, nextTick, ref, shallowRef } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HOLO_LONG_SPEECH_MS, useHoloScreen } from '../../src/composables/useHoloScreen';
import type { ToolPanelView } from '../../src/types/ui';
import type { AvatarEngineApi } from '../../src/composables/useWidgetAvatarControl';

function setup(x = 0.85) {
  const played: string[] = [];
  const engine = {
    isDragging: false,
    playGesture: (name: string) => void played.push(name),
    stopMoving: vi.fn(),
    locomotionSnapshot: () => ({ x, y: 0.96 }),
  };
  const toolPanel = ref<ToolPanelView | null>(null);
  const listening = ref(false);
  const speaking = ref(false);
  const scope = effectScope();
  const holo = scope.run(() => useHoloScreen({
    toolPanel,
    engineRef: shallowRef(engine as unknown as AvatarEngineApi),
    avatarScale: () => 0.48,
    listening,
    speaking,
    obstacles: () => [],
  }))!;
  const start = (tool = 'get_weather') => { toolPanel.value = { tool, state: 'loading', payload: null }; };
  const done = (tool = 'get_weather') => { toolPanel.value = { tool, state: 'done', payload: {} }; };
  return { holo, scope, engine, toolPanel, listening, speaking, played, start, done };
}

describe('useHoloScreen', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] }); localStorage.clear(); });
  afterEach(() => vi.useRealTimers());

  it('mở, chạm, chỉ vào kết quả; đóng thì gập rồi không còn hẹn giờ nào', async () => {
    const t = setup();
    t.start();
    vi.advanceTimersByTime(800);
    t.done();
    vi.advanceTimersByTime(600);
    expect(t.played).toEqual(['holo_open', 'holo_point']);
    t.toolPanel.value = null;
    await nextTick();
    expect(t.holo.open.value).toBe(true);
    vi.advanceTimersByTime(400);
    expect(t.holo.open.value).toBe(false);
    expect(t.played).toEqual(['holo_open', 'holo_point', 'holo_close']);
    expect(vi.getTimerCount()).toBe(0);
    t.scope.stop();
  });

  it('sát mép trái thì màn sang phải và dùng động tác tay bên kia', () => {
    const t = setup(0.03);
    t.start();
    expect(t.holo.side.value).toBe('right');
    expect(t.played).toEqual(['holo_open_r']);
    t.scope.stop();
  });

  it('bị xách thì tan trong 0,25 giây và bỏ nội dung đã xong', () => {
    const t = setup();
    t.start();
    t.done();
    t.engine.isDragging = true;
    vi.advanceTimersByTime(350);
    expect(t.holo.open.value).toBe(false);
    expect(t.toolPanel.value).toBeNull();
    t.scope.stop();
  });

  it('nói ngắn thì giữ màn, nói dài thì tan', () => {
    const t = setup();
    t.start();
    t.done();
    t.speaking.value = true;
    vi.advanceTimersByTime(HOLO_LONG_SPEECH_MS - 500);
    expect(t.holo.open.value).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(t.holo.open.value).toBe(false);
    t.scope.stop();
  });

  it('công cụ còn chạy mà màn đã tan vì người dùng nói: kết quả về thì mở lại', () => {
    const t = setup();
    t.start();
    t.listening.value = true;
    vi.advanceTimersByTime(2_500);
    expect(t.holo.open.value).toBe(false);
    expect(t.toolPanel.value?.state).toBe('loading');
    t.listening.value = false;
    t.done();
    expect(t.holo.open.value).toBe(true);
    t.scope.stop();
  });

  it('tắt trong cài đặt thì không mở, không động tác, không hẹn giờ', () => {
    localStorage.setItem('liva_ui_holo_screen', '0');
    const t = setup();
    t.start();
    expect(t.holo.open.value).toBe(false);
    expect(t.played).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    t.scope.stop();
  });
});
