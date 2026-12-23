/**
 * avatarSpringScale.ts — Thu/phóng lò xo (vật chặn, độ cứng, trọng lực) theo cỡ nhân vật
 * =====================================================================================
 * App đặt `avatarRoot.scale` = 0,45 (mặc định) hoặc theo ý người dùng. three-vrm đổi vị trí vật chặn
 * và độ dài xương lò xo theo ma trận world, nhưng `collider.shape.radius` và `joint.settings.hitRadius`
 * vẫn là mét nguyên cỡ. Ở 0,45 thì vật chặn to gấp ~2,2 lần so với thân: tóc và vạt áo bị đẩy xoè ra.
 * Hàm này nhân cả hai loại bán kính với cỡ nhân vật, luôn tính từ giá trị gốc nên gọi lại nhiều lần vô hại.
 *
 * `stiffness` và `gravityPower` cũng cộng vào đuôi xương theo mét world, nên không thu theo cỡ thì nhân vật
 * càng nhỏ tóc càng cứng. Hai số này lấy cỡ `SPRING_REFERENCE_SCALE` làm mốc: ở đúng cỡ mốc giữ nguyên số
 * trong tệp VRM (dáng tóc, áo đã duyệt), ở cỡ khác thì độ lay so với thân vẫn như ở cỡ mốc.
 */

/** Cỡ mặc định của widget; lò xo của các nhân vật được chỉnh và duyệt ở cỡ này. */
export const SPRING_REFERENCE_SCALE = 0.48;

interface ColliderShapeLike {
  radius?: number;
}

interface SpringScaleJointLike {
  readonly settings?: { hitRadius?: number; stiffness?: number; gravityPower?: number } | null;
  readonly colliderGroups?: Iterable<{
    readonly colliders?: Iterable<{ readonly shape?: ColliderShapeLike | null }> | null;
  }> | null;
}

export interface SpringScaleTarget {
  readonly springBoneManager?: { readonly joints?: Iterable<unknown> | null } | null;
}

const baseValues = new WeakMap<object, Map<string, number>>();

function scaleFromBase<K extends string>(owner: { [P in K]?: number }, key: K, scale: number): boolean {
  const current = owner[key];
  if (typeof current !== 'number' || !Number.isFinite(current)) return false;
  let bases = baseValues.get(owner);
  if (!bases) {
    bases = new Map();
    baseValues.set(owner, bases);
  }
  let base = bases.get(key);
  if (base === undefined) {
    base = current;
    bases.set(key, base);
  }
  (owner as Record<K, number>)[key] = base * scale;
  return true;
}

/**
 * Gọi sau khi nạp mô hình và mỗi lần đổi cỡ nhân vật.
 * @returns số bán kính đã đặt (0 nếu mô hình không có lò xo hoặc `scale` không hợp lệ)
 */
export function applySpringRadiusScale(vrm: SpringScaleTarget | null | undefined, scale: number): number {
  const joints = vrm?.springBoneManager?.joints;
  if (!joints || typeof joints[Symbol.iterator] !== 'function') return 0;
  if (!Number.isFinite(scale) || scale <= 0) return 0;

  const seen = new Set<object>();
  let count = 0;
  for (const raw of joints) {
    const joint = raw as SpringScaleJointLike | null;
    if (joint?.settings && !seen.has(joint.settings)) {
      seen.add(joint.settings);
      if (scaleFromBase(joint.settings, 'hitRadius', scale)) count += 1;
      scaleFromBase(joint.settings, 'stiffness', scale / SPRING_REFERENCE_SCALE);
      scaleFromBase(joint.settings, 'gravityPower', scale / SPRING_REFERENCE_SCALE);
    }
    for (const group of joint?.colliderGroups ?? []) {
      for (const collider of group?.colliders ?? []) {
        const shape = collider?.shape;
        if (!shape || seen.has(shape)) continue;
        seen.add(shape);
        if (scaleFromBase(shape, 'radius', scale)) count += 1;
      }
    }
  }
  return count;
}
