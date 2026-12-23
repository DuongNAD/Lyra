import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { parseVrmaBuffer } from '../../src/composables/vrmaClipLoader';
import { AUTHORING_RIG, type HandRig } from '../../src/utils/avatarHandRetarget';
import { ARM_LIMITS, CLOSE_HAND_CLIPS, elbowAngle, wristAngles, type ArmTrack } from '../../src/utils/avatarArmLimits';

// Chỉ là số đo xương lúc nghỉ (mét); không có lưới hay dữ liệu nào khác của model.
const BELLATRIX_025: HandRig = { hips: [0, 0.882, 0], spine: [-0, 0.963, -0], chest: [-0, 1.086, -0], upperChest: [-0, 1.208, -0], neck: [-0, 1.337, -0], head: [-0, 1.404, -0], leftEye: [0.033, 1.485, 0.02], rightEye: [-0.038, 1.484, 0.018], leftShoulder: [0.018, 1.299, -0], leftUpperArm: [0.105, 1.29, -0.056], leftLowerArm: [0.327, 1.29, -0.056], leftHand: [0.535, 1.29, -0.056], leftMiddleProximal: [0.581, 1.293, -0.05], leftMiddleIntermediate: [0.613, 1.293, -0.052], leftMiddleDistal: [0.632, 1.293, -0.053], rightShoulder: [-0.018, 1.299, -0], rightUpperArm: [-0.105, 1.29, -0.056], rightLowerArm: [-0.327, 1.29, -0.056], rightHand: [-0.535, 1.29, -0.056], rightMiddleProximal: [-0.587, 1.295, -0.051], rightMiddleIntermediate: [-0.617, 1.294, -0.052], rightMiddleDistal: [-0.635, 1.293, -0.053] };
const TAYGETA: HandRig = { hips: [0, 0.955, -0.03], spine: [0, 1.035, -0.025], chest: [0, 1.125, -0.025], upperChest: [0, 1.21, -0.03], neck: [0, 1.34, -0.042], head: [0, 1.415, -0.035], leftEye: [0.033, 1.48, 0.013], rightEye: [-0.041, 1.48, 0.013], leftShoulder: [0.022, 1.29, -0.045], leftUpperArm: [0.115, 1.281, -0.052], leftLowerArm: [0.349, 1.281, -0.052], leftHand: [0.573, 1.281, -0.052], leftMiddleProximal: [0.641, 1.275, -0.054], leftMiddleIntermediate: [0.669, 1.268, -0.055], leftMiddleDistal: [0.686, 1.258, -0.055], rightShoulder: [-0.022, 1.29, -0.045], rightUpperArm: [-0.115, 1.281, -0.052], rightLowerArm: [-0.349, 1.281, -0.052], rightHand: [-0.573, 1.281, -0.052], rightMiddleProximal: [-0.637, 1.277, -0.054], rightMiddleIntermediate: [-0.665, 1.269, -0.055], rightMiddleDistal: [-0.681, 1.258, -0.055] };

const PARENT: Record<string, string> = {
  spine: 'hips', chest: 'spine', upperChest: 'chest', neck: 'upperChest', head: 'neck',
  leftEye: 'head', rightEye: 'head',
};
for (const s of ['left', 'right']) {
  const chain = ['upperChest', 'Shoulder', 'UpperArm', 'LowerArm', 'Hand', 'MiddleProximal', 'MiddleIntermediate', 'MiddleDistal']
    .map((n, i) => (i ? `${s}${n}` : n));
  chain.slice(1).forEach((bone, i) => { PARENT[bone] = chain[i]; });
}

function fakeVrm(rig: HandRig): VRM {
  const rest = Object.fromEntries(Object.entries(rig).map(([bone, p]) => {
    const base = PARENT[bone] ? rig[PARENT[bone]] : [0, 0, 0];
    return [bone, { position: [p[0] - base[0], p[1] - base[1], p[2] - base[2]] }];
  }));
  return {
    meta: { metaVersion: '1' },
    scene: new THREE.Group(),
    humanoid: {
      normalizedRestPose: rest,
      getNormalizedBoneNode: (name: string) => ({ name }),
    },
  } as unknown as VRM;
}

const root = resolve(process.cwd(), 'public/animations');
const files = readdirSync(root, { recursive: true })
  .map(String)
  .filter((f) => f.endsWith('.vrma'))
  .sort();

const quat = (track: ArmTrack, i: number) => new THREE.Quaternion().fromArray(track.values, i * 4);
/** Sai số do lưu float 32 bit. */
const EPS = 0.5;
/** Góc đổi lớn nhất của một xương tay giữa hai khung khoá (30 khung/giây). */
const MAX_STEP = 40;

function faults(name: string, tracks: Record<string, ArmTrack | undefined>, rig: HandRig): string[] {
  const out: string[] = [];
  const flex = CLOSE_HAND_CLIPS.has(name) ? ARM_LIMITS.flexClose : ARM_LIMITS.flex;
  for (const side of ['left', 'right'] as const) {
    const upper = tracks[`${side}UpperArm`];
    const lower = tracks[`${side}LowerArm`];
    const hand = tracks[`${side}Hand`];
    if (!upper || !lower || !hand) continue;
    const worst = new Map<string, [number, number]>();
    const see = (what: string, over: number, value: number, time: number) => {
      if (over > EPS && over > (worst.get(what)?.[0] ?? 0)) worst.set(what, [over, time]);
      if (over > EPS) out.push(`${name} ${side} ${time.toFixed(2)}s ${what} ${value.toFixed(0)}`);
    };
    hand.times.forEach((time, i) => {
      const a = wristAngles(side, quat(hand, i));
      see('be-ngang', Math.abs(a.side) - ARM_LIMITS.side, a.side, time);
      see('gap', Math.abs(a.flex) - flex, a.flex, time);
      see('xoan-ban-tay', Math.abs(a.twist) - ARM_LIMITS.handTwist, a.twist, time);
    });
    lower.times.forEach((time, i) => {
      const q = quat(lower, i);
      const twist = ((2 * Math.atan2(q.x, q.w) * 180) / Math.PI + 540) % 360 - 180;
      see('xoan-cang-tay', Math.abs(twist) - ARM_LIMITS.foreTwist, twist, time);
      see('khuyu', elbowAngle(side, q) - ARM_LIMITS.elbow, elbowAngle(side, q), time);
    });
    for (const [label, track] of [['buoc-canh-tay', upper], ['buoc-cang-tay', lower], ['buoc-ban-tay', hand]] as const) {
      for (let i = 1; i < track.times.length; i += 1) {
        const step = (quat(track, i - 1).angleTo(quat(track, i)) * 180) / Math.PI;
        see(label, step - MAX_STEP, step, track.times[i]);
      }
    }
    // Tay không đứng trước vùng dưới thắt lưng.
    const s = side === 'left' ? 1 : -1;
    const len = (from: string, to: string) => new THREE.Vector3(...(rig[from] as [number, number, number]))
      .distanceTo(new THREE.Vector3(...(rig[to] as [number, number, number])));
    hand.times.forEach((time, i) => {
      const hips = tracks.hips;
      const at = new THREE.Vector3(...(rig[`${side}UpperArm`] as [number, number, number]));
      const chest = new THREE.Quaternion();
      for (const bone of ['hips', 'spine', 'chest', 'upperChest', `${side}Shoulder`]) {
        const track = tracks[bone];
        if (track && track.times.length === hand.times.length) chest.multiply(quat(track, i));
      }
      void hips;
      const u = chest.clone().multiply(quat(upper, i));
      const l = u.clone().multiply(quat(lower, i));
      const h = l.clone().multiply(quat(hand, i));
      at.add(new THREE.Vector3(s * len(`${side}UpperArm`, `${side}LowerArm`), 0, 0).applyQuaternion(u))
        .add(new THREE.Vector3(s * len(`${side}LowerArm`, `${side}Hand`), 0, 0).applyQuaternion(l))
        .add(new THREE.Vector3(s * 0.07, 0, 0).applyQuaternion(h));
      const front = Math.abs(at.x) < 0.08 && at.y < rig.spine[1] - 0.04 && at.z > 0.1;
      see('truoc-duoi-that-lung', front ? 1 : 0, at.z * 100, time);
    });
  }
  return out;
}

describe.each([
  ['thân dựng clip', AUTHORING_RIG],
  ['Bellatrix 0.2.5', BELLATRIX_025],
  ['Taygeta', TAYGETA],
])('giới hạn khớp tay của mọi clip trên %s', (_label, rig) => {
  it('cổ tay, cẳng tay, khuỷu, bước góc và chỗ tay', async () => {
    expect(files.length).toBeGreaterThan(60);
    const bad: string[] = [];
    for (const file of files) {
      const data = readFileSync(resolve(root, file));
      const clip = await parseVrmaBuffer(new Uint8Array(data), fakeVrm(rig), `/animations/${file}`);
      const found = faults(clip.name, clip.tracks as unknown as Record<string, ArmTrack>, rig);
      if (found.length) bad.push(`${found[0]} (${found.length} chỗ)`);
    }
    expect(bad).toEqual([]);
  }, 60_000);
});
