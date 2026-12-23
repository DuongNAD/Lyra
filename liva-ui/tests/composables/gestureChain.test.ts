import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { parseVrmaBuffer } from '../../src/composables/vrmaClipLoader';
import { CONTROLLED_BONES, useAvatarAnimation, type AvatarClipState, type GestureName } from '../../src/composables/useAvatarAnimation';
import { LYRA_IDLE_FIDGET_KEYS, LYRA_K217_CLIP_KEYS, LYRA_R20_CLIP_KEYS, getLyraClipPaths } from '../../src/utils/avatarAnimationRegistry';
import { DEFAULT_ARM_LENGTHS } from '../../src/utils/avatarArmLimits';
import { sampleRetargetedClip } from '../../src/composables/mixamoRetarget';
import { SETTLE_GESTURE_MS } from '../../src/utils/avatarDirectorRuntime';

const GESTURES = [...new Set<string>([...LYRA_K217_CLIP_KEYS, ...LYRA_R20_CLIP_KEYS, ...LYRA_IDLE_FIDGET_KEYS, 'laugh', 'wave'])];
/** Cử chỉ của đầu: tay được đi một phần đường. */
const HEAD = /^(nod|shake|tilt)/;

function handAt(side: 'left' | 'right', upper: THREE.Quaternion, lower: THREE.Quaternion) {
  const s = side === 'left' ? 1 : -1;
  const fore = upper.clone().multiply(lower);
  return new THREE.Vector3(s * DEFAULT_ARM_LENGTHS.upper, 0, 0)
    .applyQuaternion(upper)
    .add(new THREE.Vector3(s * (DEFAULT_ARM_LENGTHS.lower + DEFAULT_ARM_LENGTHS.hand), 0, 0).applyQuaternion(fore));
}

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
    (['left', 'right'] as const).map((side) =>
      handAt(side, nodes.get(`${side}UpperArm`)!.quaternion, nodes.get(`${side}LowerArm`)!.quaternion),
    );
  return { vrm, hands };
}

const clips = new Map<string, Awaited<ReturnType<typeof parseVrmaBuffer>>>();

beforeAll(async () => {
  const paths = getLyraClipPaths() as Record<string, string>;
  for (const key of GESTURES) {
    const file = paths[key];
    if (!file) continue;
    const bytes = fs.readFileSync(path.resolve(__dirname, `../../public${file}`));
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    clips.set(key, await parseVrmaBuffer(buffer, stub().vrm, file));
  }
});

function rig() {
  const { vrm, hands } = stub();
  const anim = useAvatarAnimation();
  for (const [key, clip] of clips) anim.registerClip(key as AvatarClipState, clip);
  const run = (n: number) => {
    for (let i = 0; i < n; i += 1) anim.update(vrm, 1 / 60);
  };
  run(90);
  return { anim, hands, run };
}

/** Bàn tay theo đúng clip ở thời điểm `time`, không trộn gì. */
function pureHands(key: string, time: number) {
  const pose = sampleRetargetedClip(clips.get(key)!, time, false) as Record<string, [number, number, number] | undefined>;
  const q = (bone: string) => new THREE.Quaternion().setFromEuler(new THREE.Euler(...(pose[bone] ?? [0, 0, 0]), 'XYZ'));
  return (['left', 'right'] as const).map((side) => handAt(side, q(`${side}UpperArm`), q(`${side}LowerArm`)));
}

/** `settle`: đường của đạo diễn (nhả cử chỉ cũ, chờ một nhịp rồi mới vào) thay vì đổi thẳng. */
function chain(a: string, b: string, settle: boolean) {
  const half = Math.round(clips.get(b)!.duration * 30);
  const fresh = rig();
  fresh.anim.playGesture(b as GestureName);
  fresh.run(half);
  const want = fresh.hands();

  const { anim, hands, run } = rig();
  anim.playGesture(a as GestureName);
  run(75);
  const start = hands();
  let last = start;
  let step = 0;
  let dip = 0;
  const frame = () => {
    run(1);
    const now = hands();
    step = Math.max(step, ...now.map((p, k) => p.distanceTo(last[k])));
    last = now;
  };
  if (settle) {
    anim.releaseGesture?.((SETTLE_GESTURE_MS + 150) / 1000);
    for (let i = 0; i < Math.round((SETTLE_GESTURE_MS / 1000) * 60); i += 1) frame();
  }
  anim.playGesture(b as GestureName);
  const end = pureHands(b, 1.2).map((p) => p.y);
  for (let i = 0; i < half; i += 1) {
    frame();
    // Chỉ xét quãng chuyển (1 giây đầu): sau đó là chuyển động của chính clip.
    if (i >= 60) continue;
    last.forEach((p, k) => {
      const floor = Math.min(start[k].y, end[k]);
      dip = Math.max(dip, floor - p.y);
    });
  }
  return {
    step,
    short: Math.max(...last.map((p, k) => p.distanceTo(want[k]))),
    dip,
  };
}

function pairs() {
  const list = GESTURES.filter((g) => g !== 'startle' && clips.has(g));
  const picked: Array<[string, string]> = [
    ['happy', 'shrug'],
    ['wave', 'think_curious'],
    ['wave_hello', 'think_curious'],
    ['hands_on_hips', 'greet'],
    ['hands_on_hips', 'happy'],
    ['hands_on_hips', 'laugh'],
  ];
  return [...picked, ...list.map((g, i) => [g, list[(i + 7) % list.length]] as [string, string])].filter(
    ([a, b]) => clips.has(a) && clips.has(b) && !HEAD.test(b),
  );
}

describe('Nối cử chỉ: tay đi thẳng sang dáng mới', () => {
  it.each([false, true])('tới đủ dáng, không chúi giữa đường, không nhảy (đạo diễn: %s)', (settle) => {
    const bad = pairs().flatMap(([a, b]) => {
      const r = chain(a, b, settle);
      // 2 cm ở quãng nửa mét là share khoảng 0,96-0,97.
      return r.short > 0.02 || r.dip > 0.1 || r.step > 0.04
        ? [`${a}>${b} thiếu ${r.short.toFixed(3)} chúi ${r.dip.toFixed(3)} bước ${r.step.toFixed(3)}`]
        : [];
    });
    expect(bad).toEqual([]);
  });

  it('startle: tay đi được 80% quãng trong 0,3 giây', () => {
    const { anim, hands, run } = rig();
    const start = hands();
    anim.playGesture('startle' as GestureName);
    const far: number[] = [];
    for (let i = 0; i < 90; i += 1) {
      run(1);
      far.push(Math.max(...hands().map((p, k) => p.distanceTo(start[k]))));
    }
    expect(far[17]).toBeGreaterThanOrEqual(0.8 * Math.max(...far));
  });
});
