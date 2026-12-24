import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { adaptClipToBody, parseVrmaBuffer } from '../../src/composables/vrmaClipLoader';
import { CONTROLLED_BONES } from '../../src/composables/useAvatarAnimation';
import { measureMouthGap } from '../../src/utils/avatarArmRest';
import { AUTHORING_RIG, fitHandToMouth, type HandRig } from '../../src/utils/avatarHandRetarget';

vi.mock('../../src/utils/avatarArmRest', async (original) => {
  const real = await original<typeof import('../../src/utils/avatarArmRest')>();
  return { ...real, computeAvatarArmRestPose: () => ({ fallbackUsed: true }), measureMouthGap: vi.fn(real.measureMouthGap) };
});

/** Thân đủ cho `adaptClipToBody`: mọi xương là khung dựng clip nhân `scale`. */
function body(scale: number) {
  const parent = (bone: string): string | undefined => {
    const side = bone.startsWith('left') ? 'left' : bone.startsWith('right') ? 'right' : '';
    const up: Record<string, string> = {
      spine: 'hips', chest: 'spine', upperChest: 'chest', neck: 'upperChest', head: 'neck',
      [`${side}Shoulder`]: 'upperChest', [`${side}UpperArm`]: `${side}Shoulder`, [`${side}LowerArm`]: `${side}UpperArm`,
      [`${side}Hand`]: `${side}LowerArm`,
    };
    return up[bone] ?? (side ? `${side}Hand` : undefined);
  };
  const world = AUTHORING_RIG as unknown as Record<string, number[]>;
  const normalizedRestPose = Object.fromEntries(Object.entries(world).map(([bone, at]) => {
    let up = parent(bone);
    while (up && !world[up]) up = parent(up);
    return [bone, { position: at.map((v, i) => scale * (v - (up ? world[up][i] : 0))) }];
  }));
  return { scene: { userData: {} }, meta: { metaVersion: '1' }, humanoid: { normalizedRestPose } } as unknown as VRM;
}

async function yawn() {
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
  const bytes = fs.readFileSync(path.resolve(__dirname, '../../public/animations/lyra/lyra_yawn.vrma'));
  return parseVrmaBuffer(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), vrm, 'lyra_yawn');
}

/** Thân khác khung dựng clip: mọi xương thu còn 0,95. */
const smaller = Object.fromEntries(
  Object.entries(AUTHORING_RIG).map(([bone, at]) => [bone, at.map((v) => v * 0.95)]),
) as unknown as HandRig;

type Tracks = Record<string, { times: number[]; values: number[] }>;

/** Vị trí cổ tay phải tính trong hệ đầu, tại giây `time`. */
function wristFromHead(rig: HandRig, tracks: unknown, time: number) {
  const all = tracks as Tracks;
  const at = (bone: string) => new THREE.Vector3(...(rig[bone] as [number, number, number]));
  const walk = (chain: string[]) => {
    const q = new THREE.Quaternion();
    const p = new THREE.Vector3();
    let from: string | undefined;
    for (const bone of chain) {
      p.add(from ? at(bone).sub(at(from)).applyQuaternion(q) : at(bone));
      const track = all[bone];
      if (track) {
        let k = 0;
        while (k + 1 < track.times.length && track.times[k + 1] <= time) k += 1;
        q.multiply(new THREE.Quaternion().fromArray(track.values, k * 4));
      }
      from = bone;
    }
    return { p, q };
  };
  const torso = ['hips', 'spine', 'chest', 'upperChest'];
  const wrist = walk([...torso, 'rightShoulder', 'rightUpperArm', 'rightLowerArm', 'rightHand']);
  const head = walk([...torso, 'neck', 'head']);
  return wrist.p.sub(head.p).applyQuaternion(head.q.invert());
}

describe('fitHandToMouth', () => {
  it('nâng và đưa cổ tay phải về phía mặt lúc đang che, tay trái giữ nguyên', async () => {
    const clip = await yawn();
    const fitted = fitHandToMouth(clip, smaller, () => ({ gap: 0.04, rise: 0.02 }));
    const before = wristFromHead(smaller, clip.tracks, 1.5);
    const after = wristFromHead(smaller, fitted.tracks, 1.5);
    expect(after.z - before.z).toBeLessThan(-0.025);
    expect(after.y - before.y).toBeGreaterThan(0.01);
    const changed = Object.keys(fitted.tracks).filter(
      (bone) => (fitted.tracks as unknown as Tracks)[bone] !== (clip.tracks as unknown as Tracks)[bone],
    );
    expect(changed.sort()).toEqual(['rightHand', 'rightLowerArm', 'rightUpperArm']);
  });

  it('không giật: hai khung liền nhau lệch không quá 4 cm', async () => {
    const clip = await yawn();
    const fitted = fitHandToMouth(clip, smaller, () => ({ gap: 0.04, rise: 0.02 }));
    const times = (clip.tracks as unknown as Tracks).rightUpperArm.times;
    const move = (tracks: unknown, i: number) => wristFromHead(smaller, tracks, times[i])
      .distanceTo(wristFromHead(smaller, tracks, times[i - 1]));
    for (let i = 1; i < times.length; i += 1) {
      expect(move(fitted.tracks, i) - move(clip.tracks, i), `khung ${i}`).toBeLessThan(0.02);
      expect(move(fitted.tracks, i)).toBeLessThan(0.04 + move(clip.tracks, i));
    }
  });

  it('thân dựng clip (Lyra) và lượt đo không ra gì thì trả đúng clip cũ', async () => {
    const clip = await yawn();
    expect(fitHandToMouth(clip, AUTHORING_RIG, () => ({ gap: 0.04, rise: 0.02 }))).toBe(clip);
    expect(fitHandToMouth(clip, smaller, () => ({ gap: Infinity, rise: 0 }))).toBe(clip);
  });
});

describe('measureMouthGap', () => {
  it('đo khe theo trục trước mặt trên lưới, và khoảng phải nâng tay lên ngang miệng', () => {
    const scene = new THREE.Group();
    const head = new THREE.Bone();
    const hand = new THREE.Bone();
    scene.add(head, hand);
    scene.updateMatrixWorld(true);
    const points: number[] = [];
    const bones: number[] = [];
    // Mặt phẳng ở z = 0,08 quanh miệng; bàn tay ở z = 0,13, thấp hơn miệng 2 cm.
    for (let x = -0.03; x <= 0.031; x += 0.004) {
      for (let y = -0.09; y <= -0.02; y += 0.004) {
        points.push(x, y, 0.08);
        bones.push(0);
      }
    }
    for (let i = 0; i < 9; i += 1) {
      points.push(((i % 3) - 1) * 0.008, -0.07 + (Math.floor(i / 3) - 1) * 0.004, 0.13);
      bones.push(1);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(points, 3));
    geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(bones.flatMap((b) => [b, 0, 0, 0]), 4));
    geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(bones.flatMap(() => [1, 0, 0, 0]), 4));
    const mesh = new THREE.SkinnedMesh(geometry);
    scene.add(mesh);
    mesh.bind(new THREE.Skeleton([head, hand]));
    const vrm = {
      scene,
      meta: { metaVersion: '1' },
      humanoid: {
        getRawBoneNode: (bone: string) => (bone === 'head' ? head : bone === 'rightHand' ? hand : null),
        getNormalizedBoneNode: () => null,
        update: () => {},
      },
    } as unknown as VRM;
    const { gap, rise } = measureMouthGap(vrm)!({}, -0.05);
    expect(gap).toBeCloseTo(0.05, 3);
    expect(rise).toBeCloseTo(0.02, 3);
  });
});

describe('adaptClipToBody, clip che miệng', () => {
  it('thân dựng clip (Lyra) không quét lưới; thân khác quét một lần cho mọi clip', async () => {
    const clip = await yawn();
    const measure = vi.mocked(measureMouthGap);
    measure.mockClear();
    adaptClipToBody(clip, body(1));
    expect(measure).not.toHaveBeenCalled();
    const other = body(0.95);
    measure.mockReturnValue(null);
    adaptClipToBody(clip, other);
    adaptClipToBody({ ...clip, name: 'lyra_chuckle' }, other);
    expect(measure).toHaveBeenCalledTimes(1);
  });
});
