import { describe, expect, it, vi } from 'vitest';
import { Object3D, PerspectiveCamera, Quaternion, Scene, Vector3 } from 'three';
import {
  KICK_AT_S,
  KICK_S,
  NAPE_BACK,
  SCRUFF_MAX_RAD,
  SEGMENTS,
  FALL_SPRING_SPEED,
  followSprings,
  GRAVITY_MS2,
  lockPhase,
  WIGGLE_EVERY_S,
  createPendulum,
  createScruff,
  footWorld,
  kickAmount,
  stepPendulum,
  type ScruffPointer,
} from '../../src/utils/avatarScruff';

const CAMERA_Y = 1.05;
const viewOf = (aspect: number) => {
  const height = 2 * 5.8 * Math.tan((15 * Math.PI) / 180);
  return { width: height * aspect, height };
};

/** Khung xương tối giản (mét), đủ cho mọi xương lớp xách gáy chạm tới. */
function makeRig(scale: number, width: number, height: number) {
  const scene = new Scene();
  const root = new Object3D();
  root.scale.setScalar(scale);
  scene.add(root);
  const model = new Object3D();
  root.add(model);
  const nodes = new Map<string, Object3D>();
  const add = (name: string, parent: Object3D, x: number, y: number, z = 0) => {
    const node = new Object3D();
    node.position.set(x, y, z);
    parent.add(node);
    nodes.set(name, node);
    return node;
  };
  const hips = add('hips', model, 0, 0.9);
  const spine = add('spine', hips, 0, 0.1);
  const chest = add('chest', spine, 0, 0.15);
  const neck = add('neck', chest, 0, 0.22);
  add('head', neck, 0, 0.1);
  for (const [side, s] of [['left', 1], ['right', -1]] as const) {
    const shoulder = add(`${side}Shoulder`, chest, 0.04 * s, 0.17);
    const upper = add(`${side}UpperArm`, shoulder, 0.1 * s, 0);
    const lower = add(`${side}LowerArm`, upper, 0.24 * s, 0);
    const hand = add(`${side}Hand`, lower, 0.22 * s, 0);
    for (const finger of ['Thumb', 'Index', 'Middle', 'Ring', 'Little']) {
      const proximal = add(`${side}${finger}Proximal`, hand, 0.07 * s, 0);
      add(`${side}${finger}Distal`, proximal, 0.03 * s, 0);
    }
    const thigh = add(`${side}UpperLeg`, hips, 0.09 * s, -0.05);
    const shin = add(`${side}LowerLeg`, thigh, 0, -0.4);
    const foot = add(`${side}Foot`, shin, 0, -0.4);
    add(`${side}Toes`, foot, 0, -0.06, 0.1);
  }
  const camera = new PerspectiveCamera(30, width / height, 0.1, 100);
  camera.position.set(0, CAMERA_Y, 5.8);
  camera.lookAt(0, 1, 0);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();

  const values = new Map<string, number>();
  const expressions = new Set(['surprised', 'oh', 'blink']);
  const springReset = vi.fn();
  const vrm = {
    scene: model,
    humanoid: { getNormalizedBoneNode: (name: string) => nodes.get(name) ?? null },
    expressionManager: {
      setValue: (name: string, value: number) => void values.set(name, value),
      getValue: (name: string) => values.get(name) ?? 0,
      getExpression: (name: string) => (expressions.has(name) ? {} : null),
    },
    springBoneManager: { reset: springReset },
  };
  const view = viewOf(width / height);
  return { root, camera, nodes, vrm, view, values, springReset, width, height, expressions };
}

type Rig = ReturnType<typeof makeRig>;

function frame(rig: Rig, scruff: ReturnType<typeof createScruff>, delta: number, extra: { speaking?: boolean; sx?: number; playfulness?: number } = {}) {
  scruff.restore();
  return scruff.update({
    vrm: rig.vrm,
    root: rig.root,
    camera: rig.camera,
    delta,
    base: footWorld(rig.view, CAMERA_Y, extra.sx ?? 0.5, 1),
    view: rig.view,
    playfulness: extra.playfulness ?? 0.35,
    speaking: extra.speaking ?? false,
  });
}

/** Chạy `seconds` giây ở `fps`, con trỏ theo hàm thời gian. */
function play(rig: Rig, scruff: ReturnType<typeof createScruff>, seconds: number, fps: number, path: (t: number) => ScruffPointer, t0 = 0) {
  const n = Math.round(seconds * fps);
  for (let i = 1; i <= n; i += 1) {
    scruff.set(true, path(t0 + i / fps));
    frame(rig, scruff, 1 / fps);
  }
}

/** Sai số (px) giữa con trỏ và điểm gáy chiếu lên màn hình, tính độc lập với mã đang thử. */
function napeError(rig: Rig, pointer: ScruffPointer): number {
  rig.root.updateMatrixWorld(true);
  const neck = rig.nodes.get('neck')!.getWorldPosition(new Vector3());
  const head = rig.nodes.get('head')!.getWorldPosition(new Vector3());
  const back = new Vector3(0, 0, -head.distanceTo(neck) * NAPE_BACK).applyQuaternion(rig.root.getWorldQuaternion(new Quaternion()));
  const p = neck.add(back).project(rig.camera);
  return Math.hypot(((p.x + 1) / 2) * rig.width - pointer.x * rig.width, ((1 - p.y) / 2) * rig.height - pointer.y * rig.height);
}

const still = (x: number, y: number) => () => ({ x, y });

describe('avatarScruff: gáy nằm dưới con trỏ', () => {
  it.each([
    [0.3, 1280, 720], [0.48, 1280, 720], [1.0, 1280, 720],
    [0.3, 1920, 1032], [0.48, 1920, 1032], [1.0, 1920, 1032],
  ])('cỡ %s, màn %sx%s: lệch dưới 4 px, kể cả lúc đang văng', (scale, width, height) => {
    const rig = makeRig(scale, width, height);
    const scruff = createScruff();
    const pointer = { x: 0.3, y: 0.4 };
    play(rig, scruff, 0.5, 60, still(pointer.x, pointer.y));
    expect(napeError(rig, pointer)).toBeLessThan(4);
    const moved = { x: 0.7, y: 0.25 };
    play(rig, scruff, 0.3, 60, (t) => ({ x: 0.3 + (0.4 * t) / 0.3, y: 0.4 - (0.15 * t) / 0.3 }));
    expect(Math.abs(scruff.angle())).toBeGreaterThan(0.05);
    expect(napeError(rig, moved)).toBeLessThan(4);
  });

  it('lắc quanh gáy: gáy đứng yên, chân văng ngang', () => {
    const rig = makeRig(0.48, 1280, 720);
    const scruff = createScruff();
    play(rig, scruff, 0.5, 60, still(0.5, 0.4));
    const foot = () => rig.nodes.get('leftFoot')!.getWorldPosition(new Vector3()).x - rig.nodes.get('neck')!.getWorldPosition(new Vector3()).x;
    const resting = foot();
    play(rig, scruff, 0.25, 60, (t) => ({ x: 0.5 + t, y: 0.4 }));
    // Kéo sang phải thì chân trễ lại bên trái
    expect(foot()).toBeLessThan(resting - 0.03);
  });
});

describe('avatarScruff: con lắc', () => {
  const drag = (t: number): ScruffPointer => ({ x: 0.3 + Math.min(Math.max(t - 0.1, 0), 0.4), y: 0.4 });

  it('dừng tay thì đung đưa vài nhịp rồi về đúng 0', () => {
    const rig = makeRig(0.48, 1280, 720);
    const scruff = createScruff();
    const angles: number[] = [];
    for (let i = 1; i <= 360; i += 1) {
      scruff.set(true, drag(i / 60));
      frame(rig, scruff, 1 / 60);
      angles.push(scruff.angle());
    }
    const after = angles.slice(30);
    const crossings = after.filter((a, i) => i > 0 && a * after[i - 1]! < 0).length;
    expect(crossings).toBeGreaterThanOrEqual(3);
    expect(scruff.angle()).toBe(0);
  });

  it('30 fps và 144 fps ra gần như nhau', () => {
    const at = (fps: number) => {
      const rig = makeRig(0.48, 1280, 720);
      const scruff = createScruff();
      return [0.5, 0.5, 0.5].map((seconds, i) => {
        play(rig, scruff, seconds, fps, drag, i * 0.5);
        return scruff.angle();
      });
    };
    const slow = at(30);
    const fast = at(144);
    slow.forEach((angle, i) => expect(Math.abs(angle - fast[i]!)).toBeLessThan(0.03));
    expect(Math.max(...slow.map(Math.abs))).toBeGreaterThan(0.05);
  });

  it('giật mạnh cũng không quá 35 độ', () => {
    const s = createPendulum();
    for (let i = 0; i < 600; i += 1) {
      stepPendulum(s, i % 60 < 30 ? 400 : -400, 100, 1 / 120);
      expect(Math.abs(s.angle)).toBeLessThanOrEqual(SCRUFF_MAX_RAD);
    }
  });

  it('con trỏ nhảy xa (đổi màn) thì đặt lại lò xo, không văng', () => {
    const rig = makeRig(0.48, 1280, 720);
    const scruff = createScruff();
    play(rig, scruff, 0.2, 60, still(0.05, 0.4));
    play(rig, scruff, 0.2, 60, still(0.95, 0.4));
    expect(rig.springReset).toHaveBeenCalledTimes(1);
    expect(Math.abs(scruff.angle())).toBeLessThan(0.02);
  });
});

describe('avatarScruff: nhịp thời gian và thả', () => {
  it('ngọ nguậy quanh giây thứ 4 rồi cứ 6-10 giây một cái, giữa hai cái thì rũ yên', () => {
    expect(kickAmount(KICK_AT_S - 0.01, 1)).toBe(0);
    expect(kickAmount(KICK_AT_S + KICK_S / 8, 1)).not.toBe(0);
    expect(kickAmount(KICK_AT_S + KICK_S / 8, -1)).toBeCloseTo(-kickAmount(KICK_AT_S + KICK_S / 8, 1));
    expect(WIGGLE_EVERY_S).toBeGreaterThanOrEqual(6);
    expect(WIGGLE_EVERY_S).toBeLessThanOrEqual(10);
    for (let t = KICK_AT_S + KICK_S; t < KICK_AT_S + WIGGLE_EVERY_S; t += 0.37) expect(kickAmount(t, 1)).toBe(0);
    expect(kickAmount(KICK_AT_S + WIGGLE_EVERY_S + KICK_S / 8, 1)).not.toBe(0);
  });

  it('yên không quá 3 giây là lại ngước nhìn con trỏ; lâu thì phụng phịu', () => {
    const rig = makeRig(0.48, 1280, 720);
    const scruff = createScruff();
    scruff.set(true, { x: 0.5, y: 0.4 });
    const pitches: number[] = [];
    for (let i = 0; i < 600; i += 1) pitches.push(frame(rig, scruff, 1 / 60).gaze!.pitch);
    expect(pitches[0]).toBeLessThan(-20);
    let away = 0;
    let longest = 0;
    for (const p of pitches) {
      away = p < -20 ? 0 : away + 1;
      longest = Math.max(longest, away);
    }
    expect(longest).toBeLessThanOrEqual(3 * 60);
    expect(rig.values.get('sad')).toBeGreaterThan(0.1);
    expect(rig.values.get('ou')).toBeGreaterThan(0.1);
    expect(rig.values.get('blink') ?? 0).toBe(0);
  });

  it('càng ra ngoài càng trễ và càng rộng, trễ 60-110 ms mỗi đốt', () => {
    for (const chain of [['hips', 'thigh', 'shin', 'foot'], ['upperArm', 'foreArm', 'hand']] as const) {
      let delay = 0;
      let gain = 1;
      for (const name of chain) {
        const [d, g] = SEGMENTS[name];
        expect(d - delay).toBeGreaterThanOrEqual(0.06);
        expect(d - delay).toBeLessThanOrEqual(0.11);
        expect(g).toBeGreaterThan(gain);
        delay = d;
        gain = g;
      }
    }
  });

  it('đang nói thì không đụng khẩu hình', () => {
    const rig = makeRig(0.48, 1280, 720);
    const scruff = createScruff();
    scruff.set(true, { x: 0.5, y: 0.4 });
    for (let i = 0; i < 30; i += 1) frame(rig, scruff, 1 / 60, { speaking: true });
    expect(rig.values.has('oh')).toBe(false);
    expect(rig.values.has('surprised')).toBe(false);
  });

  it('mô hình có mày riêng thì dùng mày, không dùng surprised', () => {
    const rig = makeRig(0.48, 1280, 720);
    rig.expressions.add('brow_surprised');
    const scruff = createScruff();
    play(rig, scruff, 0.5, 60, still(0.5, 0.4));
    expect(rig.values.get('brow_surprised')).toBeGreaterThan(0.1);
    expect(rig.values.has('surprised')).toBe(false);
  });

  const release = (heightY: number, shake = false) => {
    const rig = makeRig(0.48, 1280, 720);
    const scruff = createScruff();
    play(rig, scruff, 0.5, 60, still(0.5, heightY));
    if (shake) play(rig, scruff, 1.4, 60, (t) => ({ x: 0.5 + Math.sin(t * 16) * 0.2, y: heightY }));
    scruff.set(false);
    const phases: string[] = [];
    const heights: number[] = [];
    let drops = 0;
    for (let i = 0; i < 240; i += 1) {
      if (frame(rig, scruff, 1 / 60).dropped) drops += 1;
      phases.push(scruff.phase());
      heights.push(rig.root.position.y);
    }
    return { rig, scruff, phases, heights, drops };
  };

  it('rơi có gia tốc, chùng gối rồi đứng dậy, báo đã rơi đúng một lần', () => {
    const { rig, scruff, phases, heights, drops } = release(0.3);
    expect(heights[2]! - heights[3]!).toBeGreaterThan(heights[0]! - heights[1]!);
    const ground = footWorld(rig.view, CAMERA_Y, 0.5, 1).y;
    const landing = heights.filter((_, i) => phases[i] === 'land');
    expect(Math.min(...landing)).toBeLessThan(ground - 0.008); // hông hạ khi chùng gối
    expect(rig.root.position.y).toBeCloseTo(ground);
    expect(rig.root.rotation.z).toBe(0);
    expect(drops).toBe(1);
    expect(scruff.busy()).toBe(false);
    expect(rig.values.get('oh') ?? 0).toBe(0);
    expect(phases).not.toContain('dizzy');
  });

  it('rơi nhanh thì lò xo chỉ thấy đầu đi trong ngưỡng, đuôi được dời theo phần thừa', () => {
    const rig = makeRig(0.48, 1280, 720);
    const scruff = createScruff();
    const tail = new Vector3();
    const prev = new Vector3();
    const own = new Vector3();
    Object.assign(rig.vrm.springBoneManager as object, {
      joints: [
        { _currentTail: tail, _prevTail: prev },
        { center: new Object3D(), _currentTail: own, _prevTail: own },
      ],
    });
    play(rig, scruff, 1, 60, still(0.5, 0.2));
    tail.set(0, 0, 0);
    prev.set(0, 0, 0);
    scruff.set(false);
    const head = () => rig.nodes.get('head')!.getWorldPosition(new Vector3());
    let fastest = 0;
    for (let i = 0; i < 40; i += 1) {
      const before = head();
      const shifted = tail.clone();
      frame(rig, scruff, 1 / 60);
      rig.root.updateMatrixWorld(true);
      if (scruff.phase() !== 'fall' && scruff.phase() !== 'land') break;
      const seen = head().sub(before).sub(tail.clone().sub(shifted)).length();
      fastest = Math.max(fastest, seen);
    }
    expect(fastest).toBeLessThanOrEqual(FALL_SPRING_SPEED * 0.48 * (1 / 60) + 1e-6);
    expect(tail.y).toBeLessThan(-0.05);
    expect(prev.distanceTo(tail)).toBe(0);
    expect(own.length()).toBe(0);
  });

  it('các đốt cùng lọn cùng pha, hai lọn khác nhau lệch pha, trong 0,7-1,3', () => {
    expect(lockPhase('hair_R3_1')).toBe(lockPhase('hair_R3_2'));
    expect(lockPhase('hair_R3_1')).not.toBe(lockPhase('hair_L1_1'));
    for (const name of ['', 'hair_B_3', 'hair_back5_2']) {
      expect(lockPhase(name)).toBeGreaterThanOrEqual(0.7);
      expect(lockPhase(name)).toBeLessThanOrEqual(1.3);
    }
  });

  it('quãng nhỏ hơn ngưỡng thì không đụng lò xo', () => {
    const tail = new Vector3();
    followSprings([{ _currentTail: tail, _prevTail: tail }], new Vector3(0, 0.001, 0), 0.01);
    expect(tail.length()).toBe(0);
  });

  it('rơi đúng gia tốc trọng trường theo cỡ nhân vật, màn to nhỏ như nhau', () => {
    for (const [scale, width, height] of [[0.48, 1280, 720], [1, 1920, 1032]] as const) {
      const rig = makeRig(scale, width, height);
      const scruff = createScruff();
      play(rig, scruff, 1, 60, still(0.5, 0.15));
      scruff.set(false);
      const ys: number[] = [];
      for (let i = 0; i < 12; i += 1) {
        frame(rig, scruff, 1 / 60);
        ys.push(rig.root.position.y);
      }
      expect(scruff.phase()).toBe('fall');
      for (let i = 4; i < ys.length; i += 1) {
        const accel = (ys[i]! - 2 * ys[i - 1]! + ys[i - 2]!) * 3600;
        expect(accel).toBeCloseTo(-GRAVITY_MS2 * scale, 1);
      }
    }
  });

  it('thả sát đất chỉ đặt chân xuống nhẹ', () => {
    // Gáy cao chừng này thì chân gần chạm sàn
    const probe = makeRig(0.48, 1280, 720);
    probe.root.position.y = footWorld(probe.view, CAMERA_Y, 0.5, 1).y;
    probe.root.updateMatrixWorld(true);
    const nape = probe.nodes.get('neck')!.getWorldPosition(new Vector3()).project(probe.camera);
    expect(release((1 - nape.y) / 2 - 0.01).drops).toBe(0);
  });

  it('bị lắc mạnh liên tục thì đáp xong chóng mặt rồi hết', () => {
    const { phases, scruff } = release(0.35, true);
    expect(phases.filter((p) => p === 'dizzy').length).toBeGreaterThan(40);
    expect(scruff.busy()).toBe(false);
  });

  it('túm lại giữa lúc đang rơi thì không giật về sàn', () => {
    const rig = makeRig(0.48, 1280, 720);
    const scruff = createScruff();
    play(rig, scruff, 0.5, 60, still(0.5, 0.3));
    scruff.set(false);
    for (let i = 0; i < 12; i += 1) frame(rig, scruff, 1 / 60);
    const falling = rig.root.position.y;
    scruff.set(true, { x: 0.5, y: 0.3 });
    frame(rig, scruff, 1 / 60);
    expect(Math.abs(rig.root.position.y - falling)).toBeLessThan(0.1);
  });

  it('chưa kịp vẽ khung nào mà đã thả thì không có gì để rơi', () => {
    const scruff = createScruff();
    scruff.set(true);
    scruff.set(false);
    expect(scruff.busy()).toBe(false);
  });

  it('restore trả xương về nguyên; hai bộ máy cùng đầu vào cho cùng kết quả', () => {
    const run = () => {
      const rig = makeRig(0.48, 1280, 720);
      const scruff = createScruff();
      play(rig, scruff, 1, 60, (t) => ({ x: 0.4 + 0.2 * t, y: 0.4 }));
      return { rig, scruff };
    };
    const a = run();
    const b = run();
    expect(a.rig.root.position.toArray()).toEqual(b.rig.root.position.toArray());
    expect(a.rig.nodes.get('leftUpperArm')!.quaternion.toArray()).toEqual(b.rig.nodes.get('leftUpperArm')!.quaternion.toArray());
    expect(a.rig.nodes.get('leftUpperArm')!.quaternion.angleTo(new Quaternion())).toBeGreaterThan(0.5);
    a.scruff.restore();
    expect(a.rig.nodes.get('leftUpperArm')!.quaternion.angleTo(new Quaternion())).toBeCloseTo(0);
  });

  it('dáng rũ: lưng cong, đầu gục, gối gập lệch hai bên, cổ tay rũ tối đa 60 độ, người ngắn lại', () => {
    const rig = makeRig(1, 1280, 720);
    const at = (n: string) => rig.nodes.get(n)!.getWorldPosition(new Vector3());
    const scruff = createScruff();
    play(rig, scruff, 1.5, 60, still(0.5, 0.3));
    rig.root.updateMatrixWorld(true);
    const forward = (n: string) => new Vector3(0, 1, 0).applyQuaternion(rig.nodes.get(n)!.getWorldQuaternion(new Quaternion()));
    // Tổng gập cột sống 30-40 độ
    const spine = (forward('hips').angleTo(forward('chest')) * 180) / Math.PI;
    expect(spine).toBeGreaterThan(20);
    expect(spine).toBeLessThan(45);
    expect(forward('head').z).toBeGreaterThan(0.25);
    const knees = ['left', 'right'].map((side) => {
      const thigh = at(`${side}LowerLeg`).sub(at(`${side}UpperLeg`));
      return (thigh.angleTo(at(`${side}Foot`).sub(at(`${side}LowerLeg`))) * 180) / Math.PI;
    });
    expect(Math.min(...knees)).toBeGreaterThan(30);
    expect(Math.abs(knees[0]! - knees[1]!)).toBeGreaterThan(4);
    for (const side of ['left', 'right']) {
      const forearm = at(`${side}Hand`).sub(at(`${side}LowerArm`));
      const hand = at(`${side}MiddleProximal`).sub(at(`${side}Hand`));
      expect((forearm.angleTo(hand) * 180) / Math.PI).toBeLessThanOrEqual(60);
      expect(at(`${side}Hand`).y).toBeGreaterThan(at('hips').y);
      expect(at(`${side}Hand`).z).toBeGreaterThan(at('chest').z + 0.1);
    }
    expect(at('leftHand').distanceTo(at('rightHand'))).toBeGreaterThan(0.1);
    // Cổ tới bàn chân ngắn lại so với đứng thẳng (0,22 + 0,25 + 0,85 = 1,32 m)
    expect(at('neck').y - Math.min(at('leftFoot').y, at('rightFoot').y)).toBeLessThan(1.2);
  });
});

const LIMBS = ['left', 'right'].flatMap((side) =>
  (['UpperArm', 'LowerArm', 'Hand', 'UpperLeg', 'LowerLeg', 'Foot'] as const).map((part) => ({
    name: `${side}${part}`,
    child: `${side}${{ UpperArm: 'LowerArm', LowerArm: 'Hand', Hand: 'MiddleProximal', UpperLeg: 'LowerLeg', LowerLeg: 'Foot', Foot: 'Toes' }[part]}`,
  })),
);

describe('avatarScruff: ngọ nguậy không vặn khớp', () => {
  it.each([
    ['bellatrix', 0.35, true],
    ['bellatrix không xương ngón chân', 0.35, false],
    ['taygeta', 0.7, true],
  ] as const)('%s: 30 giây ở 60 khung/giây, không xương nào xoắn quá 3 độ một khung', (_, playfulness, toes) => {
    const rig = makeRig(0.48, 1280, 720);
    if (!toes) for (const side of ['left', 'right']) rig.nodes.delete(`${side}Toes`);
    const scruff = createScruff();
    const last = new Map<string, { q: Quaternion; dir: Vector3 }>();
    const worst: Record<string, number> = {};
    for (let i = 0; i < 30 * 60; i += 1) {
      scruff.set(true, { x: 0.5, y: 0.35 });
      frame(rig, scruff, 1 / 60, { playfulness });
      if (i < 30) continue;
      rig.root.updateMatrixWorld(true);
      const rootInv = rig.root.getWorldQuaternion(new Quaternion()).invert();
      for (const { name, child } of LIMBS) {
        const next = rig.nodes.get(child);
        if (!next) continue;
        const q = rootInv.clone().multiply(rig.nodes.get(name)!.getWorldQuaternion(new Quaternion()));
        const dir = next.position.clone().normalize().applyQuaternion(q);
        const before = last.get(name);
        if (before) {
          // Phần xoay còn lại sau khi đã xoay theo hướng xương mới chính là xoắn quanh xương
          const swung = new Quaternion().setFromUnitVectors(before.dir, dir).multiply(before.q);
          worst[name] = Math.max(worst[name] ?? 0, (swung.angleTo(q) * 180) / Math.PI);
        }
        last.set(name, { q, dir });
      }
    }
    expect(Object.entries(worst).filter(([, deg]) => deg >= 3)).toEqual([]);
  });
});

describe('avatarScruff: xách lại giữa lúc rơi hay đáp thì nối tiếp dáng đang có', () => {
  it.each([
    ['đang rơi', 12],
    ['đang đáp', 0],
    ['vừa đáp gần xong', -1],
  ] as const)('%s: không khớp nào bật quá 12 độ một khung', (_, fallFrames) => {
    const rig = makeRig(0.48, 1280, 720);
    const scruff = createScruff();
    play(rig, scruff, 1.5, 60, still(0.5, 0.3));
    scruff.set(false);
    if (fallFrames > 0) {
      for (let i = 0; i < fallFrames; i += 1) frame(rig, scruff, 1 / 60);
      expect(scruff.phase()).toBe('fall');
    } else {
      for (let i = 0; i < 120 && scruff.phase() !== 'land'; i += 1) frame(rig, scruff, 1 / 60);
      for (let i = 0; i < (fallFrames === 0 ? 6 : 30); i += 1) frame(rig, scruff, 1 / 60);
      expect(scruff.phase()).toBe('land');
    }
    const pose = () => [...rig.nodes.values()].map((n) => n.quaternion.clone());
    let before = pose();
    let y = rig.root.position.y;
    let jump = 0;
    const steps: number[] = [];
    for (let i = 0; i < 40; i += 1) {
      scruff.set(true, { x: 0.5, y: 0.3 });
      frame(rig, scruff, 1 / 60);
      const now = pose();
      now.forEach((q, k) => (jump = Math.max(jump, (q.angleTo(before[k]!) * 180) / Math.PI)));
      steps.push(Math.abs(rig.root.position.y - y));
      before = now;
      y = rig.root.position.y;
    }
    expect(jump).toBeLessThan(12);
    // Gáy trượt về con trỏ theo đường nhanh dần: khung đầu chỉ bằng ~1/3 khung sau, hơn nữa là bật
    expect(steps[0]).toBeLessThan(steps[1]! * 0.4);
  });
});
