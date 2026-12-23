import { describe, expect, it } from 'vitest';
import { blendVrmaExpressions } from '../../src/utils/avatarVrmaChannels';

const clipSample = {
  expressions: { relaxed_mouth: 0.9, brow_surprised: 0.8 },
  hasActiveExpressions: true,
  clipWeight: 1,
  clipOwnsLookAt: false,
};

describe('mặt của clip', () => {
  it('miệng nhường khẩu hình khi đang nói, mày giữ nguyên', () => {
    const { weights } = blendVrmaExpressions({ clipSample: clipSample as never, speakingWeight: 1 });
    expect(weights.relaxed_mouth).toBeCloseTo(0.225);
    expect(weights.brow_surprised).toBeCloseTo(0.8);
  });

  it('đang buồn hay giận thì không cười', () => {
    for (const mood of ['sad', 'angry']) {
      expect(blendVrmaExpressions({ clipSample: clipSample as never, mood }).weights.relaxed_mouth).toBe(0);
    }
    expect(blendVrmaExpressions({ clipSample: clipSample as never }).weights.relaxed_mouth).toBeCloseTo(0.9);
  });

  it('model có smile_soft thì thay relaxed_mouth, khi nói còn tối đa 0,3; model không có thì như cũ', () => {
    const sample = { ...clipSample, expressions: { relaxed_mouth: 0.9, smile_soft: 1, blink_smile: 0.5, smile_eyes: 1 } };
    const has = (name: string) => name === 'smile_soft';
    const soft = blendVrmaExpressions({ clipSample: sample as never, hasExpression: has }).weights;
    expect(soft.relaxed_mouth).toBe(0);
    expect(soft.smile_soft).toBe(1);
    expect(soft.blink_smile).toBe(0.5);
    expect(blendVrmaExpressions({ clipSample: sample as never, hasExpression: has, speakingWeight: 1 }).weights.smile_soft).toBeCloseTo(0.3);
    expect(blendVrmaExpressions({ clipSample: sample as never, hasExpression: has, mood: 'sad' }).weights.smile_soft).toBe(0);
    expect(blendVrmaExpressions({ clipSample: sample as never, hasExpression: () => false }).weights.relaxed_mouth).toBeCloseTo(0.9);
    expect(blendVrmaExpressions({ clipSample: sample as never, hasExpression: () => true }).weights.blink_smile).toBe(0);
  });
});
