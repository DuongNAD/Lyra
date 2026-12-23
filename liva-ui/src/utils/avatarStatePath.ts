/**
 * Đường tay lúc đổi giữa đứng yên, nghĩ, nghe và nói.
 *
 * Trộn thẳng hai tư thế (slerp) kéo bàn tay đi ngang trước vùng dưới thắt lưng. Giữa đường, hai cánh tay được
 * xoay thêm cho vòng ra ngoài thân; ở hai đầu phần xoay thêm bằng 0 nên tư thế giữ không đổi. Phần này chỉ phụ
 * thuộc mức trộn đang có, nên đổi ý giữa chừng thì tay đi ngược đúng đường cũ, không nhảy.
 */
import * as THREE from 'three';

type Angles = [number, number, number];
export type ArmBow = Readonly<Record<string, readonly [number, number, number]>>;

/** Xoay thêm (radian, Euler XYZ, nhân sau) ở mức trộn giữa đường. Bảng `think`: dáng nghĩ, tay đi xa nhất. */
export const STATE_ARM_BOW: { think: ArmBow; chat: ArmBow } = {
  think: {
    leftUpperArm: [-0.114, -0.471, 1.184], leftLowerArm: [-0.128, -0.082, 0.313],
    rightUpperArm: [0.347, -0.272, -0.867], rightLowerArm: [0.361, 0.208, -0.519],
  },
  chat: {
    leftUpperArm: [0.282, -0.12, 0.436], leftLowerArm: [-0.079, 0.156, -0.201],
    rightUpperArm: [0.149, -0.408, -0.483], rightLowerArm: [-0.09, 0.205, -0.098],
  },
};

/** 0 ở hai đầu, 0,5 ở giữa đường. */
export const bowShape = (weight: number): number => (weight > 0 && weight < 1 ? 2 * weight * (1 - weight) : 0);

const q = new THREE.Quaternion();
const extra = new THREE.Quaternion();
const e = new THREE.Euler();

/** Trả tư thế đã vòng tay ra ngoài. `think` và `chat` là `bowShape` của mức trộn tương ứng. */
export function bowArms<P extends Readonly<Partial<Record<string, readonly [number, number, number]>>>>(
  pose: P,
  think: number,
  chat: number,
): P {
  if (think <= 0 && chat <= 0) return pose;
  const out: Record<string, Angles> = { ...(pose as unknown as Record<string, Angles>) };
  for (const bone of Object.keys(STATE_ARM_BOW.think)) {
    const a = STATE_ARM_BOW.think[bone];
    const b = STATE_ARM_BOW.chat[bone];
    const now = out[bone] ?? [0, 0, 0];
    q.setFromEuler(e.set(now[0], now[1], now[2], 'XYZ'));
    extra.setFromEuler(e.set(a[0] * think + b[0] * chat, a[1] * think + b[1] * chat, a[2] * think + b[2] * chat, 'XYZ'));
    e.setFromQuaternion(q.multiply(extra), 'XYZ');
    out[bone] = [e.x, e.y, e.z];
  }
  return out as unknown as P;
}
