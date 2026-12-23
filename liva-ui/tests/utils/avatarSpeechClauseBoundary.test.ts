/** Khẩu hình gửi theo đoạn nhỏ: khi lõi báo mệnh đề, hết một đoạn không được hạ tay giữa câu. */
import { describe, expect, it } from 'vitest';
import { createAvatarSpeechGestureLayer } from '../../src/utils/avatarSpeechGestureLayer';

const cues = [
  { tMs: 0, v: 'aa' },
  { tMs: 120, v: 'ou' },
  { tMs: 240, v: 'aa' },
  { tMs: 420, v: 'nil' },
] as never;

function lowers(clause: boolean, text = 'mình kể bạn nghe chuyện này,') {
  const layer = createAvatarSpeechGestureLayer({ rng: () => 0.3 });
  layer.notifySpeakingState(true);
  if (clause) layer.notifySpeechText(text, undefined, true);
  for (let chunk = 0; chunk < 3; chunk++) {
    layer.notifyVisemeTimeline(cues);
    for (let i = 0; i < 40; i++) layer.update(1 / 60, {});
  }
  const during = layer.getTelemetry().lowerSettleCount;
  layer.notifySpeakingState(false);
  return { during, after: layer.getTelemetry().lowerSettleCount };
}

describe('ranh giới câu khi khẩu hình tới theo đoạn', () => {
  it('ba đoạn trong một mệnh đề không hạ tay giữa chừng; hết lượt nói thì hạ', () => {
    const r = lowers(true);
    expect(r.during).toBe(0);
    expect(r.after).toBe(1);
  });

  it('không có sự kiện mệnh đề thì giữ cách cũ', () => {
    expect(lowers(false).during).toBeGreaterThan(0);
  });
});
