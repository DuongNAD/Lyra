import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { parseVrmaBuffer } from '../../src/composables/vrmaClipLoader';
import { CONTROLLED_BONES, useAvatarAnimation, type AvatarClipState, type GestureName } from '../../src/composables/useAvatarAnimation';
import { sampleRetargetedClip } from '../../src/composables/mixamoRetarget';
import { isHeadGesture } from '../../src/utils/avatarArmFade';
import { getAvatarAnimationByKey, getLyraClipPaths } from '../../src/utils/avatarAnimationRegistry';
import { DEFAULT_ARM_LENGTHS } from '../../src/utils/avatarArmLimits';
import { SETTLE_GESTURE_MS } from '../../src/utils/avatarDirectorRuntime';

/** Mọi cử chỉ trong registry, không chỉ các nhóm đã đặt tên. */
const GESTURES = Object.keys(getLyraClipPaths()).filter((key) => getAvatarAnimationByKey(key)?.kind === 'action');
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
  /** Góc cánh tay trên dang khỏi thân, nhìn từ trước (độ). */
  const spread = () =>
    (['left', 'right'] as const).map((side) => {
      const s = side === 'left' ? 1 : -1;
      const d = new THREE.Vector3(s, 0, 0).applyQuaternion(nodes.get(`${side}UpperArm`)!.quaternion);
      return (Math.atan2(s * d.x, -d.y) * 180) / Math.PI;
    });
  const hands = () =>
    (['left', 'right'] as const).map((side) =>
      handAt(side, nodes.get(`${side}UpperArm`)!.quaternion, nodes.get(`${side}LowerArm`)!.quaternion),
    );
  return { vrm, hands, spread };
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
  const { vrm, hands, spread } = stub();
  const anim = useAvatarAnimation();
  for (const [key, clip] of clips) anim.registerClip(key as AvatarClipState, clip);
  const run = (n: number) => {
    for (let i = 0; i < n; i += 1) anim.update(vrm, 1 / 60);
  };
  run(90);
  return { anim, hands, spread, run };
}

type Way = 'thang' | 'nhả rồi vào' | 'đạo diễn' | 'bỏ' | 'hết giờ';

/** Đầu bàn tay lọt vùng trước quần: dưới thắt lưng, gần giữa, đưa ra trước (toạ độ tính từ vai, T-pose). */
function inFront(p: THREE.Vector3, side: number) {
  return Math.min(-0.3 - p.y, p.z - 0.07, 0.05 - side * p.x);
}

/** Độ lún sâu nhất vào vùng đó (m) suốt đường rời dáng chống hông. */
function worst(b: string | null, way: Way, at: number) {
  const { anim, hands, run } = rig();
  anim.playGesture('hands_on_hips' as GestureName);
  run(Math.round(at * 60));
  let deep = 0;
  const frame = () => {
    run(1);
    hands().forEach((p, k) => (deep = Math.max(deep, inFront(p, k === 0 ? 1 : -1))));
  };
  if (way === 'nhả rồi vào' || way === 'bỏ') anim.releaseGesture?.();
  if (way === 'đạo diễn') {
    anim.releaseGesture?.((SETTLE_GESTURE_MS + 150) / 1000);
    for (let i = 0; i < Math.round((SETTLE_GESTURE_MS / 1000) * 60); i += 1) frame();
  }
  if (b) anim.playGesture(b as GestureName);
  for (let i = 0; i < 200; i += 1) frame();
  return deep;
}

/** Chính clip `b` vào từ đứng yên đã lọt vùng đó bao nhiêu. */
const ownCache = new Map<string, number>();
function own(b: string) {
  let deep = ownCache.get(b);
  if (deep === undefined) {
    const { anim, hands, run } = rig();
    anim.playGesture(b as GestureName);
    deep = 0;
    for (let i = 0; i < 200; i += 1) {
      run(1);
      hands().forEach((p, k) => (deep = Math.max(deep!, inFront(p, k === 0 ? 1 : -1))));
    }
    ownCache.set(b, deep);
  }
  return deep;
}

describe('Rời dáng chống hông: tay không đi qua trước quần', () => {
  const ways: Way[] = ['thang', 'nhả rồi vào', 'đạo diễn'];

  it.each(ways)('sang mọi cử chỉ khác (%s)', (way) => {
    const bad = GESTURES.filter((g) => g !== 'hands_on_hips' && clips.has(g)).flatMap((b) =>
      [0.5, 1.4, 2.4].flatMap((at) => {
        // Chính clip đích có đưa tay ra trước quần thì không tính là lỗi đường chuyển.
        const d = worst(b, way, at) - own(b);
        return d > 0.01 ? [`${b}@${at} ${d.toFixed(3)}`] : [];
      }),
    );
    expect(bad).toEqual([]);
  });

  it.each([0.5, 1.4, 2.4])('bỏ giữa chừng ở %s s', (at) => {
    expect(worst(null, 'bỏ', at)).toBeLessThan(0.01);
  });

  it('hết giờ tự nhiên', () => {
    expect(worst(null, 'hết giờ', 0)).toBeLessThan(0.01);
  });
});

describe('Đang chống hông thì nghe chuyện buồn', () => {
  // Đạo diễn nhả cử chỉ vui ngay, tâm trạng buồn vào, `sad_comfort` tới sau một nhịp.
  it.each([0.1, 0.3, 0.6, 1, 1.6, Infinity])('sad_comfort đến sau %s s', (gap) => {
    const bad = [0.5, 1, 1.4, 1.9, 2.4, 2.8].flatMap((at) =>
      [false, true].flatMap((mood) => {
        const { anim, hands, run } = rig();
        anim.playGesture('hands_on_hips' as GestureName);
        run(Math.round(at * 60));
        anim.releaseGesture?.();
        if (mood) anim.setIdleMood!('sad');
        let deep = 0;
        for (let i = 0; i < 260; i += 1) {
          if (i === Math.round(gap * 60)) anim.playGesture('sad_comfort' as GestureName);
          run(1);
          hands().forEach((p, k) => (deep = Math.max(deep, inFront(p, k === 0 ? 1 : -1))));
        }
        return deep > 0.01 ? [`${at} buồn=${mood} ${deep.toFixed(3)}`] : [];
      }),
    );
    expect(bad).toEqual([]);
  });
});

const MAX_SPREAD_DEG = 28;
const MAX_HAND_STEP_M = 0.04;

/** Dáng đích rộng bao nhiêu: lớn nhất mỗi tay khi `b` chạy từ đứng yên. */
const wideCache = new Map<string, number[]>();
function ownSpread(b: string | null) {
  const key = b ?? '';
  let wide = wideCache.get(key);
  if (!wide) {
    const { anim, spread, run } = rig();
    if (b) anim.playGesture(b as GestureName);
    wide = spread();
    for (let i = 0; i < 240; i += 1) {
      run(1);
      wide = spread().map((d, k) => Math.max(d, wide![k]));
    }
    // Dáng của chính clip: từ đứng yên, lúc tay còn đang vào có thể chưa tới hết độ rộng của nó.
    if (b) {
      for (let t = 0; t <= clips.get(b)!.duration; t += 1 / 30) {
        const pose = sampleRetargetedClip(clips.get(b)!, t, false) as Record<string, [number, number, number] | undefined>;
        wide = (['left', 'right'] as const).map((side, k) => {
          const s = side === 'left' ? 1 : -1;
          const d = new THREE.Vector3(s, 0, 0).applyEuler(new THREE.Euler(...(pose[`${side}UpperArm`] ?? [0, 0, 0]), 'XYZ'));
          return Math.max(wide![k], (Math.atan2(s * d.x, -d.y) * 180) / Math.PI);
        });
      }
    }
    wideCache.set(key, wide);
  }
  return wide;
}

describe('Rời dáng chống hông: hai tay không xoè ra', () => {
  // Dáng chống hông vốn đã dang khoảng 40 độ: không được rộng thêm, và sau 1,2 s phải về dưới ngưỡng.
  it.each(['thang', 'nhả rồi vào', 'đạo diễn', 'bỏ'] as Way[])('mọi cử chỉ (%s)', (way) => {
    const list = way === 'bỏ' ? [null] : GESTURES.filter((g) => g !== 'hands_on_hips' && clips.has(g));
    const bad = list.flatMap((b) =>
      [1, 1.4, 1.9].flatMap((at) => {
        const { anim, hands, spread, run } = rig();
        anim.playGesture('hands_on_hips' as GestureName);
        run(Math.round(at * 60));
        const start = spread();
        const own = ownSpread(b);
        if (way === 'nhả rồi vào' || way === 'bỏ') anim.releaseGesture?.();
        // Đạo diễn chỉ giữ tay chờ khi cử chỉ kế dùng tay, gật lắc thì nhả ngay.
        if (way === 'đạo diễn') anim.releaseGesture?.(isHeadGesture(b!) ? 0 : (SETTLE_GESTURE_MS + 150) / 1000);
        const wait = way === 'đạo diễn' ? Math.round((SETTLE_GESTURE_MS / 1000) * 60) : 0;
        const over = [0, 0];
        let last = hands();
        let step = 0;
        for (let i = 0; i < 150; i += 1) {
          if (i === wait && b) anim.playGesture(b as GestureName);
          run(1);
          const now = hands();
          step = Math.max(step, ...now.map((p, k) => p.distanceTo(last[k])));
          last = now;
          spread().forEach((d, k) => {
            const limit = Math.max(MAX_SPREAD_DEG, own[k], i < wait + 72 ? start[k] : 0);
            over[k] = Math.max(over[k], d - limit);
          });
        }
        // Cùng ngưỡng với bài nối cử chỉ; giật mình có nhịp riêng.
        const fast = b !== 'startle' && step > MAX_HAND_STEP_M;
        return Math.max(...over) > 1 || fast ? [`${b}@${at} ${over.map((v) => v.toFixed(0)).join('/')} bước ${step.toFixed(3)}`] : [];
      }),
    );
    expect(bad).toEqual([]);
  });
});
