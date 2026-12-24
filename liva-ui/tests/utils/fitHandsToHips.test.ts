import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { parseVrmaBuffer } from '../../src/composables/vrmaClipLoader';
import { CONTROLLED_BONES } from '../../src/composables/useAvatarAnimation';
import type { RetargetedClip } from '../../src/composables/mixamoRetarget';
import { AUTHORING_RIG, fitHandsToHips } from '../../src/utils/avatarHandRetarget';
import { wristAngles } from '../../src/utils/avatarArmLimits';
import { getLyraClipPaths } from '../../src/utils/avatarAnimationRegistry';

let clip: RetargetedClip;

beforeAll(async () => {
  const scene = new THREE.Group();
  const nodes = new Map(CONTROLLED_BONES.map((bone) => {
    const node = new THREE.Object3D();
    node.name = `J_Bip_${bone}`;
    scene.add(node);
    return [bone as string, node];
  }));
  const vrm = {
    scene,
    meta: { metaVersion: '1' },
    humanoid: {
      getNormalizedBoneNode: (bone: string) => nodes.get(bone) ?? null,
      getRawBoneNode: (bone: string) => nodes.get(bone) ?? null,
      normalizedRestPose: { hips: { position: [0, 0.92, 0] } },
    },
  } as unknown as VRM;
  const file = (getLyraClipPaths() as Record<string, string>).hands_on_hips;
  const bytes = fs.readFileSync(path.resolve(__dirname, `../../public${file}`));
  clip = await parseVrmaBuffer(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    vrm,
    'hands_on_hips',
  );
});

type Bone = keyof typeof AUTHORING_RIG;

/** Quay cục bộ của một xương ở mốc khoá gần `time` nhất. */
function local(source: RetargetedClip, bone: string, time: number) {
  const track = (source.tracks as Record<string, { times: number[]; values: number[] } | undefined>)[bone];
  if (!track) return new THREE.Quaternion();
  const i = track.times.reduce((best, t, k) => (Math.abs(t - time) < Math.abs(track.times[best] - time) ? k : best), 0);
  return new THREE.Quaternion().fromArray(track.values, i * 4);
}

/** Tư thế bàn tay trong khung đi theo hông, toạ độ model. */
function hand(source: RetargetedClip, side: 'left' | 'right', time: number) {
  const chain = ['spine', 'chest', 'upperChest', `${side}Shoulder`, `${side}UpperArm`, `${side}LowerArm`,
    `${side}Hand`, `${side}MiddleProximal`];
  const q = new THREE.Quaternion();
  const at = new THREE.Vector3().fromArray(AUTHORING_RIG.hips as number[]);
  let parent = 'hips';
  const points: Record<string, THREE.Vector3> = {};
  for (const bone of chain) {
    const rest = new THREE.Vector3().fromArray(AUTHORING_RIG[bone as Bone] as number[])
      .sub(new THREE.Vector3().fromArray(AUTHORING_RIG[parent as Bone] as number[]));
    at.add(rest.applyQuaternion(q));
    points[bone] = at.clone();
    q.multiply(local(source, bone, time));
    parent = bone;
  }
  const wrist = points[`${side}Hand`];
  const knuckle = points[`${side}MiddleProximal`];
  return { wrist, knuckle, palm: wrist.clone().lerp(knuckle, 0.6), local: local(source, `${side}Hand`, time) };
}

/** Thân trụ: mặt hông cách giữa thân `width` ở mọi độ cao. */
const fit = (width: number) => fitHandsToHips(clip, AUTHORING_RIG, () => () => width);

describe('chống hông: bàn tay tì lên mặt hông của từng thân', () => {
  it.each([0.11, 0.14, 0.18])('hông nửa rộng %s m: hai lòng bàn tay chạm, ngón ra trước, cổ tay trong giới hạn', (width) => {
    const out = fit(width);
    for (const time of [1.1, 1.5, 2.0]) {
      for (const side of ['left', 'right'] as const) {
        const pose = hand(out, side, time);
        // Tâm lòng bàn tay cách mặt hông đúng nửa bề dày găng cộng khe, xê dịch dưới 1 cm theo nhịp thở.
        const gap = Math.abs(pose.palm.x) - width - 0.021;
        expect(Math.abs(gap)).toBeLessThan(0.01);
        expect(pose.knuckle.z).toBeGreaterThan(pose.wrist.z + 0.03);
        const angles = wristAngles(side, pose.local);
        expect(Math.abs(angles.side)).toBeLessThanOrEqual(20.5);
        expect(Math.abs(angles.flex)).toBeLessThanOrEqual(60.5);
      }
      expect(Math.abs(hand(out, 'left', time).palm.y - hand(out, 'right', time).palm.y)).toBeLessThan(0.02);
    }
  });

  it('đường vào và ra không giật: mỗi khung khoá đi không quá gấp rưỡi clip gốc cộng 1 cm', () => {
    const out = fit(0.18);
    const times = clip.tracks.leftUpperArm!.times;
    for (const side of ['left', 'right'] as const) {
      for (let i = 1; i < times.length; i += 1) {
        const step = (source: RetargetedClip) =>
          hand(source, side, times[i]).wrist.distanceTo(hand(source, side, times[i - 1]).wrist);
        expect(step(out)).toBeLessThan(step(clip) * 1.5 + 0.01);
      }
    }
  });

  it('đầu clip giữ nguyên, thân không đo được thì không đổi clip', () => {
    const out = fit(0.14);
    for (const side of ['left', 'right'] as const) {
      expect(hand(out, side, 0).wrist.distanceTo(hand(clip, side, 0).wrist)).toBeLessThan(0.005);
    }
    expect(fitHandsToHips(clip, AUTHORING_RIG, () => null)).toBe(clip);
  });
});
