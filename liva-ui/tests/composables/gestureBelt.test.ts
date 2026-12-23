/**
 * Luật: tay không ở trước vùng dưới thắt lưng, kể cả lúc vào và ra cử chỉ.
 * Chạy đúng đường phát của app (`useAvatarAnimation`) trên khung xương đo sẵn của Bellatrix 0.2.5 và Taygeta,
 * nên không cần tệp `.vrm`.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { parseVrmaBuffer } from '../../src/composables/vrmaClipLoader';
import { CONTROLLED_BONES, useAvatarAnimation, type AvatarClipState, type GestureName } from '../../src/composables/useAvatarAnimation';
import { LYRA_CLIP_KEYS, LYRA_IDLE_FIDGET_KEYS, LYRA_K217_CLIP_KEYS, LYRA_R20_CLIP_KEYS, getLyraClipPaths } from '../../src/utils/avatarAnimationRegistry';
import type { HandRig } from '../../src/utils/avatarHandRetarget';

// Chỉ là số đo xương lúc nghỉ (mét).
const BELLATRIX_025: HandRig = { leftUpperLeg: [0.089, 0.863, 0], rightUpperLeg: [-0.089, 0.863, 0], hips: [0, 0.882, 0], spine: [-0, 0.963, -0], chest: [-0, 1.086, -0], upperChest: [-0, 1.208, -0], neck: [-0, 1.337, -0], head: [-0, 1.404, -0], leftEye: [0.033, 1.485, 0.02], rightEye: [-0.038, 1.484, 0.018], leftShoulder: [0.018, 1.299, -0], leftUpperArm: [0.105, 1.29, -0.056], leftLowerArm: [0.327, 1.29, -0.056], leftHand: [0.535, 1.29, -0.056], leftMiddleProximal: [0.581, 1.293, -0.05], leftMiddleIntermediate: [0.613, 1.293, -0.052], leftMiddleDistal: [0.632, 1.293, -0.053], rightShoulder: [-0.018, 1.299, -0], rightUpperArm: [-0.105, 1.29, -0.056], rightLowerArm: [-0.327, 1.29, -0.056], rightHand: [-0.535, 1.29, -0.056], rightMiddleProximal: [-0.587, 1.295, -0.051], rightMiddleIntermediate: [-0.617, 1.294, -0.052], rightMiddleDistal: [-0.635, 1.293, -0.053] };
const TAYGETA: HandRig = { leftUpperLeg: [0.082, 0.895, -0.035], rightUpperLeg: [-0.082, 0.895, -0.035], hips: [0, 0.955, -0.03], spine: [0, 1.035, -0.025], chest: [0, 1.125, -0.025], upperChest: [0, 1.21, -0.03], neck: [0, 1.34, -0.042], head: [0, 1.415, -0.035], leftEye: [0.033, 1.48, 0.013], rightEye: [-0.041, 1.48, 0.013], leftShoulder: [0.022, 1.29, -0.045], leftUpperArm: [0.115, 1.281, -0.052], leftLowerArm: [0.349, 1.281, -0.052], leftHand: [0.573, 1.281, -0.052], leftMiddleProximal: [0.641, 1.275, -0.054], leftMiddleIntermediate: [0.669, 1.268, -0.055], leftMiddleDistal: [0.686, 1.258, -0.055], rightShoulder: [-0.022, 1.29, -0.045], rightUpperArm: [-0.115, 1.281, -0.052], rightLowerArm: [-0.349, 1.281, -0.052], rightHand: [-0.573, 1.281, -0.052], rightMiddleProximal: [-0.637, 1.277, -0.054], rightMiddleIntermediate: [-0.665, 1.269, -0.055], rightMiddleDistal: [-0.681, 1.258, -0.055] };

const PARENT: Record<string, string> = {
  spine: 'hips', chest: 'spine', upperChest: 'chest', neck: 'upperChest', head: 'neck', leftEye: 'head', rightEye: 'head',
  leftUpperLeg: 'hips', rightUpperLeg: 'hips',
};
for (const s of ['left', 'right']) {
  const chain = ['upperChest', 'Shoulder', 'UpperArm', 'LowerArm', 'Hand', 'MiddleProximal', 'MiddleIntermediate', 'MiddleDistal']
    .map((n, i) => (i ? `${s}${n}` : n));
  chain.slice(1).forEach((bone, i) => { PARENT[bone] = chain[i]; });
}

function stub(rig: HandRig) {
  const rest = Object.fromEntries(Object.entries(rig).map(([bone, p]) => {
    const base = PARENT[bone] ? rig[PARENT[bone]] : [0, 0, 0];
    return [bone, { position: [p[0] - base[0], p[1] - base[1], p[2] - base[2]] as [number, number, number] }];
  }));
  const nodes = new Map<string, THREE.Object3D>();
  const scene = new THREE.Group();
  for (const bone of new Set([...CONTROLLED_BONES, ...Object.keys(rig)])) {
    const node = new THREE.Object3D();
    node.name = `J_Bip_${bone}`;
    if (rest[bone]) node.position.fromArray(rest[bone].position);
    nodes.set(bone, node);
  }
  for (const [bone, node] of nodes) (nodes.get(PARENT[bone]) ?? scene).add(node);
  const get = (bone: string) => nodes.get(bone) ?? null;
  const vrm = {
    scene,
    meta: { metaVersion: '1' },
    humanoid: { getNormalizedBoneNode: get, getRawBoneNode: get, normalizedRestPose: rest },
  } as unknown as VRM;
  const at = (bone: string) => nodes.get(bone)!.getWorldPosition(new THREE.Vector3());
  /** Cổ tay, khớp gốc ngón giữa và đầu ngón của hai tay. */
  const hands = () => {
    scene.updateMatrixWorld(true);
    return (['left', 'right'] as const).map((side) => {
      const tip = nodes.get(`${side}Hand`)!.localToWorld(new THREE.Vector3((side === 'left' ? 1 : -1) * 0.14, 0, 0));
      return [at(`${side}Hand`), at(`${side}MiddleProximal`), tip];
    });
  };
  /** Trước thân, giữa hai hông, thấp hơn thắt lưng. */
  const inZone = (p: THREE.Vector3) => {
    const hips = at('hips');
    return Math.abs(p.x - hips.x) < 0.16 && p.y < at('spine').y - 0.025 && p.z - hips.z > 0.07;
  };
  /** Khuỷu thấp hơn vai bao nhiêu (m) và cánh tay trên dang khỏi phương đứng bao nhiêu độ, nhìn chính diện. */
  const elbows = () => (['left', 'right'] as const).map((side) => {
    const shoulder = at(`${side}UpperArm`);
    const elbow = at(`${side}LowerArm`);
    const out = (elbow.x - shoulder.x) * (side === 'left' ? 1 : -1);
    const wrist = at(`${side}Hand`);
    const flex = (elbow.clone().sub(shoulder).angleTo(wrist.clone().sub(elbow)) * 180) / Math.PI;
    const lift = (elbow.clone().sub(shoulder).angleTo(new THREE.Vector3(0, -1, 0)) * 180) / Math.PI;
    return { drop: shoulder.y - elbow.y, spread: (Math.atan2(out, shoulder.y - elbow.y) * 180) / Math.PI, flex, lift, reach: (wrist.x - at('hips').x) * (side === 'left' ? 1 : -1) };
  });
  /** Như `hands` + `at` cho vòng quét: tính ma trận một lần rồi đọc thẳng, nhanh hơn nhiều. */
  const quick = () => {
    scene.updateMatrixWorld(true);
    const p = (bone: string) => new THREE.Vector3().setFromMatrixPosition(nodes.get(bone)!.matrixWorld);
    return {
      hips: p('hips'),
      spine: p('spine'),
      hands: (['left', 'right'] as const).map((side) => [p(`${side}Hand`), p(`${side}MiddleProximal`)]),
    };
  };
  return { vrm, hands, inZone, elbows, at, quick };
}

const MAX_HAND_STEP_M = 0.04;
/** Nửa bề ngang hông theo khung xương: khớp đùi nằm trong mép hông, mặt ngoài cách đường giữa chừng 1,7 lần (đo trên VRM). */
const HIP_PER_LEG_JOINT = 1.7;
/**
 * Nợ đã đo: clip có bàn tay lọt vào bề ngang hông lúc ở dưới thắt lưng, trước thân → trần số hình.
 */
const HIP_DEBT: Record<string, number> = {
  // Tay chụm trước bụng là nội dung clip.
  sleepy: 10, rain_catch: 13, thinking: 4,
  // Tay đang buông ở bên hông, lấn vào 1-3 cm (đã xem ảnh; riêng startle 1 hình thì chưa).
  fix_sleeve: 3, startle: 1, fidget_music: 6, fidget_music_neck: 5, fidget_sway: 8,
};
const MAX_REACH_OVER_M = 0.05;
const MAX_SPREAD_OVER_DEG = 8;
const MAX_RISE_OVER_CM = 4;
/** Cử chỉ còn vượt trong 0,9 giây đầu (cm), chưa sửa. */
const RISE_DEBT: Record<string, number> = {
  step_back: 5.9, laugh: 4.5, startle: 4.5,
  // Màn hình ảo: tay với lên chụm màn rồi mới hạ, vọt lên là chính động tác (`scripts/avatar-clips/clips_f.py`).
  // Trần nới khi gộp 3a8f5e3d vì tay hạ sớm hơn, không phải giơ cao hơn. Đo ngày 23/12 (Bellatrix 0.2.5, thường),
  // cổ tay ở 701c7b39 -> aa88530c: holo_close đỉnh 1,212 m @0,58 s cả hai, hình 54: 1,148 -> 1,108 m, vọt 6,4 -> 10,4 cm;
  // holo_close_r đỉnh 1,211 m @0,58 s cả hai, hình 54: 1,140 -> 1,119 m, vọt 7,1 -> 9,3 cm.
  holo_close: 10.5, holo_close_r: 9.4,
  // Chỉ vào màn khi buồn: tay xuất phát thấp hơn, đo 4,4 cm.
  holo_point_r: 4.5,
};
/**
 * Nợ đã đo, ghi trần [cm ra ngang thêm, độ dang thêm]. nod_yes, nod_small, fidget_blow_hair xoè y hệt khi trộn
 * thẳng (nằm trong clip); `sad` trộn thẳng đã dang thêm 10 độ, đường qua W nâng lên 18; `listen`, `fidget_sway`,
 * `startle` ra ngang quá 5 cm chừng 1 cm.
 */
const FLARE_DEBT: Record<string, [number, number]> = {
  nod_yes: [7.3, 9],
  nod_small: [7.3, 9],
  fidget_blow_hair: [7, 0],
  sad: [3.8, 18],
  listen: [6.2, 0],
  fidget_sway: [5.7, 8],
  startle: [5.4, 5],
  // Hạ tay vẫy ra phía ngoài (không quét ngang trước eo) nên rộng hơn hai đầu.
  wave_hello: [9.2, 1],
  wave_small: [11.6, 4],
  chuckle: [7.6, 0],
};
/**
 * Nợ đo ngày 23/12 (số hình 1/60 s còn trong vùng, lấy khung xương tệ hơn). Không được tăng; sửa xong thì xoá dòng.
 * `sleepy` 3,00-3,12 s, gần đường giữa nhất 3,3 cm; `rain_catch` 1,22-1,38 s, 9,1 cm; hai lần bỏ giữa chừng còn một hình.
 */
const DEBT: Record<string, number> = {
  sleepy: 8, rain_catch: 10,
  'vui rời ở hình 150': 1,
  thinking: 1,
};
const GESTURES = [...new Set<string>([...LYRA_K217_CLIP_KEYS, ...LYRA_R20_CLIP_KEYS, ...LYRA_IDLE_FIDGET_KEYS, 'sad_comfort', 'apologize'])];

/** Clip hay bị nhả giữa chừng (`hush()` cắt động tác rảnh khi người dùng gõ, nói) hoặc hay dùng: quét trên cả hai thân. */
const OFTEN = [...LYRA_IDLE_FIDGET_KEYS, 'thinking', 'greet', 'happy', 'laugh', 'chuckle', 'relief', 'sad_comfort', 'apologize',
  'fix_sleeve', 'come_closer', 'wave_hello', 'explain'] as readonly string[];

/**
 * Nợ đã đo khi nhả giữa chừng, `tâm trạng:clip` → trần [số hình trước quần, cm ra ngang thêm]. Một hình với
 * `sad` ở 5,2-5,8 s là chính đường vào dáng buồn (ngón giữa cách đường giữa 11,9 cm); `come_closer` nhả lúc
 * đang vẫy (2 hình).
 */
const RELEASE_DEBT: Record<string, [number, number]> = {
  'angry:come_closer': [2, 8.1],
  'angry:fidget_neck_roll': [0, 8.5],
  'angry:greet': [0, 8.4],
  'angry:sad_comfort': [0, 8.9],
  'null:come_closer': [2, 8],
  'null:fidget_music': [0, 8.9],
  'null:relief': [0, 8.1],
  'sad:come_closer': [2, 8],
  'sad:fidget_blow_hair': [1, 8],
  'sad:fidget_music': [1, 8],
  'sad:fidget_music_neck': [1, 8],
};

/**
 * Nhả clip ở mỗi 0,4 giây (clip ít dùng 0,6 giây) rồi cho tâm trạng mới đến ngay. Bước tay quá 4 cm luôn là lỗi (trừ `startle`).
 * Mọi clip trên Taygeta (thân dễ lọt vùng nhất) lúc thường; clip hay dùng thêm thân Bellatrix, buồn và giận.
 */
describe.each([
  ['Taygeta', TAYGETA, [null], (key: string) => !key.startsWith('idle')],
  ['Bellatrix 0.2.5', BELLATRIX_025, [null, 'sad'], (key: string) => OFTEN.includes(key)],
  ['Taygeta, clip hay dùng', TAYGETA, ['sad', 'angry'], (key: string) => OFTEN.includes(key)],
] as const)('nhả giữa chừng, %s', (_name, rig, moods, wanted) => {
  const clips = new Map<string, Awaited<ReturnType<typeof parseVrmaBuffer>>>();
  beforeAll(async () => {
    const paths = getLyraClipPaths() as Record<string, string>;
    const keys = [...(LYRA_CLIP_KEYS as readonly string[]).filter(wanted), 'idle_breathe', 'idle_sad', 'idle_annoyed'];
    for (const key of keys) {
      const file = paths[key];
      if (!file) continue;
      clips.set(key, await parseVrmaBuffer(new Uint8Array(readFileSync(resolve(__dirname, `../../public${file}`))), stub(rig).vrm, file));
    }
  });

  it.each(moods.map((m) => [m]))('tâm trạng sau đó là %s: không giật, tay ra ngoài rồi mới xuống', (mood) => {
    const failed: string[] = [];
    const body = stub(rig);
    const legs = ['idle_breathe', 'idle_sad', 'idle_annoyed'];
    for (const [key, clip] of clips) {
      if (legs.includes(key)) continue;
      let frames = 0;
      let out = 0;
      let jump = 0;
      let at = 0;
      const every = OFTEN.includes(key) ? 24 : 36;
      for (let release = 24; release < clip.duration * 60; release += every) {
        const anim = useAvatarAnimation();
        anim.registerClip('idle' as AvatarClipState, clips.get('idle_breathe')!);
        anim.registerClip('idle_sad' as AvatarClipState, clips.get('idle_sad')!);
        anim.registerClip('idle_annoyed' as AvatarClipState, clips.get('idle_annoyed')!);
        anim.registerClip(key as AvatarClipState, clip);
        for (let i = 0; i < 6; i += 1) anim.update(body.vrm, 1 / 60);
        // Cổ tay lúc buông: đường xuống phải đi qua đây, nên rộng tới đó không tính là xoè.
        const still = body.quick();
        const rest = Math.max(...still.hands.map((h) => Math.abs(h[0].x - still.hips.x)));
        anim.playGesture(key as GestureName);
        for (let i = 0; i < release; i += 1) anim.update(body.vrm, 1 / 60);
        const reach: number[][] = [];
        let last: THREE.Vector3[] | null = null;
        let zone = 0;
        let inside = true;
        for (let i = 0; i <= 78; i += 1) {
          if (i === 1) {
            anim.releaseGesture!();
            anim.setIdleMood!(mood);
          }
          if (i) anim.update(body.vrm, 1 / 60);
          const { hands, hips, spine } = body.quick();
          const belt = spine.y - 0.025;
          // Chỉ đếm sau khi tay đã ra khỏi vùng, không tính chỗ clip vốn đang ở đó lúc bị nhả.
          if (hands.some(([, p]) => p.y < belt && Math.abs(p.x - hips.x) < 0.12 && p.z - hips.z > 0.05)) {
            if (!inside) zone += 1;
          } else inside = false;
          reach.push(hands.map((h, k) => (h[0].x - hips.x) * (k ? -1 : 1)));
          const wrists = hands.map((h) => h[0]);
          if (last) jump = Math.max(jump, ...wrists.map((w, k) => w.distanceTo(last![k])));
          last = wrists;
        }
        out = Math.max(out, ...[0, 1].map((k) => Math.max(...reach.map((f) => f[k])) - Math.max(rest, reach[0][k], reach[78][k])));
        if (zone > frames) at = release;
        frames = Math.max(frames, zone);
      }
      const [debtFrames, debtCm] = RELEASE_DEBT[`${mood}:${key}`] ?? [0, 8];
      if (frames > debtFrames || out * 100 > debtCm + 0.05 || (jump > MAX_HAND_STEP_M && key !== 'startle')) {
        failed.push(`${mood}:${key} ${frames} ${(out * 100).toFixed(1)} ${(jump * 100).toFixed(1)} @${(at / 60).toFixed(1)}`);
      }
    }
    expect(failed).toEqual([]);
  }, 60_000);
});

describe.each([['Bellatrix 0.2.5', BELLATRIX_025], ['Taygeta', TAYGETA]])('tay trước thắt lưng khi vào và ra cử chỉ, %s', (_name, rig) => {
  const clips = new Map<string, Awaited<ReturnType<typeof parseVrmaBuffer>>>();
  beforeAll(async () => {
    const paths = getLyraClipPaths() as Record<string, string>;
    for (const key of new Set([...GESTURES, ...LYRA_CLIP_KEYS, 'idle_breathe', 'idle_happy', 'idle_sad', 'idle_annoyed'])) {
      const file = paths[key];
      if (!file) throw new Error(`thiếu clip ${key}`);
      const bytes = readFileSync(resolve(__dirname, `../../public${file}`));
      clips.set(key, await parseVrmaBuffer(new Uint8Array(bytes), stub(rig).vrm, file));
    }
  });

  function start() {
    const body = stub(rig);
    const anim = useAvatarAnimation();
    for (const [key, clip] of clips) anim.registerClip((key === 'idle_breathe' ? 'idle' : key) as AvatarClipState, clip);
    let t = 0;
    const bad: number[] = [];
    let deepest = 1;
    /** Mỗi hình: cổ tay ra ngang (m) và cánh tay trên dang (độ), tay trái rồi tay phải. */
    const arms: { reach: number; spread: number; y: number }[][] = [];
    let last: THREE.Vector3[] | null = null;
    let step = 0;
    const play = (frames: number) => {
      for (let i = 0; i < frames; i += 1) {
        anim.update(body.vrm, 1 / 60);
        t += 1 / 60;
        const hips = body.at('hips');
        const wide = body.elbows();
        arms.push(body.hands().map((hand, k) => ({ reach: (hand[0].x - hips.x) * (k ? -1 : 1), spread: wide[k].spread, y: hand[0].y })));
        const wrists = body.hands().map((hand) => hand[0]);
        if (last) step = Math.max(step, ...wrists.map((w, k) => w.distanceTo(last![k])));
        last = wrists;
        const belt = body.at('spine').y - 0.025;
        for (const hand of body.hands()) {
          const p = hand[1];
          if (p.y < belt && Math.abs(p.x - hips.x) < 0.12 && p.z - hips.z > 0.05) {
            bad.push(t);
            deepest = Math.min(deepest, Math.abs(p.x - hips.x));
          }
        }
      }
    };
    play(120);
    t = 0;
    bad.length = 0;
    step = 0;
    arms.length = 0;
    const report = (name: string) => (bad.length > (DEBT[name] ?? 0)
      ? `${name}: ${bad.length} hình, ${bad[0].toFixed(2)}-${bad[bad.length - 1].toFixed(2)} s, |x| nhỏ nhất ${(deepest * 100).toFixed(1)} cm` : null);
    /** Khung nào trong `[from, to)` ra ngoài hơn mức lớn hơn của hai đầu (khung `from` và `to`). */
    const flare = (name: string, from: number, to: number) => {
      const out: string[] = [];
      [0, 1].forEach((k) => {
        const ends = [arms[from][k], arms[to - 1][k]];
        const reach = Math.max(...arms.slice(from, to).map((f) => f[k].reach)) - Math.max(...ends.map((a) => a.reach));
        const spread = Math.max(...arms.slice(from, to).map((f) => f[k].spread)) - Math.max(...ends.map((a) => a.spread));
        const [debtCm, debtDeg] = FLARE_DEBT[name.split(' ')[0]] ?? [0, 0];
        if (reach > Math.max(MAX_REACH_OVER_M, debtCm / 100) || spread > Math.max(MAX_SPREAD_OVER_DEG, debtDeg + 0.5)) {
          out.push(`${name} tay ${k ? 'phải' : 'trái'}: ra ngang thêm ${(reach * 100).toFixed(1)} cm, dang thêm ${spread.toFixed(0)} độ`);
        }
      });
      return out;
    };
    /** Cổ tay cao hơn đầu cao nhất của quãng `[0, to)` bao nhiêu cm, lấy tay vượt nhiều hơn. */
    const rise = (to: number) => Math.max(...[0, 1].map((k) => 100 * (
      Math.max(...arms.slice(0, to).map((f) => f[k].y)) - Math.max(arms[0][k].y, arms[to - 1][k].y))));
    return { anim, play, report, flare, rise, step: () => step };
  }

  it('cả cử chỉ, từ đứng yên tới đứng yên', () => {
    const failed: string[] = [];
    for (const key of GESTURES) {
      if (!clips.has(key)) continue;
      const { anim, play, report, step } = start();
      anim.playGesture(key as GestureName);
      play(Math.ceil((clips.get(key)!.duration + 1.5) * 60));
      const line = report(key);
      if (line) failed.push(line);
      if (key !== 'startle' && step() > MAX_HAND_STEP_M) failed.push(`${key}: bước tay ${(step() * 100).toFixed(1)} cm`);
    }
    expect(failed).toEqual([]);
  });

  it('dưới thắt lưng và phía trước thân thì bàn tay ở ngoài bề ngang hông', () => {
    const half = Math.abs(rig.leftUpperLeg![0]) * HIP_PER_LEG_JOINT;
    const failed: string[] = [];
    const body = stub(rig);
    for (const key of GESTURES) {
      const clip = clips.get(key);
      if (!clip) continue;
      const anim = useAvatarAnimation();
      anim.registerClip('idle' as AvatarClipState, clips.get('idle_breathe')!);
      anim.registerClip(key as AvatarClipState, clip);
      for (let i = 0; i < 30; i += 1) anim.update(body.vrm, 1 / 60);
      anim.playGesture(key as GestureName);
      let frames = 0;
      for (let i = 0; i < clip.duration * 60 + 40; i += 1) {
        anim.update(body.vrm, 1 / 60);
        const { hands, hips, spine } = body.quick();
        if (hands.some(([, p], k) => p.y < spine.y - 0.025 && p.z - hips.z > 0.05 && (p.x - hips.x) * (k ? -1 : 1) < half)) frames += 1;
      }
      if (frames > (HIP_DEBT[key] ?? 0)) failed.push(`${key}: ${frames}`);
    }
    expect(failed).toEqual([]);
  });

  it('vào và ra: tay không xoè ra ngoài hơn hai đầu', () => {
    const failed: string[] = [];
    for (const key of GESTURES) {
      if (!clips.has(key)) continue;
      const { anim, play, flare } = start();
      play(1);
      anim.playGesture(key as GestureName);
      const total = Math.ceil((clips.get(key)!.duration + 1) * 60);
      play(total);
      // Quãng vào 0,9 giây và quãng ra 0,9 giây cuối clip cộng nửa giây sau.
      const end = Math.ceil(clips.get(key)!.duration * 60);
      failed.push(...flare(`${key} vào`, 0, Math.min(54, end)), ...flare(`${key} ra`, Math.max(0, end - 54), end + 30));
    }
    for (const mood of ['sad', 'angry']) {
      const { anim, play, flare } = start();
      play(1);
      anim.setIdleMood!(mood);
      play(300);
      anim.setIdleMood!(null);
      play(300);
      failed.push(...flare(`${mood} vào`, 0, 300), ...flare(`${mood} ra`, 300, 600));
    }
    expect(failed).toEqual([]);
  });

  it('vào: cổ tay không vọt lên cao hơn hai đầu rồi hạ', () => {
    const failed: string[] = [];
    for (const mood of [null, 'sad']) {
      for (const key of LYRA_CLIP_KEYS as readonly string[]) {
        if (!clips.has(key) || key.startsWith('idle')) continue;
        const { anim, play, rise } = start();
        play(1);
        if (mood) anim.setIdleMood!(mood);
        anim.playGesture(key as GestureName);
        play(54);
        const cm = rise(55);
        if (cm > (RISE_DEBT[key] ?? MAX_RISE_OVER_CM)) failed.push(`${key}${mood ? ' khi buồn' : ''}: cao thêm ${cm.toFixed(1)} cm`);
      }
    }
    expect(failed).toEqual([]);
  });

  it.each(['happy', 'sad', 'angry'])('vào và ra dáng đứng theo tâm trạng %s', (mood) => {
    const { anim, play, report, step } = start();
    anim.setIdleMood!(mood);
    play(300);
    anim.setIdleMood!(null);
    play(300);
    expect(report(`tâm trạng ${mood}`)).toBeNull();
    expect(step()).toBeLessThanOrEqual(MAX_HAND_STEP_M);
  });

  it.each([null, 'sad'])('rời dáng đứng vui ở bất kỳ lúc nào sang %s: tay không đi trước quần', (next) => {
    const failed: string[] = [];
    for (let leave = 90; leave <= 600; leave += 30) {
      const { anim, play, report } = start();
      anim.setIdleMood!('happy');
      play(leave);
      anim.setIdleMood!(next);
      play(150);
      const line = report(`vui rời ở hình ${leave}`);
      if (line) failed.push(line);
    }
    expect(failed).toEqual([]);
  });

  it('vui rồi đổi sang buồn lúc 1 giây', () => {
    const { anim, play, report } = start();
    anim.playGesture('happy' as GestureName);
    play(60);
    anim.releaseGesture!();
    anim.setIdleMood!('sad');
    play(360);
    expect(report('happy>buồn')).toBeNull();
  });
});
