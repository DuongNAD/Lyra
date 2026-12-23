import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { describe, expect, it } from 'vitest';
import { buildBodyShell, clearArmsFromShell, measureBodyShell } from '../../src/utils/avatarArmClearance';
import { AUTHORING_RIG } from '../../src/utils/avatarHandRetarget';

const at = (name: string) => new THREE.Vector3(...(AUTHORING_RIG[name] as [number, number, number]));
const X = new THREE.Vector3(-1, 0, 0);
const axisZ = at('upperChest').z;
const SLEEVE = 0.04;

/** Tay phải có khuỷu sát sườn, cổ tay đưa ra trước ngực; hai khung cách nhau 0,5 giây. */
function arm(wristZ: number) {
  const shoulder = at('rightUpperArm');
  const a = at('rightLowerArm').distanceTo(shoulder);
  const b = at('rightHand').distanceTo(at('rightLowerArm'));
  const elbow = shoulder.clone().add(new THREE.Vector3(-0.05, -1, 0.1).setLength(a));
  const wrist = elbow.clone().add(new THREE.Vector3(0.6, 0.55, wristZ).setLength(b));
  const upper = new THREE.Quaternion().setFromUnitVectors(X, elbow.clone().sub(shoulder).normalize());
  const lower = new THREE.Quaternion().setFromUnitVectors(X, wrist.clone().sub(elbow).normalize().applyQuaternion(upper.clone().invert()));
  const track = (q: THREE.Quaternion) => ({ times: [0, 0.5], values: [...q.toArray(), ...q.toArray()] });
  return { rightUpperArm: track(upper), rightLowerArm: track(lower), rightHand: track(new THREE.Quaternion()) };
}

/** Cổ tay, hướng bàn tay và các điểm dọc cẳng tay của khung đầu. */
function read(tracks: ReturnType<typeof arm>) {
  const q = (name: keyof typeof tracks) => new THREE.Quaternion().fromArray(tracks[name].values);
  const upper = q('rightUpperArm');
  const world = upper.clone().multiply(q('rightLowerArm'));
  const elbow = new THREE.Vector3(-at('rightLowerArm').distanceTo(at('rightUpperArm')), 0, 0).applyQuaternion(upper).add(at('rightUpperArm'));
  const wrist = new THREE.Vector3(-at('rightHand').distanceTo(at('rightLowerArm')), 0, 0).applyQuaternion(world).add(elbow);
  const points = [0.3, 0.5, 0.7, 0.9].map((t) => elbow.clone().lerp(wrist, t));
  return { elbow, wrist, hand: world.multiply(q('rightHand')), points };
}

/** Thân trụ bán kính `radius`, dày đỉnh. */
function body(radius: number) {
  const out: [number, number, number][] = [];
  for (let y = at('hips').y; y < at('neck').y; y += 0.008) {
    for (let deg = -90; deg <= 90; deg += 3) {
      const a = (deg * Math.PI) / 180;
      out.push([radius * Math.sin(a), y, axisZ + radius * Math.cos(a)]);
    }
  }
  return out;
}
const sleeve: [number, number][] = [0.1, 0.35, 0.6, 0.85].map((t) => [t, SLEEVE]);
const shellOf = (radius: number) => buildBodyShell(body(radius), sleeve, axisZ, at('hips').y);
const deepest = (tracks: ReturnType<typeof arm>, radius: number) =>
  Math.max(0, ...read(tracks).points.map((p) => radius + SLEEVE - Math.hypot(p.x, p.z - axisZ)));

describe('clearArmsFromShell', () => {
  it('cẳng tay chui vào áo thì xoay khuỷu ra ngoài, cổ tay và hướng bàn tay đứng yên', () => {
    const tracks = arm(0.55);
    const radius = 0.13;
    expect(deepest(tracks, radius)).toBeGreaterThan(0.02);
    const out = clearArmsFromShell(tracks, AUTHORING_RIG, shellOf(radius)) as ReturnType<typeof arm>;
    expect(deepest(out, radius)).toBeLessThan(deepest(tracks, radius) - 0.015);
    expect(read(out).wrist.distanceTo(read(tracks).wrist)).toBeLessThan(0.001);
    expect(read(out).hand.angleTo(read(tracks).hand)).toBeLessThan(0.01);
    expect(read(out).elbow.z).toBeGreaterThan(at('rightUpperArm').z - 0.09);
  });

  it('không chui thì trả đúng dữ liệu cũ', () => {
    const tracks = arm(0.55);
    expect(clearArmsFromShell(tracks, AUTHORING_RIG, shellOf(0.03))).toBe(tracks);
  });

  it('bản VRM 0.x cho cùng một tư thế đã lật trục', () => {
    const flip = (t: ReturnType<typeof arm>) => Object.fromEntries(Object.entries(t).map(([k, v]) =>
      [k, { times: v.times, values: v.values.map((n, i) => (i % 2 === 0 ? -n : n)) }]));
    const shell = shellOf(0.13);
    const want = flip(clearArmsFromShell(arm(0.55), AUTHORING_RIG, shell) as ReturnType<typeof arm>);
    const got = clearArmsFromShell(flip(arm(0.55)), AUTHORING_RIG, shell, { vrm0: true });
    got.rightUpperArm!.values.forEach((v, i) => expect(v).toBeCloseTo(want.rightUpperArm.values[i], 6));
  });
});

describe('measureBodyShell', () => {
  it('đọc vỏ thân và độ dày tay áo từ lưới có da, nhớ theo model', () => {
    const names = ['hips', 'upperChest', 'rightLowerArm', 'rightHand', 'leftLowerArm', 'leftHand'];
    const nodes = Object.fromEntries(names.map((n) => [n, new THREE.Object3D()]));
    const jacket = new THREE.Object3D();
    jacket.parent = nodes.upperChest;
    const bones = [...names.map((n) => nodes[n]), jacket];
    const inverses = [...names.map(at), at('upperChest')]
      .map((p) => ({ elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -p.x, -p.y, -p.z, 1] }));
    const mid = at('rightLowerArm').lerp(at('rightHand'), 0.5);
    // Một đỉnh vạt áo theo xương lò xo và một đỉnh tay áo cách trục cẳng tay 4 cm.
    const vertices = [[0, at('upperChest').y, axisZ + 0.15, bones.length - 1], [mid.x, mid.y + 0.04, mid.z, 2]];
    const attribute = (pick: (i: number, c: number) => number) => ({
      count: vertices.length, getX: (i: number) => pick(i, 0), getY: (i: number) => pick(i, 1), getZ: (i: number) => pick(i, 2), getComponent: pick,
    });
    const mesh = {
      isSkinnedMesh: true,
      bindMatrix: { elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
      skeleton: { bones, boneInverses: inverses },
      geometry: { attributes: {
        position: attribute((i, c) => vertices[i][c]),
        skinIndex: attribute((i, c) => (c === 0 ? vertices[i][3] : 0)),
        skinWeight: attribute((_, c) => (c === 0 ? 1 : 0)),
      } },
    };
    const vrm = {
      meta: { metaVersion: '1' },
      scene: { traverse: (f: (o: unknown) => void) => [mesh, {}].forEach(f) },
      humanoid: { getRawBoneNode: (n: string) => nodes[n] },
    } as unknown as VRM;
    const shell = measureBodyShell(vrm, AUTHORING_RIG)!;
    expect(Math.max(...shell.radius)).toBeCloseTo(0.15, 3);
    expect(shell.sleeve[2]).toBeCloseTo(0.04, 3);
    expect(measureBodyShell(vrm, AUTHORING_RIG)).toBe(shell);
    expect(measureBodyShell({ scene: new THREE.Group() } as unknown as VRM, AUTHORING_RIG)).toBeNull();
  });
});
