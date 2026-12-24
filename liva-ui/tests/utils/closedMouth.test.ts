import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { parseVrmaBuffer } from '../../src/composables/vrmaClipLoader';
import { CONTROLLED_BONES } from '../../src/composables/useAvatarAnimation';
import {
  CLOSED_MOUTH_CEILING, MOUTH_CEILINGS, MOUTH_KEPT_CLIPS, SMILE_STACK, blendVrmaExpressions, clipMouthOpening, sampleVrmaChannels,
} from '../../src/utils/avatarVrmaChannels';
import { getLyraClipPaths } from '../../src/utils/avatarAnimationRegistry';

const NAMES = ['aa', 'oh', 'ee', 'ih', 'ou', 'happy', 'happy_mouth', 'happy_mouth_L', 'happy_mouth_R', 'surprised',
  'surprised_mouth', 'relaxed', 'relaxed_mouth', 'smile_soft', 'happy_eye', 'brow_happy', 'blink'];

/** Bước nhảy lớn nhất của khoé miệng giữa hai khung hình (60 khung/giây). */
const MAX_STEP = 0.2;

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
  it('mọi clip ngoài danh sách giữ nguyên đều hở môi không quá trần của nó', async () => {
    const over: string[] = [];
    let seen = 0;
    for (const file of new Set(Object.values(getLyraClipPaths() as Record<string, string>))) {
      const clip = await load(file);
      if (!clip.auxChannels || MOUTH_KEPT_CLIPS.has(clip.name)) continue;
      const times = Object.values(clip.auxChannels.expressions).flatMap((t) => t.times);
      seen += times.length ? 1 : 0;
      const peak = Math.max(0, ...times.map((time) => clipMouthOpening(clip.auxChannels!, time)));
      if (peak > (MOUTH_CEILINGS[clip.name] ?? CLOSED_MOUTH_CEILING) + 1e-3) over.push(`${clip.name} ${peak.toFixed(2)}`);
    }
    expect(seen).toBeGreaterThan(20);
    expect(over).toEqual([]);
  }, 30000);

  it('clip vui khép miệng vẫn cười: khoé miệng, mắt và mày không dưới mặt nghỉ, lúc vui nhất thì rõ', async () => {
    for (const name of ['come_closer', 'idle_happy', 'welcome_back', 'greet_cup', 'wave_bye', 'wave_small', 'nod_eager', 'done']) {
      const aux = (await load(`/animations/lyra/lyra_${name}.vrma`)).auxChannels!;
      const peak = (key: string) => Math.max(...aux.expressions[key].values);
      expect([peak('smile_soft'), peak('relaxed_mouth'), peak('brow_happy')], name).toEqual([1, 1, 1]);
      expect(peak('happy_eye'), name).toBeGreaterThanOrEqual(0.6);
      expect(Math.min(...aux.expressions.smile_soft.values), name).toBeGreaterThanOrEqual(0.37);
      const at = aux.expressions[SMILE_STACK];
      const time = at.times[at.values.indexOf(Math.max(...at.values))];
      const { weights } = blendVrmaExpressions({
        clipSample: sampleVrmaChannels(aux, time), hasExpression: (n: string) => NAMES.includes(n),
      });
      expect(weights.relaxed_mouth, name).toBeGreaterThan(0.9);
      expect(weights[SMILE_STACK], name).toBeUndefined();
    }
  });

  it('khoé miệng nhếch dần theo clip, không giật trong một khung hình', async () => {
    const jumps: string[] = [];
    let seen = 0;
    for (const file of new Set(Object.values(getLyraClipPaths() as Record<string, string>))) {
      const clip = await load(file);
      const aux = clip.auxChannels;
      if (!aux?.expressions[SMILE_STACK]) continue;
      seen += 1;
      const end = Math.max(...Object.values(aux.expressions).flatMap((t) => t.times));
      const corner = (time: number) => blendVrmaExpressions({
        clipSample: sampleVrmaChannels(aux, time), hasExpression: (n: string) => NAMES.includes(n),
      }).weights.relaxed_mouth ?? 0;
      let step = 0;
      for (let time = 1 / 60; time <= end; time += 1 / 60) step = Math.max(step, Math.abs(corner(time) - corner(time - 1 / 60)));
      if (step > MAX_STEP) jumps.push(`${clip.name} ${step.toFixed(2)}`);
    }
    expect(seen).toBeGreaterThan(10);
    expect(jumps).toEqual([]);
  }, 30000);

  it('chào hỏi đã duyệt giữ nguyên, clip há miệng là động tác chỉ hạ tới trần riêng', async () => {
    const hello = (await load('/animations/lyra/lyra_wave_hello.vrma')).auxChannels!.expressions;
    expect(Math.max(...hello.happy.values)).toBeCloseTo(0.7, 1);
    for (const [name, ceiling] of Object.entries(MOUTH_CEILINGS)) {
      const aux = (await load(`/animations/lyra/${name}.vrma`)).auxChannels!;
      const times = Object.values(aux.expressions).flatMap((t) => t.times);
      expect(Math.max(...times.map((time) => clipMouthOpening(aux, time))), name).toBeCloseTo(ceiling, 2);
    }
  });
});
