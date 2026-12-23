import { describe, expect, it, vi } from 'vitest';
import {
  IDLE_FIDGETS,
  IDLE_SMALL,
  createIdleVariety,
  pickIdle,
  postpone,
  type IdleContext,
} from '../../src/utils/avatarIdleVariety';
import { createDirectorRuntime } from '../../src/utils/avatarDirectorRuntime';
import { AvatarMood } from '../../src/utils/avatarMood';
import { IDLE_GESTURES } from '../../src/utils/avatarDirector';

const base: IdleContext = {
  now: 0,
  available: [...IDLE_FIDGETS, ...IDLE_SMALL],
  character: 'lyra',
  sad: false,
  busy: false,
  calm: false,
};

/** Chạy `turns` lượt tới lịch liên tiếp, trả tên và khoảng cách giữa hai lượt. */
function run(turns: number, extra: Partial<IdleContext> = {}) {
  let state = createIdleVariety(0, 7);
  const names: string[] = [];
  const gaps: number[] = [];
  for (let i = 0; i < turns; i++) {
    const at = state.nextAt;
    const picked = pickIdle(state, { ...base, ...extra, now: at });
    state = picked.state;
    names.push(picked.name!);
    gaps.push((state.nextAt - at) / 1000);
  }
  return { names, gaps };
}

describe('avatarIdleVariety', () => {
  it('chưa tới lịch thì không làm gì; tới lịch đầu trong 14-28 s', () => {
    const state = createIdleVariety(1000, 3);
    expect(state.nextAt).toBeGreaterThanOrEqual(15_000);
    expect(state.nextAt).toBeLessThanOrEqual(29_000);
    expect(pickIdle(state, { ...base, now: state.nextAt - 1 }).name).toBeNull();
    expect(postpone(state, 0).nextAt).toBe(state.nextAt);
    expect(postpone(state, 90_000).nextAt).toBe(90_000);
  });

  it('cùng hạt giống ra cùng chuỗi, không trùng ba cái gần nhất', () => {
    const { names, gaps } = run(200);
    expect(run(200).names).toEqual(names);
    for (let i = 3; i < names.length; i++) expect(names.slice(i - 3, i)).not.toContain(names[i]);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(14);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(28);
    expect(names).not.toContain('fidget_music_neck');
  });

  it('đang gõ: thưa gấp đôi, chỉ việc nhỏ; máy yếu: thưa gấp ba', () => {
    const busy = run(60, { busy: true });
    expect(Math.min(...busy.gaps)).toBeGreaterThanOrEqual(28);
    for (const name of busy.names) expect([...IDLE_SMALL, 'fidget_blow_hair', 'fidget_check_hand']).toContain(name);
    expect(Math.min(...run(60, { calm: true }).gaps)).toBeGreaterThanOrEqual(42);
  });

  it('đang buồn: không nghe nhạc, ngân nga, đón bướm', () => {
    const { names } = run(120, { sad: true });
    for (const name of ['fidget_music', 'fidget_hum', 'fidget_butterfly']) expect(names).not.toContain(name);
  });

  it('mỗi tính cách ưa động tác riêng', () => {
    const count = (names: string[], wanted: string[]) => names.filter((n) => wanted.includes(n)).length;
    const lyra = run(400).names;
    const taygeta = run(400, { character: 'taygeta' }).names;
    const calm = ['fidget_sway', 'fidget_hum', 'fidget_neck_roll'];
    const lively = ['fidget_music_neck', 'fidget_toe_tap', 'fidget_butterfly'];
    expect(count(lyra, calm)).toBeGreaterThan(count(taygeta, calm));
    expect(count(taygeta, lively)).toBeGreaterThan(count(lyra, [...lively, 'fidget_music']));
    expect(taygeta).not.toContain('fidget_music');
  });

  it('không có clip nào thì bỏ lượt, vẫn hẹn lượt sau', () => {
    const state = createIdleVariety(0, 1);
    const picked = pickIdle(state, { ...base, now: state.nextAt, available: [] });
    expect(picked.name).toBeNull();
    expect(picked.state.nextAt).toBeGreaterThan(state.nextAt);
  });
});

describe('bộ điều phối và động tác đứng yên', () => {
  // Mặc định giữa trưa: ban đêm còn có `yawn` theo giờ, kết quả sẽ tuỳ múi giờ của máy chạy bài.
  function setup(isCalm = () => false, start = new Date(2026, 0, 5, 12)) {
    let at = start.getTime();
    let active: string | null = null;
    const animation = {
      playGesture: vi.fn((name: string) => void (active = name)),
      releaseGesture: vi.fn(() => void (active = null)),
      getActiveGesture: () => active as never,
      hasClip: () => true,
    };
    const runtime = createDirectorRuntime({
      animation,
      mood: new AvatarMood(),
      face: { set: vi.fn() },
      now: () => at,
      isCalm,
    });
    const pass = (seconds: number) => {
      for (let i = 0; i < seconds * 4; i++) {
        at += 250;
        runtime.frame(0.25);
      }
    };
    return { runtime, animation, pass };
  }

  it('đứng yên đủ lâu thì diễn một động tác', () => {
    const { animation, pass } = setup();
    pass(30);
    expect(animation.playGesture).toHaveBeenCalled();
  });

  it.each(['listening', 'thinking', 'speaking', 'dragging'] as const)('%s: nhả động tác ngay', (signal) => {
    const { runtime, animation, pass } = setup();
    runtime.gesture('fidget_hum' as never);
    runtime.signals({ [signal]: true });
    expect(animation.releaseGesture).toHaveBeenCalled();
    animation.playGesture.mockClear();
    pass(60);
    expect(animation.playGesture.mock.calls.flat().filter((n) => String(n).startsWith('fidget_'))).toEqual([]);
  });

  it('gõ chữ: nhả động tác; ngủ thì không diễn, dậy lại diễn', () => {
    const { runtime, animation, pass } = setup();
    runtime.userText('xin chào');
    runtime.gesture('fidget_sway' as never);
    runtime.userText('ơi');
    expect(animation.releaseGesture).toHaveBeenCalled();
    runtime.gesture('sleep_in' as never);
    animation.releaseGesture();
    animation.playGesture.mockClear();
    pass(120);
    expect(animation.playGesture).not.toHaveBeenCalled();
    runtime.gesture('wake_up' as never);
    animation.releaseGesture();
    pass(60);
    expect(animation.playGesture.mock.calls.length).toBeGreaterThan(1);
  });

  it('đang ngủ: không ngáp ban đêm, không hứng tuyết, không sưởi tay', () => {
    const { runtime, animation, pass } = setup(() => false, new Date(2026, 0, 5, 1));
    runtime.signals({ weather: { kind: 'snow', temperatureC: 2 } as never });
    runtime.gesture('sleep_in' as never);
    animation.releaseGesture();
    animation.playGesture.mockClear();
    for (let i = 0; i < 600; i++) {
      pass(1);
      expect(runtime.skyPitch()).toBe(0);
    }
    expect(animation.playGesture).not.toHaveBeenCalled();
    runtime.gesture('wake_up' as never);
    animation.releaseGesture();
    pass(120);
    expect(animation.playGesture.mock.calls.length).toBeGreaterThan(1);
  });

  it('rê chuột được tính là đang bận tay, đứng im con trỏ thì không', () => {
    const { runtime } = setup();
    runtime.pointer(0.5, 0.5);
    runtime.pointer(0.5, 0.5);
    const before = runtime.memory().lastActivity;
    runtime.pointer(0.7, 0.5);
    expect(runtime.memory().lastActivity).toBeGreaterThanOrEqual(before);
    runtime.dispose();
  });
});

describe('cử chỉ há miệng', () => {
  it.each([
    ['model có clip fidget', () => true],
    ['model không có clip fidget', (key: string) => !key.startsWith('fidget_')],
  ])('%s: rảnh một giờ không lần nào phát tilt_curious', (_, hasClip) => {
    let at = 0;
    let active: string | null = null;
    const played: string[] = [];
    const runtime = createDirectorRuntime({
      animation: {
        playGesture: (name: string) => void played.push((active = name)),
        getActiveGesture: () => active as never,
        hasClip: hasClip as (key: never) => boolean,
      },
      mood: new AvatarMood(),
      face: { set: vi.fn() },
      now: () => at,
      isCalm: () => false,
    });
    for (let i = 0; i < 4 * 3600; i++) {
      at += 250;
      // Giữ người dùng "còn đó" để lịch không giãn thành lịch vắng người.
      if (i % 400 === 0) runtime.send({ type: 'activity' });
      if (i % 40 === 0) active = null;
      runtime.frame(0.25);
    }
    expect(played.length).toBeGreaterThan(20);
    expect(played).not.toContain('tilt_curious');
  });

  it('lúc rảnh không tự nghiêng đầu há miệng', () => {
    expect(Object.keys(IDLE_GESTURES)).not.toContain('tilt_curious');
    expect(IDLE_SMALL).not.toContain('tilt_curious');
  });
});

describe('trời đi trước động tác đứng yên', () => {
  function play(kind: 'rain' | 'clear', minutes: number) {
    let now = new Date(2026, 11, 23, 10).getTime();
    let active: string | null = null;
    const played: string[] = [];
    const runtime = createDirectorRuntime({
      animation: {
        playGesture: (name) => {
          active = name;
          played.push(name);
        },
        getActiveGesture: () => active as never,
        hasClip: (key: string) => key === 'rain_catch' || key.startsWith('fidget_'),
      },
      mood: new AvatarMood(),
      face: { set: vi.fn() },
      now: () => now,
      isCalm: () => false,
    });
    runtime.signals({ weather: { kind, isDay: true } });
    for (let i = 0; i < minutes * 240; i++) {
      now += 250;
      runtime.frame(0.25);
      if (i % 20 === 0) active = null;
    }
    runtime.dispose();
    return played;
  }

  it('trời mưa vẫn hứng mưa, xen động tác đứng yên, không quá một lần mỗi 10 phút', () => {
    const rainy = play('rain', 9);
    expect(rainy.filter((n) => n === 'rain_catch')).toHaveLength(1);
    expect(rainy.filter((n) => n.startsWith('fidget_')).length).toBeGreaterThan(2);
    expect(play('clear', 9)).not.toContain('rain_catch');
  });
});
