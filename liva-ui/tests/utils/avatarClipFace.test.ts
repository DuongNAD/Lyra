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
});
