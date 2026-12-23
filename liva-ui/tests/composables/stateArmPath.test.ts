/**
 * Luật: tay không ở trước vùng dưới thắt lưng, kể cả lúc đang chuyển sang hay rời dáng nghĩ, nghe, nói.
 * Chạy đúng đường phát của app (`useAvatarAnimation`) trên khung xương đo sẵn của Bellatrix 0.2.5 và Taygeta,
 * nên không cần tệp `.vrm`.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { parseVrmaBuffer } from '../../src/composables/vrmaClipLoader';
import { CONTROLLED_BONES, useAvatarAnimation, type AvatarClipState } from '../../src/composables/useAvatarAnimation';
import type { HandRig } from '../../src/utils/avatarHandRetarget';

// Chỉ là số đo xương lúc nghỉ (mét).
const BELLATRIX_025: HandRig = { hips: [0, 0.882, 0], spine: [-0, 0.963, -0], chest: [-0, 1.086, -0], upperChest: [-0, 1.208, -0], neck: [-0, 1.337, -0], head: [-0, 1.404, -0], leftEye: [0.033, 1.485, 0.02], rightEye: [-0.038, 1.484, 0.018], leftShoulder: [0.018, 1.299, -0], leftUpperArm: [0.105, 1.29, -0.056], leftLowerArm: [0.327, 1.29, -0.056], leftHand: [0.535, 1.29, -0.056], leftMiddleProximal: [0.581, 1.293, -0.05], leftMiddleIntermediate: [0.613, 1.293, -0.052], leftMiddleDistal: [0.632, 1.293, -0.053], rightShoulder: [-0.018, 1.299, -0], rightUpperArm: [-0.105, 1.29, -0.056], rightLowerArm: [-0.327, 1.29, -0.056], rightHand: [-0.535, 1.29, -0.056], rightMiddleProximal: [-0.587, 1.295, -0.051], rightMiddleIntermediate: [-0.617, 1.294, -0.052], rightMiddleDistal: [-0.635, 1.293, -0.053] };
const TAYGETA: HandRig = { hips: [0, 0.955, -0.03], spine: [0, 1.035, -0.025], chest: [0, 1.125, -0.025], upperChest: [0, 1.21, -0.03], neck: [0, 1.34, -0.042], head: [0, 1.415, -0.035], leftEye: [0.033, 1.48, 0.013], rightEye: [-0.041, 1.48, 0.013], leftShoulder: [0.022, 1.29, -0.045], leftUpperArm: [0.115, 1.281, -0.052], leftLowerArm: [0.349, 1.281, -0.052], leftHand: [0.573, 1.281, -0.052], leftMiddleProximal: [0.641, 1.275, -0.054], leftMiddleIntermediate: [0.669, 1.268, -0.055], leftMiddleDistal: [0.686, 1.258, -0.055], rightShoulder: [-0.022, 1.29, -0.045], rightUpperArm: [-0.115, 1.281, -0.052], rightLowerArm: [-0.349, 1.281, -0.052], rightHand: [-0.573, 1.281, -0.052], rightMiddleProximal: [-0.637, 1.277, -0.054], rightMiddleIntermediate: [-0.665, 1.269, -0.055], rightMiddleDistal: [-0.681, 1.258, -0.055] };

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
  return { vrm, hands, inZone, elbows };
}

const FILES = {
  idle: 'lyra_idle_breathe', thinking: 'lyra_thinking_chin_rest', talk_idle: 'lyra_talk_idle',
  listen: 'lyra_listen_attentive', listen_nod: 'lyra_listen_nod',
};
type State = 'idle' | 'think' | 'listen' | 'speak';
const PAIRS: [State, State][] = [
  ['idle', 'think'], ['think', 'idle'], ['idle', 'listen'], ['listen', 'idle'], ['idle', 'speak'], ['speak', 'idle'],
  ['listen', 'think'], ['think', 'speak'], ['think', 'listen'], ['speak', 'think'],
];
const MAX_HAND_STEP_M = 0.04;
/** Khuỷu thấp hơn vai chừng này và cánh tay trên dang không quá chừng này, trừ khi dáng ở hai đầu đã hơn thế. */
const MIN_ELBOW_DROP_M = 0.12;
const MAX_SPREAD_DEG = 25;
/** Dư cho đường cong đi quá dáng giữ một chút. */
const SPREAD_SLACK_DEG = 3;
/** Khuỷu duỗi quá mức này thì cánh tay trên phải đã hạ về gần thân (lệch phương đứng không quá LOWERED_DEG). */
const MIN_BENT_DEG = 45;
const LOWERED_DEG = 30;
/** Cổ tay không ra ngang quá đường chuẩn và hai đầu của đường đi quá chừng này. */
const REACH_SLACK_M = 0.02;

describe.each([['Bellatrix 0.2.5', BELLATRIX_025], ['Taygeta', TAYGETA]])('đường tay giữa các trạng thái, %s', (_name, rig) => {
  const clips = new Map<string, Awaited<ReturnType<typeof parseVrmaBuffer>>>();
  beforeAll(async () => {
    for (const [key, file] of Object.entries(FILES)) {
      const bytes = readFileSync(resolve(__dirname, `../../public/animations/lyra/${file}.vrma`));
      clips.set(key, await parseVrmaBuffer(new Uint8Array(bytes), stub(rig).vrm, `/animations/lyra/${file}.vrma`));
    }
  });

  function run(listenKey: 'listen' | 'listen_nod') {
    const body = stub(rig);
    const anim = useAvatarAnimation();
    for (const [key, clip] of clips) if (!key.startsWith('listen') || key === listenKey) anim.registerClip(key as AvatarClipState, clip);
    const set = (state: State) => {
      anim.setThinking(state === 'think');
      anim.setListening?.(state === 'listen');
      anim.setSpeaking?.(state === 'speak');
    };
    let last: THREE.Vector3[][] | null = null;
    /** Chạy `frames` hình; trả số hình có tay trong vùng cấm và bước tay dài nhất. */
    const play = (frames: number) => {
      let bad = 0;
      let step = 0;
      for (let i = 0; i < frames; i += 1) {
        anim.update(body.vrm, 1 / 60);
        const now = body.hands();
        if (now.some((hand) => hand.some(body.inZone))) bad += 1;
        if (last) step = Math.max(step, ...now.map((hand, k) => hand[0].distanceTo(last![k][0])));
        last = now;
      }
      return { bad, step };
    };
    return { set, play, body, anim };
  }

  it.each(['listen', 'listen_nod'] as const)('không khung nào có tay trước vùng dưới thắt lưng (nghe: %s)', (listenKey) => {
    const failed: string[] = [];
    for (const [from, to] of PAIRS) {
      const { set, play } = run(listenKey);
      set(from);
      play(180);
      set(to);
      const { bad, step } = play(180);
      if (bad > 0 || step > MAX_HAND_STEP_M) failed.push(`${from}>${to}: ${bad} hình, bước ${(step * 100).toFixed(1)} cm`);
    }
    expect(failed).toEqual([]);
  });

  it('khuỷu ở dưới vai và cánh tay trên không dang ra suốt đường đi', () => {
    const failed: string[] = [];
    for (const [from, to] of PAIRS) {
      const { set, play, body } = run('listen');
      set(from);
      play(180);
      const start = body.elbows();
      set(to);
      const path: ReturnType<typeof body.elbows>[] = [];
      for (let i = 0; i < 110; i += 1) {
        play(1);
        path.push(body.elbows());
      }
      // Clip của trạng thái đích còn tự cử động sau khi trộn xong (đang nói thì tay khua): đó là mức được phép.
      const hold: typeof path = [];
      for (let i = 0; i < 600; i += 1) {
        play(1);
        hold.push(body.elbows());
      }
      [0, 1].forEach((k) => {
        const drop = Math.min(...path.map((f) => f[k].drop));
        const spread = Math.max(...path.map((f) => f[k].spread));
        const settledDrop = Math.min(start[k].drop, ...hold.map((f) => f[k].drop));
        const settledSpread = Math.max(start[k].spread, ...hold.map((f) => f[k].spread));
        const needDrop = Math.min(MIN_ELBOW_DROP_M, settledDrop) - 0.01;
        const allowed = Math.max(MAX_SPREAD_DEG, settledSpread) + SPREAD_SLACK_DEG;
        if (drop < needDrop || spread > allowed) {
          failed.push(`${from}>${to} tay ${k ? 'phải' : 'trái'}: khuỷu dưới vai ${(drop * 100).toFixed(1)} cm, dang ${spread.toFixed(0)} độ`);
        }
      });
    }
    expect(failed).toEqual([]);
  });

  it.each([['think', 'speak'], ['think', 'listen'], ['listen', 'think'], ['speak', 'think']] as [State, State][])(
    'đổi thẳng %s sang %s: khuỷu còn gập chừng nào cánh tay trên chưa hạ, tay đi sát sườn', (from, to) => {
      // Mức chuẩn: đường rời dáng nghĩ về đứng yên (hay vào dáng nghĩ từ đứng yên).
      const ref = run('listen');
      ref.set(from === 'think' ? 'think' : 'idle');
      ref.play(300);
      ref.set(from === 'think' ? 'idle' : 'think');
      const refReach = [0, 0];
      for (let i = 0; i < 110; i += 1) {
        ref.play(1);
        ref.body.elbows().forEach((arm, k) => { refReach[k] = Math.max(refReach[k], arm.reach); });
      }
      const { set, play, body } = run('listen');
      set(from);
      play(300);
      const start = body.elbows();
      set(to);
      const worst = [0, 0];
      const reach = [0, 0];
      for (let i = 0; i < 110; i += 1) {
        play(1);
        body.elbows().forEach((arm, k) => {
          if (arm.flex < MIN_BENT_DEG) worst[k] = Math.max(worst[k], arm.lift);
          reach[k] = Math.max(reach[k], arm.reach);
        });
      }
      const over = body.elbows().map((arm, k) => Math.max(0, reach[k] - Math.max(refReach[k], start[k].reach, arm.reach) - REACH_SLACK_M));
      expect(over.map((m) => Math.round(m * 100))).toEqual([0, 0]);
      expect(worst.map((lift) => Math.round(Math.max(lift, LOWERED_DEG)))).toEqual([LOWERED_DEG, LOWERED_DEG]);
    },
  );

  it('đổi ý giữa chừng: tay không nhảy và không vào vùng cấm', () => {
    const failed: string[] = [];
    for (const frames of [6, 20, 36, 52, 70, 90]) {
      const { set, play } = run('listen');
      set('idle');
      play(60);
      const seen = [] as ReturnType<typeof play>[];
      set('think');
      seen.push(play(frames));
      set('idle');
      seen.push(play(Math.ceil(frames / 2)));
      set('think');
      seen.push(play(frames));
      set('speak');
      seen.push(play(180));
      const bad = seen.reduce((sum, s) => sum + s.bad, 0);
      const step = Math.max(...seen.map((s) => s.step));
      if (bad > 0 || step > MAX_HAND_STEP_M) failed.push(`quay sau ${frames} hình: ${bad} hình, bước ${(step * 100).toFixed(1)} cm`);
    }
    expect(failed).toEqual([]);
  });
});
