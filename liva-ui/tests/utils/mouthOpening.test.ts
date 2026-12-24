import { describe, expect, it } from 'vitest';
import {
  MAX_SPEECH_MOUTH_OPEN,
  MouthOpening,
  limitMouthOpening,
  readLinearAmplitude,
} from '../../src/utils/mouthOpening';

/** Chạy bộ đo ở 60 Hz trên một đường biên độ cho trước. */
function run(opening: MouthOpening, amps: number[], startMs = 0): number[] {
  return amps.map((a, i) => opening.step(a, startMs + (i * 1000) / 60));
}
/** Tiếng nói giả: mỗi tiếng 180 ms to, 90 ms nhỏ. */
const syllables = (level: number, seconds: number): number[] =>
  Array.from({ length: Math.round(seconds * 60) }, (_, i) => ((i / 60) % 0.27 < 0.18 ? level : level * 0.05));

describe('mouthOpening', () => {
  it('giọng to đều vẫn khép miệng giữa các tiếng, không bao giờ há quá trần', () => {
    const out = run(new MouthOpening(), syllables(0.3, 3)).slice(60);
    expect(Math.max(...out)).toBeLessThanOrEqual(MAX_SPEECH_MOUTH_OPEN);
    expect(Math.max(...out)).toBeGreaterThan(MAX_SPEECH_MOUTH_OPEN * 0.85);
    expect(Math.min(...out)).toBeLessThan(MAX_SPEECH_MOUTH_OPEN * 0.35);
  });

  it('giọng nhỏ và giọng to cho độ mở gần như nhau', () => {
    const loud = Math.max(...run(new MouthOpening(), syllables(0.4, 2)).slice(60));
    const soft = Math.max(...run(new MouthOpening(), syllables(0.08, 2)).slice(60));
    expect(Math.abs(loud - soft)).toBeLessThan(0.03);
  });

  it('tiếng nền rất nhỏ không làm miệng mở', () => {
    expect(Math.max(...run(new MouthOpening(), new Array(120).fill(0.003)))).toBe(0);
  });

  it('hết tiếng thì khép trong 250 ms; reset quên đỉnh cũ; biên độ hỏng coi như im', () => {
    const o = new MouthOpening();
    run(o, new Array(60).fill(0.3));
    expect(run(o, new Array(15).fill(0), 1000).at(-1)).toBeLessThan(0.02);
    o.reset();
    expect(o.step(Number.NaN, 0)).toBe(0);
  });

  it('khung trễ rất lâu không làm miệng nhảy quá trần', () => {
    const o = new MouthOpening();
    o.step(0.3, 0);
    expect(o.step(0.3, 60_000)).toBeLessThanOrEqual(MAX_SPEECH_MOUTH_OPEN);
  });

  it('thu cả năm kênh cùng tỉ lệ, giữ hình miệng; đang nhỏ hơn thì để nguyên', () => {
    const v = [0.88, 0.17, 0, 0, 0];
    limitMouthOpening(v, 0.44);
    expect(v[0]).toBeCloseTo(0.44);
    expect(v[1]).toBeCloseTo(0.085);
    const small = [0.2, 0.1, 0, 0, 0];
    limitMouthOpening(small, 0.5);
    expect(small).toEqual([0.2, 0.1, 0, 0, 0]);
    const closed = [0.5, 0.2, 0, 0, 0];
    limitMouthOpening(closed, 0);
    expect(closed).toEqual([0, 0, 0, 0, 0]);
  });

  it('đọc RMS tuyến tính; nguồn không có miền thời gian thì trả null', () => {
    const source = { fftSize: 4, getFloatTimeDomainData: (b: Float32Array) => b.set([0.5, -0.5, 0.5, -0.5]) };
    expect(readLinearAmplitude(source, new Float32Array(4))).toBeCloseTo(0.5);
    expect(readLinearAmplitude({ fftSize: 4 }, new Float32Array(4))).toBeNull();
    expect(readLinearAmplitude(source, new Float32Array(0))).toBeNull();
    const broken = { fftSize: 1, getFloatTimeDomainData: (b: Float32Array) => b.fill(Number.NaN) };
    expect(readLinearAmplitude(broken, new Float32Array(1))).toBeNull();
  });
});
