/**
 * avatarSpringScale.ts — Thu/phóng bán kính vật chặn lò xo theo cỡ nhân vật
 * =========================================================================
 * App đặt `avatarRoot.scale` = 0,45 (mặc định) hoặc theo ý người dùng. three-vrm đổi vị trí vật chặn
 * và độ dài xương lò xo theo ma trận world, nhưng `collider.shape.radius` và `joint.settings.hitRadius`
 * vẫn là mét nguyên cỡ. Ở 0,45 thì vật chặn to gấp ~2,2 lần so với thân: tóc và vạt áo bị đẩy xoè ra.
 * Hàm này nhân cả hai loại bán kính với cỡ nhân vật, luôn tính từ giá trị gốc nên gọi lại nhiều lần vô hại.
 */

interface ColliderShapeLike {
  radius?: number;
}

interface SpringScaleJointLike {
  readonly settings?: { hitRadius?: number } | null;
  readonly colliderGroups?: Iterable<{
    readonly colliders?: Iterable<{ readonly shape?: ColliderShapeLike | null }> | null;
  }> | null;
}

export interface SpringScaleTarget {
  readonly springBoneManager?: { readonly joints?: Iterable<unknown> | null } | null;
}

const baseRadii = new WeakMap<object, number>();

function scaleRadius<K extends string>(owner: { [P in K]?: number }, key: K, scale: number): boolean {
  const current = owner[key];
  if (typeof current !== 'number' || !Number.isFinite(current)) return false;
  let base = baseRadii.get(owner);
  if (base === undefined) {
    base = current;
    baseRadii.set(owner, base);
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
      if (scaleRadius(joint.settings, 'hitRadius', scale)) count += 1;
    }
    for (const group of joint?.colliderGroups ?? []) {
      for (const collider of group?.colliders ?? []) {
        const shape = collider?.shape;
        if (!shape || seen.has(shape)) continue;
        seen.add(shape);
        if (scaleRadius(shape, 'radius', scale)) count += 1;
      }
    }
  }
  return count;
}
