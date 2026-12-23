import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  getAvatarAnimationByKey,
  getPreferredClipPaths,
  modelHasFingerBones,
  resolveClipCrossfadeSeconds,
} from '../../src/utils/avatarAnimationRegistry';
import { resolveContactHeadScale } from '../../src/utils/avatarIdleLifeLayer';

const PUBLIC_DIR = path.resolve(__dirname, '../../public');
const CHIN_REST = '/animations/lyra/lyra_thinking_chin_rest.vrma';

interface GltfNode {
  name?: string;
  translation?: number[];
  children?: number[];
}

/** Đọc clip + khung xương nghỉ, trả hàm tính vị trí khớp theo thời gian. */
function openClip(rel: string) {
  const buf = readFileSync(path.join(PUBLIC_DIR, rel));
  const json = JSON.parse(buf.subarray(20, 20 + buf.readUInt32LE(12)).toString('utf8')) as {
    nodes: GltfNode[];
    accessors: { bufferView: number; count: number; type: string }[];
    bufferViews: { byteOffset: number; byteLength: number }[];
    animations: {
      samplers: { input: number; output: number }[];
      channels: { sampler: number; target: { node: number; path: string } }[];
    }[];
    extensions: {
      VRMC_vrm_animation: { humanoid: { humanBones: Record<string, { node: number }> } };
    };
  };
  const bin = 28 + buf.readUInt32LE(12);
  const read = (index: number) => {
    const view = json.bufferViews[json.accessors[index].bufferView];
    const out: number[] = [];
    for (let i = 0; i < view.byteLength; i += 4) out.push(buf.readFloatLE(bin + view.byteOffset + i));
    return out;
  };
  const nodes = json.nodes.map((n) => {
    const o = new THREE.Object3D();
    o.position.fromArray(n.translation ?? [0, 0, 0]);
    return o;
  });
  json.nodes.forEach((n, i) => n.children?.forEach((c) => nodes[i].add(nodes[c])));
  const anim = json.animations[0];
  const tracks = anim.channels.map((c) => ({
    node: nodes[c.target.node],
    path: c.target.path,
    times: read(anim.samplers[c.sampler].input),
    values: read(anim.samplers[c.sampler].output),
  }));
  const bones = json.extensions.VRMC_vrm_animation.humanoid.humanBones;
  const hips = nodes[bones.hips.node];
  return {
    tracks,
    frames: tracks[0].times.length,
    pose(frame: number) {
      for (const t of tracks) {
        if (t.path === 'rotation') t.node.quaternion.fromArray(t.values, frame * 4);
        else t.node.position.fromArray(t.values, frame * 3);
      }
      hips.updateMatrixWorld(true);
      return (bone: string) => nodes[bones[bone].node].getWorldPosition(new THREE.Vector3());
    },
  };
}

const range = (values: THREE.Vector3[]) =>
  new THREE.Box3().setFromPoints(values).getSize(new THREE.Vector3());

describe('dáng nghĩ: khoanh tay trái, chống cằm lên nắm tay phải', () => {
  const { tracks, frames, pose } = openClip(CHIN_REST);

  it('mọi giá trị hữu hạn và vòng lặp khép kín', () => {
    for (const t of tracks) {
      expect(t.values.every(Number.isFinite)).toBe(true);
      const size = t.path === 'rotation' ? 4 : 3;
      const last = t.values.slice(-size);
      const first = t.values.slice(0, size);
      const same = Math.max(...first.map((v, i) => Math.abs(v - last[i])));
      const flipped = Math.max(...first.map((v, i) => Math.abs(v + last[i])));
      expect(Math.min(same, size === 4 ? flipped : same)).toBeLessThan(1e-3);
    }
  });

  it('nắm tay luôn dính dưới cằm và khuỷu phải luôn nằm trong lòng tay trái', () => {
    const chin: number[] = [];
    const elbow: number[] = [];
    for (let f = 0; f < frames; f += 5) {
      const at = pose(f);
      chin.push(at('head').distanceTo(at('rightMiddleProximal')));
      elbow.push(at('rightLowerArm').distanceTo(at('leftMiddleProximal')));
      // Cẳng tay trái đi ngang bụng, thấp hơn vai và cao hơn hông
      expect(at('leftHand').y).toBeLessThan(at('leftUpperArm').y);
      expect(at('leftHand').y).toBeGreaterThan(at('hips').y);
      expect(at('rightHand').y).toBeGreaterThan(at('rightLowerArm').y);
    }
    expect(Math.max(...chin) - Math.min(...chin)).toBeLessThan(0.02);
    expect(Math.max(...elbow) - Math.min(...elbow)).toBeLessThan(0.02);
    expect(Math.max(...elbow)).toBeLessThan(0.1);
  });

  it('bàn chân trái (chân trụ) đứng yên trên sàn', () => {
    const feet: THREE.Vector3[] = [];
    for (let f = 0; f < frames; f += 5) feet.push(pose(f)('leftFoot'));
    expect(range(feet).length()).toBeLessThan(0.02);
  });

  it('chỉ model có xương ngón tay mới dùng, model khác giữ clip cũ', () => {
    expect(getAvatarAnimationByKey('thinking')?.clip).toBe('/animations/lyra/lyra_thinking.vrma');
    expect(getPreferredClipPaths().thinking).toBeUndefined();
    expect(getPreferredClipPaths({ hasFingerBones: true }).thinking).toBe(CHIN_REST);
    expect(modelHasFingerBones({ humanoid: { getNormalizedBoneNode: () => ({}) } })).toBe(true);
    expect(modelHasFingerBones({ humanoid: { getNormalizedBoneNode: () => null } })).toBe(false);
    expect(modelHasFingerBones({ humanoid: null })).toBe(false);
  });

  it('chuyển dáng chậm hơn mức chung và không quay riêng đầu khi cằm đang tì tay', () => {
    const fade = resolveClipCrossfadeSeconds('thinking', 0.6, 0.6);
    expect(fade.fadeInS).toBeGreaterThan(0.9);
    expect(fade.fadeOutS).toBeGreaterThan(0.7);
    expect(resolveContactHeadScale('chin', 1)).toBe(0);
    expect(resolveContactHeadScale('chin', 0)).toBe(1);
    expect(resolveContactHeadScale('none', 1)).toBe(1);
  });
});

describe('dáng đứng chờ: dồn trọng tâm luân phiên', () => {
  it('hông đưa sang hai bên, gối chân tự do chùng hơn chân trụ', () => {
    const { frames, pose } = openClip('/animations/lyra/lyra_idle_breathe.vrma');
    const kneeBend = (at: (bone: string) => THREE.Vector3, side: 'left' | 'right') => {
      const knee = at(`${side}LowerLeg`);
      const thigh = at(`${side}UpperLeg`).sub(knee);
      const shin = at(`${side}Foot`).sub(knee);
      return 180 - THREE.MathUtils.radToDeg(thigh.angleTo(shin));
    };
    const samples = Array.from({ length: frames }, (_, f) => {
      const at = pose(f);
      return { x: at('hips').x, left: kneeBend(at, 'left'), right: kneeBend(at, 'right') };
    });
    const onLeft = samples.reduce((a, b) => (b.x > a.x ? b : a));
    const onRight = samples.reduce((a, b) => (b.x < a.x ? b : a));
    expect(onLeft.x - onRight.x).toBeGreaterThan(0.05);
    expect(onLeft.right - onLeft.left).toBeGreaterThan(5);
    expect(onRight.left - onRight.right).toBeGreaterThan(5);
  });
});
