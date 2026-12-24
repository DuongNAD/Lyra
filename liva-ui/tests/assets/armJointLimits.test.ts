import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { parseVrmaBuffer } from '../../src/composables/vrmaClipLoader';
import { AUTHORING_RIG, type HandRig } from '../../src/utils/avatarHandRetarget';
import { ARM_LIMITS, CLOSE_HAND_CLIPS, elbowAngle, wristAngles, type ArmTrack } from '../../src/utils/avatarArmLimits';

/** `off`: nạp clip mà không qua lớp chặn, để đo tệp gốc. */
const limiter = vi.hoisted(() => ({ off: false }));
vi.mock('../../src/utils/avatarArmLimits', async (original) => {
  const real = await original<typeof import('../../src/utils/avatarArmLimits')>();
  return { ...real, limitClipArms: (...a: Parameters<typeof real.limitClipArms>) => (limiter.off ? a[0] : real.limitClipArms(...a)) };
});

// Chỉ là số đo xương lúc nghỉ (mét); không có lưới hay dữ liệu nào khác của model.
const BELLATRIX_025: HandRig = { hips: [0, 0.882, 0], spine: [-0, 0.963, -0], chest: [-0, 1.086, -0], upperChest: [-0, 1.208, -0], neck: [-0, 1.337, -0], head: [-0, 1.404, -0], leftEye: [0.033, 1.485, 0.02], rightEye: [-0.038, 1.484, 0.018], leftShoulder: [0.018, 1.299, -0], leftUpperArm: [0.105, 1.29, -0.056], leftLowerArm: [0.327, 1.29, -0.056], leftHand: [0.535, 1.29, -0.056], leftMiddleProximal: [0.581, 1.293, -0.05], leftMiddleIntermediate: [0.613, 1.293, -0.052], leftMiddleDistal: [0.632, 1.293, -0.053], rightShoulder: [-0.018, 1.299, -0], rightUpperArm: [-0.105, 1.29, -0.056], rightLowerArm: [-0.327, 1.29, -0.056], rightHand: [-0.535, 1.29, -0.056], rightMiddleProximal: [-0.587, 1.295, -0.051], rightMiddleIntermediate: [-0.617, 1.294, -0.052], rightMiddleDistal: [-0.635, 1.293, -0.053] };
const TAYGETA: HandRig = { hips: [0, 0.955, -0.03], spine: [0, 1.035, -0.025], chest: [0, 1.125, -0.025], upperChest: [0, 1.21, -0.03], neck: [0, 1.34, -0.042], head: [0, 1.415, -0.035], leftEye: [0.033, 1.48, 0.013], rightEye: [-0.041, 1.48, 0.013], leftShoulder: [0.022, 1.29, -0.045], leftUpperArm: [0.115, 1.281, -0.052], leftLowerArm: [0.349, 1.281, -0.052], leftHand: [0.573, 1.281, -0.052], leftMiddleProximal: [0.641, 1.275, -0.054], leftMiddleIntermediate: [0.669, 1.268, -0.055], leftMiddleDistal: [0.686, 1.258, -0.055], rightShoulder: [-0.022, 1.29, -0.045], rightUpperArm: [-0.115, 1.281, -0.052], rightLowerArm: [-0.349, 1.281, -0.052], rightHand: [-0.573, 1.281, -0.052], rightMiddleProximal: [-0.637, 1.277, -0.054], rightMiddleIntermediate: [-0.665, 1.269, -0.055], rightMiddleDistal: [-0.681, 1.258, -0.055] };

const PARENT: Record<string, string> = {
  spine: 'hips', chest: 'spine', upperChest: 'chest', neck: 'upperChest', head: 'neck',
  leftEye: 'head', rightEye: 'head',
};
for (const s of ['left', 'right']) {
  const chain = ['upperChest', 'Shoulder', 'UpperArm', 'LowerArm', 'Hand', 'MiddleProximal', 'MiddleIntermediate', 'MiddleDistal']
    .map((n, i) => (i ? `${s}${n}` : n));
  chain.slice(1).forEach((bone, i) => { PARENT[bone] = chain[i]; });
}

function fakeVrm(rig: HandRig): VRM {
  const rest = Object.fromEntries(Object.entries(rig).map(([bone, p]) => {
    const base = PARENT[bone] ? rig[PARENT[bone]] : [0, 0, 0];
    return [bone, { position: [p[0] - base[0], p[1] - base[1], p[2] - base[2]] }];
  }));
  return {
    meta: { metaVersion: '1' },
    scene: new THREE.Group(),
    humanoid: {
      normalizedRestPose: rest,
      getNormalizedBoneNode: (name: string) => ({ name }),
    },
  } as unknown as VRM;
}

const root = resolve(process.cwd(), 'public/animations');
const found = readdirSync(root, { recursive: true })
  .map((f) => String(f).replaceAll('\\', '/'))
  .filter((f) => f.endsWith('.vrma'))
  .sort();
/** `tripo/` không vào git (mỗi máy một khác) nên đứng ngoài danh sách nợ; chỉ kiểm riêng phần sau lớp chặn. */
const files = found.filter((f) => !f.startsWith('tripo/'));
const external = found.filter((f) => f.startsWith('tripo/'));

const quat = (track: ArmTrack, i: number) => new THREE.Quaternion().fromArray(track.values, i * 4);
/** Sai số do lưu float 32 bit. */
const EPS = 0.5;
/** Góc đổi lớn nhất của một xương tay giữa hai khung khoá (30 khung/giây). */
const MAX_STEP = 40;

/** Vùng cấm: trước thân (cách trục quá 10 cm), giữa hai hông (lệch dưới 8 cm), thấp hơn xương sống 4 cm. */
const inFrontBelowWaist = (at: THREE.Vector3, rig: HandRig) => Math.abs(at.x) < 0.08 && at.y < rig.spine[1] - 0.04 && at.z > 0.1;

/** Vị trí khớp gốc ngón giữa (chỗ chạm) ở khung `i`, trong hệ của model. */
function knuckle(tracks: Tracks, rig: HandRig, side: 'left' | 'right', i: number, frames: number): THREE.Vector3 {
  const s = side === 'left' ? 1 : -1;
  const len = (from: string, to: string) => new THREE.Vector3(...rig[from]).distanceTo(new THREE.Vector3(...rig[to]));
  const q = new THREE.Quaternion();
  for (const bone of ['hips', 'spine', 'chest', 'upperChest', `${side}Shoulder`]) {
    const track = tracks[bone];
    if (track && track.times.length === frames) q.multiply(quat(track, i));
  }
  const at = new THREE.Vector3(...rig[`${side}UpperArm`]);
  for (const [bone, from, to] of [['UpperArm', 'UpperArm', 'LowerArm'], ['LowerArm', 'LowerArm', 'Hand'], ['Hand', 'Hand', 'MiddleProximal']]) {
    q.multiply(quat(tracks[`${side}${bone}`]!, i));
    at.add(new THREE.Vector3(s * len(`${side}${from}`, `${side}${to}`), 0, 0).applyQuaternion(q));
  }
  return at;
}

type Tracks = Record<string, ArmTrack | undefined>;
type Kind = 'khop' | 'buoc' | 'that-lung';
interface Fault { kind: Kind; side: string; time: number; text: string; size: number }

function faults(name: string, tracks: Tracks, rig: HandRig): Fault[] {
  const out: Fault[] = [];
  const flex = CLOSE_HAND_CLIPS.has(name) ? ARM_LIMITS.flexClose : ARM_LIMITS.flex;
  for (const side of ['left', 'right'] as const) {
    const upper = tracks[`${side}UpperArm`];
    const lower = tracks[`${side}LowerArm`];
    const hand = tracks[`${side}Hand`];
    if (!upper || !lower || !hand) continue;
    const see = (kind: Kind, what: string, over: number, value: number, time: number) => {
      if (over > EPS) out.push({ kind, side, time, size: value, text: `${name} ${side} ${time.toFixed(2)}s ${what} ${value.toFixed(0)}` });
    };
    hand.times.forEach((time, i) => {
      const a = wristAngles(side, quat(hand, i));
      see('khop', 'be-ngang', Math.abs(a.side) - ARM_LIMITS.side, a.side, time);
      see('khop', 'gap', Math.abs(a.flex) - flex, a.flex, time);
      see('khop', 'xoan-ban-tay', Math.abs(a.twist) - ARM_LIMITS.handTwist, a.twist, time);
      const at = knuckle(tracks, rig, side, i, hand.times.length);
      see('that-lung', 'truoc-duoi-that-lung', inFrontBelowWaist(at, rig) ? 1 : 0, at.z * 100, time);
    });
    lower.times.forEach((time, i) => {
      const q = quat(lower, i);
      const twist = ((2 * Math.atan2(q.x, q.w) * 180) / Math.PI + 540) % 360 - 180;
      see('khop', 'xoan-cang-tay', Math.abs(twist) - ARM_LIMITS.foreTwist, twist, time);
      see('khop', 'khuyu', elbowAngle(side, q) - ARM_LIMITS.elbow, elbowAngle(side, q), time);
    });
    for (const [label, track] of [['buoc-canh-tay', upper], ['buoc-cang-tay', lower], ['buoc-ban-tay', hand]] as const) {
      for (let i = 1; i < track.times.length; i += 1) {
        const step = (quat(track, i - 1).angleTo(quat(track, i)) * 180) / Math.PI;
        see('buoc', label, step - MAX_STEP, step, track.times[i]);
      }
    }
  }
  return out;
}

/**
 * Lỗi có sẵn TRONG TỆP, nợ của nhánh dựng lại clip (lead/r19-co-tay). Khi trộn nhánh đó danh sách này
 * phải rỗng: mục nào hết lỗi mà còn nằm đây thì bài kiểm cũng đỏ.
 * `khop` lớp chặn sửa được lúc chạy; `buoc` và `that-lung` là nội dung clip, lớp chặn không sửa.
 */
const DEBT: Record<Kind, string> = {
  khop: `greet lyra_apologize lyra_fan_hot lyra_notify lyra_shy_bashful lyra_small_stretch lyra_speak_explain_v2 lyra_tuck_hair run surprised think`,
  buoc: `cheer goodbye greet surprised`,
  'that-lung': `bow shy`,
};

/**
 * Nợ riêng từng thân: tệp sạch trên thân dựng clip, chỉ lệch sau khi đặt lại tay. Khoá là nhãn thân ở `describe.each`.
 * Màn ảo (V-1): giữ điểm chạm đứng yên trước mặt màn trên tay ngắn hoặc dài khác thì cổ tay phải bẻ ngang
 * (0.2.5) hoặc xoắn (Taygeta) quá giới hạn một chút; lớp chặn đưa về lúc chạy (đã xem cận cảnh).
 */
const HOLO_CLIPS = ['open', 'touch', 'swipe', 'point', 'close'].flatMap((n) => [`lyra_holo_${n}`, `lyra_holo_${n}_r`]);
const BODY_KHOP_DEBT: Record<string, readonly string[]> = {
  'Bellatrix 0.2.5': HOLO_CLIPS,
  Taygeta: HOLO_CLIPS,
};

async function load(file: string, rig: HandRig, off: boolean) {
  limiter.off = off;
  const data = readFileSync(resolve(root, file));
  return parseVrmaBuffer(new Uint8Array(data), fakeVrm(rig), `/animations/${file}`);
}

/**
 * Nạp từng tệp có và không qua lớp chặn. `bad`: lỗi còn lại hoặc mới thêm sau lớp chặn; `drift`: chỗ chạm lệch xa
 * nhất; `found`: clip nào có lỗi ngay trong tệp.
 */
async function afterLimiter(list: readonly string[], rig: HandRig) {
  const bad: string[] = [];
  const found: Record<Kind, Set<string>> = { khop: new Set(), buoc: new Set(), 'that-lung': new Set() };
  let drift = { cm: 0, at: '' };
  for (const file of list) {
    const raw = await load(file, rig, true);
    const done = await load(file, rig, false);
    const before = raw.tracks as unknown as Tracks;
    const after = done.tracks as unknown as Tracks;
    const inFile = faults(raw.name, before, rig);
    inFile.forEach((f) => found[f.kind].add(raw.name));
    for (const f of faults(done.name, after, rig)) {
      // Bậc và vùng thắt lưng có sẵn trong tệp thì tính là nợ; lớp chặn không được gây thêm.
      const same = inFile.some((r) => r.kind === f.kind && r.side === f.side && Math.abs(r.time - f.time) < 0.2
        && (f.kind !== 'buoc' || f.size <= r.size + 10));
      if (f.kind === 'khop' || !same) bad.push(f.text);
    }
    for (const side of ['left', 'right'] as const) {
      const hand = before[`${side}Hand`];
      if (!hand || after[`${side}Hand`] === hand || !before[`${side}UpperArm`]) continue;
      hand.times.forEach((time, i) => {
        // Cần khuỷu gập quá mức người mới giữ được chỗ chạm: không với tới, là nợ của clip đó (tuck_hair).
        if ([before, after].some((t) => elbowAngle(side, quat(t[`${side}LowerArm`]!, i)) > ARM_LIMITS.elbow - 1)) return;
        const cm = 100 * knuckle(before, rig, side, i, hand.times.length).distanceTo(knuckle(after, rig, side, i, hand.times.length));
        if (cm > drift.cm) drift = { cm, at: `${raw.name} ${side} ${time.toFixed(2)}s` };
      });
    }
  }
  return { bad, found, drift };
}

describe.each([
  ['thân dựng clip', AUTHORING_RIG],
  ['Bellatrix 0.2.5', BELLATRIX_025],
  ['Taygeta', TAYGETA],
])('giới hạn khớp tay của mọi clip trên %s', (label, rig) => {
  it('lớp chặn đưa mọi khớp về giới hạn, không thêm bậc, chỗ chạm lệch ít; lỗi trong tệp nằm trong danh sách nợ', async () => {
    expect(files.length).toBeGreaterThan(60);
    const { bad, found, drift } = await afterLimiter(files, rig);
    expect(bad).toEqual([]);
    expect(drift.cm, drift.at).toBeLessThan(1.5);
    for (const kind of Object.keys(found) as Kind[]) {
      const debt = new Set([...DEBT[kind].split(/\s+/).filter(Boolean), ...(kind === 'khop' ? BODY_KHOP_DEBT[label] ?? [] : [])]);
      const extra = [...found[kind]].filter((n) => !debt.has(n)).sort();
      expect(extra, `nợ ${kind} chưa khai`).toEqual([]);
    }
  }, 60_000);

  it.skipIf(external.length === 0)('clip ngoài git (nếu máy có): lớp chặn đưa về giới hạn, chỗ chạm lệch ít', async () => {
    const { bad, drift } = await afterLimiter(external, rig);
    expect(bad).toEqual([]);
    expect(drift.cm, drift.at).toBeLessThan(1.5);
  }, 60_000);
});

describe('nợ clip', () => {
  it('mục khai nợ phải còn lỗi trên ít nhất một khung', async () => {
    for (const kind of Object.keys(DEBT) as Kind[]) {
      for (const name of DEBT[kind].split(/\s+/).filter(Boolean)) {
        const file = files.find((f) => f.endsWith(`/${name}.vrma`) || f === `${name}.vrma`)!;
        const hit = await Promise.all([AUTHORING_RIG, BELLATRIX_025, TAYGETA].map(async (rig) => {
          const clip = await load(file, rig, true);
          return faults(clip.name, clip.tracks as unknown as Tracks, rig).some((f) => f.kind === kind);
        }));
        expect(hit.some(Boolean), `${name} (${kind}) đã hết lỗi, xoá khỏi nợ`).toBe(true);
      }
    }
  }, 60_000);

  it('nợ riêng từng thân vẫn còn lỗi trên đúng thân đó, và thân dựng clip không có nợ màn ảo', async () => {
    const rigs: Record<string, HandRig> = { 'Bellatrix 0.2.5': BELLATRIX_025, Taygeta: TAYGETA };
    for (const [label, names] of Object.entries(BODY_KHOP_DEBT)) {
      for (const name of names) {
        const file = files.find((f) => f.endsWith(`/${name}.vrma`))!;
        const onBody = await load(file, rigs[label], true);
        const onRef = await load(file, AUTHORING_RIG, true);
        const khop = (tracks: unknown, rig: HandRig) => faults(name, tracks as Tracks, rig).filter((f) => f.kind === 'khop');
        expect(khop(onBody.tracks, rigs[label]).length, `${name} hết lỗi trên ${label}, xoá khỏi nợ`).toBeGreaterThan(0);
        expect(khop(onRef.tracks, AUTHORING_RIG), `${name} trên thân dựng clip`).toEqual([]);
      }
    }
  }, 60_000);
});

// Tay đang di chuyển không được đi ngang trước ngực: lên tới xương đòn rồi mới đưa vào, hạ ra theo đường ngược lại.
// Vùng ngực tính trên khung tay (không tính thân nghiêng): giữa hai vai, từ trên eo tới khớp ngực trên (phần trên
// ức, chỗ đặt tay, nằm cao hơn), phía trước thân. Tay đứng yên tại chỗ chạm thì không tính. Lướt qua không quá
// 0,12 giây mà cách mặt ngực trên 8 cm thì cho qua.
const CHEST_HALF_WIDTH = 0.12;
const MOVING_M_PER_S = 0.2;
const PASS_SECONDS = 0.12;
const PASS_CLEARANCE_M = 0.08;
/** Mặt trước thân (z, mét) lúc nghỉ, mỗi 2,5 cm từ khớp `spine` lên. Đo trên lưới thân và áo, |x| < 12 cm:
 * Lyra mhjrt12d, Bellatrix 0.2.5, Taygeta v4. Chỉ là số đo, không chép lưới. */
const CHEST_FRONT: Record<string, readonly number[]> = {
  'thân dựng clip': [0.076, 0.096, 0.105, 0.12, 0.138, 0.145, 0.146, 0.139, 0.121, 0.105, 0.079, 0.063],
  'Bellatrix 0.2.5': [0.07, 0.082, 0.085, 0.086, 0.075, 0.071, 0.075, 0.108, 0.111, 0.104, 0.111, 0.111],
  Taygeta: [0.091, 0.074, 0.076, 0.079, 0.081, 0.082, 0.082, 0.082, 0.079, 0.068, 0.053, 0.048],
};
const inFrontOfChest = (at: THREE.Vector3, rig: HandRig) => Math.abs(at.x) < CHEST_HALF_WIDTH
  && at.y > rig.spine[1] + 0.02 && at.y < rig.upperChest[1] && at.z > rig.upperChest[2] + 0.08;
const clearance = (at: THREE.Vector3, rig: HandRig, front: readonly number[]) =>
  at.z - front[Math.min(front.length - 1, Math.max(0, Math.floor((at.y - rig.spine[1]) / 0.025)))];

/** Nợ đường tay: "clip tay" -> [số khung vi phạm, khe nhỏ nhất tới mặt ngực tính bằng cm]. Âm là lún vào lưới nghỉ.
 * Chỉ được bớt: nhiều khung hơn, sát hơn, hoặc clip mới thì đỏ; hết lỗi mà còn nằm đây cũng đỏ. */
const CHEST_DEBT: Record<string, Record<string, readonly [number, number]>> = {
  'thân dựng clip': {
    'lyra_fix_sleeve left': [22, 15.3],
    'lyra_fix_sleeve right': [20, 19.7],
    'lyra_idle_hum left': [12, 12.4],
    'lyra_idle_hum right': [10, 13.8],
    'lyra_idle_check_hand right': [3, 7.8],
    'lyra_idle_sad right': [3, 6.5],
    'lyra_laugh left': [20, 6],
    'lyra_rain_catch left': [4, 18.3],
    'lyra_rain_catch right': [4, 16.8],
    'lyra_sad_comfort left': [12, 6.8],
    'lyra_shy_bashful right': [4, 13.5],
    'lyra_sleepy_idle left': [19, 9.7],
    'lyra_startle right': [1, 4.7],
    'lyra_warm_hands left': [18, 13.1],
    'lyra_warm_hands right': [19, 11.4],
  },
  'Bellatrix 0.2.5': {
    'lyra_fix_sleeve left': [19, 13.9],
    'lyra_fix_sleeve right': [20, 17.6],
    'lyra_idle_hum left': [11, 11.2],
    'lyra_idle_hum right': [9, 11.2],
    'lyra_idle_sad right': [26, 3.5],
    'lyra_laugh left': [15, 8.9],
    'lyra_rain_catch left': [4, 9.4],
    'lyra_rain_catch right': [8, 7.4],
    'lyra_sad_comfort left': [11, 11.6],
    'lyra_shy_bashful left': [12, 6.6],
    'lyra_shy_bashful right': [13, 6.1],
    'lyra_sleepy_idle left': [22, 10.2],
    'lyra_warm_hands left': [8, 10.9],
    'lyra_warm_hands right': [24, 9.4],
  },
  'Taygeta': {
    'lyra_fix_sleeve left': [22, 19.6],
    'lyra_fix_sleeve right': [20, 22.8],
    'lyra_idle_hum left': [13, 17.2],
    'lyra_idle_hum right': [10, 16.7],
    'lyra_idle_sad right': [5, 8.4],
    'lyra_laugh left': [12, 9.3],
    'lyra_sad_comfort left': [14, 14.9],
    'lyra_sleepy_idle left': [18, 10.8],
    'lyra_warm_hands left': [18, 16.9],
    'lyra_warm_hands right': [20, 14.7],
  },
};

describe.each([
  ['thân dựng clip', AUTHORING_RIG],
  ['Bellatrix 0.2.5', BELLATRIX_025],
  ['Taygeta', TAYGETA],
])('tay không đi trước ngực trên %s', (label, rig) => {
  it('không có clip mới và không clip nào xấu hơn số nợ đã đo', async () => {
    const found: Record<string, [number, number, number, string]> = {};
    for (const file of files) {
      const clip = await load(file, rig, false);
      const tracks = clip.tracks as unknown as Tracks;
      for (const side of ['left', 'right'] as const) {
        const hand = tracks[`${side}Hand`];
        if (!hand || !tracks[`${side}UpperArm`] || !tracks[`${side}LowerArm`]) continue;
        const runs: { from: number; to: number; frames: number; gap: number }[] = [];
        let last = knuckle(tracks, rig, side, 0, hand.times.length);
        let previous = -2;
        for (let i = 1; i < hand.times.length; i += 1) {
          const at = knuckle(tracks, rig, side, i, hand.times.length);
          const speed = at.distanceTo(last) / Math.max(1e-3, hand.times[i] - hand.times[i - 1]);
          last = at;
          if (speed <= MOVING_M_PER_S || !inFrontOfChest(at, rig)) continue;
          if (previous !== i - 1) runs.push({ from: hand.times[i - 1], to: hand.times[i], frames: 0, gap: Infinity });
          const run = runs[runs.length - 1];
          run.to = hand.times[i];
          run.frames += 1;
          run.gap = Math.min(run.gap, clearance(at, rig, CHEST_FRONT[label]));
          previous = i;
        }
        const bad = runs.filter((r) => r.to - r.from > PASS_SECONDS + 1e-3 || r.gap <= PASS_CLEARANCE_M);
        if (!bad.length) continue;
        found[`${clip.name} ${side}`] = [
          bad.reduce((n, r) => n + r.frames, 0),
          Math.round(Math.min(...bad.map((r) => r.gap)) * 1000) / 10,
          Math.max(...bad.map((r) => r.frames)),
          bad.map((r) => `${r.from.toFixed(2)}-${r.to.toFixed(2)}`).join(' '),
        ];
      }
    }
    if (process.env.CHEST_REPORT) process.stdout.write(`CHEST ${JSON.stringify([label, found])}\n`);
    const debt = CHEST_DEBT[label] ?? {};
    const worse = Object.entries(found).filter(([key, [frames, gap]]) => !debt[key] || frames > debt[key][0] || gap < debt[key][1] - 0.5)
      .map(([key, [frames, gap, , times]]) => `${key}: ${frames} khung, khe ${gap} cm, ${times} (nợ ${JSON.stringify(debt[key] ?? 'chưa có')})`);
    expect(worse, 'xấu hơn số nợ hoặc clip mới').toEqual([]);
    expect(Object.keys(debt).filter((key) => !found[key]), 'đã hết lỗi, xoá khỏi nợ').toEqual([]);
  }, 60_000);
});

// idle_hum và fix_sleeve: tay nằm trong bề ngang thân thì không được thấp hơn mép trên thắt lưng.
const BELT_TOP: Record<string, number> = { 'thân dựng clip': 1.03, 'Bellatrix 0.2.5': 1.05, Taygeta: 1.05 };
describe.each([
  ['thân dựng clip', AUTHORING_RIG],
  ['Bellatrix 0.2.5', BELLATRIX_025],
  ['Taygeta', TAYGETA],
])('tay trên thắt lưng trên %s', (label, rig) => {
  it.each(['lyra_idle_hum', 'lyra_fix_sleeve'])('%s', async (name) => {
    const clip = await load(`lyra/${name}.vrma`, rig, false);
    const tracks = clip.tracks as unknown as Tracks;
    const low: string[] = [];
    for (const side of ['left', 'right'] as const) {
      const hand = tracks[`${side}Hand`]!;
      for (let i = 0; i < hand.times.length; i += 1) {
        const at = knuckle(tracks, rig, side, i, hand.times.length);
        if (Math.abs(at.x) < 0.12 && at.z > 0.05 && at.y < BELT_TOP[label]) low.push(`${side} ${hand.times[i].toFixed(2)} s y=${at.y.toFixed(3)}`);
      }
    }
    expect(low).toEqual([]);
  });
});
