import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { describe, expect, it } from 'vitest';
import { createAvatarWeatherFx, WEATHER_BUDGET } from '../../src/utils/avatarWeatherFx';
import { skyFor } from '../../src/utils/avatarSky';

// Mở app lâu (kể cả lúc trời quang) rồi mới mưa/tuyết, đầu nhúc nhích theo nhịp thở.
// Lỗi cũ: pha = time * pace / height, height đổi theo khung nên hạt nhảy và bay ngược.
const S = 0.48;
const NUDGE_M = 0.004;

function run(minutes: number, kind: 'rain' | 'snow') {
  const bones: Record<string, THREE.Object3D> = {};
  const put = (name: string, x: number, y: number) => {
    const node = new THREE.Object3D();
    node.position.set(x * S, y * S, 0);
    node.updateMatrixWorld(true);
    bones[name] = node;
  };
  put('head', 0, 1.35);
  put('hips', 0, 0.85);
  put('leftFoot', 0.1, 0.07);
  put('rightFoot', -0.1, 0.07);
  const get = (name: string) => bones[name] ?? null;
  const vrm = {
    meta: { metaVersion: '1' },
    humanoid: { getRawBoneNode: get, getNormalizedBoneNode: get },
  } as unknown as VRM;
  const scene = new THREE.Scene();
  const fx = createAvatarWeatherFx(scene, { budget: WEATHER_BUDGET.normal, calm: false });
  const frame = (k: 'rain' | 'snow' | 'clear') => ({
    vrm, sky: skyFor({ kind: k, isDay: true }, null), scale: S, ground: 1,
  });
  const clear = frame('clear');
  for (let i = 0; i < minutes * 600; i++) fx.update(0.1, clear);

  const weather = frame(kind);
  const headY = bones.head.position.y;
  const steps: number[] = [];
  let before: number[] = [];
  let rings = 0;
  for (let i = 0; i < 360; i++) {
    bones.head.position.y = headY + NUDGE_M * S * Math.sin((i / 60) * 1.6);
    bones.head.updateMatrixWorld(true);
    fx.update(1 / 60, weather);
    if (i < 200) continue;
    const geometry = (scene.getObjectByName('avatarWeatherFx') as THREE.Mesh).geometry;
    const position = geometry.getAttribute('position');
    const info = geometry.getAttribute('info');
    for (let v = 0; v < geometry.drawRange.count; v += 6) if (Math.floor(info.getZ(v)) === 5) rings += 1;
    const ys = Array.from({ length: 20 }, (_, q) => position.getY(q * 6));
    if (before.length) ys.forEach((y, j) => steps.push((before[j] - y) / S));
    before = ys;
  }
  steps.sort((a, b) => a - b);
  const at = (p: number) => steps[Math.floor(p * (steps.length - 1))];
  return { p10: at(0.1), mid: at(0.5), p90: at(0.9), rings, splashes: fx.snapshot().splashes };
}

describe.each(['rain', 'snow'] as const)('%s sau khi mở app lâu', (kind) => {
  const fresh = run(0, kind);
  it.each([10, 60, 7 * 24 * 60])('mở %i phút: rơi như lúc vừa mở', (minutes) => {
    const late = run(minutes, kind);
    for (const key of ['p10', 'mid', 'p90'] as const) {
      expect(late[key]).toBeGreaterThan(0);
      expect(Math.abs(late[key] / fresh[key] - 1)).toBeLessThan(0.15);
    }
    if (kind === 'rain') {
      expect(late.rings).toBeGreaterThan(0);
      expect(late.splashes).toBeGreaterThan(0);
    }
  }, 120_000);
});
