import { describe, expect, it } from 'vitest';
import { createFaceLife, type FaceLifeInput } from '../../src/utils/avatarFaceLife';
import { blinkPace, createNaturalBlinkController } from '../../src/utils/avatarVrmaChannels';

const base: FaceLifeInput = {
  mood: null,
  happyWeight: 0,
  speaking: false,
  listening: false,
  mouthOpen: 0,
  paused: false,
};

function run(input: Partial<FaceLifeInput>, seconds: number, known?: (name: string) => boolean) {
  const values = new Map<string, number>();
  const peaks = new Map<string, number>();
  const life = createFaceLife(() => 0.5);
  const sink = {
    setValue: (name: string, weight: number) => {
      values.set(name, weight);
      peaks.set(name, Math.max(peaks.get(name) ?? 0, weight));
    },
    getExpression: known && ((name: string) => (known(name) ? {} : undefined)),
  };
  for (let i = 0; i < seconds * 60; i += 1) life.update(1 / 60, { ...base, ...input }, sink);
  return { life, sink, values, peaks };
}

describe('mặt sống', () => {
  it('cười lệch một bên, không hoàn toàn đối xứng', () => {
    const { peaks } = run({ happyWeight: 0.7 }, 2);
    const sides = ['happy_mouth_L', 'happy_mouth_R'].filter((n) => (peaks.get(n) ?? 0) > 0);
    expect(sides).toHaveLength(1);
    expect(peaks.get(sides[0])).toBeLessThan(0.25);
  });

  it('mày theo đúng tâm trạng: buồn không cười, giận chỉ chau mày', () => {
    for (const mood of ['sad', 'angry'] as const) {
      const { peaks } = run({ mood, speaking: true, mouthOpen: 0.8, listening: true }, 20);
      expect([...peaks.keys()].filter((n) => n.startsWith('happy'))).toEqual([]);
      expect([...peaks.keys()].every((n) => n.startsWith(`brow_${mood}`))).toBe(true);
    }
  });

  it('nghe thì có vi biểu cảm, rồi về đúng 0', () => {
    const { life, sink, values, peaks } = run({ listening: true }, 12);
    expect(peaks.size).toBeGreaterThan(0);
    for (let i = 0; i < 300; i += 1) life.update(1 / 60, { ...base, mood: 'sad' }, sink);
    for (let i = 0; i < 300; i += 1) life.update(1 / 60, { ...base, paused: true }, sink);
    expect([...values.values()].every((v) => v === 0)).toBe(true);
  });

  it('model thiếu biểu cảm tách riêng thì bỏ qua; không đè kênh clip đang giữ', () => {
    expect(run({ happyWeight: 1, mood: 'happy' }, 2, () => false).values.size).toBe(0);
    const owned = run({ mood: 'sad', owned: new Set(['brow_sad']) }, 1);
    expect(owned.values.has('brow_sad')).toBe(false);
  });

  it('vẻ thân thiện mặc định khi trung tính hoặc thư thái, tắt khi buồn, giận, ngạc nhiên, giảm khi nói', () => {
    for (const mood of [null, 'relaxed'] as const) {
      const { values } = run({ mood }, 5);
      expect(values.get('relaxed_mouth')).toBeGreaterThan(0.85);
      expect(values.get('brow_happy')).toBeGreaterThan(0.45);
    }
    const speaking = run({ speaking: true }, 5).values.get('relaxed_mouth') ?? 0;
    expect(speaking).toBeGreaterThan(0.1);
    expect(speaking).toBeLessThan(0.3);
    for (const mood of ['sad', 'angry', 'surprised'] as const) {
      expect(run({ mood }, 5).values.get('relaxed_mouth') ?? 0).toBe(0);
    }
    expect(run({ paused: true }, 5).values.get('relaxed_mouth') ?? 0).toBe(0);
    const gesture = run({}, 5);
    gesture.life.update(1 / 60, { ...base, paused: true, holdRest: true }, gesture.sink);
    expect(gesture.values.get('relaxed_mouth')).toBeGreaterThan(0.85);
  });

  it('cứ 6–14 giây một biểu cảm nhỏ, không lặp liền nhau, buồn thì không cười', () => {
    for (const mood of [null, 'sad'] as const) {
      let seed = 7;
      const life = createFaceLife(() => (seed = (seed * 48271) % 2147483647) / 2147483647);
      const values = new Map<string, number>();
      const sink = { setValue: (n: string, v: number) => void values.set(n, v) };
      const starts: { at: number; kind: string }[] = [];
      let busy = false;
      for (let i = 0; i < 60 * 90; i += 1) {
        life.update(1 / 60, { ...base, mood }, sink);
        const on = (n: string) => (values.get(n) ?? 0) > 0.02;
        const kind = on('blink_smile') ? 'smile' : on('blink') ? 'blink' : on('brow_surprised') ? 'brow'
          : on('brow_surprised_L') || on('brow_surprised_R') ? 'one' : Math.abs(life.glanceDeg()) > 0.5 ? 'glance' : '';
        if (kind && !busy) starts.push({ at: i / 60, kind });
        busy = kind !== '';
      }
      expect(starts.length).toBeGreaterThanOrEqual(6);
      for (let i = 1; i < starts.length; i += 1) {
        const gap = starts[i].at - starts[i - 1].at;
        expect(gap).toBeGreaterThanOrEqual(5.9);
        expect(gap).toBeLessThanOrEqual(14.1);
        expect(starts[i].kind).not.toBe(starts[i - 1].kind);
      }
      if (mood === 'sad') expect(starts.every((e) => e.kind === 'blink' || e.kind === 'glance')).toBe(true);
    }
  });

  it('độ dài chớp mắt thay đổi trong khoảng người thật', () => {
    const paces = [0.9, 3.1, 7.4, 12.6, 18.2].map(blinkPace);
    expect(Math.min(...paces)).toBeGreaterThanOrEqual(0.85);
    expect(Math.max(...paces)).toBeLessThanOrEqual(1.3);
    expect(new Set(paces.map((p) => p.toFixed(2))).size).toBeGreaterThan(2);
    const plain = createNaturalBlinkController({ initialDelayS: 1 });
    const varied = createNaturalBlinkController({ initialDelayS: 1, varyDuration: true });
    expect(varied.getScheduledTimes()).toEqual(plain.getScheduledTimes());
  });

  it('cười nghỉ dùng smile_soft khi model có, nhẹ lúc nghỉ, khi nói tối đa 0,3 và không giật', () => {
    const life = createFaceLife(() => 0.5);
    const values = new Map<string, number>();
    const sink = {
      setValue: (n: string, v: number) => void values.set(n, v),
      getExpression: (_name: string) => ({}),
    };
    for (let i = 0; i < 300; i += 1) life.update(1 / 60, base, sink);
    expect(values.get('smile_soft')).toBeGreaterThanOrEqual(0.3);
    expect(values.get('smile_soft')).toBeLessThanOrEqual(0.45);
    expect(values.has('relaxed_mouth')).toBe(false);
    let prev = values.get('smile_soft') ?? 0;
    for (let i = 0; i < 240; i += 1) {
      life.update(1 / 60, { ...base, speaking: i < 120 }, sink);
      const now = values.get('smile_soft') ?? 0;
      expect(Math.abs(now - prev)).toBeLessThan(0.05);
      if (i === 119) expect(now).toBeLessThanOrEqual(0.3);
      prev = now;
    }
    for (let i = 0; i < 300; i += 1) life.update(1 / 60, { ...base, mood: 'sad' }, sink);
    expect(values.get('smile_soft')).toBe(0);
  });
});

describe('nhịp chớp chậm không đè lớp chớp nền', () => {
  it('mí đang khép theo hướng nhìn thì không bị mở ra, chớp chậm vẫn khép kín', () => {
    const blinks: number[] = [];
    const life = createFaceLife(() => 0.99);
    for (let i = 0; i < 60 * 60; i++) {
      life.update(
        1 / 60,
        { mood: null, happyWeight: 0, speaking: false, listening: false, mouthOpen: 0, lidWeight: 0.6 },
        { setValue: (name, weight) => { if (name === 'blink') blinks.push(weight); } },
      );
    }
    expect(Math.max(...blinks)).toBe(1);
    expect(Math.min(...blinks)).toBe(0.6);
  });
});
