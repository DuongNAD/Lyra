import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { parseVrmaBuffer } from '../../src/composables/vrmaClipLoader';
import { CONTROLLED_BONES } from '../../src/composables/useAvatarAnimation';
import { CLOSED_MOUTH_LIMIT, MOUTH_KEPT_CLIPS, MOUTH_OPENNESS, clipMouthOpening } from '../../src/utils/avatarVrmaChannels';
import { getLyraClipPaths } from '../../src/utils/avatarAnimationRegistry';

const NAMES = [...Object.keys(MOUTH_OPENNESS), 'smile_soft', 'blink', 'brow_happy'];

function body() {
  const scene = new THREE.Group();
  const nodes = new Map(CONTROLLED_BONES.map((bone) => {
    const node = new THREE.Object3D();
    node.name = `J_Bip_${bone}`;
    scene.add(node);
    return [bone as string, node];
  }));
  return {
    scene,
    meta: { metaVersion: '1' },
    humanoid: {
      getNormalizedBoneNode: (bone: string) => nodes.get(bone) ?? null,
      getRawBoneNode: (bone: string) => nodes.get(bone) ?? null,
      normalizedRestPose: { hips: { position: [0, 0.92, 0] } },
    },
    expressionManager: {
      expressionMap: Object.fromEntries(NAMES.map((n) => [n, {}])),
      expressions: NAMES.map((expressionName) => ({ expressionName })),
      getExpression: (name: string) => (NAMES.includes(name) ? {} : null),
      getExpressionTrackName: (name: string) => (NAMES.includes(name) ? `VRMExpression_${name}.weight` : null),
    },
  } as unknown as VRM;
}

async function load(file: string) {
  const bytes = fs.readFileSync(path.resolve(__dirname, `../../public${file}`));
  return parseVrmaBuffer(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), body(), path.basename(file, '.vrma'));
}

describe('không há miệng khi không nói', () => {
  it('mọi clip ngoài danh sách giữ nguyên đều hở môi không quá ngưỡng', async () => {
    const over: string[] = [];
    let seen = 0;
    for (const file of new Set(Object.values(getLyraClipPaths() as Record<string, string>))) {
      const clip = await load(file);
      if (!clip.auxChannels || MOUTH_KEPT_CLIPS.has(clip.name)) continue;
      const times = Object.values(clip.auxChannels.expressions).flatMap((t) => t.times);
      seen += times.length ? 1 : 0;
      const peak = Math.max(0, ...times.map((time) => clipMouthOpening(clip.auxChannels!, time)));
      if (peak > CLOSED_MOUTH_LIMIT) over.push(`${clip.name} ${peak.toFixed(2)}`);
    }
    expect(seen).toBeGreaterThan(20);
    expect(over).toEqual([]);
  }, 30000);

  it('come_closer đổi sang cười khép miệng, chào hỏi đã duyệt giữ nguyên', async () => {
    const closer = (await load('/animations/lyra/lyra_come_closer.vrma')).auxChannels!.expressions;
    expect(Math.max(...closer.happy.values)).toBeLessThan(0.1);
    expect(Math.max(...closer.smile_soft.values)).toBeGreaterThan(0.9);
    const hello = (await load('/animations/lyra/lyra_wave_hello.vrma')).auxChannels!.expressions;
    expect(Math.max(...hello.happy.values)).toBeCloseTo(0.7, 1);
  });
});
