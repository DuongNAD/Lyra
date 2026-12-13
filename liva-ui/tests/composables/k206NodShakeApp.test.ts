import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import avatarAnimations from '../../src/assets/avatar-animations.json';
import {
  DEFAULT_FULL_AVATAR_CLIP_PATHS,
  DEFAULT_VRMA_HEAD_CLIP_PATHS,
} from '../../src/composables/mixamoClipLoader';
import { parseVrmaBuffer } from '../../src/composables/vrmaClipLoader';
import {
  CONTROLLED_BONES,
  useAvatarAnimation,
  type ControlledBone,
} from '../../src/composables/useAvatarAnimation';

function createNormalizedVrmStub(): { vrm: VRM; nodes: Map<ControlledBone, THREE.Object3D> } {
  const nodes = new Map<ControlledBone, THREE.Object3D>();
  const scene = new THREE.Group();
  for (const bone of CONTROLLED_BONES) {
    const obj = new THREE.Object3D();
    obj.name = `J_Bip_${bone}`;
    if (bone === 'hips') obj.position.set(0, 0.92, 0);
    scene.add(obj);
    nodes.set(bone, obj);
  }
  const vrm = {
    scene,
    meta: { metaVersion: '1' },
    humanoid: {
      getNormalizedBoneNode: (bone: string) => nodes.get(bone as ControlledBone) ?? null,
      getRawBoneNode: (bone: string) => nodes.get(bone as ControlledBone) ?? null,
      normalizedRestPose: { hips: { position: [0, 0.92, 0] } },
    },
  } as unknown as VRM;
  return { vrm, nodes };
}

describe('K206 — Kết nối clip lyra_nod_yes.vrma và đường thủ tục nod/shake cổ+đầu', () => {
  it('avatar-animations.json (id 202) và DEFAULT_VRMA_HEAD_CLIP_PATHS trỏ đúng sang /animations/vrma/lyra_nod_yes.vrma', () => {
    const nodEntry = avatarAnimations.find((e) => e.key === 'nod');
    expect(nodEntry).toBeDefined();
    expect(nodEntry?.id).toBe(202);
    expect(nodEntry?.clip).toBe('/animations/vrma/lyra_nod_yes.vrma');
    expect(DEFAULT_VRMA_HEAD_CLIP_PATHS.nod).toBe('/animations/vrma/lyra_nod_yes.vrma');
    expect(DEFAULT_FULL_AVATAR_CLIP_PATHS.nod).toBe('/animations/vrma/lyra_nod_yes.vrma');
  });

  it('tệp thật public/animations/vrma/lyra_nod_yes.vrma tồn tại, nạp được qua vrmaClipLoader và lái cổ/đầu giữ yên hông', async () => {
    const filePath = path.resolve(__dirname, '../../public/animations/vrma/lyra_nod_yes.vrma');
    expect(fs.existsSync(filePath)).toBe(true);
    const bytes = fs.readFileSync(filePath);
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

    const { vrm, nodes } = createNormalizedVrmStub();
    const clip = await parseVrmaBuffer(ab, vrm, '/animations/vrma/lyra_nod_yes.vrma');
    expect(clip.duration).toBeGreaterThan(0.5);
    expect(clip.tracks.neck).toBeDefined();
    expect(clip.tracks.head).toBeDefined();

    const anim = useAvatarAnimation();
    anim.registerClip('nod', clip);
    anim.playGesture('nod');

    let maxNeckX = 0;
    let maxHeadX = 0;
    let maxHipsRot = 0;
    let sawHeadDriven = false;
    for (let i = 0; i < 60; i++) {
      anim.update(vrm, 1 / 60);
      if (anim.isHeadDrivenByClip()) sawHeadDriven = true;
      maxNeckX = Math.max(maxNeckX, nodes.get('neck')!.rotation.x);
      maxHeadX = Math.max(maxHeadX, nodes.get('head')!.rotation.x);
      const h = nodes.get('hips')!.rotation;
      maxHipsRot = Math.max(maxHipsRot, Math.abs(h.x), Math.abs(h.y), Math.abs(h.z));
    }

    expect(sawHeadDriven).toBe(true);
    expect(maxNeckX).toBeGreaterThan(0.05);
    expect(maxHeadX).toBeGreaterThan(maxNeckX);
    expect(maxHipsRot).toBeLessThan(0.02);
  });
});
