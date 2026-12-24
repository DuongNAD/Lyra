import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { parseVrmaBuffer } from '../../src/composables/vrmaClipLoader';
import { CONTROLLED_BONES, useAvatarAnimation, type AvatarClipState, type GestureName } from '../../src/composables/useAvatarAnimation';
import { LYRA_IDLE_FIDGET_KEYS, LYRA_K217_CLIP_KEYS, LYRA_R20_CLIP_KEYS, getLyraClipPaths } from '../../src/utils/avatarAnimationRegistry';
import { DEFAULT_ARM_LENGTHS } from '../../src/utils/avatarArmLimits';
import { createDirectorRuntime } from '../../src/utils/avatarDirectorRuntime';
import { AvatarMood } from '../../src/utils/avatarMood';
import { createConversationalBehaviorController } from '../../src/utils/conversationalBehavior';

/**
 * Vào suy nghĩ không được "xoè cánh": từ lúc bật nghĩ, hai cánh tay trên không dang hơn và hai cổ tay không xa
 * nhau hơn cả dáng lúc bắt đầu lẫn dáng nghĩ. Chạy đúng thứ tự một khung của engine.
 */
const GESTURES = [...new Set<string>([...LYRA_K217_CLIP_KEYS, ...LYRA_R20_CLIP_KEYS, ...LYRA_IDLE_FIDGET_KEYS, 'laugh', 'wave'])]
  .filter((g) => !/^(thinking$|listen$|idle_|sleep_in|wake_up)/.test(g));
/** Nửa bề ngang vai. */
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

/** Độ dang từng bắp tay (độ) và khoảng cách hai cổ tay (m). */
function arms(nodes: Map<string, THREE.Object3D>) {
  const sides = (['left', 'right'] as const).map((side) => {
    const s = side === 'left' ? 1 : -1;
    const upper = nodes.get(`${side}UpperArm`)!.quaternion;
    const fore = upper.clone().multiply(nodes.get(`${side}LowerArm`)!.quaternion);
    const down = new THREE.Vector3(s, 0, 0).applyQuaternion(upper);
    const wrist = new THREE.Vector3(s * DEFAULT_ARM_LENGTHS.upper, 0, 0)
      .applyQuaternion(upper)
      .add(new THREE.Vector3(s * DEFAULT_ARM_LENGTHS.lower, 0, 0).applyQuaternion(fore));
    wrist.x += s * SHOULDER_X;
    return { spread: (Math.atan2(s * down.x, -down.y) * 180) / Math.PI, wrist };
  });
  return { spread: sides.map((a) => a.spread), wrists: sides.map((a) => a.wrist), apart: sides[0].wrist.distanceTo(sides[1].wrist) };
}

const clips = new Map<string, Awaited<ReturnType<typeof parseVrmaBuffer>>>();

beforeAll(async () => {
  const paths = getLyraClipPaths() as Record<string, string>;
  for (const key of [...GESTURES, 'thinking', 'listen', 'idle_happy', 'idle_sad', 'idle_annoyed']) {
    const file = paths[key];
    if (!file) continue;
    const bytes = fs.readFileSync(path.resolve(__dirname, `../../public${file}`));
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    clips.set(key, await parseVrmaBuffer(buffer, stub().vrm, file));
  }
});

function engine(fps: number) {
  const { vrm, nodes } = stub();
  const animation = useAvatarAnimation();
  for (const [key, clip] of clips) animation.registerClip(key as AvatarClipState, clip);
  const mood = new AvatarMood();
  let clock = 1_700_000_000_000;
  const director = createDirectorRuntime({
    animation,
    mood,
    face: { set: () => {} },
    now: () => clock,
  });
  const behavior = createConversationalBehaviorController();
  let posing = false;
  const frame = () => {
    const dt = 1 / fps;
    clock += dt * 1000;
    mood.update(dt);
    const sample = behavior.update(dt, { clipOwnsHeadOrLookAt: false, clipHeadAngleDeg: 0, hasEyeGaze: true });
    if (sample.thinkingPoseActive !== posing) {
      posing = sample.thinkingPoseActive;
      animation.setThinking(posing);
    }
    director.frame(dt);
    animation.setIdleMood?.(director.idleMood());
    animation.update(vrm, dt);
    return { ...arms(nodes), posing };
  };
  const run = (seconds: number) => {
    for (let i = 0; i < Math.round(seconds * fps); i += 1) frame();
  };
  const think = () => {
    director.signals({ thinking: true });
    behavior.setThinking(true);
  };
  return { animation, director, frame, run, think };
}

function baseline(fps: number) {
  const e = engine(fps);
  e.run(1);
  e.think();
  const track = Array.from({ length: Math.round(4 * fps) }, () => e.frame());
  return {
    spread: [0, 1].map((s) => Math.max(...track.map((f) => f.spread[s]))),
    apart: Math.max(...track.map((f) => f.apart)),
  };
}

/** Đo từ lúc bật nghĩ tới khi đã vào dáng (4 giây). Một tay đang giơ hạ xuống vòng ngoài được xa thêm 12 cm. */
function intoThinking(fps: number, before: (e: ReturnType<typeof engine>) => void) {
  const e = engine(fps);
  e.run(1);
  before(e);
  const track = [e.frame()];
  e.think();
  for (let i = 0; i < Math.round(4 * fps); i += 1) track.push(e.frame());
  const first = track[0];
  const last = track[track.length - 1];
  // Mốc: đường vào dáng nghĩ từ đứng yên (chủ dự án đã nhận), tay có vòng nhẹ ra ngoài hông.
  const plain = baseline(fps);
  const widest = (side: number) => Math.max(...track.map((f) => f.spread[side]));
  const spread = Math.max(...[0, 1].map((n) => widest(n) - Math.max(first.spread[n], last.spread[n], plain.spread[n])));
  const apart = Math.max(...track.map((f) => f.apart)) - Math.max(first.apart, last.apart, plain.apart);
  let step = 0;
  track.forEach((f, i) => {
    if (i) f.wrists.forEach((w, s) => (step = Math.max(step, w.distanceTo(track[i - 1].wrists[s]))));
  });
  const posing = track.findIndex((f) => f.posing);
  const arrived = track.findIndex((f, i) => i >= posing && f.wrists.every((w, s) => w.distanceTo(last.wrists[s]) < 0.06));
  return { spread, apart, step: step / (60 / fps), settle: (arrived - posing) / fps };
}

function verdict(name: string, r: ReturnType<typeof intoThinking>) {
  return r.spread > 10 || r.apart > 0.12 || r.settle > 1.4 || r.step > 0.045
    ? [`${name}: dang thêm ${r.spread.toFixed(0)}° xa thêm ${r.apart.toFixed(2)} m, vào dáng ${r.settle.toFixed(2)} s, bước ${r.step.toFixed(3)}`]
    : [];
}

describe.each([60, 30])('Vào suy nghĩ không dang hai tay (%i khung/giây)', (fps) => {
  it('đang đứng dáng vui, bật nghĩ ở mọi pha của clip', () => {
    const bad = Array.from({ length: 26 }, (_, i) => i * 0.5).flatMap((t) =>
      verdict(`vui ${t}s`, intoThinking(fps, (e) => {
        e.director.expression('happy', 1, 20);
        e.run(t);
      })),
    );
    expect(bad).toEqual([]);
  });

  it('đúng kịch bản trên Pi: vui 6 giây, bật nghĩ sau 2,4 tới 4 giây', () => {
    const bad = [2.4, 3.1, 4].flatMap((t) =>
      verdict(`pi ${t}s`, intoThinking(fps, (e) => {
        e.director.expression('happy', 1, 6);
        e.run(t);
      })),
    );
    expect(bad).toEqual([]);
  });

  it('đang giữa một cử chỉ bất kỳ thì bật nghĩ', () => {
    const bad = GESTURES.filter((g) => clips.has(g)).flatMap((g) =>
      [0.3, 1.2, 2.5].flatMap((t) =>
        verdict(`${g} ${t}s`, intoThinking(fps, (e) => {
          e.animation.playGesture(g as GestureName);
          e.run(t);
        })),
      ),
    );
    expect(bad).toEqual([]);
  }, 120_000);
});
