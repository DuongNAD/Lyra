import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, ref } from 'vue';
import {
  MONITOR_FADE_MS,
  MONITOR_STROLL_MAX_MS,
  useMonitorTravel,
  type MonitorTravelEngine,
} from '../../src/composables/useMonitorTravel';

const monitors = (sides: Partial<Record<'left' | 'right' | 'up' | 'down', string | null>>) => ({
  current: 'A',
  monitors: [],
  neighbours: { left: null, right: null, up: null, down: null, ...sides },
});

function setup(reply: { sides?: Parameters<typeof monitors>[0]; moved?: boolean; missing?: boolean; wander?: boolean }) {
  const position = { x: 0.5, y: 1 };
  const engine = {
    moveTo: vi.fn((x: number) => {
      position.x = x;
    }),
    teleport: vi.fn((x: number, y: number) => {
      position.x = x;
      position.y = y;
    }),
    setWander: vi.fn(),
    locomotionSnapshot: () => ({ ...position }),
  };
  const invoke = vi.fn(async (command: string) => {
    if (reply.missing) throw new Error('command not found');
    return command === 'widget_monitors' ? monitors(reply.sides ?? {}) : { moved: reply.moved ?? true, current: 'B' };
  });
  const busy = { value: false };
  const restoreWander = vi.fn();
  const scope = effectScope();
  const travel = scope.run(() =>
    useMonitorTravel({
      engineRef: ref<MonitorTravelEngine | null>(engine),
      invoke,
      isBusy: () => busy.value,
      restoreWander,
      isWanderEnabled: () => reply.wander ?? true,
      random: () => 0.5,
    }),
  )!;
  const moves = () => invoke.mock.calls.filter(([command]) => command === 'widget_move_to_monitor');
  return { travel, engine, invoke, busy, restoreWander, moves };
}

describe('useMonitorTravel — Lyra đi qua nhiều màn hình (giả lập)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('đi tới mép phải, mờ đi, sang màn bên cạnh rồi hiện ở mép trái và đi tiếp vào trong', async () => {
    const { travel, engine, moves, restoreWander } = setup({ sides: { right: 'B' } });
    await travel.refresh();
    const done = travel.stroll('right');
    await vi.advanceTimersByTimeAsync(130);
    expect(engine.moveTo).toHaveBeenNthCalledWith(1, 0.94, 1);
    expect(travel.isCrossing.value).toBe(true);
    expect(moves()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(MONITOR_FADE_MS + 10);
    expect(await done).toBe(true);
    expect(moves()).toEqual([['widget_move_to_monitor', { direction: 'right' }]]);
    expect(engine.teleport).toHaveBeenCalledWith(0.06, 1);
    expect(engine.moveTo).toHaveBeenLastCalledWith(0.4, 1);
    expect(travel.isCrossing.value).toBe(false);
    expect(restoreWander).toHaveBeenCalledTimes(1);
  });

  it('chưa bật tự đi lại thì hẹn giờ không đưa Lyra sang màn khác', async () => {
    const { travel, engine, moves } = setup({ sides: { right: 'B' }, wander: false });
    await travel.start();
    await vi.advanceTimersByTimeAsync(MONITOR_STROLL_MAX_MS * 3);
    expect(engine.moveTo).not.toHaveBeenCalled();
    expect(moves()).toHaveLength(0);
  });

  it('chỉ một màn thì không bao giờ tự đi sang đâu', async () => {
    const { travel, engine, moves } = setup({});
    await travel.start();
    await vi.advanceTimersByTimeAsync(MONITOR_STROLL_MAX_MS * 3);
    expect(engine.moveTo).not.toHaveBeenCalled();
    expect(moves()).toHaveLength(0);
    travel.stop();
  });

  it('vỏ cũ chưa có lệnh thì im lặng, không ném lỗi', async () => {
    const { travel, engine } = setup({ missing: true });
    await travel.start();
    await vi.advanceTimersByTimeAsync(MONITOR_STROLL_MAX_MS * 2);
    expect(await travel.followDrag('left')).toBe(false);
    expect(engine.moveTo).not.toHaveBeenCalled();
    travel.stop();
  });

  it('đang bận thì không bỏ đi; bận giữa đường thì thôi sang', async () => {
    const { travel, busy, engine, moves } = setup({ sides: { left: 'B' } });
    await travel.refresh();
    busy.value = true;
    expect(await travel.stroll('left')).toBe(false);
    expect(engine.moveTo).not.toHaveBeenCalled();
    busy.value = false;
    const done = travel.stroll('left');
    busy.value = true;
    await vi.advanceTimersByTimeAsync(200);
    expect(await done).toBe(false);
    expect(moves()).toHaveLength(0);
  });

  it('dời cửa sổ không thành thì hiện lại tại chỗ, không dịch chuyển', async () => {
    const { travel, engine } = setup({ sides: { left: 'B' }, moved: false });
    await travel.refresh();
    const done = travel.cross('left');
    await vi.advanceTimersByTimeAsync(MONITOR_FADE_MS + 10);
    expect(await done).toBe(false);
    expect(engine.teleport).not.toHaveBeenCalled();
    expect(travel.isCrossing.value).toBe(false);
  });

  it('kéo sang màn bên cạnh: rê liên tục chỉ gọi dời một lần, không đặt lại chỗ', async () => {
    const { travel, engine, moves } = setup({ sides: { right: 'B' } });
    await travel.refresh();
    const first = travel.followDrag('right');
    expect(await travel.followDrag('right')).toBe(false);
    expect(await first).toBe(true);
    expect(moves()).toHaveLength(1);
    expect(engine.teleport).not.toHaveBeenCalled();
  });

  it('kéo qua mép thì không mờ, và báo cho vỏ biết đây là đang kéo', async () => {
    const { travel, moves } = setup({ sides: { right: 'B' } });
    await travel.refresh();
    const done = travel.followDrag('right');
    expect(travel.isCrossing.value).toBe(false);
    expect(await done).toBe(true);
    expect(moves()).toEqual([['widget_move_to_monitor', { direction: 'right', atCursor: true }]]);
  });

  it('đang dời theo chuột thì không đi bộ sang màn, và ngược lại', async () => {
    const { travel, moves } = setup({ sides: { right: 'B' } });
    await travel.refresh();
    const drag = travel.followDrag('right');
    expect(await travel.cross('right')).toBe(false);
    await drag;
    const walk = travel.cross('right');
    expect(await travel.followDrag('right')).toBe(false);
    await vi.advanceTimersByTimeAsync(MONITOR_FADE_MS + 10);
    expect(await walk).toBe(true);
    expect(moves()).toHaveLength(2);
  });
});
