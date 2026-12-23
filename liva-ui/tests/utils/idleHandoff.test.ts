import { describe, expect, it } from 'vitest';
import {
  LYRA_IDLE_FIDGET_KEYS,
  LYRA_K217_CLIP_KEYS,
  LYRA_R20_CLIP_KEYS,
} from '../../src/utils/avatarAnimationRegistry';
import { createAvatarIdleLifeLayer, resolveIdleLifeContactPreset } from '../../src/utils/avatarIdleLifeLayer';
import { createAvatarAliveLayer } from '../../src/utils/avatarMotionSoftener';

const GESTURES = [...new Set<string>([...LYRA_K217_CLIP_KEYS, ...LYRA_R20_CLIP_KEYS, ...LYRA_IDLE_FIDGET_KEYS])];
/** Phần cộng thêm đổi nhiều nhất ngần này giữa hai hình 1/30 s (0,008 rad ở vai là 4 mm ở bàn tay); mã cũ cắt 0,014-0,018 rad. */
const MAX_STEP_RAD = 0.008;

function seeded(seed: number) {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}

/** Đứng yên đủ lâu để đổi dáng, rồi gọi cử chỉ như use3DModel làm; trả bước đổi lớn nhất của một xương. */
function worstJump(gesture: string, seed: number): number {
  const alive = createAvatarAliveLayer({ rng: seeded(seed) });
  const life = createAvatarIdleLifeLayer({ rng: seeded(seed) });
  const dt = 1 / 30;
  const frame = (active: string | null) => {
    alive.setContactPreset(resolveIdleLifeContactPreset(0, active));
    const a = alive.update(dt, { suppressBlink: true });
    const l = life.update(dt, {
      isCalmIdle: !active,
      isClipPlaying: Boolean(active),
      isHeadDrivenByClip: Boolean(active),
      maskedBones: alive.getMaskedBones(),
      breathPhase01: a.breathPhase,
    });
    const total: Record<string, number[]> = {};
    for (const offsets of [a.boneOffsets, l.boneOffsets] as Array<Record<string, readonly number[] | undefined>>) {
      for (const [bone, v] of Object.entries(offsets)) {
        total[bone] = (total[bone] ?? [0, 0, 0]).map((x, i) => x + (v?.[i] ?? 0));
      }
    }
    return total;
  };
  // Dừng ở khung có phần lệch vai lớn nhất: đúng lúc bị cắt thì nhảy xa nhất.
  for (let i = 0; i < 30 * (20 + seed * 7); i += 1) frame(null);
  let last = frame(null);
  let worst = 0;
  for (let i = 0; i < 20; i += 1) {
    const now = frame(gesture);
    for (const bone of new Set([...Object.keys(last), ...Object.keys(now)])) {
      worst = Math.max(worst, ...[0, 1, 2].map((k) => Math.abs((now[bone]?.[k] ?? 0) - (last[bone]?.[k] ?? 0))));
    }
    last = now;
  }
  return worst;
}

describe('Đứng yên sang cử chỉ: lớp cộng thêm không bị cắt trong một khung', () => {
  it('mọi cử chỉ, nhiều dáng đứng', () => {
    const bad = GESTURES.map((g) => [g, Math.max(...[1, 2, 3, 4, 5].map((s) => worstJump(g, s)))] as const)
      .filter(([, step]) => step > MAX_STEP_RAD)
      .map(([g, step]) => `${g} ${step.toFixed(4)}`);
    expect(bad).toEqual([]);
  });
});
