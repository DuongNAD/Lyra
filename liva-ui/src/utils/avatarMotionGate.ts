/**
 * Cổng "đang cử động": đo tốc độ góc THẬT của xương trên tư thế vừa áp, để không hạ còn 30 hình/giây
 * khi thân đang đi. Nhìn tư thế chứ không nhìn trạng thái: clip đứng chờ có sẵn đoạn đổi chân trụ, đưa
 * tay mà không cử chỉ hay trạng thái nào báo.
 *
 * Số đo trên Lyra (23/12/2026): đứng im 1,9–3,3°/s (thở), đổi chân trụ hay quay đầu 5–37°/s.
 */
import type { Quaternion } from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';

export const MOTION_ENTER_DEG_PER_S = 4;
/** Giữ nhịp đầy thêm chừng này sau khi thân lắng, để nhịp vẽ không bật tắt liên tục. */
export const MOTION_HOLD_S = 0.8;

const BONES = [
  'hips', 'spine', 'chest', 'neck', 'head',
  'leftUpperArm', 'rightUpperArm', 'leftLowerArm', 'rightLowerArm', 'leftHand', 'rightHand',
  'leftUpperLeg', 'rightUpperLeg', 'leftLowerLeg', 'rightLowerLeg',
] as VRMHumanBoneName[];

export interface MotionGate {
  /** Gọi mỗi khung đã vẽ, sau khi tư thế đã áp xong. */
  sample(vrm: VRM | null, deltaSeconds: number): void;
  readonly moving: boolean;
}

export function createAvatarMotionGate(): MotionGate {
  // Khoá theo nút xương: đổi model là tự đo lại từ đầu.
  const previous = new WeakMap<object, Quaternion>();
  let holdLeft = 0;

  return {
    sample(vrm, deltaSeconds) {
      if (deltaSeconds <= 0) return;
      let fastest = 0;
      for (const name of BONES) {
        const node = vrm?.humanoid?.getNormalizedBoneNode(name);
        if (!node?.quaternion) continue;
        const last = previous.get(node);
        if (!last) {
          previous.set(node, node.quaternion.clone());
          continue;
        }
        fastest = Math.max(fastest, last.angleTo(node.quaternion));
        last.copy(node.quaternion);
      }
      const degPerS = (fastest * 180) / Math.PI / deltaSeconds;
      holdLeft = degPerS > MOTION_ENTER_DEG_PER_S ? MOTION_HOLD_S : Math.max(0, holdLeft - deltaSeconds);
    },
    get moving() {
      return holdLeft > 0;
    },
  };
}
