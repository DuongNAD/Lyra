/** Phần nối vào engine: đổi nhóm cử chỉ phải về dáng đứng, đang đi thì chờ dừng, tính cách theo model. */
import { describe, expect, it, vi } from 'vitest';
import type { GestureName } from '../../src/composables/useAvatarAnimation';
import { familyOf } from '../../src/utils/avatarDirector';
import { SETTLE_GESTURE_MS, createDirectorRuntime } from '../../src/utils/avatarDirectorRuntime';
import { AvatarMood } from '../../src/utils/avatarMood';

function setup() {
  let now = new Date(2026, 11, 23, 10).getTime();
  let active: GestureName | null = null;
  const played: GestureName[] = [];
  const world = { walking: false };
  const animation = {
    playGesture: (name: GestureName) => {
      active = name;
      played.push(name);
    },
    releaseGesture: vi.fn(() => (active = null)),
    getActiveGesture: () => active,
    hasClip: () => true,
    setGestureStyle: vi.fn(),
  };
  const face = { set: vi.fn() };
  const runtime = createDirectorRuntime({
    animation,
    mood: new AvatarMood(),
    face,
    isWalking: () => world.walking,
    now: () => now,
  });
  const pass = (ms: number) => {
    let move = null;
    for (let i = 0; i < ms / 250; i++) {
      now += 250;
      move = runtime.frame(0.25) ?? move;
    }
    return move;
  };
  const stopGesture = () => (active = null);
  return { runtime, animation, face, played, world, pass, stopGesture };
}

describe('avatarDirectorRuntime', () => {
  it('phân nhóm cử chỉ', () => {
    expect([familyOf('wave'), familyOf('console'), familyOf('shift_weight')]).toEqual(['vui', 'trầm', 'thường']);
  });

  it('khác nhóm thì nhả cái cũ, chờ về dáng đứng rồi mới vào cái mới', () => {
    const r = setup();
    r.runtime.gesture('wave');
    r.runtime.gesture('apologize');
    expect(r.animation.releaseGesture).toHaveBeenCalled();
    expect(r.played).toEqual(['wave']);
    r.pass(SETTLE_GESTURE_MS + 250);
    expect(r.played).toEqual(['wave', 'apologize']);
  });

  it('đang chờ tay cũ nhả thì động tác lúc rảnh không chen ngang cử chỉ đang đợi', () => {
    const r = setup();
    r.runtime.gesture('apologize');
    r.pass(300_000); // đang diễn nên lịch rảnh quá hạn
    r.played.length = 0;
    r.runtime.gesture('shy');
    r.pass(SETTLE_GESTURE_MS + 250);
    expect(r.played).toEqual(['shy']);
  });

  it('chuyện buồn: nhả cả cử chỉ vui đang đợi, giữ cử chỉ trung tính', () => {
    for (const name of ['happy', 'laugh', 'wave', 'wave_bye', 'greet'] as const) {
      const r = setup();
      r.runtime.gesture(name);
      r.runtime.userText('mình buồn quá');
      expect(r.animation.getActiveGesture(), name).toBeNull();
    }
    const calm = setup();
    calm.runtime.gesture('nod_small');
    calm.runtime.userText('mình buồn quá');
    expect(calm.animation.getActiveGesture()).toBe('nod_small');

    const queued = setup();
    queued.world.walking = true;
    queued.runtime.gesture('happy');
    queued.runtime.userText('mình buồn quá');
    queued.world.walking = false;
    queued.pass(1000);
    expect(queued.played).not.toContain('happy');
  });

  it('đang đi thì dừng hẳn mới làm; chờ quá lâu thì bỏ', () => {
    const r = setup();
    r.world.walking = true;
    r.runtime.gesture('nod');
    r.pass(1000);
    expect(r.played).toEqual([]);
    r.world.walking = false;
    r.pass(250);
    expect(r.played).toEqual(['nod']);
    r.stopGesture();
    r.world.walking = true;
    r.runtime.gesture('nod');
    r.pass(7000);
    r.world.walking = false;
    r.pass(250);
    expect(r.played).toEqual(['nod']);
  });

  it('lời buồn dịu mặt; cảm xúc đi qua bộ điều phối; lịch rảnh tự làm cử chỉ và trả lệnh đi đã hoãn', () => {
    const r = setup();
    r.runtime.userText('mình buồn quá');
    expect(r.face.set).toHaveBeenLastCalledWith('relaxed', 0.5, 6);
    expect(r.runtime.stance()).toBe('concern');
    expect(r.runtime.faceMood()).toBe('sad');
    r.runtime.expression('happy', 0.7, 3);
    expect(r.face.set).toHaveBeenLastCalledWith('relaxed', 0.7, 3);
    r.runtime.userText('bạn tên gì');
    r.runtime.signals({ speaking: true });
    expect(r.runtime.move({ x: 0.4, y: 1, reason: 'được-gọi' })).toBeNull();
    r.runtime.signals({ speaking: false });
    expect(r.pass(500)).toMatchObject({ x: 0.4 });
    r.pass(120_000);
    expect(r.played.length).toBeGreaterThan(0);
    expect(r.runtime.stance()).toBe('normal');
  });

  it('lời đáp tới lúc còn đang nghe hay nghĩ thì để dành tới khi đáp; quá lâu thì bỏ', () => {
    const r = setup();
    r.runtime.signals({ listening: true });
    r.runtime.userText('mình buồn quá');
    r.runtime.gesture('console');
    r.runtime.signals({ listening: false, thinking: true });
    r.pass(1000);
    expect(r.played).toEqual([]);
    r.runtime.signals({ thinking: false, speaking: true });
    r.pass(250);
    expect(r.played).toEqual(['console']);
    r.stopGesture();
    r.runtime.signals({ speaking: false, listening: true });
    r.runtime.gesture('relief');
    r.pass(16_000);
    r.runtime.signals({ listening: false });
    r.pass(250);
    expect(r.played).toEqual(['console']);
  });

  it('tính cách theo model: Bellatrix đúng 1,0, Taygeta nhanh hơn', () => {
    const r = setup();
    r.runtime.setCharacter('/models/vrm/bellatrix.vrm');
    expect(r.animation.setGestureStyle).toHaveBeenLastCalledWith(1, 1);
    expect([r.runtime.amplitude(), r.runtime.restSmile()]).toEqual([1, 1]);
    r.runtime.setCharacter('/models/vrm/taygeta.vrm');
    expect(r.runtime.amplitude()).toBeGreaterThan(1);
  });
});

describe('màn ảo đang mở', () => {
  it('không động tác rảnh nào chạy dù chờ lâu; đóng màn thì lịch rảnh chạy lại', () => {
    const r = setup();
    r.runtime.signals({ screen: true });
    for (let i = 0; i < 40; i++) {
      r.pass(15_000);
      r.stopGesture();
    }
    expect(r.played).toEqual([]);
    expect(r.runtime.gesture('fidget_butterfly' as GestureName, 'app')).toBe(false);
    expect(r.runtime.gesture('small_stretch', 'idle')).toBe(false);
    r.runtime.signals({ screen: false });
    for (let i = 0; i < 40; i++) {
      r.pass(15_000);
      r.stopGesture();
    }
    expect(r.played.length).toBeGreaterThan(0);
  });

  it('màn mở giữa một động tác rảnh thì nhả nó; động tác với màn vẫn chạy', () => {
    const r = setup();
    r.runtime.gesture('fidget_music' as GestureName, 'app');
    r.runtime.signals({ screen: true });
    expect(r.animation.releaseGesture).toHaveBeenCalled();
    r.runtime.signals({ thinking: true });
    expect(r.runtime.gesture('holo_open' as GestureName, 'app')).toBe(true);
  });
});
