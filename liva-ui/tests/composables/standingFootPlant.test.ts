/** Chân bám sàn khi đứng đổi dáng, và không bật tư thế khi dừng đi/chạy. */
import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { useAvatarAnimation, RUN_SPEED, WALK_SPEED } from "../../src/composables/useAvatarAnimation";
import { StandingFootPlant } from "../../src/composables/footPlantIK";
import type { RetargetedClip } from "../../src/composables/mixamoRetarget";

/** Khung chân thật (Object3D) để đo được vị trí cổ chân trong không gian. */
function makeRig() {
  const scene = new THREE.Group();
  const nodes = new Map<string, THREE.Object3D>();
  const add = (name: string, parent: THREE.Object3D, x: number, y: number) => {
    const node = new THREE.Object3D();
    node.position.set(x, y, 0);
    parent.add(node);
    nodes.set(name, node);
    return node;
  };
  const hips = add("hips", scene, 0, 0.9);
  for (const [side, x] of [["left", 0.09], ["right", -0.09]] as const) {
    const upper = add(`${side}UpperLeg`, hips, x, -0.05);
    add(`${side}Foot`, add(`${side}LowerLeg`, upper, 0, -0.4), 0, -0.4);
  }
  const vrm = { scene, humanoid: { getNormalizedBoneNode: (n: string) => nodes.get(n) ?? null } };
  const ankle = (side: "left" | "right") => {
    scene.updateMatrixWorld(true);
    return nodes.get(`${side}Foot`)!.getWorldPosition(new THREE.Vector3());
  };
  return { vrm: vrm as never, scene, nodes, ankle };
}

/** Clip từ các góc Euler theo mốc thời gian chia đều trong 1 giây. */
function clip(bones: Record<string, [number, number, number][]>): RetargetedClip {
  const tracks: Record<string, { times: number[]; values: number[] }> = {};
  for (const [bone, keys] of Object.entries(bones)) {
    tracks[bone] = {
      times: keys.map((_, i) => i / Math.max(1, keys.length - 1)),
      values: keys.flatMap((k) => new THREE.Quaternion().setFromEuler(new THREE.Euler(...k)).toArray()),
    };
  }
  return { name: "t", duration: 1, tracks } as RetargetedClip;
}

const stand = (spread: number) =>
  clip({
    leftUpperLeg: [[0, 0, spread]],
    rightUpperLeg: [[0, 0, -spread * 0.2]],
    leftLowerLeg: [[0.05, 0, 0]],
    rightLowerLeg: [[0.05, 0, 0]],
    leftFoot: [[0, 0, -spread]],
    rightFoot: [[0, 0, spread * 0.2]],
  });

const gait = (swing: number, knee: number) =>
  clip({
    leftUpperLeg: [[-swing, 0, 0], [0, 0, 0], [swing, 0, 0], [0, 0, 0], [-swing, 0, 0]],
    rightUpperLeg: [[swing, 0, 0], [0, 0, 0], [-swing, 0, 0], [0, 0, 0], [swing, 0, 0]],
    leftLowerLeg: [[0.1, 0, 0], [knee, 0, 0], [0.1, 0, 0], [0.1, 0, 0], [0.1, 0, 0]],
    rightLowerLeg: [[0.1, 0, 0], [0.1, 0, 0], [0.1, 0, 0], [knee, 0, 0], [0.1, 0, 0]],
  });

const SIDES = ["left", "right"] as const;

/** Chạy `seconds` giây, trả độ trượt lớn nhất của cổ chân trong một đoạn chạm sàn và độ nhấc cao nhất. */
function track(
  anim: ReturnType<typeof useAvatarAnimation>,
  rig: ReturnType<typeof makeRig>,
  seconds: number,
  turn = 0,
) {
  const floor = Math.min(rig.ankle("left").y, rig.ankle("right").y);
  const touch: Partial<Record<string, THREE.Vector3>> = {};
  let slide = 0;
  let lift = 0;
  let bothUp = false;
  for (let i = 0; i < seconds * 60; i++) {
    // Xoay dần trong nửa giây đầu.
    if (i < 30) rig.scene.rotation.y += turn / 30;
    anim.update(rig.vrm, 1 / 60);
    let up = 0;
    for (const side of SIDES) {
      const p = rig.ankle(side);
      lift = Math.max(lift, p.y - floor);
      if (p.y - floor < 0.008) {
        const from = (touch[side] ??= p);
        slide = Math.max(slide, Math.hypot(p.x - from.x, p.z - from.z));
      } else {
        delete touch[side];
        up++;
      }
    }
    bothUp ||= up === 2;
  }
  return { slide, lift, bothUp };
}

describe("đứng yên đổi dáng: chân bước, không kéo lê", () => {
  it("idle → thinking → idle trượt dưới 1 cm, nhấc từng chân một rồi tới đúng chỗ", () => {
    const rig = makeRig();
    const anim = useAvatarAnimation();
    anim.registerClip("idle", stand(0.02));
    anim.registerClip("thinking", stand(0.12));
    for (let i = 0; i < 60; i++) anim.update(rig.vrm, 1 / 60);
    const start = rig.ankle("left");

    for (const thinking of [true, false]) {
      anim.setThinking(thinking);
      const { slide, lift, bothUp } = track(anim, rig, 3);
      expect(slide).toBeLessThan(0.01);
      expect(lift).toBeGreaterThan(0.015);
      expect(bothUp).toBe(false);
      // Cổ chân trái cách dáng ban đầu ~8 cm khi nghĩ, và trở về khi thôi nghĩ.
      expect(Math.abs(rig.ankle("left").x - start.x - (thinking ? 0.085 : 0))).toBeLessThan(0.025);
    }
  });

  it("nhân vật xoay người tại chỗ thì chân bước theo chứ không quét trên sàn", () => {
    const rig = makeRig();
    const anim = useAvatarAnimation();
    anim.registerClip("idle", stand(0.02));
    for (let i = 0; i < 60; i++) anim.update(rig.vrm, 1 / 60);
    const { slide } = track(anim, rig, 3, Math.PI / 2);
    expect(slide).toBeLessThan(0.01);
    expect(Math.abs(rig.ankle("left").x)).toBeLessThan(0.04);
  });
});

describe("vào và ra khỏi đi/chạy: không bật tư thế", () => {
  const BONES = ["leftUpperLeg", "rightUpperLeg", "leftLowerLeg", "rightLowerLeg"];
  const DT = 1 / 120;

  for (const [name, speed] of [["đi", WALK_SPEED], ["chạy", RUN_SPEED]] as const) {
    it(`dừng ${name} ở mọi pha bước: không xương chân nào đổi quá 12 độ mỗi khung 1/60 s`, () => {
      let worst = 0;
      for (let phase = 0; phase < 8; phase++) {
        const rig = makeRig();
        const anim = useAvatarAnimation();
        anim.registerClip("idle", stand(0.02));
        anim.registerClip("walk", gait(0.45, 0.9));
        anim.registerClip("run", gait(0.8, 1.6));
        let previous: THREE.Quaternion[] | null = null;
        let current = 0;
        const frame = () => {
          for (let s = 0; s < 2; s++) anim.updateLocomotionStep?.(current * DT, current, false, DT);
          anim.update(rig.vrm, 1 / 60);
          const next = BONES.map((b) => rig.nodes.get(b)!.quaternion.clone());
          previous?.forEach((q, i) => (worst = Math.max(worst, q.angleTo(next[i]))));
          previous = next;
        };
        for (let i = 0; i < 30; i++) frame();
        // Tăng tốc như locomotion thật, chạy đều, rồi dừng phắt ở pha khác nhau.
        for (let i = 0; i < 90 + phase * 5; i++) {
          current = Math.min(speed, current + (speed / 0.3) / 60);
          frame();
        }
        current = 0;
        for (let i = 0; i < 150; i++) frame();
        // Cuối cùng phải về đúng dáng đứng.
        expect(Math.abs(rig.ankle("left").z)).toBeLessThan(0.05);
        expect(Math.abs(rig.ankle("right").z)).toBeLessThan(0.05);
      }
      expect(THREE.MathUtils.radToDeg(worst)).toBeLessThan(12);
    });
  }
});

describe("một chân nhấc lâu trong lúc chân kia đứng vững", () => {
  /** Chân phải co lên `bend` rồi đưa qua lại; trả độ lệch ngang giữa cổ chân hiển thị và cổ chân của clip. */
  function runner() {
    const rig = makeRig();
    const plant = new StandingFootPlant();
    const step = (bend: number, swing: number) => {
      plant.restore();
      rig.nodes.get("rightUpperLeg")!.rotation.set(-bend * 0.53, 0, swing);
      rig.nodes.get("rightLowerLeg")!.rotation.set(bend, 0, 0);
      rig.nodes.get("rightFoot")!.rotation.set(-bend * 0.47, 0, -swing);
      const want = rig.ankle("right");
      plant.apply(rig.scene, rig.vrm.humanoid, 1 / 60);
      const shown = rig.ankle("right");
      return Math.hypot(shown.x - want.x, shown.z - want.z);
    };
    return { rig, step };
  }

  it("mũi giày vẽ trên cỏ 6 giây: bàn chân theo clip suốt, không bị khoá giữa chừng", () => {
    const { step } = runner();
    for (let i = 0; i < 30; i++) step(0, 0);
    let worst = 0;
    for (let i = 0; i < 360; i++) {
      const off = step(0.75 * Math.min(1, i / 20), 0.05 * Math.sin(i / 18));
      if (i > 60) worst = Math.max(worst, off);
    }
    expect(worst).toBeLessThan(0.002);
  });

  it("hạ chân xuống lại thì vẫn neo: thân trôi nhẹ không kéo lê bàn chân", () => {
    const { rig, step } = runner();
    for (let i = 0; i < 30; i++) step(0, 0);
    for (let i = 0; i < 300; i++) step(0.75 * Math.min(1, i / 20, (299 - i) / 20), 0);
    for (let i = 0; i < 30; i++) step(0, 0);
    const from = rig.ankle("right");
    for (let i = 0; i < 30; i++) step(0, 0.015 * (i / 30));
    const to = rig.ankle("right");
    expect(Math.hypot(to.x - from.x, to.z - from.z)).toBeLessThan(0.001);
  });

  it("cả người lún một nhịp rồi lên: hai chân neo lại chứ không bị coi là nhấc mãi", () => {
    const { rig, step } = runner();
    const hips = rig.nodes.get("hips")!;
    for (let i = 0; i < 30; i++) step(0, 0);
    hips.position.y -= 0.05;
    for (let i = 0; i < 12; i++) step(0, 0);
    hips.position.y += 0.05;
    for (let i = 0; i < 240; i++) step(0, 0);
    const from = rig.ankle("right");
    for (let i = 0; i < 30; i++) step(0, 0.015 * (i / 30));
    const to = rig.ankle("right");
    expect(Math.hypot(to.x - from.x, to.z - from.z)).toBeLessThan(0.001);
  });
});
