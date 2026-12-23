/**
 * Gió ngắn thổi tóc mái lúc Lyra làm động tác `fidget_blow_hair`.
 *
 * three-vrm cộng `gravityDir * gravityPower` vào đuôi mỗi khớp lò xo, nên đẩy một luồng gió là cộng thêm
 * vectơ gió vào "trọng lực" của các chuỗi mái, rồi trả đúng giá trị cũ. Nhịp gió là kênh `ou` thô của
 * chính clip (0..1) nên khớp ở mọi tốc độ phát; miệng chu cũng đặt ở đây vì lớp nhép môi bỏ khẩu hình
 * của clip. Chuỗi mái chọn theo vị trí trước trán, không theo tên. Không thổi thì không đụng
 * gì tới tóc.
 */
import * as THREE from 'three';

export const HAIR_BLOW_GESTURE = 'fidget_blow_hair';
/**
 * Lực gió lúc thổi hết sức tính theo độ cứng của khớp (đuôi khớp lệch chừng lực/độ cứng) và chiều dài
 * chuỗi: đuôi chuỗi nào cũng nhắm dịch chừng `LIFT_M` mét (cỡ gốc), chuỗi ngắn thì phải bẻ góc lớn hơn.
 */
const LIFT_M = 0.052;
const MIN_RATIO = 0.45;
const MAX_RATIO = 2.6;
const MIN_POWER = 0.25;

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
  readonly expressionManager?: { setValue: (name: string, weight: number) => void } | null;
}

interface Picked {
  joint: SpringJoint;
  dir: THREE.Vector3;
  power: number;
  /** Lực gió theo độ cứng của khớp. */
  ratio: number;
}

/** Model không có hình chu môi: `ou` vừa phải kèm chút mím ra môi tròn nhỏ; `ou` cao hơn thì thành lỗ tối. */
const PUCKER = { ou: 0.44, oh: 0.08, angry_mouth: 0.2 } as const;

/** Chuỗi lò xo nằm trong đầu, có ít nhất một đốt rủ trước mặt, ngang trán. */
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
  const rootOf = (joint: SpringJoint) => {
    let node = joint.bone;
    while (node.parent && byBone.has(node.parent)) node = node.parent;
    return node;
  };
  const fringeRoots = new Set<THREE.Object3D>();
  const at = new THREE.Vector3();
  for (const joint of joints) {
    if (!joint.child || !inHead(joint.bone)) continue;
    joint.child.getWorldPosition(at).sub(eyes);
    const x = Math.abs(at.dot(side)) / scale;
    const y = at.dot(up) / scale;
    const z = at.dot(front) / scale;
    if (z > 0.012 && x < 0.05 && y > -0.04 && y < 0.12) fringeRoots.add(rootOf(joint));
  }
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const lengths = new Map<THREE.Object3D, number>();
  for (const joint of joints) {
    const root = rootOf(joint);
    if (!joint.child || !fringeRoots.has(root)) continue;
    const bone = joint.bone.getWorldPosition(a).distanceTo(joint.child.getWorldPosition(b)) / scale;
    lengths.set(root, (lengths.get(root) ?? 0) + bone);
  }
  return joints
    .filter((joint) => fringeRoots.has(rootOf(joint)))
    .map((joint) => ({
      joint,
      dir: joint.settings.gravityDir.clone(),
      power: joint.settings.gravityPower,
      ratio: Math.min(MAX_RATIO, Math.max(MIN_RATIO, LIFT_M / Math.max(1e-3, lengths.get(rootOf(joint)) ?? 0))),
    }));
}

export function createHairBlow() {
  let picked: Picked[] | null = null;
  let owner: BlowVrm | null = null;
  const wind = new THREE.Vector3();
  /** Đã thổi được mấy giây (để mái bay lên trước rồi mới dạt sang bên). */
  let blown = 0;

  /** Trả lò xo về đúng giá trị trước khi thổi. */
  function reset(): void {
    for (const p of picked ?? []) {
      p.joint.settings.gravityDir.copy(p.dir);
      p.joint.settings.gravityPower = p.power;
    }
    picked = null;
    owner = null;
  }

  return {
    reset,
    /** Gọi mỗi khung, sau khi đã trộn biểu cảm của clip và trước `vrm.update()`. */
    update(vrm: BlowVrm, gesture: string | null | undefined, blow: number | undefined, delta = 1 / 60): void {
      const puff = gesture === HAIR_BLOW_GESTURE ? Math.min(1, Math.max(0, blow ?? 0)) : 0;
      if (picked && owner !== vrm) reset();
      if (puff <= 0) {
        if (picked) reset();
        blown = 0;
        return;
      }
      blown += delta;
      const sideways = 0.1 + 0.7 * Math.min(1, Math.max(0, (blown - 0.18) / 0.35));
      for (const [name, weight] of Object.entries(PUCKER)) vrm.expressionManager?.setValue(name, weight * puff);
      if (!picked) {
        picked = pickFringe(vrm);
        owner = vrm;
      }
      const basis = vrm.scene.getWorldQuaternion(new THREE.Quaternion());
      const flip = vrm.meta?.metaVersion === '0' ? -1 : 1;
      // Hơi từ môi dưới thổi ngược lên, chúi ra trước để mái không ép vào trán.
      const scale = vrm.scene.getWorldScale(new THREE.Vector3()).x || 1;
      for (const p of picked) {
        const power = Math.max(MIN_POWER * scale, p.ratio * (p.joint.settings.stiffness ?? 1));
        wind.set(-sideways * flip, 1, 0.75 * flip).normalize().applyQuaternion(basis).multiplyScalar(power * puff);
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
