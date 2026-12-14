/**
 * vrmSpringSolver.ts — Bộ giải Verlet `VRMC_springBone-1.0` ở bước cố định 1/60 s cho KA22
 * ========================================================================================
 * Mô phỏng các chuỗi lò xo tóc/váy khai báo trong VRM 1.0 (cùng các collider sphere/capsule)
 * chạy 2 bước con 1/60 s cho mỗi khung 30 Hz (khớp bất biến K211), đo:
 *   1. Độ dãn chuỗi (`maxStretchRatio`, `maxStretchAbsM`);
 *   2. Độ xuyên vào collider đầu/thân (`maxColliderPenetrationM`);
 *   3. Tính hữu hạn của toàn bộ toạ độ khớp lò xo.
 *
 * Thuần TypeScript + Three.js math — không phụ thuộc DOM/WebGL/fs/console.
 */

import * as THREE from 'three';
import type { SpringChainDef, SpringColliderDef, VrmRigData } from './glbRigLoader';

export interface BoneWorldTransform {
  readonly position: THREE.Vector3;
  readonly quaternion: THREE.Quaternion;
}

export interface SpringStepStats {
  readonly hasNonFinite: boolean;
  readonly maxStretchRatio: number;
  readonly maxStretchAbsM: number;
  readonly maxStretchChain: string;
  readonly maxPenetrationM: number;
  readonly maxPenetrationChain: string;
  readonly maxPenetrationBone: string;
}

interface JointRuntimeState {
  readonly defIndex: number;
  readonly restLocalDir: THREE.Vector3;
  readonly boneLength: number;
  readonly currentTail: THREE.Vector3;
  readonly prevTail: THREE.Vector3;
}

interface ChainRuntimeState {
  readonly def: SpringChainDef;
  readonly joints: JointRuntimeState[];
}

function closestPointOnSegment(
  p: THREE.Vector3,
  a: THREE.Vector3,
  b: THREE.Vector3,
  out: THREE.Vector3,
): THREE.Vector3 {
  const abX = b.x - a.x;
  const abY = b.y - a.y;
  const abZ = b.z - a.z;
  const lenSq = abX * abX + abY * abY + abZ * abZ;
  if (lenSq <= 1e-12) {
    return out.copy(a);
  }
  const t = Math.max(
    0,
    Math.min(1, ((p.x - a.x) * abX + (p.y - a.y) * abY + (p.z - a.z) * abZ) / lenSq),
  );
  return out.set(a.x + abX * t, a.y + abY * t, a.z + abZ * t);
}

/**
 * Biến đổi một điểm ở không gian thế giới lúc nghỉ (`restWorldPoint`) sang vị trí thế giới
 * hiện tại theo biến đổi của xương `attachedBone` trên rig chuẩn hoá (rest rotation = identity).
 */
function transformRestPointByBone(
  restWorldPoint: readonly [number, number, number],
  boneName: string,
  rig: VrmRigData,
  boneWorld: ReadonlyMap<string, BoneWorldTransform>,
  out: THREE.Vector3,
): THREE.Vector3 {
  const boneRest = rig.boneRestWorldPos[boneName];
  const cur = boneWorld.get(boneName);
  if (!boneRest || !cur) {
    return out.set(restWorldPoint[0], restWorldPoint[1], restWorldPoint[2]);
  }
  out.set(
    restWorldPoint[0] - boneRest[0],
    restWorldPoint[1] - boneRest[1],
    restWorldPoint[2] - boneRest[2],
  );
  out.applyQuaternion(cur.quaternion).add(cur.position);
  return out;
}

export class VrmSpringSolver {
  private readonly rig: VrmRigData;
  private readonly colliderById: ReadonlyMap<number, SpringColliderDef>;
  private readonly chains: ChainRuntimeState[] = [];

  constructor(rig: VrmRigData) {
    this.rig = rig;
    const colMap = new Map<number, SpringColliderDef>();
    for (const c of rig.colliders) {
      colMap.set(c.id, c);
    }
    this.colliderById = colMap;
    this.reset();
  }

  public reset(): void {
    this.chains.length = 0;
    for (const chain of this.rig.springs) {
      const joints: JointRuntimeState[] = [];
      for (let i = 0; i < chain.joints.length - 1; i += 1) {
        const head = new THREE.Vector3(...chain.joints[i].restWorldPos);
        const tail = new THREE.Vector3(...chain.joints[i + 1].restWorldPos);
        const diff = tail.clone().sub(head);
        const len = Math.max(1e-4, diff.length());
        joints.push({
          defIndex: i,
          restLocalDir: diff.divideScalar(len),
          boneLength: len,
          currentTail: tail.clone(),
          prevTail: tail.clone(),
        });
      }
      if (joints.length > 0) {
        this.chains.push({ def: chain, joints });
      }
    }
  }

  /**
   * Bước toàn bộ chuỗi lò xo thêm `deltaSeconds` (tách thành `substeps` bước cố định 1/60 s).
   * Tham số `injectStretchFactor` (> 1) chỉ dùng cho phép hiệu chuẩn gây lỗi có chủ đích.
   */
  public step(
    deltaSeconds: number,
    boneWorld: ReadonlyMap<string, BoneWorldTransform>,
    substeps = 2,
    injectStretchFactor = 1.0,
  ): SpringStepStats {
    if (this.chains.length === 0) {
      return {
        hasNonFinite: false,
        maxStretchRatio: 0,
        maxStretchAbsM: 0,
        maxStretchChain: '',
        maxPenetrationM: 0,
        maxPenetrationChain: '',
        maxPenetrationBone: '',
      };
    }

    const steps = Math.max(1, Math.floor(substeps));
    const dt = Math.min(0.05, Math.max(1e-4, deltaSeconds / steps));

    // Tính vị trí collider thế giới 1 lần cho bước hiện tại
    const worldColliders = new Map<
      number,
      { def: SpringColliderDef; head: THREE.Vector3; tail: THREE.Vector3 | null }
    >();
    for (const [id, col] of this.colliderById.entries()) {
      const head = transformRestPointByBone(
        col.restOffsetWorld,
        col.attachedBone,
        this.rig,
        boneWorld,
        new THREE.Vector3(),
      );
      const tail =
        col.shape === 'capsule' && col.restTailWorld
          ? transformRestPointByBone(
              col.restTailWorld,
              col.attachedBone,
              this.rig,
              boneWorld,
              new THREE.Vector3(),
            )
          : null;
      worldColliders.set(id, { def: col, head, tail });
    }

    let hasNonFinite = false;
    let maxStretchRatio = 0;
    let maxStretchAbsM = 0;
    let maxStretchChain = '';
    let maxPenetrationM = 0;
    let maxPenetrationChain = '';
    let maxPenetrationBone = '';

    const headPos = new THREE.Vector3();
    const nextTail = new THREE.Vector3();
    const inertia = new THREE.Vector3();
    const stiffnessVec = new THREE.Vector3();
    const gravityVec = new THREE.Vector3();
    const closestPt = new THREE.Vector3();
    const pushDir = new THREE.Vector3();
    const boneQuatIdentity = new THREE.Quaternion();

    for (let s = 0; s < steps; s += 1) {
      for (const chain of this.chains) {
        const attachedQuat =
          boneWorld.get(chain.def.attachedBone)?.quaternion ?? boneQuatIdentity;

        for (let jIdx = 0; jIdx < chain.joints.length; jIdx += 1) {
          const joint = chain.joints[jIdx];
          const jDef = chain.def.joints[joint.defIndex];

          if (jIdx === 0) {
            transformRestPointByBone(
              jDef.restWorldPos,
              chain.def.attachedBone,
              this.rig,
              boneWorld,
              headPos,
            );
          } else {
            headPos.copy(chain.joints[jIdx - 1].currentTail);
          }

          // Verlet integration theo VRMC_springBone-1.0
          inertia
            .copy(joint.currentTail)
            .sub(joint.prevTail)
            .multiplyScalar(1 - jDef.dragForce);
          stiffnessVec
            .copy(joint.restLocalDir)
            .applyQuaternion(attachedQuat)
            .multiplyScalar(dt * jDef.stiffness);
          gravityVec
            .set(jDef.gravityDir[0], jDef.gravityDir[1], jDef.gravityDir[2])
            .multiplyScalar(dt * jDef.gravityPower);

          nextTail.copy(joint.currentTail).add(inertia).add(stiffnessVec).add(gravityVec);

          // Ràng buộc chiều dài chuỗi (có thể tiêm hệ số dãn giả ở chế độ hiệu chuẩn)
          const targetLen = joint.boneLength * injectStretchFactor;
          pushDir.copy(nextTail).sub(headPos);
          const rawDist = pushDir.length();
          if (rawDist > 1e-8) {
            pushDir.multiplyScalar(targetLen / rawDist);
            nextTail.copy(headPos).add(pushDir);
          } else {
            nextTail
              .copy(joint.restLocalDir)
              .applyQuaternion(attachedQuat)
              .multiplyScalar(targetLen)
              .add(headPos);
          }

          // Đẩy ra ngoài collider của chuỗi
          for (const colId of chain.def.colliderIds) {
            const wc = worldColliders.get(colId);
            if (!wc) continue;
            if (wc.def.shape === 'capsule' && wc.tail) {
              closestPointOnSegment(nextTail, wc.head, wc.tail, closestPt);
            } else {
              closestPt.copy(wc.head);
            }
            pushDir.copy(nextTail).sub(closestPt);
            const dist = pushDir.length();
            const minR = wc.def.radius + jDef.hitRadius;
            if (dist < minR) {
              if (dist > 1e-8) {
                pushDir.multiplyScalar((minR - dist) / dist);
                nextTail.add(pushDir);
              } else {
                nextTail.y += minR;
              }
              // Tái chuẩn chiều dài sau đẩy collider
              pushDir.copy(nextTail).sub(headPos);
              const dAfter = pushDir.length();
              if (dAfter > 1e-8) {
                pushDir.multiplyScalar(targetLen / dAfter);
                nextTail.copy(headPos).add(pushDir);
              }
            }
          }

          joint.prevTail.copy(joint.currentTail);
          joint.currentTail.copy(nextTail);

          if (
            !Number.isFinite(joint.currentTail.x) ||
            !Number.isFinite(joint.currentTail.y) ||
            !Number.isFinite(joint.currentTail.z)
          ) {
            hasNonFinite = true;
            continue;
          }

          // Đo lại dãn thực tế và độ xuyên sót lại ở bước cuối cùng của khung
          if (s === steps - 1) {
            const actualLen = joint.currentTail.distanceTo(headPos);
            const stretchAbs = Math.abs(actualLen - joint.boneLength);
            const stretchRatio = stretchAbs / Math.max(1e-4, joint.boneLength);
            if (stretchRatio > maxStretchRatio) {
              maxStretchRatio = stretchRatio;
              maxStretchAbsM = stretchAbs;
              maxStretchChain = `${chain.def.name}:${jDef.name}`;
            }

            // Kiểm độ xuyên vào collider đầu/thân (chỉ tính các collider thuộc đầu/cổ/thân)
            for (const colId of chain.def.colliderIds) {
              const wc = worldColliders.get(colId);
              if (!wc) continue;
              const b = wc.def.attachedBone;
              if (
                b !== 'head' &&
                b !== 'neck' &&
                b !== 'upperChest' &&
                b !== 'chest' &&
                b !== 'spine' &&
                b !== 'hips'
              ) {
                continue;
              }
              if (wc.def.shape === 'capsule' && wc.tail) {
                closestPointOnSegment(joint.currentTail, wc.head, wc.tail, closestPt);
              } else {
                closestPt.copy(wc.head);
              }
              const dist = joint.currentTail.distanceTo(closestPt);
              const penetration = wc.def.radius + jDef.hitRadius - dist;
              if (penetration > maxPenetrationM) {
                maxPenetrationM = penetration;
                maxPenetrationChain = `${chain.def.name}:${jDef.name}`;
                maxPenetrationBone = b;
              }
            }
          }
        }
      }
    }

    return {
      hasNonFinite,
      maxStretchRatio,
      maxStretchAbsM,
      maxStretchChain,
      maxPenetrationM,
      maxPenetrationChain,
      maxPenetrationBone,
    };
  }
}
