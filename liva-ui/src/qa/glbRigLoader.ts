/**
 * glbRigLoader.ts — Bộ đọc GLB/VRM/VRMA thuần Node & Three.js Math cho KA22
 * =========================================================================
 * Nạp khung xương humanoid VRM 1.0 (`VRMC_vrm`) / VRM 0.x (`VRM`), lò xo tóc/váy
 * (`VRMC_springBone` / `secondaryAnimation`), biểu cảm, giới hạn `lookAt` và
 * hoạt ảnh VRMA (`VRMC_vrm_animation`) trực tiếp từ bộ đệm nhị phân GLB mà không cần
 * WebGL, GPU hay giải mã ảnh texture.
 *
 * Công thức retargeting VRMA bám chính xác `@pixiv/three-vrm-animation` v3.5.2:
 *   q_norm = q_parentWorldRest * q_raw_sample * inv(q_boneWorldRest)
 *   hips_pos = applyMatrix4(v, hipsParentWorldMatrix) * (targetHipsY / animHipsY)
 *
 * Thuần TypeScript + Three.js math — không gọi `fs`, không gọi `console`.
 */

import * as THREE from 'three';

const GLB_MAGIC = 0x46546c67; // 'glTF'
const GLB_CHUNK_JSON = 0x4e4f534a; // 'JSON'
const GLB_CHUNK_BIN = 0x004e4942; // 'BIN\0'

/** Cha chuẩn của mỗi xương humanoid theo đặc tả VRM 1.0 (`VRMHumanBoneParentMap`). */
export const VRM_BONE_PARENT_MAP: Readonly<Record<string, string | null>> = Object.freeze({
  hips: null,
  spine: 'hips',
  chest: 'spine',
  upperChest: 'chest',
  neck: 'upperChest',
  head: 'neck',
  leftEye: 'head',
  rightEye: 'head',
  jaw: 'head',
  leftUpperLeg: 'hips',
  leftLowerLeg: 'leftUpperLeg',
  leftFoot: 'leftLowerLeg',
  leftToes: 'leftFoot',
  rightUpperLeg: 'hips',
  rightLowerLeg: 'rightUpperLeg',
  rightFoot: 'rightLowerLeg',
  rightToes: 'rightFoot',
  leftShoulder: 'upperChest',
  leftUpperArm: 'leftShoulder',
  leftLowerArm: 'leftUpperArm',
  leftHand: 'leftLowerArm',
  rightShoulder: 'upperChest',
  rightUpperArm: 'rightShoulder',
  rightLowerArm: 'rightUpperArm',
  rightHand: 'rightLowerArm',
  leftThumbMetacarpal: 'leftHand',
  leftThumbProximal: 'leftThumbMetacarpal',
  leftThumbDistal: 'leftThumbProximal',
  leftIndexProximal: 'leftHand',
  leftIndexIntermediate: 'leftIndexProximal',
  leftIndexDistal: 'leftIndexIntermediate',
  leftMiddleProximal: 'leftHand',
  leftMiddleIntermediate: 'leftMiddleProximal',
  leftMiddleDistal: 'leftMiddleIntermediate',
  leftRingProximal: 'leftHand',
  leftRingIntermediate: 'leftRingProximal',
  leftRingDistal: 'leftRingIntermediate',
  leftLittleProximal: 'leftHand',
  leftLittleIntermediate: 'leftLittleProximal',
  leftLittleDistal: 'leftLittleIntermediate',
  rightThumbMetacarpal: 'rightHand',
  rightThumbProximal: 'rightThumbMetacarpal',
  rightThumbDistal: 'rightThumbProximal',
  rightIndexProximal: 'rightHand',
  rightIndexIntermediate: 'rightIndexProximal',
  rightIndexDistal: 'rightIndexIntermediate',
  rightMiddleProximal: 'rightHand',
  rightMiddleIntermediate: 'rightMiddleProximal',
  rightMiddleDistal: 'rightMiddleIntermediate',
  rightRingProximal: 'rightHand',
  rightRingIntermediate: 'rightRingProximal',
  rightRingDistal: 'rightRingIntermediate',
  rightLittleProximal: 'rightHand',
  rightLittleIntermediate: 'rightLittleProximal',
  rightLittleDistal: 'rightLittleIntermediate',
});

export interface ParsedGlb {
  readonly json: GlbJson;
  readonly bin: Uint8Array;
}

interface GlbBufferView {
  buffer?: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
}

interface GlbAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  normalized?: boolean;
  count: number;
  type: 'SCALAR' | 'VEC2' | 'VEC3' | 'VEC4' | 'MAT2' | 'MAT3' | 'MAT4';
}

interface GlbNode {
  name?: string;
  children?: number[];
  translation?: [number, number, number];
  rotation?: [number, number, number, number];
  scale?: [number, number, number];
  matrix?: number[];
}

interface GlbAnimationSampler {
  input: number;
  output: number;
  interpolation?: 'LINEAR' | 'STEP' | 'CUBICSPLINE';
}

interface GlbAnimationChannel {
  sampler: number;
  target: {
    node?: number;
    path: string;
  };
}

interface GlbAnimation {
  name?: string;
  channels?: GlbAnimationChannel[];
  samplers?: GlbAnimationSampler[];
}

interface VrmcSpringCollider {
  node?: number;
  shape?: {
    sphere?: { offset?: [number, number, number]; radius?: number };
    capsule?: {
      offset?: [number, number, number];
      radius?: number;
      tail?: [number, number, number];
    };
  };
}

interface VrmcSpringColliderGroup {
  name?: string;
  colliders?: number[];
}

interface VrmcSpringJoint {
  node?: number;
  hitRadius?: number;
  stiffness?: number;
  gravityPower?: number;
  gravityDir?: [number, number, number];
  dragForce?: number;
}

interface VrmcSpringChain {
  name?: string;
  joints?: VrmcSpringJoint[];
  colliderGroups?: number[];
  center?: number;
}

interface GlbJson {
  scenes?: Array<{ nodes?: number[] }>;
  scene?: number;
  nodes?: GlbNode[];
  bufferViews?: GlbBufferView[];
  accessors?: GlbAccessor[];
  animations?: GlbAnimation[];
  extensions?: {
    VRMC_vrm?: {
      specVersion?: string;
      humanoid?: {
        humanBones?: Record<string, { node?: number } | undefined>;
      };
      expressions?: {
        preset?: Record<string, { overrideBlink?: string; overrideMouth?: string } | undefined>;
        custom?: Record<string, { overrideBlink?: string; overrideMouth?: string } | undefined>;
      };
      lookAt?: {
        offsetFromHeadBone?: [number, number, number];
        rangeMapHorizontalInner?: { inputMaxValue?: number; outputScale?: number };
        rangeMapHorizontalOuter?: { inputMaxValue?: number; outputScale?: number };
        rangeMapVerticalDown?: { inputMaxValue?: number; outputScale?: number };
        rangeMapVerticalUp?: { inputMaxValue?: number; outputScale?: number };
      };
    };
    VRMC_springBone?: {
      colliders?: VrmcSpringCollider[];
      colliderGroups?: VrmcSpringColliderGroup[];
      springs?: VrmcSpringChain[];
    };
    VRMC_vrm_animation?: {
      specVersion?: string;
      humanoid?: {
        humanBones?: Record<string, { node?: number } | undefined>;
      };
      expressions?: {
        preset?: Record<string, { node?: number } | undefined>;
        custom?: Record<string, { node?: number } | undefined>;
      };
      lookAt?: {
        node?: number;
        offsetFromHeadBone?: [number, number, number];
      };
    };
    VRM?: {
      humanoid?: {
        humanBones?: Array<{ bone?: string; node?: number }>;
      };
      blendShapeMaster?: {
        blendShapeGroups?: Array<{ presetName?: string; name?: string }>;
      };
      secondaryAnimation?: {
        boneGroups?: Array<{
          comment?: string;
          stiffiness?: number;
          gravityPower?: number;
          gravityDir?: { x?: number; y?: number; z?: number };
          dragForce?: number;
          hitRadius?: number;
          bones?: number[];
          colliderGroups?: number[];
        }>;
        colliderGroups?: Array<{
          node?: number;
          colliders?: Array<{
            offset?: { x?: number; y?: number; z?: number };
            radius?: number;
          }>;
        }>;
      };
    };
  };
}

export interface SpringColliderDef {
  readonly id: number;
  readonly attachedBone: string;
  readonly shape: 'sphere' | 'capsule';
  /** Toạ độ gốc (và đuôi nếu là capsule) tính theo không gian thế giới ở tư thế nghỉ (rest pose). */
  readonly restOffsetWorld: readonly [number, number, number];
  readonly restTailWorld?: readonly [number, number, number];
  readonly radius: number;
}

export interface SpringJointDef {
  readonly nodeIndex: number;
  readonly name: string;
  readonly restWorldPos: readonly [number, number, number];
  readonly hitRadius: number;
  readonly stiffness: number;
  readonly gravityPower: number;
  readonly gravityDir: readonly [number, number, number];
  readonly dragForce: number;
}

export interface SpringChainDef {
  readonly name: string;
  readonly attachedBone: string;
  readonly joints: readonly SpringJointDef[];
  readonly colliderIds: readonly number[];
}

export interface VrmLookAtLimits {
  readonly maxHorizontalOuterDeg: number;
  readonly maxHorizontalInnerDeg: number;
  readonly maxVerticalUpDeg: number;
  readonly maxVerticalDownDeg: number;
}

export interface VrmRigData {
  readonly id: string;
  readonly label: string;
  readonly path: string;
  readonly vrmVersion: '1.0' | '0.x' | 'synthetic';
  /** Vị trí thế giới của từng xương humanoid ở tư thế nghỉ T-pose / A-pose (đã đổi hướng +Z cho VRM 0.x). */
  readonly boneRestWorldPos: Readonly<Record<string, readonly [number, number, number]>>;
  readonly boneNames: readonly string[];
  readonly restFloorY: number;
  readonly restHeightM: number;
  readonly restHipsY: number;
  readonly expressions: readonly string[];
  readonly lookAtLimits: VrmLookAtLimits;
  readonly colliders: readonly SpringColliderDef[];
  readonly springs: readonly SpringChainDef[];
}

export interface VrmaQuatTrack {
  readonly times: readonly number[];
  readonly values: readonly number[]; // [x,y,z,w,...] đã retarget chuẩn VRM 1.0 normalized
}

export interface VrmaVec3Track {
  readonly times: readonly number[];
  readonly values: readonly number[]; // [x,y,z,...] thế giới trước khi nhân tỉ lệ chiều cao hông đích
}

export interface VrmaScalarTrack {
  readonly times: readonly number[];
  readonly values: readonly number[];
}

export interface LoadedVrmaClip {
  readonly key: string;
  readonly path: string;
  readonly loop: boolean;
  readonly durationS: number;
  readonly restHipsY: number;
  readonly boneRotations: Readonly<Record<string, VrmaQuatTrack>>;
  readonly hipsTranslation: VrmaVec3Track | null;
  readonly expressions: Readonly<Record<string, VrmaScalarTrack>>;
  readonly lookAtRotation: VrmaQuatTrack | null;
}

const COMPONENT_SIZE: Readonly<Record<number, number>> = Object.freeze({
  5120: 1, // BYTE
  5121: 1, // UNSIGNED_BYTE
  5122: 2, // SHORT
  5123: 2, // UNSIGNED_SHORT
  5125: 4, // UNSIGNED_INT
  5126: 4, // FLOAT
});

const ACCESSOR_COMPONENTS: Readonly<Record<GlbAccessor['type'], number>> = Object.freeze({
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
});

export function parseGlb(bytes: Uint8Array): ParsedGlb {
  if (bytes.byteLength < 20) {
    throw new Error(`Tệp GLB quá ngắn (${bytes.byteLength} byte)`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== GLB_MAGIC) {
    throw new Error(`Không phải tệp GLB hợp lệ (magic=0x${magic.toString(16)})`);
  }
  const totalLen = Math.min(view.getUint32(8, true), bytes.byteLength);

  let offset = 12;
  let json: GlbJson | null = null;
  let bin: Uint8Array = new Uint8Array(0);

  const decoder = new TextDecoder('utf-8');
  while (offset + 8 <= totalLen) {
    const chunkLen = view.getUint32(offset, true);
    const chunkType = view.getUint32(offset + 4, true);
    offset += 8;
    if (offset + chunkLen > totalLen) {
      throw new Error('Chunk GLB vượt quá độ dài tệp');
    }
    const slice = bytes.subarray(offset, offset + chunkLen);
    if (chunkType === GLB_CHUNK_JSON && json === null) {
      json = JSON.parse(decoder.decode(slice)) as GlbJson;
    } else if (chunkType === GLB_CHUNK_BIN && bin.byteLength === 0) {
      bin = slice;
    }
    offset += chunkLen;
  }

  if (!json) {
    throw new Error('Tệp GLB thiếu chunk JSON');
  }
  return { json, bin };
}

function readAccessorFloatArray(glb: ParsedGlb, accessorIndex: number): Float32Array {
  const accessor = glb.json.accessors?.[accessorIndex];
  if (!accessor) {
    throw new Error(`Thiếu accessor #${accessorIndex}`);
  }
  const numComp = ACCESSOR_COMPONENTS[accessor.type];
  const compSize = COMPONENT_SIZE[accessor.componentType];
  if (!numComp || !compSize) {
    throw new Error(`Không hỗ trợ accessor type=${accessor.type} componentType=${accessor.componentType}`);
  }
  const out = new Float32Array(accessor.count * numComp);
  if (accessor.bufferView === undefined) {
    return out;
  }
  const bv = glb.json.bufferViews?.[accessor.bufferView];
  if (!bv) {
    throw new Error(`Thiếu bufferView #${accessor.bufferView}`);
  }

  const baseOffset = (bv.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
  const stride = bv.byteStride ?? numComp * compSize;
  const view = new DataView(glb.bin.buffer, glb.bin.byteOffset, glb.bin.byteLength);

  for (let i = 0; i < accessor.count; i += 1) {
    const rowStart = baseOffset + i * stride;
    for (let c = 0; c < numComp; c += 1) {
      const pos = rowStart + c * compSize;
      let val: number;
      switch (accessor.componentType) {
        case 5126:
          val = view.getFloat32(pos, true);
          break;
        case 5120:
          val = view.getInt8(pos);
          if (accessor.normalized) val = Math.max(-1, val / 127);
          break;
        case 5121:
          val = view.getUint8(pos);
          if (accessor.normalized) val = val / 255;
          break;
        case 5122:
          val = view.getInt16(pos, true);
          if (accessor.normalized) val = Math.max(-1, val / 32767);
          break;
        case 5123:
          val = view.getUint16(pos, true);
          if (accessor.normalized) val = val / 65535;
          break;
        case 5125:
          val = view.getUint32(pos, true);
          break;
        default:
          val = 0;
      }
      out[i * numComp + c] = val;
    }
  }
  return out;
}

interface BuiltSceneGraph {
  readonly objects: THREE.Object3D[];
  readonly parentIndex: Int32Array;
}

function buildNodeSceneGraph(json: GlbJson): BuiltSceneGraph {
  const nodes = json.nodes ?? [];
  const objects: THREE.Object3D[] = [];
  const parentIndex = new Int32Array(nodes.length).fill(-1);

  for (let i = 0; i < nodes.length; i += 1) {
    const def = nodes[i];
    const obj = new THREE.Object3D();
    obj.name = def.name ?? `node_${i}`;
    if (Array.isArray(def.matrix) && def.matrix.length === 16) {
      const m = new THREE.Matrix4().fromArray(def.matrix);
      m.decompose(obj.position, obj.quaternion, obj.scale);
    } else {
      if (def.translation) obj.position.fromArray(def.translation);
      if (def.rotation) obj.quaternion.fromArray(def.rotation);
      if (def.scale) obj.scale.fromArray(def.scale);
    }
    objects.push(obj);
  }

  for (let i = 0; i < nodes.length; i += 1) {
    const children = nodes[i].children;
    if (!Array.isArray(children)) continue;
    for (const childIdx of children) {
      if (childIdx >= 0 && childIdx < objects.length) {
        objects[i].add(objects[childIdx]);
        parentIndex[childIdx] = i;
      }
    }
  }

  const root = new THREE.Object3D();
  for (let i = 0; i < objects.length; i += 1) {
    if (parentIndex[i] === -1) {
      root.add(objects[i]);
    }
  }
  root.updateMatrixWorld(true);
  return { objects, parentIndex };
}

function findNearestHumanoidBone(
  startNodeIdx: number,
  nodeToBone: ReadonlyMap<number, string>,
  parentIndex: Int32Array,
): string {
  let cur = startNodeIdx;
  let guard = 0;
  while (cur >= 0 && cur < parentIndex.length && guard < 128) {
    const hit = nodeToBone.get(cur);
    if (hit) return hit;
    cur = parentIndex[cur];
    guard += 1;
  }
  return 'hips';
}

const VRM0_TO_V1_PRESET: Readonly<Record<string, string>> = Object.freeze({
  a: 'aa',
  i: 'ih',
  u: 'ou',
  e: 'ee',
  o: 'oh',
  blink: 'blink',
  blink_l: 'blinkLeft',
  blink_r: 'blinkRight',
  joy: 'happy',
  angry: 'angry',
  sorrow: 'sad',
  fun: 'relaxed',
  neutral: 'neutral',
});

/** Nạp khung xương, biểu cảm và lò xo VRM từ bộ đệm GLB. */
export function loadVrmRigFromGlb(
  bytes: Uint8Array,
  id: string,
  label: string,
  filePath = '',
): VrmRigData {
  const glb = parseGlb(bytes);
  const { objects, parentIndex } = buildNodeSceneGraph(glb.json);
  const vrm1 = glb.json.extensions?.VRMC_vrm;
  const vrm0 = glb.json.extensions?.VRM;

  if (!vrm1 && !vrm0) {
    throw new Error(`Tệp "${label}" không chứa extension VRMC_vrm hoặc VRM`);
  }

  const isVrm0 = !vrm1;
  const xzSign = isVrm0 ? -1 : 1;
  const boneToNode = new Map<string, number>();
  const nodeToBone = new Map<number, string>();

  if (vrm1?.humanoid?.humanBones) {
    for (const [boneName, entry] of Object.entries(vrm1.humanoid.humanBones)) {
      if (typeof entry?.node === 'number' && entry.node >= 0 && entry.node < objects.length) {
        boneToNode.set(boneName, entry.node);
        nodeToBone.set(entry.node, boneName);
      }
    }
  } else if (vrm0?.humanoid?.humanBones) {
    for (const entry of vrm0.humanoid.humanBones) {
      if (
        typeof entry.bone === 'string' &&
        typeof entry.node === 'number' &&
        entry.node >= 0 &&
        entry.node < objects.length
      ) {
        boneToNode.set(entry.bone, entry.node);
        nodeToBone.set(entry.node, entry.bone);
      }
    }
  }

  const boneRestWorldPos: Record<string, readonly [number, number, number]> = {};
  const tmpPos = new THREE.Vector3();
  for (const [boneName, nodeIdx] of boneToNode.entries()) {
    objects[nodeIdx].getWorldPosition(tmpPos);
    boneRestWorldPos[boneName] = [tmpPos.x * xzSign, tmpPos.y, tmpPos.z * xzSign];
  }

  const leftFootY = boneRestWorldPos.leftFoot?.[1] ?? 0.08;
  const rightFootY = boneRestWorldPos.rightFoot?.[1] ?? 0.08;
  const restFloorY = Math.min(leftFootY, rightFootY);
  const headY = boneRestWorldPos.head?.[1] ?? 1.45;
  const restHeightM = Math.max(0.5, headY + 0.16 - Math.min(0, restFloorY));
  const restHipsY = boneRestWorldPos.hips?.[1] ?? 0.9;

  // Biểu cảm
  const exprSet = new Set<string>();
  if (vrm1?.expressions?.preset) {
    for (const k of Object.keys(vrm1.expressions.preset)) exprSet.add(k);
  }
  if (vrm1?.expressions?.custom) {
    for (const k of Object.keys(vrm1.expressions.custom)) exprSet.add(k);
  }
  if (vrm0?.blendShapeMaster?.blendShapeGroups) {
    for (const grp of vrm0.blendShapeMaster.blendShapeGroups) {
      const mapped = grp.presetName ? VRM0_TO_V1_PRESET[grp.presetName.toLowerCase()] : undefined;
      if (mapped) exprSet.add(mapped);
      else if (grp.name) exprSet.add(grp.name);
    }
  }

  const lookAt = vrm1?.lookAt;
  const lookAtLimits: VrmLookAtLimits = {
    maxHorizontalOuterDeg: Math.max(
      15,
      lookAt?.rangeMapHorizontalOuter?.inputMaxValue ?? 90,
      lookAt?.rangeMapHorizontalOuter?.outputScale ?? 12,
    ),
    maxHorizontalInnerDeg: Math.max(
      15,
      lookAt?.rangeMapHorizontalInner?.inputMaxValue ?? 90,
      lookAt?.rangeMapHorizontalInner?.outputScale ?? 10,
    ),
    maxVerticalUpDeg: Math.max(
      15,
      lookAt?.rangeMapVerticalUp?.inputMaxValue ?? 90,
      lookAt?.rangeMapVerticalUp?.outputScale ?? 10,
    ),
    maxVerticalDownDeg: Math.max(
      15,
      lookAt?.rangeMapVerticalDown?.inputMaxValue ?? 90,
      lookAt?.rangeMapVerticalDown?.outputScale ?? 10,
    ),
  };

  // Lò xo tóc & váy + colliders
  const colliders: SpringColliderDef[] = [];
  const springs: SpringChainDef[] = [];
  const sb1 = glb.json.extensions?.VRMC_springBone;

  if (sb1) {
    const rawColliders = sb1.colliders ?? [];
    for (let i = 0; i < rawColliders.length; i += 1) {
      const col = rawColliders[i];
      if (typeof col.node !== 'number' || col.node < 0 || col.node >= objects.length) continue;
      const obj = objects[col.node];
      const attachedBone = findNearestHumanoidBone(col.node, nodeToBone, parentIndex);
      const sp = col.shape?.sphere;
      const cap = col.shape?.capsule;
      const matW = obj.matrixWorld
        ? new THREE.Matrix4().fromArray(obj.matrixWorld.elements)
        : new THREE.Matrix4();
      if (sp) {
        const localOff = new THREE.Vector3(...(sp.offset ?? [0, 0, 0]));
        const worldOff = localOff.applyMatrix4(matW);
        colliders.push({
          id: i,
          attachedBone,
          shape: 'sphere',
          restOffsetWorld: [worldOff.x * xzSign, worldOff.y, worldOff.z * xzSign],
          radius: Math.max(0.001, sp.radius ?? 0.05),
        });
      } else if (cap) {
        const worldOff = new THREE.Vector3(...(cap.offset ?? [0, 0, 0])).applyMatrix4(matW);
        const worldTail = new THREE.Vector3(...(cap.tail ?? [0, 0, 0])).applyMatrix4(matW);
        colliders.push({
          id: i,
          attachedBone,
          shape: 'capsule',
          restOffsetWorld: [worldOff.x * xzSign, worldOff.y, worldOff.z * xzSign],
          restTailWorld: [worldTail.x * xzSign, worldTail.y, worldTail.z * xzSign],
          radius: Math.max(0.001, cap.radius ?? 0.05),
        });
      }
    }

    const colGroups = sb1.colliderGroups ?? [];
    const rawSprings = sb1.springs ?? [];
    for (let sIdx = 0; sIdx < rawSprings.length; sIdx += 1) {
      const sp = rawSprings[sIdx];
      const rawJoints = sp.joints ?? [];
      if (rawJoints.length < 2) continue;

      const firstNodeIdx = rawJoints[0].node;
      const attachedBone =
        typeof firstNodeIdx === 'number'
          ? findNearestHumanoidBone(firstNodeIdx, nodeToBone, parentIndex)
          : 'head';

      const joints: SpringJointDef[] = [];
      for (const j of rawJoints) {
        if (typeof j.node !== 'number' || j.node < 0 || j.node >= objects.length) continue;
        objects[j.node].getWorldPosition(tmpPos);
        const gDir = j.gravityDir ?? [0, -1, 0];
        joints.push({
          nodeIndex: j.node,
          name: objects[j.node].name,
          restWorldPos: [tmpPos.x * xzSign, tmpPos.y, tmpPos.z * xzSign],
          hitRadius: Math.max(0.002, j.hitRadius ?? 0.01),
          stiffness: Math.max(0, j.stiffness ?? 1.0),
          gravityPower: Math.max(0, j.gravityPower ?? 0.1),
          gravityDir: [gDir[0] * xzSign, gDir[1], gDir[2] * xzSign],
          dragForce: Math.min(0.99, Math.max(0.01, j.dragForce ?? 0.4)),
        });
      }
      if (joints.length < 2) continue;

      const colIdSet = new Set<number>();
      for (const gIdx of sp.colliderGroups ?? []) {
        const grp = colGroups[gIdx];
        for (const cid of grp?.colliders ?? []) colIdSet.add(cid);
      }

      springs.push({
        name: sp.name ?? `spring_${sIdx}`,
        attachedBone,
        joints,
        colliderIds: Array.from(colIdSet),
      });
    }
  }

  return {
    id,
    label,
    path: filePath,
    vrmVersion: isVrm0 ? '0.x' : '1.0',
    boneRestWorldPos,
    boneNames: Object.keys(boneRestWorldPos),
    restFloorY,
    restHeightM,
    restHipsY,
    expressions: Array.from(exprSet),
    lookAtLimits,
    colliders,
    springs,
  };
}

/**
 * Tạo một khung xương VRM 1.0 tổng hợp chuẩn giải phẫu (cao 1,60 m, đủ 54 xương,
 * 2 chuỗi lò xo tóc + collider đầu/ngực, 18 biểu cảm chuẩn) dùng cho CI không có `.vrm`,
 * unit test và các ca hiệu chuẩn gây lỗi có chủ đích.
 */
export function createSyntheticVrmRig(
  id = 'synthetic-vrm1',
  label = 'Synthetic VRM 1.0 Reference Rig (1.60m)',
): VrmRigData {
  const bones: Record<string, readonly [number, number, number]> = {
    hips: [0, 0.9, 0],
    spine: [0, 1.0, 0],
    chest: [0, 1.15, 0],
    upperChest: [0, 1.28, 0],
    neck: [0, 1.38, 0],
    head: [0, 1.45, 0],
    leftEye: [0.032, 1.5, 0.075],
    rightEye: [-0.032, 1.5, 0.075],
    leftUpperLeg: [0.09, 0.87, 0],
    leftLowerLeg: [0.09, 0.48, 0],
    leftFoot: [0.09, 0.08, 0],
    leftToes: [0.09, 0.02, 0.12],
    rightUpperLeg: [-0.09, 0.87, 0],
    rightLowerLeg: [-0.09, 0.48, 0],
    rightFoot: [-0.09, 0.08, 0],
    rightToes: [-0.09, 0.02, 0.12],
    leftShoulder: [0.07, 1.33, 0],
    leftUpperArm: [0.16, 1.33, 0],
    leftLowerArm: [0.42, 1.33, 0],
    leftHand: [0.65, 1.33, 0],
    rightShoulder: [-0.07, 1.33, 0],
    rightUpperArm: [-0.16, 1.33, 0],
    rightLowerArm: [-0.42, 1.33, 0],
    rightHand: [-0.65, 1.33, 0],
    leftThumbMetacarpal: [0.67, 1.32, 0.02],
    leftThumbProximal: [0.69, 1.31, 0.03],
    leftThumbDistal: [0.71, 1.3, 0.04],
    leftIndexProximal: [0.7, 1.33, 0.02],
    leftIndexIntermediate: [0.73, 1.33, 0.02],
    leftIndexDistal: [0.75, 1.33, 0.02],
    leftMiddleProximal: [0.7, 1.33, 0],
    leftMiddleIntermediate: [0.735, 1.33, 0],
    leftMiddleDistal: [0.76, 1.33, 0],
    leftRingProximal: [0.7, 1.33, -0.02],
    leftRingIntermediate: [0.73, 1.33, -0.02],
    leftRingDistal: [0.75, 1.33, -0.02],
    leftLittleProximal: [0.695, 1.33, -0.035],
    leftLittleIntermediate: [0.72, 1.33, -0.035],
    leftLittleDistal: [0.74, 1.33, -0.035],
    rightThumbMetacarpal: [-0.67, 1.32, 0.02],
    rightThumbProximal: [-0.69, 1.31, 0.03],
    rightThumbDistal: [-0.71, 1.3, 0.04],
    rightIndexProximal: [-0.7, 1.33, 0.02],
    rightIndexIntermediate: [-0.73, 1.33, 0.02],
    rightIndexDistal: [-0.75, 1.33, 0.02],
    rightMiddleProximal: [-0.7, 1.33, 0],
    rightMiddleIntermediate: [-0.735, 1.33, 0],
    rightMiddleDistal: [-0.76, 1.33, 0],
    rightRingProximal: [-0.7, 1.33, -0.02],
    rightRingIntermediate: [-0.73, 1.33, -0.02],
    rightRingDistal: [-0.75, 1.33, -0.02],
    rightLittleProximal: [-0.695, 1.33, -0.035],
    rightLittleIntermediate: [-0.72, 1.33, -0.035],
    rightLittleDistal: [-0.74, 1.33, -0.035],
  };

  const colliders: SpringColliderDef[] = [
    { id: 0, attachedBone: 'head', shape: 'sphere', restOffsetWorld: [0, 1.52, 0], radius: 0.085 },
    { id: 1, attachedBone: 'upperChest', shape: 'sphere', restOffsetWorld: [0, 1.24, 0], radius: 0.09 },
  ];

  const springs: SpringChainDef[] = [
    {
      name: 'Hair_Back_L',
      attachedBone: 'head',
      colliderIds: [0, 1],
      joints: [
        {
          nodeIndex: 100,
          name: 'Hair_Back_L_0',
          restWorldPos: [0.06, 1.46, -0.1],
          hitRadius: 0.012,
          stiffness: 1.1,
          gravityPower: 0.14,
          gravityDir: [0, -1, 0],
          dragForce: 0.55,
        },
        {
          nodeIndex: 101,
          name: 'Hair_Back_L_1',
          restWorldPos: [0.065, 1.36, -0.115],
          hitRadius: 0.012,
          stiffness: 0.85,
          gravityPower: 0.14,
          gravityDir: [0, -1, 0],
          dragForce: 0.55,
        },
        {
          nodeIndex: 102,
          name: 'Hair_Back_L_2',
          restWorldPos: [0.07, 1.26, -0.125],
          hitRadius: 0.012,
          stiffness: 0.65,
          gravityPower: 0.14,
          gravityDir: [0, -1, 0],
          dragForce: 0.55,
        },
      ],
    },
    {
      name: 'Hair_Back_R',
      attachedBone: 'head',
      colliderIds: [0, 1],
      joints: [
        {
          nodeIndex: 103,
          name: 'Hair_Back_R_0',
          restWorldPos: [-0.06, 1.46, -0.1],
          hitRadius: 0.012,
          stiffness: 1.1,
          gravityPower: 0.14,
          gravityDir: [0, -1, 0],
          dragForce: 0.55,
        },
        {
          nodeIndex: 104,
          name: 'Hair_Back_R_1',
          restWorldPos: [-0.065, 1.36, -0.115],
          hitRadius: 0.012,
          stiffness: 0.85,
          gravityPower: 0.14,
          gravityDir: [0, -1, 0],
          dragForce: 0.55,
        },
        {
          nodeIndex: 105,
          name: 'Hair_Back_R_2',
          restWorldPos: [-0.07, 1.26, -0.125],
          hitRadius: 0.012,
          stiffness: 0.65,
          gravityPower: 0.14,
          gravityDir: [0, -1, 0],
          dragForce: 0.55,
        },
      ],
    },
  ];

  return {
    id,
    label,
    path: '<synthetic>',
    vrmVersion: 'synthetic',
    boneRestWorldPos: bones,
    boneNames: Object.keys(bones),
    restFloorY: 0.08,
    restHeightM: 1.6,
    restHipsY: 0.9,
    expressions: [
      'aa',
      'ih',
      'ou',
      'ee',
      'oh',
      'blink',
      'blinkLeft',
      'blinkRight',
      'happy',
      'angry',
      'sad',
      'relaxed',
      'surprised',
      'neutral',
      'lookUp',
      'lookDown',
      'lookLeft',
      'lookRight',
    ],
    lookAtLimits: {
      maxHorizontalOuterDeg: 90,
      maxHorizontalInnerDeg: 90,
      maxVerticalUpDeg: 60,
      maxVerticalDownDeg: 60,
    },
    colliders,
    springs,
  };
}

/**
 * Nạp một tệp `.vrma` (`VRMC_vrm_animation`) thành `LoadedVrmaClip` chuẩn hoá theo
 * đúng toán học của `@pixiv/three-vrm-animation` v3.5.2.
 */
export function loadVrmaClipFromGlb(
  bytes: Uint8Array,
  key: string,
  meta: { path?: string; loop?: boolean } = {},
): LoadedVrmaClip {
  const glb = parseGlb(bytes);
  const vrmaExt = glb.json.extensions?.VRMC_vrm_animation;
  if (!vrmaExt) {
    throw new Error(`Tệp VRMA "${key}" thiếu extension VRMC_vrm_animation`);
  }
  const anim = glb.json.animations?.[0];
  if (!anim || !anim.channels || !anim.samplers) {
    throw new Error(`Tệp VRMA "${key}" không có animation channels`);
  }

  const { objects } = buildNodeSceneGraph(glb.json);
  const identityMat = new THREE.Matrix4();

  const nodeToBone = new Map<number, string>();
  const worldMatrixByBone = new Map<string, THREE.Matrix4>();
  const humanBones = vrmaExt.humanoid?.humanBones ?? {};
  for (const [boneName, entry] of Object.entries(humanBones)) {
    if (typeof entry?.node === 'number' && entry.node >= 0 && entry.node < objects.length) {
      nodeToBone.set(entry.node, boneName);
      const nodeMw = objects[entry.node].matrixWorld;
      worldMatrixByBone.set(
        boneName,
        nodeMw ? new THREE.Matrix4().fromArray(nodeMw.elements) : identityMat.clone(),
      );
      if (boneName === 'hips') {
        const parentMw = objects[entry.node].parent?.matrixWorld;
        worldMatrixByBone.set(
          'hipsParent',
          parentMw ? new THREE.Matrix4().fromArray(parentMw.elements) : identityMat.clone(),
        );
      }
    }
  }

  const nodeToExpr = new Map<number, string>();
  for (const [name, entry] of Object.entries(vrmaExt.expressions?.preset ?? {})) {
    if (typeof entry?.node === 'number') nodeToExpr.set(entry.node, name);
  }
  for (const [name, entry] of Object.entries(vrmaExt.expressions?.custom ?? {})) {
    if (typeof entry?.node === 'number') nodeToExpr.set(entry.node, name);
  }
  const lookAtNode = typeof vrmaExt.lookAt?.node === 'number' ? vrmaExt.lookAt.node : null;

  const hipsNodeIdx = humanBones.hips?.node;
  const restHipsPos = new THREE.Vector3();
  if (typeof hipsNodeIdx === 'number' && objects[hipsNodeIdx]) {
    objects[hipsNodeIdx].getWorldPosition(restHipsPos);
  }
  const restHipsY = restHipsPos.y > 1e-4 ? restHipsPos.y : 0.9;

  const boneRotations: Record<string, VrmaQuatTrack> = {};
  let hipsTranslation: VrmaVec3Track | null = null;
  const expressions: Record<string, VrmaScalarTrack> = {};
  let lookAtRotation: VrmaQuatTrack | null = null;
  let durationS = 0;

  const tmpPos = new THREE.Vector3();
  const tmpScale = new THREE.Vector3();
  const qBoneInv = new THREE.Quaternion();
  const qParent = new THREE.Quaternion();
  const qSample = new THREE.Quaternion();

  for (const ch of anim.channels) {
    const nodeIdx = ch.target.node;
    if (typeof nodeIdx !== 'number') continue;
    const sampler = anim.samplers[ch.sampler];
    if (!sampler) continue;

    const timesRaw = readAccessorFloatArray(glb, sampler.input);
    const valuesRaw = readAccessorFloatArray(glb, sampler.output);
    if (timesRaw.length === 0) continue;

    const isCubic = sampler.interpolation === 'CUBICSPLINE';
    const lastT = timesRaw[timesRaw.length - 1];
    if (Number.isFinite(lastT) && lastT > durationS) {
      durationS = lastT;
    }

    const boneName = nodeToBone.get(nodeIdx);
    if (boneName) {
      let parentBone: string | null = VRM_BONE_PARENT_MAP[boneName] ?? null;
      while (parentBone !== null && !worldMatrixByBone.has(parentBone)) {
        parentBone = VRM_BONE_PARENT_MAP[parentBone] ?? null;
      }
      const parentKey = parentBone ?? 'hipsParent';

      if (ch.target.path === 'rotation') {
        const boneWorldMat = worldMatrixByBone.get(boneName) ?? identityMat;
        const parentWorldMat = worldMatrixByBone.get(parentKey) ?? identityMat;
        boneWorldMat.decompose(tmpPos, qBoneInv, tmpScale);
        qBoneInv.invert();
        parentWorldMat.decompose(tmpPos, qParent, tmpScale);

        const outVals = new Array<number>(timesRaw.length * 4);
        for (let i = 0; i < timesRaw.length; i += 1) {
          const base = isCubic ? (i * 3 + 1) * 4 : i * 4;
          qSample.set(
            valuesRaw[base],
            valuesRaw[base + 1],
            valuesRaw[base + 2],
            valuesRaw[base + 3],
          );
          qSample.premultiply(qParent).multiply(qBoneInv);
          outVals[i * 4] = qSample.x;
          outVals[i * 4 + 1] = qSample.y;
          outVals[i * 4 + 2] = qSample.z;
          outVals[i * 4 + 3] = qSample.w;
        }
        boneRotations[boneName] = {
          times: Array.from(timesRaw),
          values: outVals,
        };
      } else if (ch.target.path === 'translation' && boneName === 'hips') {
        const hipsParentMat = worldMatrixByBone.get('hipsParent') ?? identityMat;
        const outVals = new Array<number>(timesRaw.length * 3);
        for (let i = 0; i < timesRaw.length; i += 1) {
          const base = isCubic ? (i * 3 + 1) * 3 : i * 3;
          tmpPos.set(valuesRaw[base], valuesRaw[base + 1], valuesRaw[base + 2]);
          tmpPos.applyMatrix4(hipsParentMat);
          outVals[i * 3] = tmpPos.x;
          outVals[i * 3 + 1] = tmpPos.y;
          outVals[i * 3 + 2] = tmpPos.z;
        }
        hipsTranslation = {
          times: Array.from(timesRaw),
          values: outVals,
        };
      }
      continue;
    }

    const exprName = nodeToExpr.get(nodeIdx);
    if (exprName && ch.target.path === 'translation') {
      const outVals = new Array<number>(timesRaw.length);
      for (let i = 0; i < timesRaw.length; i += 1) {
        const base = isCubic ? (i * 3 + 1) * 3 : i * 3;
        outVals[i] = valuesRaw[base];
      }
      expressions[exprName] = {
        times: Array.from(timesRaw),
        values: outVals,
      };
      continue;
    }

    if (lookAtNode !== null && nodeIdx === lookAtNode && ch.target.path === 'rotation') {
      const outVals = new Array<number>(timesRaw.length * 4);
      for (let i = 0; i < timesRaw.length; i += 1) {
        const base = isCubic ? (i * 3 + 1) * 4 : i * 4;
        outVals[i * 4] = valuesRaw[base];
        outVals[i * 4 + 1] = valuesRaw[base + 1];
        outVals[i * 4 + 2] = valuesRaw[base + 2];
        outVals[i * 4 + 3] = valuesRaw[base + 3];
      }
      lookAtRotation = {
        times: Array.from(timesRaw),
        values: outVals,
      };
    }
  }

  return {
    key,
    path: meta.path ?? '',
    loop: meta.loop ?? false,
    durationS,
    restHipsY,
    boneRotations,
    hipsTranslation,
    expressions,
    lookAtRotation,
  };
}
