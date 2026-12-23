import { describe, it, expect } from 'vitest';
import {
  DEFAULT_EMOTION_HOLD_S,
  DEFAULT_EMOTION_INTENSITY,
  EmotionLayer,
  holdBackClashing,
  SPEAKING_EMOTION_CAP,
} from '../../src/utils/avatarEmotionLayer';

/** Ghi lại mọi lần setValue, và giá trị cuối cùng của từng biểu cảm. */
function makeSink() {
  const values = new Map<string, number>();
  const calls: Array<[string, number]> = [];
  return {
    values,
    calls,
    setValue(name: string, weight: number) {
      values.set(name, weight);
      calls.push([name, weight]);
    },
  };
}

const FRAME = 1 / 60;

function run(
  layer: EmotionLayer,
  sink: ReturnType<typeof makeSink>,
  seconds: number,
  options = {}
) {
  const frames = Math.round(seconds / FRAME);
  for (let i = 0; i < frames; i += 1) layer.update(FRAME, sink, options);
}

describe('EmotionLayer', () => {
  it('hiện đúng cảm xúc được yêu cầu, giữ rồi tự về 0', () => {
    const layer = new EmotionLayer();
    const sink = makeSink();

    expect(layer.set('sad')).toBe(true);
    run(layer, sink, 1);
    expect(sink.values.get('sad')).toBeCloseTo(DEFAULT_EMOTION_INTENSITY, 2);
    // Không cảm xúc nào khác bị đụng tới.
    expect([...sink.values.keys()]).toEqual(['sad']);

    run(layer, sink, DEFAULT_EMOTION_HOLD_S - 1 - 0.2);
    expect(sink.values.get('sad')).toBeCloseTo(DEFAULT_EMOTION_INTENSITY, 2);

    run(layer, sink, 3);
    expect(sink.values.get('sad')).toBe(0);
    expect(layer.isActive()).toBe(false);
  });

  it('ghi 0 đúng một lần khi tắt, sau đó thôi chạm vào biểu cảm', () => {
    const layer = new EmotionLayer();
    const sink = makeSink();
    layer.set('happy', 0.6, 0.5);
    run(layer, sink, 4);
    const zeros = sink.calls.filter(([n, w]) => n === 'happy' && w === 0);
    expect(zeros).toHaveLength(1);

    sink.calls.length = 0;
    run(layer, sink, 1);
    expect(sink.calls).toHaveLength(0);
  });

  it('bỏ qua tên lạ', () => {
    const layer = new EmotionLayer();
    const sink = makeSink();
    expect(layer.set('wave')).toBe(false);
    expect(layer.pulse('blink', 1, 1)).toBe(false);
    run(layer, sink, 0.5);
    expect(sink.calls).toHaveLength(0);
  });

  it('neutral tắt dần cảm xúc đang hiện', () => {
    const layer = new EmotionLayer();
    const sink = makeSink();
    layer.set('angry');
    run(layer, sink, 0.5);
    expect(sink.values.get('angry')).toBeGreaterThan(0.6);

    expect(layer.set('neutral')).toBe(true);
    run(layer, sink, 0.1);
    const mid = sink.values.get('angry') ?? 0;
    expect(mid).toBeGreaterThan(0);
    expect(mid).toBeLessThan(0.7);
    run(layer, sink, 2.5);
    expect(sink.values.get('angry')).toBe(0);
  });

  it('đổi cảm xúc thì chuyển chéo, cái cũ về 0', () => {
    const layer = new EmotionLayer();
    const sink = makeSink();
    layer.set('happy');
    run(layer, sink, 0.5);
    layer.set('sad');
    run(layer, sink, 2.5);
    expect(sink.values.get('happy')).toBe(0);
    expect(sink.values.get('sad')).toBeCloseTo(DEFAULT_EMOTION_INTENSITY, 2);
  });

  it('đổi cảm xúc: không khung nào cả hai cùng trên 0,15, và từ mặt trung tính thì không phải chờ', () => {
    const layer = new EmotionLayer();
    const frame = () => layer.update(1 / 60, null);
    layer.set('happy', 1);
    for (let i = 0; i < 6; i += 1) frame();
    expect(layer.getWeight('happy')).toBeGreaterThan(0.5); // từ trung tính: vào ngay
    for (let i = 0; i < 60; i += 1) frame();
    layer.set('sad', 0.7);
    let both = 0;
    let gap = 0;
    for (let i = 0; i < 90; i += 1) {
      frame();
      both = Math.max(both, Math.min(layer.getWeight('happy'), layer.getWeight('sad')));
      if (layer.getWeight('sad') === 0) gap += 1;
    }
    expect(both).toBeLessThanOrEqual(0.15);
    expect(gap / 60).toBeLessThan(0.5);
    expect(layer.getWeight('sad')).toBeGreaterThan(0.6);
  });

  it('hai nhóm mặt trái nhau: mặt mới bị giữ thấp tới khi mặt cũ rút, từ mọi nguồn', () => {
    const face: Record<string, number> = { happy: 0.6, brow_happy: 0.3, brow_sad: 0.34, sad_mouth: 0.5 };
    const sink = { getValue: (n: string) => face[n] ?? 0, setValue: (n: string, w: number) => { face[n] = w; } };
    holdBackClashing(sink, 'sad');
    expect([face.happy, face.brow_happy]).toEqual([0.6, 0.3]);
    expect(Math.max(face.brow_sad, face.sad_mouth)).toBeLessThan(0.15);
    Object.assign(face, { happy: 0.1, brow_happy: 0, brow_sad: 0.34 });
    holdBackClashing(sink, 'sad');
    expect(face.brow_sad).toBe(0.34);
    Object.assign(face, { happy: 0.6, brow_sad: 0, sad_mouth: 0 });
    holdBackClashing(sink, 'happy');
    expect(face.happy).toBe(0.6);
    Object.assign(face, { brow_sad: 0.4 });
    holdBackClashing(sink, 'happy');
    expect([face.brow_sad, face.happy < 0.15]).toEqual([0.4, true]);
    Object.assign(face, { happy: 0.6 });
    holdBackClashing(sink, null);
    holdBackClashing({ setValue: sink.setValue }, 'sad');
    holdBackClashing(null, 'sad');
    expect([face.happy, face.brow_sad]).toEqual([0.6, 0.4]);
  });

  it('defer: giữ mặt mới lại, mặt đang có thì không bị kéo xuống', () => {
    const layer = new EmotionLayer();
    const run = (s: number) => { for (let i = 0; i < s * 60; i += 1) layer.update(1 / 60, null); };
    layer.set('happy', 0.7);
    run(1);
    layer.defer(0.45);
    run(0.2);
    expect(layer.getWeight('happy')).toBeCloseTo(0.7, 2);
    layer.set('relaxed', 0.7);
    run(0.2);
    expect(layer.getWeight('relaxed')).toBe(0);
    run(1);
    expect(layer.getWeight('relaxed')).toBeGreaterThan(0.6);
  });

  it('pulse không đè lên cảm xúc set() còn đang giữ, nhưng chạy được sau khi hết giữ', () => {
    const layer = new EmotionLayer();
    const sink = makeSink();
    layer.set('sad', 0.7, 1);
    run(layer, sink, 0.3);
    expect(layer.pulse('happy', 0.8, 0.6)).toBe(false);
    run(layer, sink, 0.3);
    expect(sink.values.get('happy')).toBeUndefined();

    run(layer, sink, 0.5);
    expect(layer.pulse('happy', 0.8, 0.6)).toBe(true);
  });

  it('pulse lặp lại không cộng dồn — mọi biểu cảm về 0 (hồi quy TRIGGER_MOTION)', () => {
    const layer = new EmotionLayer();
    const sink = makeSink();
    const names = ['happy', 'surprised', 'relaxed'];
    for (let i = 0; i < 12; i += 1) {
      layer.pulse(names[i % 3], 0.8, 0.6);
      run(layer, sink, 0.25);
      const total = names.reduce((sum, n) => sum + (sink.values.get(n) ?? 0), 0);
      expect(total).toBeLessThanOrEqual(1.0001);
    }
    run(layer, sink, 3);
    for (const n of names) expect(sink.values.get(n) ?? 0).toBe(0);
  });

  it('khi đang nói thì hạ trần cường độ để khẩu hình còn rõ', () => {
    const layer = new EmotionLayer();
    const sink = makeSink();
    layer.set('happy', 0.9);
    run(layer, sink, 1, { speaking: true });
    expect(sink.values.get('happy')).toBeCloseTo(SPEAKING_EMOTION_CAP, 2);
    run(layer, sink, 1);
    expect(sink.values.get('happy')).toBeCloseTo(0.9, 2);
  });

  it('nhường mặt cho face tracking: xoá một lần rồi không ghi nữa', () => {
    const layer = new EmotionLayer();
    const sink = makeSink();
    layer.set('relaxed');
    run(layer, sink, 0.5);
    sink.calls.length = 0;

    run(layer, sink, 0.5, { paused: true });
    expect(sink.calls).toEqual([['relaxed', 0]]);
  });

  it('reset bỏ hết trạng thái mà không ghi gì', () => {
    const layer = new EmotionLayer();
    const sink = makeSink();
    layer.set('surprised');
    run(layer, sink, 0.3);
    layer.reset();
    sink.calls.length = 0;
    run(layer, sink, 0.5);
    expect(sink.calls).toHaveLength(0);
    expect(layer.isActive()).toBe(false);
    expect(layer.getWeight('surprised')).toBe(0);
  });
});
