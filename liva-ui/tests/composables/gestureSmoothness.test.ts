import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { parseVrmaBuffer } from '../../src/composables/vrmaClipLoader';
import { CONTROLLED_BONES, useAvatarAnimation, type AvatarClipState, type GestureName } from '../../src/composables/useAvatarAnimation';
import { LYRA_IDLE_FIDGET_KEYS, LYRA_K217_CLIP_KEYS, LYRA_R20_CLIP_KEYS, getLyraClipPaths } from '../../src/utils/avatarAnimationRegistry';
import { DEFAULT_ARM_LENGTHS } from '../../src/utils/avatarArmLimits';

/** Bàn tay không đi quá ngần này giữa hai hình 1/60 s. `startle` được miễn: giật mình thì phải bật. */
const MAX_HAND_STEP_M = 0.04;
const EXEMPT = new Set(['startle']);
const GESTURES = [...new Set<string>([...LYRA_K217_CLIP_KEYS, ...LYRA_R20_CLIP_KEYS, ...LYRA_IDLE_FIDGET_KEYS])];
const POSES = ['idle', 'listen', 'speak', 'think'] as const;

function stub() {
  const nodes = new Map<string, THREE.Object3D>();
  const scene = new THREE.Group();
  for (const bone of CONTROLLED_BONES) {
    const node = new THREE.Object3D();
    node.name = `J_Bip_${bone}`;
    if (bone === 'hips') node.position.set(0, 0.92, 0);
    scene.add(node);
    nodes.set(bone, node);
  }
  const vrm = {
    scene,
    meta: { metaVersion: '1' },
    humanoid: {
      getNormalizedBoneNode: (bone: string) => nodes.get(bone) ?? null,
      getRawBoneNode: (bone: string) => nodes.get(bone) ?? null,
      normalizedRestPose: { hips: { position: [0, 0.92, 0] } },
    },
  } as unknown as VRM;
  const hands = () =>
    (['left', 'right'] as const).map((side) => {
      const s = side === 'left' ? 1 : -1;
      const upper = nodes.get(`${side}UpperArm`)!.quaternion;
      const fore = upper.clone().multiply(nodes.get(`${side}LowerArm`)!.quaternion);
      return new THREE.Vector3(s * DEFAULT_ARM_LENGTHS.upper, 0, 0)
        .applyQuaternion(upper)
        .add(new THREE.Vector3(s * (DEFAULT_ARM_LENGTHS.lower + DEFAULT_ARM_LENGTHS.hand), 0, 0).applyQuaternion(fore));
    });
  return { vrm, hands };
}

const clips = new Map<string, Awaited<ReturnType<typeof parseVrmaBuffer>>>();

beforeAll(async () => {
  const paths = getLyraClipPaths() as Record<string, string>;
  for (const key of new Set([...GESTURES, 'thinking', 'talk_idle', 'listen'])) {
    const file = paths[key];
    if (!file) continue;
    const bytes = fs.readFileSync(path.resolve(__dirname, `../../public${file}`));
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    clips.set(key, await parseVrmaBuffer(buffer, stub().vrm, file));
  }
});

/** Bước đi xa nhất của bàn tay (mét) khi phát `first`, có thể đổi sang `second` sau 1 s. */
function worstStep(pose: (typeof POSES)[number], first: string, second?: string): number {
  const { vrm, hands } = stub();
  const anim = useAvatarAnimation();
  for (const [key, clip] of clips) anim.registerClip(key as AvatarClipState, clip);
  anim.setListening(pose === 'listen');
  anim.setSpeaking?.(pose === 'speak');
  anim.setThinking(pose === 'think');
  for (let i = 0; i < 90; i += 1) anim.update(vrm, 1 / 60);
  let last = hands();
  let worst = 0;
  anim.playGesture(first as GestureName);
  for (let i = 0, tail = 0; i < 1500 && tail < 60; i += 1) {
    if (second && i === 60) anim.playGesture(second as GestureName);
    anim.update(vrm, 1 / 60);
    const now = hands();
    worst = Math.max(worst, ...now.map((p, k) => p.distanceTo(last[k])));
    last = now;
    if (!anim.getActiveGesture?.()) tail += 1;
  }
  return worst;
}

describe('Chuyển động tác: bàn tay không nhảy', () => {
  it('đo được gần hết bảng cử chỉ', () => {
    expect(GESTURES.filter((g) => clips.has(g)).length).toBeGreaterThan(30);
  });

  it.each(POSES)('mọi cử chỉ từ dáng %s', (pose) => {
    const bad = GESTURES.filter((g) => !EXEMPT.has(g) && clips.has(g))
      .map((g) => [g, +worstStep(pose, g).toFixed(3)] as const)
      .filter(([, step]) => step > MAX_HAND_STEP_M);
    expect(bad).toEqual([]);
  });

  it('cử chỉ nối cử chỉ giữa chừng', () => {
    const list = GESTURES.filter((g) => !EXEMPT.has(g) && clips.has(g));
    const bad = list
      .map((g, i) => [g, list[(i + 7) % list.length]] as const)
      .map(([a, b]) => [`${a}>${b}`, +worstStep('idle', a, b).toFixed(3)] as const)
      .filter(([, step]) => step > MAX_HAND_STEP_M);
    expect(bad).toEqual([]);
  });
});
