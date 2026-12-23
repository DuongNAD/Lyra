/**
 * Gió ngắn thổi tóc mái lúc Lyra làm động tác `fidget_blow_hair`.
 *
 * three-vrm cộng `gravityDir * gravityPower` vào đuôi mỗi khớp lò xo, nên đẩy một luồng gió là cộng thêm
 * vectơ gió vào "trọng lực" của các chuỗi mái, rồi trả đúng giá trị cũ. Nhịp gió là kênh `ou` thô của
 * chính clip (0..0,3) nên khớp ở mọi tốc độ phát; miệng chu cũng đặt ở đây vì lớp nhép môi bỏ khẩu hình
 * của clip. Chỉ chuỗi mọc giữa trán mới bị thổi (chọn theo vị trí,
 * không theo tên); lọn thái dương để yên. Mỗi chuỗi trễ pha và mạnh yếu khác nhau, rẽ về phía của chính nó. Không thổi thì không đụng
 * gì tới tóc.
 */
import * as THREE from 'three';

export const HAIR_BLOW_GESTURE = 'fidget_blow_hair';
/**
 * Lực gió lúc thổi hết sức tính theo độ cứng của khớp (đuôi khớp lệch chừng lực/độ cứng) và chiều dài
 * chuỗi: chuỗi nào cũng nhắm dịch chừng `LIFT_M` mét (cỡ gốc), chuỗi ngắn thì phải bẻ góc lớn hơn.
 */
const LIFT_M = 0.048;
const MIN_RATIO = 0.35;
const MAX_RATIO = 2.2;
const MIN_POWER = 0.2;
/** Trễ pha (giây) và biên độ của từng chuỗi, để mái không bay thành một mảng cứng. */
const DELAYS = [0, 0.065, 0.045, 0.085] as const;
const AMPS = [1, 0.65, 0.85, 0.6] as const;
/** Chuỗi ngoài cùng (dễ chĩa thành mũi nhọn) chỉ bay chừng này, và ngọn nó rủ trước khi hơi dứt hẳn. */
const OUTER_AMP = 0.6;
const OUTER_TIP_HOLD = 0.85;
/** Kênh `ou` của clip lúc thổi hết sức. */
const CLIP_OU = 0.3;

interface SpringJoint {
  readonly bone: THREE.Object3D;
  readonly child?: THREE.Object3D | null;
  settings: { gravityDir: THREE.Vector3; gravityPower: number; stiffness?: number };
}

interface BlowVrm {
  readonly scene: THREE.Object3D;
  readonly meta?: { metaVersion?: string };
  readonly springBoneManager?: { readonly joints: Iterable<unknown> } | null;
  readonly humanoid?: { getRawBoneNode: (name: never) => THREE.Object3D | null | undefined } | null;
  readonly expressionManager?: {
    setValue: (name: string, weight: number) => void;
    getExpression?: (name: string) => unknown;
  } | null;
}

interface Picked {
  joint: SpringJoint;
  dir: THREE.Vector3;
  power: number;
  /** Lực gió theo độ cứng của khớp, đã nhân biên độ chuỗi và độ cong dần về ngọn. */
  ratio: number;
  delay: number;
  /** Chuỗi nằm bên nào của đường giữa mặt: +1 hoặc -1. */
  side: number;
  /** Ngọn của chuỗi ngoài cùng: thả sớm. */
  earlyTip: boolean;
}

/**
 * Model có biểu cảm `pucker` thì dùng nó và tắt `ou`; chưa có thì `ou` nhỏ kèm chút mím (`ou` cao hơn
 * thành lỗ tối, trông như đang la).
 */
function mouth(vrm: BlowVrm, puff: number): void {
  const manager = vrm.expressionManager;
  if (!manager) return;
  const shape: Record<string, number> = manager.getExpression?.('pucker')
    ? { pucker: 0.9, ou: 0, angry_mouth: 0 }
    : { ou: CLIP_OU, angry_mouth: 0.2 };
  for (const [name, weight] of Object.entries(shape)) manager.setValue(name, weight * puff);
}

/** Chuỗi lò xo mọc giữa trán và rủ ra trước mặt. */
function pickFringe(vrm: BlowVrm): Picked[] {
  const bone = (name: string) => vrm.humanoid?.getRawBoneNode(name as never) ?? null;
  const head = bone('head');
  if (!head || !vrm.springBoneManager) return [];
  vrm.scene.updateWorldMatrix(true, true);
  const basis = vrm.scene.getWorldQuaternion(new THREE.Quaternion());
  const front = new THREE.Vector3(0, 0, vrm.meta?.metaVersion === '0' ? -1 : 1).applyQuaternion(basis);
  const up = new THREE.Vector3(0, 1, 0).applyQuaternion(basis);
  const side = new THREE.Vector3(1, 0, 0).applyQuaternion(basis);
  const scale = vrm.scene.getWorldScale(new THREE.Vector3()).x || 1;
  const eyes = head.getWorldPosition(new THREE.Vector3()).addScaledVector(up, 0.06 * scale);
  const eyeL = bone('leftEye');
  const eyeR = bone('rightEye');
  if (eyeL && eyeR) eyes.copy(eyeL.getWorldPosition(new THREE.Vector3())).add(eyeR.getWorldPosition(new THREE.Vector3())).multiplyScalar(0.5);

  const joints = [...vrm.springBoneManager.joints] as SpringJoint[];
  const byBone = new Map(joints.map((j) => [j.bone, j] as const));
  const inHead = (node: THREE.Object3D) => {
    for (let n: THREE.Object3D | null = node.parent; n; n = n.parent) if (n === head) return true;
    return false;
  };
  const chains = new Map<THREE.Object3D, SpringJoint[]>();
  for (const joint of joints) {
    if (!joint.child || !inHead(joint.bone)) continue;
    let root = joint.bone;
    while (root.parent && byBone.has(root.parent)) root = root.parent;
    chains.set(root, [...(chains.get(root) ?? []), joint]);
  }

  const at = new THREE.Vector3();
  const to = new THREE.Vector3();
  const local = (node: THREE.Object3D) => {
    node.getWorldPosition(at).sub(eyes);
    return { x: at.dot(side) / scale, y: at.dot(up) / scale, z: at.dot(front) / scale };
  };
  const fringe = [...chains].flatMap(([root, chain]) => {
    const start = local(root);
    const points = chain.map((j) => local(j.child as THREE.Object3D));
    if (Math.abs(start.x) >= 0.045 || start.y <= 0.05 || start.z <= -0.01) return [];
    if (!points.some((p) => p.z > 0.02)) return [];
    const lean = points.reduce((sum, p) => sum + p.x, 0) / points.length;
    return [{ chain, lean }];
  });
  const outer = fringe.length > 1 ? Math.max(...fringe.map((f) => Math.abs(f.lean))) : Infinity;
  const picked: Picked[] = [];
  fringe.forEach(({ chain, lean }, index) => {
    const isOuter = Math.abs(lean) >= outer;
    const length = chain.reduce(
      (sum, j) => sum + j.bone.getWorldPosition(at).distanceTo((j.child as THREE.Object3D).getWorldPosition(to)) / scale,
      0,
    );
    const base = Math.min(MAX_RATIO, Math.max(MIN_RATIO, LIFT_M / Math.max(1e-3, length)));
    const amp = isOuter ? OUTER_AMP : AMPS[index % AMPS.length]!;
    chain.forEach((joint, depth) => {
      const curl = 0.7 + (0.6 * depth) / Math.max(1, chain.length - 1);
      picked.push({
        joint,
        dir: joint.settings.gravityDir.clone(),
        power: joint.settings.gravityPower,
        ratio: base * curl * amp,
        delay: DELAYS[index % DELAYS.length]!,
        side: lean >= 0 ? 1 : -1,
        earlyTip: isOuter && depth > 0,
      });
    });
  });
  return picked;
}

export function createHairBlow() {
  let picked: Picked[] | null = null;
  let owner: BlowVrm | null = null;
  const wind = new THREE.Vector3();
  /** Nhịp gió gần đây, để chuỗi trễ pha đọc lại. */
  let history: { at: number; puff: number }[] = [];
  let clock = 0;
  /** Lúc bắt đầu hơi hiện tại (mái bay lên trước rồi mới dạt sang bên). */
  let since = 0;
  /** Đỉnh của hơi hiện tại. */
  let peak = 0;

  /** Trả lò xo về đúng giá trị trước khi thổi. */
  function reset(): void {
    for (const p of picked ?? []) {
      p.joint.settings.gravityDir.copy(p.dir);
      p.joint.settings.gravityPower = p.power;
    }
    picked = null;
    owner = null;
    history = [];
  }

  const past = (at: number) => {
    for (let i = history.length - 1; i >= 0; i--) if (history[i]!.at <= at) return history[i]!.puff;
    return 0;
  };

  return {
    reset,
    /** Gọi mỗi khung, sau khi đã trộn biểu cảm của clip và trước `vrm.update()`. */
    update(vrm: BlowVrm, gesture: string | null | undefined, blow: number | undefined, delta = 1 / 60): void {
      if (picked && owner !== vrm) reset();
      if (gesture !== HAIR_BLOW_GESTURE) {
        if (picked) reset();
        return;
      }
      const puff = Math.min(1, Math.max(0, (blow ?? 0) / CLIP_OU));
      clock += delta;
      if (puff <= 0 && (history.at(-1)?.puff ?? 0) <= 0 && history.every((h) => h.puff <= 0)) {
        if (picked) reset();
        return;
      }
      if (puff > 0 && (history.at(-1)?.puff ?? 0) <= 0) {
        since = clock;
        peak = 0;
      }
      peak = Math.max(peak, puff);
      history.push({ at: clock, puff });
      const oldest = clock - Math.max(...DELAYS) - 0.05;
      while (history.length && history[0]!.at < oldest) history.shift();
      if (puff > 0) mouth(vrm, puff);
      if (!picked) {
        picked = pickFringe(vrm);
        owner = vrm;
      }
      const basis = vrm.scene.getWorldQuaternion(new THREE.Quaternion());
      const flip = vrm.meta?.metaVersion === '0' ? -1 : 1;
      const scale = vrm.scene.getWorldScale(new THREE.Vector3()).x || 1;
      for (const p of picked) {
        let force = past(clock - p.delay);
        if (p.earlyTip && force < peak * OUTER_TIP_HOLD && clock - since > 0.3) force = 0;
        const sideways = 0.4 * Math.min(1, Math.max(0, (clock - p.delay - since - 0.18) / 0.3));
        const power = Math.max(MIN_POWER * scale, p.ratio * (p.joint.settings.stiffness ?? 1));
        // Hơi từ môi dưới thổi ngược lên, chúi ra trước để mái không ép vào trán.
        wind.set(p.side * sideways, 1, 0.75 * flip).normalize().applyQuaternion(basis).multiplyScalar(power * force);
        wind.addScaledVector(p.dir, p.power);
        const length = wind.length();
        p.joint.settings.gravityPower = length;
        if (length > 1e-6) p.joint.settings.gravityDir.copy(wind).divideScalar(length);
      }
    },
    /** Số khớp đang được thổi (cho kiểm thử và đo). */
    active: () => picked?.length ?? 0,
  };
}
