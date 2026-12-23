import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  AUTHORED_ON_REFERENCE,
  AUTHORING_RIG,
  buildHandRig,
  readVrmaRig,
  retargetHandsToBody,
  type HandRig,
} from '../../src/utils/avatarHandRetarget';
import type { RetargetedClip } from '../../src/composables/mixamoRetarget';

type Tracks = Record<string, { times: number[]; values: number[] }>;

const quat = (x: number, y: number, z: number) => {
  // Euler XYZ ghép từ ba quay quanh trục.
  const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), x);
  q.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), y));
  return q.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), z));
};

function clip(rotations: Record<string, [number, number, number][]>): RetargetedClip {
  const tracks: Tracks = {};
  for (const [bone, keys] of Object.entries(rotations)) {
    tracks[bone] = {
      times: keys.map((_, i) => i),
      values: keys.flatMap((k) => {
        const q = quat(...k);
        return [q.x, q.y, q.z, q.w];
      }),
    };
  }
  return { name: 'thu', duration: 1, tracks } as unknown as RetargetedClip;
}

/** Tay phải đưa lên miệng trên thân chuẩn. */
const toMouth = () => clip({
  head: [[0, 0, 0], [0, 0, 0]],
  rightUpperArm: [[0, 0, 1.4], [-0.35, 0, 1.3]],
  rightLowerArm: [[0, 0.1, 0], [0, 2.45, 0]],
  rightHand: [[0, 0, 0], [0, 0, 0]],
  leftUpperArm: [[0, 0, -1.48], [0, 0, -1.48]],
  leftLowerArm: [[0, -0.1, 0], [0, -0.1, 0]],
  leftHand: [[0, 0, 0], [0, 0, 0]],
});

const scaled = (change: Partial<Record<string, [number, number, number]>>): HandRig => ({ ...AUTHORING_RIG, ...change });

/** Thân vai thấp hơn đầu 13 cm, tay ngắn hơn. */
const LOW = (() => {
  const rig: Record<string, [number, number, number]> = {};
  for (const [name, p] of Object.entries(AUTHORING_RIG)) {
    const arm = /Arm|Hand|Middle|Index|Shoulder/.test(name);
    rig[name] = [arm ? p[0] * 0.93 : p[0], arm ? p[1] - 0.045 : p[1], p[2]];
  }
  return rig;
})();

/** Vị trí khớp gốc ngón giữa phải ở khung khoá `i`, tính lại độc lập. */
function knuckle(rig: HandRig, c: RetargetedClip, i: number): THREE.Vector3 {
  const tracks = c.tracks as unknown as Tracks;
  const q = (bone: string) => {
    const v = tracks[bone]?.values;
    return v ? new THREE.Quaternion().fromArray(v, i * 4) : new THREE.Quaternion();
  };
  const chain = ['hips', 'spine', 'chest', 'upperChest', 'rightShoulder', 'rightUpperArm', 'rightLowerArm', 'rightHand', 'rightMiddleProximal'];
  const world = q(chain[0]);
  const at = new THREE.Vector3(...(rig.hips as [number, number, number]));
  for (let k = 1; k < chain.length; k += 1) {
    const step = new THREE.Vector3(...(rig[chain[k]] as [number, number, number]))
      .sub(new THREE.Vector3(...(rig[chain[k - 1]] as [number, number, number])));
    at.add(step.applyQuaternion(world));
    world.multiply(q(chain[k]));
  }
  return at;
}

describe('avatarHandRetarget', () => {
  it('trả nguyên clip trên thân chuẩn, thiếu xương, hoặc không có track', () => {
    const c = toMouth();
    expect(retargetHandsToBody(c, AUTHORING_RIG, { hangAngle: 0.3 })).toBe(c);
    expect(retargetHandsToBody(c, { hips: [0, 1, 0] })).toBe(c);
    const empty = clip({});
    expect(retargetHandsToBody(empty, LOW)).toBe(empty);
  });

  it('nâng tay lên đúng mặt của thân thấp vai, giữ track không liên quan', () => {
    const c = toMouth();
    const out = retargetHandsToBody(c, LOW);
    expect(out).not.toBe(c);
    const wanted = knuckle(AUTHORING_RIG, c, 1);
    const before = knuckle(LOW, c, 1).distanceTo(wanted);
    const after = knuckle(LOW, out, 1).distanceTo(wanted);
    expect(before).toBeGreaterThan(0.03);
    expect(after).toBeLessThan(0.015);
    const tracks = out.tracks as unknown as Tracks;
    expect(tracks.head).toBe((c.tracks as unknown as Tracks).head);
    expect(tracks.rightUpperArm.values.every(Number.isFinite)).toBe(true);
    // Tay trái buông, không chạm đầu hay ngực: không đổi khi không có góc an toàn.
    expect(tracks.leftUpperArm).toBe((c.tracks as unknown as Tracks).leftUpperArm);
  });

  it('mở tay đang buông tới góc an toàn của thân đích, không khép thêm', () => {
    const c = toMouth();
    const open = retargetHandsToBody(c, LOW, { hangAngle: 0.3 });
    const values = (open.tracks as unknown as Tracks).leftUpperArm.values;
    const arm = new THREE.Vector3(1, 0, 0).applyQuaternion(new THREE.Quaternion().fromArray(values, 0));
    expect(Math.atan2(arm.x, -arm.y)).toBeGreaterThan(0.22);
    const shut = retargetHandsToBody(c, LOW, { hangAngle: 0.01 });
    expect((shut.tracks as unknown as Tracks).leftUpperArm).toBe((c.tracks as unknown as Tracks).leftUpperArm);
  });

  it('kẹp khi ngoài tầm với và khi tay duỗi thẳng, không sinh NaN', () => {
    const stub = scaled({
      rightLowerArm: [-0.17, 1.2, -0.042], rightHand: [-0.22, 1.2, -0.042],
      rightMiddleProximal: [-0.25, 1.2, -0.042],
    });
    const straight = clip({
      rightUpperArm: [[0, -1.45, 0.5], [0, -1.45, 0.5]],
      rightLowerArm: [[0, 0, 0], [0, 0, 0]],
    });
    for (const c of [toMouth(), straight]) {
      const out = retargetHandsToBody(c, stub);
      for (const t of Object.values(out.tracks as unknown as Tracks)) expect(t.values.every(Number.isFinite)).toBe(true);
    }
  });

  it('gập được khi tay thẳng chỉ về phía trước (trục phụ)', () => {
    const forward = clip({ rightUpperArm: [[0, -Math.PI / 2, 0]], rightLowerArm: [[0, 0, 0]] });
    const out = retargetHandsToBody(forward, LOW, { source: scaled({ head: [0, 1.36, 0.4] }) });
    for (const t of Object.values(out.tracks as unknown as Tracks)) expect(t.values.every(Number.isFinite)).toBe(true);
  });

  it('đặt tay theo ngực và chạy được trên thân thiếu mắt, vai, upperChest', () => {
    const bare: Record<string, [number, number, number]> = { ...(LOW as Record<string, [number, number, number]>) };
    for (const name of ['leftEye', 'rightEye', 'upperChest', 'rightShoulder', 'leftShoulder']) delete bare[name];
    const hug = clip({
      rightUpperArm: [[-0.35, 0, 1.3]],
      rightLowerArm: [[0, 2.1, 0]],
      rightHand: [[0, 0, 0]],
    });
    const out = retargetHandsToBody(hug, bare);
    expect(out).not.toBe(hug);
    delete bare.chest;
    expect(retargetHandsToBody(hug, bare)).toBeDefined();
  });

  it('VRM 0.x cho cùng kết quả sau khi lật X/Z', () => {
    const c = toMouth();
    const flipped = JSON.parse(JSON.stringify(c)) as RetargetedClip;
    for (const t of Object.values(flipped.tracks as unknown as Tracks)) {
      t.values = t.values.map((v, i) => (i % 2 === 0 ? -v : v));
    }
    const a = retargetHandsToBody(c, LOW).tracks as unknown as Tracks;
    const b = retargetHandsToBody(flipped, LOW, { vrm0: true }).tracks as unknown as Tracks;
    b.rightLowerArm.values.forEach((v, i) => expect(v).toBeCloseTo((i % 2 === 0 ? -1 : 1) * a.rightLowerArm.values[i], 5));
  });

  it('nội suy các track có mốc thời gian khác nhau', () => {
    const c = toMouth();
    (c.tracks as unknown as Tracks).head = { times: [0, 0.5], values: [0, 0, 0, 1, 0, 0.1, 0, 0.995] };
    const out = retargetHandsToBody(c, LOW).tracks as unknown as Tracks;
    expect(out.rightUpperArm.times).toEqual([0, 0.5, 1]);
    expect(out.rightUpperArm.values).toHaveLength(12);
  });

  it('dựng khung từ vị trí cục bộ, lật cho VRM 0.x', () => {
    expect(buildHandRig({})).toBeNull();
    const rest = { hips: { position: [0, 1, 0] }, spine: { position: [0, 0.1, 0.02] }, neck: { position: [0.01, 0.2, 0] } };
    expect(buildHandRig(rest)!.neck).toEqual([0.01, 1.3, 0.02]);
    expect(buildHandRig(rest, true)!.neck[0]).toBeCloseTo(-0.01);
  });

  it('không đổi gì trên thân dựng clip kể cả khi khung nguồn khác, hoặc khi nguồn thiếu xương', () => {
    const c = toMouth();
    expect(retargetHandsToBody(c, AUTHORING_RIG, { source: LOW, hangAngle: 0.4 })).toBe(c);
    expect(retargetHandsToBody(c, LOW, { source: { hips: [0, 1, 0] } })).toBe(c);
  });

  it('đọc khung trong tệp vrma, cộng dồn quay và tỉ lệ của nút cha', () => {
    const json = {
      nodes: [
        { children: [1], rotation: [0, 1, 0, 0], scale: [2, 2, 2] },
        { translation: [0.1, 0.5, 0] },
        {},
      ],
      extensions: { VRMC_vrm_animation: { humanoid: { humanBones: { hips: { node: 1 }, spine: { node: 2 } } } } },
    };
    const rig = readVrmaRig(json)!;
    expect(rig.hips[0]).toBeCloseTo(-0.2);
    expect(rig.hips[1]).toBeCloseTo(1);
    expect(rig.spine).toEqual([0, 0, 0]);
    expect(readVrmaRig(undefined)).toBeNull();
    expect(readVrmaRig({ nodes: [] })).toBeNull();
    json.extensions.VRMC_vrm_animation.humanoid.humanBones.hips.node = 2;
    expect(readVrmaRig(json)).toBeNull();
    json.extensions.VRMC_vrm_animation.humanoid.humanBones.hips.node = 9;
    expect(readVrmaRig(json)).toBeNull();
  });

  it('danh sách clip dựng trên thân chuẩn đều có tệp trong repo', () => {
    expect(AUTHORED_ON_REFERENCE.has('lyra_chuckle')).toBe(true);
    expect(AUTHORED_ON_REFERENCE.has('lyra_nod_yes')).toBe(false);
    for (const name of AUTHORED_ON_REFERENCE) {
      expect(existsSync(resolve(process.cwd(), 'public/animations/lyra', `${name}.vrma`)), name).toBe(true);
    }
  });

  /** Vị trí một chuỗi xương ở khung khoá 0, tính lại độc lập. */
  function place(rig: HandRig, c: RetargetedClip, chain: string[], key = 0): THREE.Vector3 {
    const tracks = c.tracks as unknown as Tracks;
    const world = new THREE.Quaternion();
    const at = new THREE.Vector3(...(rig.hips as [number, number, number]));
    let last = 'hips';
    for (const bone of ['spine', 'chest', 'upperChest', ...chain]) {
      const step = new THREE.Vector3(...(rig[bone] as [number, number, number]))
        .sub(new THREE.Vector3(...(rig[last] as [number, number, number])));
      at.add(step.applyQuaternion(world));
      const v = tracks[bone]?.values;
      if (v) world.multiply(new THREE.Quaternion().fromArray(v, key * 4));
      last = bone;
    }
    return at;
  }
  const arm = (s: string, ...rest: string[]) => ['Shoulder', 'UpperArm', 'LowerArm', 'Hand', ...rest].map((n) => `${s}${n}`);
  const palm = (rig: HandRig, c: RetargetedClip, s: string) =>
    place(rig, c, arm(s)).lerp(place(rig, c, arm(s, 'MiddleProximal')), 0.6);

  it('hai lòng bàn tay chắp trước ngực: khoảng hở trên thân khác giữ nguyên dưới 4 mm', () => {
    // Giải ngược tư thế chắp tay trên khung chuẩn: khuỷu ra ngoài, hai lòng bàn tay sát nhau trước ngực.
    const key = (side: 1 | -1) => {
      const s = side === 1 ? 'left' : 'right';
      const shoulder = new THREE.Vector3(...(AUTHORING_RIG[`${s}UpperArm`] as [number, number, number]));
      const axis = new THREE.Vector3(side, 0, 0);
      const elbow = new THREE.Vector3(side * 0.17, 1.13, 0.06);
      const wrist = new THREE.Vector3(side * 0.012, 1.21, 0.2);
      const u = new THREE.Quaternion().setFromUnitVectors(axis, elbow.clone().sub(shoulder).normalize());
      const l = new THREE.Quaternion().setFromUnitVectors(axis, wrist.clone().sub(elbow).normalize().applyQuaternion(u.clone().invert()));
      const h = new THREE.Quaternion().setFromUnitVectors(axis, new THREE.Vector3(0, 1, 0.1).normalize().applyQuaternion(u.clone().multiply(l).invert()));
      return { [`${s}UpperArm`]: u, [`${s}LowerArm`]: l, [`${s}Hand`]: h };
    };
    const tracks = Object.fromEntries(Object.entries({ ...key(1), ...key(-1) })
      .map(([bone, q]) => [bone, { times: [0], values: q.toArray() }]));
    const pray = { name: 'thu', duration: 1, tracks } as unknown as RetargetedClip;
    const gap = (rig: HandRig, c: RetargetedClip) => palm(rig, c, 'left').sub(palm(rig, c, 'right'));
    const wanted = gap(AUTHORING_RIG, pray);
    expect(wanted.length()).toBeLessThan(0.04);
    // Thân vai rộng hơn: giữ nguyên góc khớp thì hai tay tách ra.
    const wide: HandRig = Object.fromEntries(Object.entries(LOW).map(([bone, p]) =>
      [bone, [p[0] + (bone.startsWith('left') ? 0.02 : bone.startsWith('right') ? -0.02 : 0), p[1], p[2]]]));
    expect(gap(wide, pray).distanceTo(wanted)).toBeGreaterThan(0.02);
    expect(gap(wide, retargetHandsToBody(pray, wide)).distanceTo(wanted)).toBeLessThan(0.004);
  });

  it('bàn tay đỡ khuỷu tay kia: tay trên đổi chỗ theo thân thì bàn tay đỡ đi theo, lệch dưới 6 mm', () => {
    // Tay phải chống cằm, lòng bàn tay trái ngửa đỡ dưới khuỷu phải (giải ngược trên khung chuẩn).
    const key = (side: 1 | -1, elbowAt: [number, number, number], wristAt: [number, number, number]) => {
      const s = side === 1 ? 'left' : 'right';
      const shoulder = new THREE.Vector3(...(AUTHORING_RIG[`${s}UpperArm`] as [number, number, number]));
      const axis = new THREE.Vector3(side, 0, 0);
      const elbow = new THREE.Vector3(...elbowAt);
      const u = new THREE.Quaternion().setFromUnitVectors(axis, elbow.clone().sub(shoulder).normalize());
      const l = new THREE.Quaternion().setFromUnitVectors(axis, new THREE.Vector3(...wristAt).sub(elbow).normalize().applyQuaternion(u.clone().invert()));
      return { [`${s}UpperArm`]: u, [`${s}LowerArm`]: l };
    };
    const tracks = Object.fromEntries(Object.entries({
      ...key(-1, [-0.08, 1.12, 0.13], [-0.03, 1.33, 0.09]),
      ...key(1, [0.17, 1.09, 0.05], [-0.05, 1.07, 0.16]),
    }).map(([bone, q]) => [bone, { times: [0], values: q.toArray() }]));
    const think = { name: 'thu', duration: 1, tracks } as unknown as RetargetedClip;
    const gap = (rig: HandRig, c: RetargetedClip) => palm(rig, c, 'left').sub(place(rig, c, arm('right').slice(0, -1)));
    const wanted = gap(AUTHORING_RIG, think);
    expect(wanted.length()).toBeLessThan(0.11);
    const held = retargetHandsToBody(think, LOW);
    expect(gap(LOW, held).distanceTo(wanted)).toBeLessThan(0.006);
  });

  it('ngón trỏ duỗi là điểm chạm: đầu ngón về đúng chỗ trên mặt của thân thấp vai', () => {
    const c = toMouth();
    const tracks = c.tracks as unknown as Tracks;
    // Gập cả ba đốt ngón giữa để chỉ còn ngón trỏ duỗi ra.
    for (const bone of ['rightMiddleProximal', 'rightMiddleIntermediate', 'rightMiddleDistal']) {
      const q = quat(0, 0, -1.6).toArray();
      tracks[bone] = { times: [0, 1], values: [...q, ...q] };
    }
    const chain = arm('right', 'IndexProximal', 'IndexIntermediate', 'IndexDistal');
    const tip = (rig: HandRig, x: RetargetedClip) => {
      const end = place(rig, x, chain, 1);
      return end.clone().add(end).sub(place(rig, x, chain.slice(0, -1), 1));
    };
    const wanted = tip(AUTHORING_RIG, c);
    expect(tip(LOW, c).distanceTo(wanted)).toBeGreaterThan(0.02);
    expect(tip(LOW, retargetHandsToBody(c, LOW)).distanceTo(wanted)).toBeLessThan(0.01);
  });
});

describe('ngón trỏ của clip màn ảo', () => {
  /** Thân có ngón trỏ cúi sẵn lúc nghỉ ở hai đốt ngoài (kiểu Taygeta). */
  const bent: HandRig = {
    ...AUTHORING_RIG,
    rightUpperArm: [-0.115, 1.281, -0.052],
    rightIndexIntermediate: [-0.686, 1.324, -0.015],
    rightIndexDistal: [-0.708, 1.315, -0.015],
  };
  const bones = ['rightIndexProximal', 'rightIndexIntermediate', 'rightIndexDistal'];
  const authored = clip({
    rightUpperArm: [[0, 0.3, 1.2]], rightLowerArm: [[0, 0.8, 0]], rightHand: [[0.1, 0, 0]],
    rightIndexProximal: [[0, 0.1, 0.05]], rightIndexIntermediate: [[0, 0, 0.07]], rightIndexDistal: [[0, 0, 0.03]],
  });

  /** Hướng của hai đốt đo được trong hệ bàn tay. */
  function segments(c: RetargetedClip, rig: HandRig) {
    const world = new THREE.Quaternion();
    return [0, 1].map((i) => {
      world.multiply(new THREE.Quaternion().fromArray((c.tracks as unknown as Tracks)[bones[i]].values));
      const [a, b] = [rig[bones[i]], rig[bones[i + 1]]];
      return new THREE.Vector3(b[0] - a[0], b[1] - a[1], b[2] - a[2]).normalize().applyQuaternion(world);
    });
  }

  it('chỉ hướng y như trên thân dựng clip', () => {
    const want = segments(authored, AUTHORING_RIG);
    const got = segments(retargetHandsToBody({ ...authored, name: 'lyra_holo_point_r' }, bent), bent);
    want.forEach((dir, i) => expect(THREE.MathUtils.radToDeg(dir.angleTo(got[i]))).toBeLessThan(0.1));
  });

  it('clip khác giữ nguyên góc ngón', () => {
    const out = retargetHandsToBody({ ...authored, name: 'lyra_wave_hello' }, bent);
    expect((out.tracks as unknown as Tracks).rightIndexIntermediate).toBe((authored.tracks as unknown as Tracks).rightIndexIntermediate);
  });
});
