import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { adaptClipToBody, parseVrmaBuffer } from '../../src/composables/vrmaClipLoader';
import { CONTROLLED_BONES } from '../../src/composables/useAvatarAnimation';
import { AUTHORING_RIG, HIP_RESTS, fitHandsToHips } from '../../src/utils/avatarHandRetarget';

async function load(file: string, name: string) {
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
  const bytes = fs.readFileSync(path.resolve(__dirname, `../../public/animations/lyra/${file}.vrma`));
  return parseVrmaBuffer(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), vrm, name);
}

const wide = () => 0.2;

vi.mock('../../src/utils/avatarArmRest', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  computeAvatarArmRestPose: () => ({ fallbackUsed: true }),
  measureHipSides: () => () => 0.2,
}));

/** Thân trùng khung dựng clip, khai thêm `extras` của riêng nhân vật. */
function body(userData: Record<string, unknown> = {}) {
  const world = AUTHORING_RIG as unknown as Record<string, number[]>;
  const parent = (bone: string): string | undefined => {
    const side = bone.startsWith('left') ? 'left' : bone.startsWith('right') ? 'right' : '';
    const up: Record<string, string> = {
      spine: 'hips', chest: 'spine', upperChest: 'chest', neck: 'upperChest', head: 'neck',
      [`${side}Shoulder`]: 'upperChest', [`${side}UpperArm`]: `${side}Shoulder`, [`${side}LowerArm`]: `${side}UpperArm`,
      [`${side}Hand`]: `${side}LowerArm`, [`${side}MiddleProximal`]: `${side}Hand`,
      [`${side}MiddleIntermediate`]: `${side}MiddleProximal`, [`${side}MiddleDistal`]: `${side}MiddleIntermediate`,
      [`${side}IndexProximal`]: `${side}Hand`, [`${side}IndexIntermediate`]: `${side}IndexProximal`,
      [`${side}IndexDistal`]: `${side}IndexIntermediate`,
    };
    return up[bone];
  };
  const normalizedRestPose = Object.fromEntries(Object.entries(world).map(([bone, at]) => {
    let up = parent(bone);
    while (up && !world[up]) up = parent(up);
    return [bone, { position: at.map((v, i) => v - (up ? world[up][i] : 0)) }];
  }));
  return { scene: { userData }, meta: { metaVersion: '1' }, humanoid: { normalizedRestPose } } as unknown as VRM;
}

describe('HIP_RESTS', () => {
  it('chỉ chống hông và come_closer đặt lại cho mọi thân; dáng đã duyệt cần thân tự khai', () => {
    expect(Object.entries(HIP_RESTS).filter(([, r]) => !r.declaredOnly).map(([name]) => name))
      .toEqual(['hands_on_hips', 'lyra_come_closer']);
  });

  it('come_closer chỉ đổi tay trái: tay vẫy giữ y từng khung', async () => {
    const clip = await load('lyra_come_closer', 'lyra_come_closer');
    const fitted = fitHandsToHips(clip, AUTHORING_RIG, () => wide, false, HIP_RESTS.lyra_come_closer);
    const before = clip.tracks as unknown as Record<string, unknown>;
    const after = fitted.tracks as unknown as Record<string, unknown>;
    const changed = Object.keys(after).filter((bone) => after[bone] !== before[bone]);
    expect(changed).toContain('leftUpperArm');
    expect(changed.filter((bone) => !bone.startsWith('left'))).toEqual([]);
  });

  it('thân không khai `tayTuaHong` thì dáng đã duyệt ra y nguyên từng khung', async () => {
    for (const [name, rest] of Object.entries(HIP_RESTS).filter(([, r]) => r.declaredOnly)) {
      const clip = await load(name, name);
      // Clip không dựng trên khung chuẩn lấy khung trong chính tệp, như app.
      const glb = fs.readFileSync(path.resolve(__dirname, `../../public/animations/lyra/${name}.vrma`));
      const json = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString('utf8'));
      expect(adaptClipToBody(clip, body(), json).tracks, name).toEqual(clip.tracks);
      const declared = adaptClipToBody(clip, body({ tayTuaHong: true }), json).tracks as Record<string, unknown>;
      const side = `${rest.sides[0]}UpperArm`;
      expect(declared[side], name).not.toEqual((clip.tracks as Record<string, unknown>)[side]);
    }
  });
});
