import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { parseVrmaBuffer } from '../../src/composables/vrmaClipLoader';
import { CONTROLLED_BONES, useAvatarAnimation, type AvatarClipState, type GestureName } from '../../src/composables/useAvatarAnimation';
import { LYRA_IDLE_FIDGET_KEYS, LYRA_K217_CLIP_KEYS, LYRA_R20_CLIP_KEYS, getLyraClipPaths } from '../../src/utils/avatarAnimationRegistry';
import { DEFAULT_ARM_LENGTHS } from '../../src/utils/avatarArmLimits';

// `fidget_*` không tính: đạo diễn dừng chúng khi đang nghĩ hoặc nghe.
const GESTURES = [...new Set<string>([...LYRA_K217_CLIP_KEYS, ...LYRA_R20_CLIP_KEYS, ...LYRA_IDLE_FIDGET_KEYS, 'wave'])]
  .filter((g) => !/^(fidget_|nod|shake|tilt|startle|thinking$|listen$)/.test(g));
/** Nửa bề ngang vai; vùng cấm: trước thân, dưới thắt lưng (thấp hơn vai 37 cm). */
const SHOULDER_X = 0.15;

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
  return { vrm, nodes };
}

/** Bàn tay (tới đầu ngón, ước lượng), tính từ giữa hai vai. */
function handsOf(nodes: Map<string, THREE.Object3D>) {
  return (['left', 'right'] as const).map((side) => {
    const s = side === 'left' ? 1 : -1;
    const upper = nodes.get(`${side}UpperArm`)!.quaternion;
    const fore = upper.clone().multiply(nodes.get(`${side}LowerArm`)!.quaternion);
    const p = new THREE.Vector3(s * DEFAULT_ARM_LENGTHS.upper, 0, 0)
      .applyQuaternion(upper)
      .add(new THREE.Vector3(s * (DEFAULT_ARM_LENGTHS.lower + DEFAULT_ARM_LENGTHS.hand), 0, 0).applyQuaternion(fore));
    p.x += s * SHOULDER_X;
    return p;
  });
}

const forbidden = (p: THREE.Vector3) => Math.abs(p.x) < 0.12 && p.y < -0.37 && p.z > 0.07;

const clips = new Map<string, Awaited<ReturnType<typeof parseVrmaBuffer>>>();

beforeAll(async () => {
  const paths = getLyraClipPaths() as Record<string, string>;
  for (const key of [...GESTURES, 'thinking', 'listen']) {
    const file = paths[key];
    if (!file) continue;
    const bytes = fs.readFileSync(path.resolve(__dirname, `../../public${file}`));
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    clips.set(key, await parseVrmaBuffer(buffer, stub().vrm, file));
  }
});

/** Phát cử chỉ khi đang giữ dáng trạng thái; đo quãng trả về (1,6 giây cuối) tới lúc đã yên. */
function back(state: 'think' | 'listen', gesture: string, before?: GestureName) {
  const { vrm, nodes } = stub();
  const anim = useAvatarAnimation();
  for (const [key, clip] of clips) anim.registerClip(key as AvatarClipState, clip);
  anim.setThinking(state === 'think');
  anim.setListening(state === 'listen');
  for (let i = 0; i < 200; i += 1) anim.update(vrm, 1 / 60);
  if (before) {
    anim.playGesture(before);
    for (let i = 0; i < 60; i += 1) anim.update(vrm, 1 / 60);
  }
  anim.playGesture(gesture as GestureName);
  const frames = Math.round(clips.get(gesture)!.duration * 60);
  const track: THREE.Vector3[][] = [];
  for (let i = 0; i < frames + 30; i += 1) {
    anim.update(vrm, 1 / 60);
    track.push(handsOf(nodes));
  }
  const from = Math.max(0, frames - Math.round(Math.min(1.45, clips.get(gesture)!.duration * 0.45) * 60));
  const tail = track.slice(from);
  const [first, last] = [tail[0], tail[tail.length - 1]];
  let dip = 0;
  let step = 0;
  let front = 0;
  tail.forEach((hands, i) => {
    dip = Math.max(dip, Math.min(first[1].y, last[1].y) - hands[1].y);
    hands.forEach((p, k) => {
      if (i) step = Math.max(step, p.distanceTo(tail[i - 1][k]));
      // Đầu hay cuối đã ở vùng đó (dáng của clip) thì không phải do đường đi.
      if (forbidden(p) && !forbidden(first[k]) && !forbidden(last[k])) front += 1;
    });
  });
  return { dip, step, front };
}

describe('Cử chỉ trả tay về dáng nghĩ, nghe', () => {
  it.each(['think', 'listen'] as const)('về dáng %s: không tụt, không qua trước quần, không nhảy', (state) => {
    const bad = GESTURES.filter((g) => clips.has(g)).flatMap((g) => {
      const r = back(state, g);
      return r.dip > 0.08 || r.front > 0 || r.step > 0.04
        ? [`${g} tụt ${r.dip.toFixed(3)} trước ${r.front} bước ${r.step.toFixed(3)}`]
        : [];
    });
    expect(bad).toEqual([]);
  });

  it('nối từ một cử chỉ khác rồi mới về dáng: cũng đi đường đó', () => {
    const r = back('think', 'think_curious', 'wave');
    expect(r.dip).toBeLessThan(0.08);
    expect(r.front).toBe(0);
    expect(r.step).toBeLessThan(0.04);
  });
});

describe('nhả happy giữa chừng rồi gọi sad_comfort khi tay đang hạ', () => {
  beforeAll(async () => {
    const paths = getLyraClipPaths() as Record<string, string>;
    for (const key of ['happy', 'sad_comfort']) {
      const bytes = fs.readFileSync(path.resolve(__dirname, `../../public${paths[key]}`));
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      clips.set(key, await parseVrmaBuffer(buffer, stub().vrm, paths[key]));
    }
  });

  it('tay đi tiếp vào dáng an ủi: không giật khung nào, không đứng khựng', () => {
    for (const waitFrames of [6, 18, 36]) {
      const { vrm, nodes } = stub();
      const anim = useAvatarAnimation();
      for (const [key, clip] of clips) anim.registerClip(key as AvatarClipState, clip);
      const track: THREE.Vector3[][] = [];
      const run = (n: number) => {
        for (let i = 0; i < n; i += 1) {
          anim.update(vrm, 1 / 60);
          track.push(handsOf(nodes));
        }
      };
      run(120);
      anim.playGesture('happy');
      run(72);
      const from = track.length;
      anim.releaseGesture!();
      run(waitFrames);
      anim.playGesture('sad_comfort');
      run(90);
      const steps = track.slice(from).map((hands, i) => Math.max(...hands.map((p, s) => p.distanceTo(track[from + i - 1][s]))));
      expect(Math.max(...steps), `chờ ${waitFrames}: bước lớn nhất (m)`).toBeLessThan(0.03);
      // Từ lúc gọi sad_comfort tới lúc tay tới nơi (cách dáng cuối dưới 5 cm) không đứng quá 0,2 giây.
      const end = track[track.length - 1];
      let still = 0;
      let worst = 0;
      for (let i = from + waitFrames; i < track.length; i += 1) {
        if (track[i].every((p, s) => p.distanceTo(end[s]) < 0.05)) break;
        still = track[i].every((p, s) => p.distanceTo(track[i - 1][s]) < 0.0008) ? still + 1 : 0;
        worst = Math.max(worst, still);
      }
      expect(worst, `chờ ${waitFrames}: số khung đứng khựng`).toBeLessThanOrEqual(12);
      expect(Math.max(...steps), 'tay phải thật sự chuyển động').toBeGreaterThan(0.003);
    }
  });
});
