import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  getAvatarAnimationByKey,
  resolveClipCrossfadeSeconds,
} from '../../src/utils/avatarAnimationRegistry';
import { CROSSFADE_DURATION_S } from '../../src/utils/avatarMotionSoftener';

const LYRA_CLIPS_DIR = path.resolve(__dirname, '../../public/animations/lyra');

interface GlbParsed {
  json: {
    accessors: Array<{ bufferView: number; byteOffset?: number; count: number; type: string }>;
    bufferViews: Array<{ byteOffset?: number; byteLength: number }>;
    animations: Array<{
      channels: Array<{ target: { node: number; path: string }; sampler: number }>;
      samplers: Array<{ input: number; output: number }>;
    }>;
    extensions: {
      VRMC_vrm_animation: {
        humanoid: { humanBones: Record<string, { node: number }> };
      };
    };
  };
  bin: Buffer;
}

function parseGlb(filePath: string): GlbParsed {
  const buf = fs.readFileSync(filePath);
  expect(buf.readUInt32LE(0)).toBe(0x46546c67); // 'glTF'
  const jsonLen = buf.readUInt32LE(12);
  const json = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'));
  const binOff = 20 + jsonLen;
  const binLen = buf.readUInt32LE(binOff);
  const bin = buf.subarray(binOff + 8, binOff + 8 + binLen);
  return { json, bin };
}

function readQuatTrack(glb: GlbParsed, boneName: string): Array<[number, number, number, number]> {
  const nodeIdx = glb.json.extensions.VRMC_vrm_animation.humanoid.humanBones[boneName]?.node;
  expect(nodeIdx).toBeTypeOf('number');
  const anim = glb.json.animations[0];
  const ch = anim.channels.find((c) => c.target.node === nodeIdx && c.target.path === 'rotation');
  expect(ch).toBeDefined();
  const sm = anim.samplers[ch!.sampler];
  const acc = glb.json.accessors[sm.output];
  const bv = glb.json.bufferViews[acc.bufferView];
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const out: Array<[number, number, number, number]> = [];
  for (let i = 0; i < acc.count; i += 1) {
    const off = base + i * 16;
    const x = glb.bin.readFloatLE(off);
    const y = glb.bin.readFloatLE(off + 4);
    const z = glb.bin.readFloatLE(off + 8);
    const w = glb.bin.readFloatLE(off + 12);
    expect(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) && Number.isFinite(w)).toBe(true);
    out.push([x, y, z, w]);
  }
  return out;
}

function quatAngleDeg(
  a: [number, number, number, number],
  b: [number, number, number, number],
): number {
  const dot = Math.min(1, Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]));
  return (2 * Math.acos(dot) * 180) / Math.PI;
}

describe('KA26 — sửa 3 clip VRMA lỗi + cấu hình crossfade theo từng clip trong registry', () => {
  it('resolveClipCrossfadeSeconds trả đúng thời lượng chuyển riêng cho các clip biên gắt và mặc định cho clip thường', () => {
    const sleepy = resolveClipCrossfadeSeconds('sleepy', CROSSFADE_DURATION_S.gestureIn, CROSSFADE_DURATION_S.gestureOut);
    expect(sleepy.fadeInS).toBeGreaterThanOrEqual(0.5);
    expect(sleepy.fadeOutS).toBeGreaterThanOrEqual(0.5);

    const run = resolveClipCrossfadeSeconds('run', CROSSFADE_DURATION_S.gestureIn, CROSSFADE_DURATION_S.gestureOut);
    expect(run.fadeInS).toBeGreaterThanOrEqual(0.5);

    const hips = resolveClipCrossfadeSeconds('hands_on_hips', CROSSFADE_DURATION_S.gestureIn, CROSSFADE_DURATION_S.gestureOut);
    expect(hips.fadeInS).toBeGreaterThan(CROSSFADE_DURATION_S.gestureIn);

    const waveHello = resolveClipCrossfadeSeconds('wave_hello', CROSSFADE_DURATION_S.gestureIn, CROSSFADE_DURATION_S.gestureOut);
    expect(waveHello.fadeOutS).toBeGreaterThan(CROSSFADE_DURATION_S.gestureOut);

    const greet = resolveClipCrossfadeSeconds('greet', CROSSFADE_DURATION_S.gestureIn, CROSSFADE_DURATION_S.gestureOut);
    expect(greet).toEqual({
      fadeInS: CROSSFADE_DURATION_S.gestureIn,
      fadeOutS: CROSSFADE_DURATION_S.gestureOut,
    });

    const missing = resolveClipCrossfadeSeconds('khong_ton_tai', 0.35, 0.5);
    expect(missing).toEqual({ fadeInS: 0.35, fadeOutS: 0.5 });

    expect(getAvatarAnimationByKey('thinking')?.clip).toBe('/animations/lyra/lyra_thinking.vrma');
    expect(getAvatarAnimationByKey('surprised_react')?.clip).toBe('/animations/lyra/lyra_surprised_react.vrma');
    expect(getAvatarAnimationByKey('shy')?.clip).toBe('/animations/lyra/lyra_shy_bashful.vrma');
  });

  it('lyra_shy_bashful.vrma không còn điểm nhảy cổ tay trái > 25°/khung (từng nhảy 96,6° ở khung 23/41)', () => {
    const glb = parseGlb(path.join(LYRA_CLIPS_DIR, 'lyra_shy_bashful.vrma'));
    const track = readQuatTrack(glb, 'leftHand');
    let maxStep = 0;
    for (let i = 1; i < track.length; i += 1) {
      maxStep = Math.max(maxStep, quatAngleDeg(track[i - 1], track[i]));
    }
    expect(maxStep).toBeLessThan(25);
  });

  it('lyra_thinking.vrma (clip lặp) khớp đầu-cuối mượt ở cả hai chân sau khi khoá IK và toàn bộ 8 tệp sửa đều hữu hạn', () => {
    const thinking = parseGlb(path.join(LYRA_CLIPS_DIR, 'lyra_thinking.vrma'));
    for (const bone of ['leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot']) {
      const tr = readQuatTrack(thinking, bone);
      expect(quatAngleDeg(tr[0], tr[tr.length - 1])).toBeLessThan(1.0);
    }

    for (const file of [
      'lyra_thinking.vrma',
      'lyra_surprised_react.vrma',
      'lyra_shy_bashful.vrma',
      'hands_on_hips.vrma',
      'lyra_think_curious.vrma',
      'lyra_wave_bye.vrma',
      'lyra_wave_hello.vrma',
      'lyra_wave_small.vrma',
    ]) {
      const glb = parseGlb(path.join(LYRA_CLIPS_DIR, file));
      const hips = readQuatTrack(glb, 'hips');
      expect(hips.length).toBeGreaterThan(10);
    }
  });
});
