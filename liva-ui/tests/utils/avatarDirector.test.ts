/** Bộ điều phối hành vi: bảng ưu tiên, tâm trạng, quán tính và mô phỏng 30 phút. */
import { describe, expect, it } from 'vitest';
import {
  AWAY_AFTER_MS,
  LOG_LIMIT,
  createDirector,
  direct,
  profileFor,
  stanceOf,
  stateOf,
  styleOf,
  IDLE_GESTURES,
  type DirectorEvent,
  type DirectorMemory,
  type DirectorSignals,
} from '../../src/utils/avatarDirector';
import { MOOD_GESTURE_RULES } from '../../src/utils/avatarMood';

const T0 = new Date(2026, 11, 23, 10, 0, 0).getTime();
const AVAILABLE = Object.keys(IDLE_GESTURES);

function rig(model = 'bellatrix', seed = 7) {
  let memory: DirectorMemory = createDirector(profileFor(model), T0, seed);
  const send = (event: DirectorEvent, at = T0) => {
    const result = direct(memory, event, at);
    memory = result.memory;
    return result.verdict;
  };
  const signal = (signals: Partial<DirectorSignals>, at = T0) => send({ type: 'signals', signals }, at);
  return { send, signal, memory: () => memory };
}

describe('ưu tiên trạng thái', () => {
  it('trạng thái cao hơn thắng', () => {
    const d = rig();
    const order: [Partial<DirectorSignals>, string][] = [
      [{ thinking: true }, 'thinking'],
      [{ speaking: true }, 'speaking'],
      [{ listening: true }, 'listening'],
      [{ pending: true }, 'pending'],
      [{ dragging: true }, 'drag'],
    ];
    expect(stateOf(d.memory(), T0)).toBe('idle');
    for (const [signals, state] of order) {
      d.signal(signals);
      expect(stateOf(d.memory(), T0)).toBe(state);
    }
  });

  it.each([
    [{ dragging: true }, 'nod', false],
    [{ dragging: true }, 'wake_up', false],
    [{ pending: true }, 'confirm_ask', true],
    [{ pending: true }, 'wave', false],
    [{ listening: true }, 'nod_small', true],
    [{ listening: true }, 'explain', false],
    [{ speaking: true }, 'talk_open', true],
    [{ thinking: true }, 'done', true],
    [{ thinking: true }, 'laugh', false],
    [{ thinking: true }, 'sleep_in', true],
  ] as const)('%o cho %s = %s', (signals, name, allowed) => {
    const d = rig();
    d.signal(signals);
    expect(d.send({ type: 'gesture', name, source: 'app' }).gesture !== undefined).toBe(allowed);
  });

  it('lịch rảnh không chen vào lúc đang nói, và chào xong thì yên một lúc', () => {
    const d = rig();
    d.signal({ speaking: true });
    expect(d.send({ type: 'gesture', name: 'tuck_hair', source: 'idle' }).gesture).toBeUndefined();
    d.signal({ speaking: false });
    d.send({ type: 'gesture', name: 'welcome_back', source: 'app' });
    expect(stateOf(d.memory(), T0 + 1000)).toBe('greeting');
    expect(d.send({ type: 'gesture', name: 'tuck_hair', source: 'idle' }, T0 + 1000).gesture).toBeUndefined();
  });
});

describe('tâm trạng và quán tính', () => {
  it('bạn buồn thì Lyra dịu và lo, không buồn theo, không vẫy vui', () => {
    const d = rig();
    expect(d.send({ type: 'user_text', text: 'hôm nay mình buồn quá' }).emotion).toBe('relaxed');
    expect(stanceOf(d.memory(), T0)).toBe('concern');
    expect(d.send({ type: 'emotion', emotion: 'sad' }).emotion).toBe('relaxed');
    expect(d.send({ type: 'gesture', name: 'console', source: 'app' }).gesture).toBe('console');
    expect(d.send({ type: 'gesture', name: 'wave', source: 'model' }).gesture).toBe('wave_soft');
    expect(d.send({ type: 'gesture', name: 'laugh', source: 'model' }).gesture).toBeUndefined();
  });

  it('bị chê thì nhận lỗi, không giận', () => {
    const d = rig();
    d.send({ type: 'user_text', text: 'sai rồi, dở quá' });
    expect(stanceOf(d.memory(), T0)).toBe('apologetic');
    expect(d.send({ type: 'emotion', emotion: 'angry' }).emotion).toBe('relaxed');
    expect(d.send({ type: 'gesture', name: 'apologize', source: 'app' }).gesture).toBe('apologize');
    expect(d.send({ type: 'gesture', name: 'hands_on_hips', source: 'app' }).gesture).toBeUndefined();
  });

  it('sau chuyện buồn chưa vui ngay; tin vui rút còn 10 giây', () => {
    const d = rig();
    d.send({ type: 'user_text', text: 'mình mệt quá' });
    expect(d.send({ type: 'emotion', emotion: 'happy' }, T0 + 40_000).emotion).toBe('relaxed');
    d.send({ type: 'user_text', text: 'may quá, xong rồi' }, T0 + 40_000);
    expect(d.send({ type: 'emotion', emotion: 'happy' }, T0 + 49_000).emotion).toBe('relaxed');
    expect(d.send({ type: 'emotion', emotion: 'happy' }, T0 + 51_000).emotion).toBe('happy');
    expect(stanceOf(d.memory(), T0 + 51_000)).toBe('normal');
  });

  it('cảm xúc buồn của chính Lyra cũng có quán tính', () => {
    const d = rig();
    expect(d.send({ type: 'emotion', emotion: 'sad' }).emotion).toBe('sad');
    expect(d.send({ type: 'emotion', emotion: 'happy' }, T0 + 1000).emotion).toBe('relaxed');
  });
});

describe('di chuyển', () => {
  it('không lý do thì từ chối; chỉ chạy khi người dùng bảo', () => {
    const d = rig();
    expect(d.send({ type: 'move', x: 0.5, y: 1, reason: 'tiện chân' as never }).move).toBeUndefined();
    expect(d.send({ type: 'move', x: 0.5, y: 1, reason: 'được-gọi', run: true }).move?.run).toBe(false);
    expect(d.send({ type: 'move', x: 0.5, y: 1, reason: 'được-gọi', run: true, byUser: true }).move?.run).toBe(true);
  });

  it.each([
    ['nói 45 giây mới xong', false],
    ['mở thẻ thứ hai khi lệnh về đang hoãn', true],
  ])('về chỗ sau thẻ: %s', (_, secondCard) => {
    const d = rig();
    const ve = { type: 'move', x: 0.85, y: 1, reason: 'về-chỗ-cũ' } as const;
    const tick = (s: number) => d.send({ type: 'tick', available: [] }, T0 + s * 1000).move;
    d.signal({ speaking: true });
    d.send(ve);
    for (let s = 1; s <= 45; s++) expect(tick(s)).toBeUndefined();
    if (secondCard) {
      d.signal({ speaking: false }, T0 + 46_000);
      expect(d.send({ type: 'move', x: 0.35, y: 0.96, reason: 'nhường-chỗ' }, T0 + 46_000).move?.x).toBe(0.35);
      expect(tick(60)).toBeUndefined(); // thẻ mới đang mở: lệnh về cũ đã nhường
      d.signal({ speaking: true }, T0 + 61_000);
      d.send(ve, T0 + 61_000);
    }
    d.signal({ speaking: false }, T0 + 70_000);
    expect(tick(70.5)).toBeUndefined(); // còn đợi câu đáp kịp bắt đầu
    expect(tick(73)?.x).toBe(0.85);
  });

  it('về chỗ: thẻ đóng lúc rảnh thì về sau nhịp đợi; đang nghĩ, nghe, chờ xác nhận thì hoãn', () => {
    const d = rig();
    const tick = (s: number) => d.send({ type: 'tick', available: [] }, T0 + s * 1000).move;
    d.send({ type: 'move', x: 0.85, y: 1, reason: 'về-chỗ-cũ' });
    for (const [k, key] of (['thinking', 'listening', 'pending'] as const).entries()) {
      d.signal({ [key]: true }, T0 + k * 100_000);
      expect(tick(k * 100 + 50)).toBeUndefined();
      d.signal({ [key]: false }, T0 + (k === 2 ? 250_000 : k * 100_000 + 60_000));
      if (k < 2) d.signal({ [(['listening', 'pending'] as const)[k]]: true }, T0 + k * 100_000 + 60_000);
    }
    expect(tick(250.5)).toBeUndefined();
    expect(tick(252)?.x).toBe(0.85);
  });

  it('về chỗ: người dùng kéo giữa chừng thì bỏ, không quay lại chỗ cũ', () => {
    const d = rig();
    d.signal({ speaking: true });
    d.send({ type: 'move', x: 0.85, y: 1, reason: 'về-chỗ-cũ' });
    d.signal({ dragging: true });
    d.signal({ dragging: false, speaking: false });
    expect(d.send({ type: 'tick', available: [] }, T0 + 60_000).move).toBeUndefined();
  });

  it('đang nói thì hoãn, nói xong mới đi; quá lâu thì bỏ', () => {
    const d = rig();
    d.signal({ speaking: true });
    expect(d.send({ type: 'move', x: 0.55, y: 0.9, reason: 'được-gọi' }).move).toBeUndefined();
    d.signal({ speaking: false }, T0 + 5000);
    expect(d.send({ type: 'tick', available: AVAILABLE }, T0 + 5000).move?.x).toBe(0.55);
    d.signal({ listening: true }, T0 + 6000);
    d.send({ type: 'move', x: 0.2, y: 1, reason: 'nhường-chỗ' }, T0 + 6000);
    d.signal({ listening: false }, T0 + 60_000);
    expect(d.send({ type: 'tick', available: AVAILABLE }, T0 + 60_000).move).toBeUndefined();
    d.signal({ dragging: true });
    expect(d.send({ type: 'move', x: 0.2, y: 1, reason: 'được-gọi' }).move).toBeUndefined();
  });
});

describe('tính cách', () => {
  it('Bellatrix là mốc 1,0; Taygeta nhanh và rộng hơn trong khoảng kẹp', () => {
    const bellatrix = styleOf(profileFor('/models/vrm/bellatrix-0.2.5-can-mat.vrm'));
    const taygeta = styleOf(profileFor('/models/vrm/taygeta-v3b.vrm'));
    expect([bellatrix.amplitude, bellatrix.speed, bellatrix.smile]).toEqual([1, 1, 1]);
    expect(taygeta.amplitude).toBeGreaterThan(1);
    expect(taygeta.amplitude).toBeLessThanOrEqual(1.15);
    expect(taygeta.speed).toBeGreaterThan(1);
    expect(taygeta.idleGapS).toBeLessThan(bellatrix.idleGapS);
    expect(profileFor('la-mot-ten-khac.vrm')).toEqual(profileFor('bellatrix'));
  });
});

/** 30 phút ở nhịp 1 giây với chuỗi sự kiện như một buổi dùng thật. */
export function simulate(model: string) {
  const d = rig(model, 11);
  const script: Record<number, DirectorEvent[]> = {};
  const at = (s: number, ...events: DirectorEvent[]) => (script[s] = [...(script[s] ?? []), ...events]);
  const sig = (signals: Partial<DirectorSignals>): DirectorEvent => ({ type: 'signals', signals });
  const gesture = (name: string, source: 'app' | 'model' = 'app'): DirectorEvent => ({ type: 'gesture', name, source });
  at(6, gesture('welcome_back'));
  const turn = (s: number, text: string, cue: string, emotion: string) => {
    at(s, sig({ listening: true }));
    at(s + 4, sig({ listening: false, thinking: true }), { type: 'user_text', text }, gesture(cue));
    at(s + 8, sig({ thinking: false, speaking: true }), { type: 'emotion', emotion }, gesture('talk_open'));
    at(s + 10, gesture('wave', 'model'), { type: 'move', x: 0.55, y: 0.9, reason: 'được-gọi' });
    at(s + 20, sig({ speaking: false }));
  };
  turn(60, 'chào bạn', 'nod', 'happy');
  turn(150, 'hôm nay mình buồn quá', 'console', 'sad');
  at(200, gesture('laugh', 'model'), { type: 'emotion', emotion: 'happy' });
  turn(300, 'may quá xong rồi', 'relief', 'happy');
  turn(420, 'sai rồi', 'apologize', 'angry');
  at(500, sig({ pending: true }), gesture('confirm_ask'), gesture('wave'));
  at(530, sig({ pending: false }));
  at(560, { type: 'move', x: 0.3, y: 0.96, reason: 'nhường-chỗ' });
  at(580, { type: 'move', x: 0.85, y: 1, reason: 'về-chỗ-cũ' });
  at(600, sig({ dragging: true }), { type: 'move', x: 0.1, y: 1, reason: 'được-gọi' });
  at(604, sig({ dragging: false }));
  at(605, { type: 'move', x: 0.9, y: 1, reason: 'được-gọi', byUser: true });

  const moves: string[] = [];
  const idle: number[] = [];
  const clashes: string[] = [];
  const names: string[] = [];
  for (let s = 0; s <= 1800; s++) {
    const now = T0 + s * 1000;
    for (const event of [...(script[s] ?? []), { type: 'tick', available: AVAILABLE } as DirectorEvent]) {
      const negative = now < d.memory().negativeUntil;
      const verdict = d.send(event, now);
      if (verdict.move) moves.push(`${s}s ${verdict.move.reason}`);
      if (verdict.gesture) {
        if (event.type === 'tick') {
          idle.push(s);
          names.push(verdict.gesture);
        }
        if (negative && verdict.gesture in MOOD_GESTURE_RULES.sad) clashes.push(`${s}s ${verdict.gesture}`);
      }
    }
  }
  return { d, moves, idle, clashes, names };
}

describe('mô phỏng 30 phút', () => {
  it.each(['bellatrix', 'taygeta'])('%s: chỉ đi khi có lý do, không cử chỉ trái cảm xúc', (model) => {
    const { d, moves, idle, clashes, names } = simulate(model);
    expect(clashes).toEqual([]);
    expect(moves.every((m) => /được-gọi|nhường-chỗ|đổi-màn|về-chỗ-cũ/.test(m))).toBe(true);
    expect(d.memory().log.length).toBeLessThanOrEqual(LOG_LIMIT);
    const gaps = idle.slice(1).map((s, i) => s - idle[i]);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(25);
    // Người dùng im từ giây 605: quá 10 phút thì giãn còn 2–3 phút một lần.
    const awayFrom = 605 + AWAY_AFTER_MS / 1000 + 60;
    const away = gaps.filter((_, i) => idle[i] > awayFrom);
    expect(away.length).toBeGreaterThanOrEqual(2);
    expect(Math.min(...away)).toBeGreaterThanOrEqual(120);
    expect(Math.max(...away)).toBeLessThanOrEqual(181);
    names.forEach((name, i) => expect(names.slice(Math.max(0, i - 3), i)).not.toContain(name));
  });

  it('cùng hạt giống thì cùng kết quả', () => {
    expect(simulate('bellatrix').names).toEqual(simulate('bellatrix').names);
  });
});
