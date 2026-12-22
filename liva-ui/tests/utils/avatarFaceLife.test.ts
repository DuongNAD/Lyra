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

  it('cười nghỉ rất nhẹ khi trung tính hoặc thư thái, tắt khi buồn, giận, ngạc nhiên, giảm khi nói', () => {
    for (const mood of [null, 'relaxed'] as const) {
      const rest = run({ mood }, 6).values.get('relaxed_mouth') ?? 0;
      expect(rest).toBeGreaterThanOrEqual(0.5);
      expect(rest).toBeLessThanOrEqual(0.7);
    }
    const speaking = run({ speaking: true }, 6).values.get('relaxed_mouth') ?? 0;
    expect(speaking).toBeGreaterThan(0);
    expect(speaking).toBeLessThan(0.25);
    for (const mood of ['sad', 'angry', 'surprised'] as const) {
      expect(run({ mood }, 6).values.get('relaxed_mouth') ?? 0).toBe(0);
    }
    expect(run({ paused: true }, 6).values.get('relaxed_mouth') ?? 0).toBe(0);
    const held = run({}, 6);
    held.life.update(1 / 60, { ...base, paused: true }, held.sink);
    expect(held.values.get('relaxed_mouth')).toBe(0);
    held.life.update(1 / 60, base, held.sink);
    expect(held.values.get('relaxed_mouth')).toBeLessThan(0.08);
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
});
