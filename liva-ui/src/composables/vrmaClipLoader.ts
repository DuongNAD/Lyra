import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { VRM } from "@pixiv/three-vrm";
import {
  createVRMAnimationClip,
  type VRMAnimation,
  VRMAnimationLoaderPlugin,
  VRMLookAtQuaternionProxy,
} from "@pixiv/three-vrm-animation";
import {
  CONTROLLED_BONES,
  type ControlledBone,
  type RetargetedClip,
  type RetargetedPositionTrack,
  type Vector3Tuple,
} from "./mixamoRetarget";
import { extractVrmaChannels, closeClipMouth, MOUTH_CEILINGS, MOUTH_KEPT_CLIPS } from "../utils/avatarVrmaChannels";
import { computeAvatarArmRestPose, measureHipSides, measureMouthGap } from "../utils/avatarArmRest";
import {
  AUTHORED_ON_REFERENCE, AUTHORING_RIG, buildHandRig, readVrmaRig, retargetHandsToBody, spreadArms, fitHandsToHips, fitHandToMouth, MOUTH_COVERS, isAuthoringBody, HIP_RESTS, type HandRig,
} from "../utils/avatarHandRetarget";
import { limitClipArms } from "../utils/avatarArmLimits";

const DEFAULT_LOOKAT_PROXY_NAME = "VRMLookAtQuaternionProxy";
const QUATERNION_SUFFIX = ".quaternion";
const POSITION_SUFFIX = ".position";

export interface VrmaKeyframeTrackLike {
  name: string;
  times: ArrayLike<number>;
  values: ArrayLike<number>;
}

export interface VrmaAnimationClipLike {
  name: string;
  duration: number;
  tracks: VrmaKeyframeTrackLike[];
}

interface GltfSceneResult {
  userData?: Record<string, unknown>;
  animations?: Array<{ name?: string }>;
}

interface GltfLoaderWithParse extends GLTFLoader {
  parse?: (
    data: ArrayBuffer | string,
    path: string,
    onLoad: (gltf: GltfSceneResult) => void,
    onError?: (error: unknown) => void,
  ) => void;
}

interface SceneWithChildren {
  children?: unknown[];
  add?: (...objects: unknown[]) => void;
}

/** Kiểm tra đường dẫn có đuôi `.vrma` (bỏ qua query/hash và không phân biệt hoa thường). */
export function isVrmaPath(path: string): boolean {
  const clean = path.trim().split(/[?#]/, 1)[0] ?? "";
  return clean.toLowerCase().endsWith(".vrma");
}

/**
 * Đảm bảo `targetVrm.scene` có sẵn `VRMLookAtQuaternionProxy` đặt tên chuẩn trước khi gọi
 * `createVRMAnimationClip` (tắt cảnh báo thiếu/thiếu tên proxy của `@pixiv/three-vrm-animation`).
 */
export function ensureVrmLookAtQuaternionProxy(targetVrm: VRM): VRMLookAtQuaternionProxy | null {
  if (!targetVrm.lookAt || !targetVrm.scene) return null;

  const scene = targetVrm.scene as unknown as SceneWithChildren;
  const children = Array.isArray(scene.children) ? scene.children : [];
  const existing = children.find(
    (child: unknown): child is VRMLookAtQuaternionProxy =>
      child instanceof VRMLookAtQuaternionProxy ||
      (typeof child === "object" &&
        child !== null &&
        (child as { type?: string }).type === DEFAULT_LOOKAT_PROXY_NAME),
  );
  if (existing) {
    if (!existing.name) existing.name = DEFAULT_LOOKAT_PROXY_NAME;
    return existing;
  }

  const proxy = new VRMLookAtQuaternionProxy(targetVrm.lookAt);
  proxy.name = DEFAULT_LOOKAT_PROXY_NAME;
  scene.add?.(proxy);
  return proxy;
}

function resolveTargetHipsRestPosition(targetVrm: VRM): Vector3Tuple {
  const humanoidWithRest = targetVrm.humanoid as unknown as {
    normalizedRestPose?: { hips?: { position?: readonly number[] } };
  };
  const restPose = humanoidWithRest?.normalizedRestPose?.hips?.position;
  if (
    Array.isArray(restPose) &&
    restPose.length >= 3 &&
    Number.isFinite(restPose[0]) &&
    Number.isFinite(restPose[1]) &&
    Number.isFinite(restPose[2])
  ) {
    return [restPose[0], restPose[1], restPose[2]];
  }
  const hipsNode = targetVrm.humanoid.getNormalizedBoneNode("hips");
  if (
    hipsNode?.position &&
    Number.isFinite(hipsNode.position.x) &&
    Number.isFinite(hipsNode.position.y) &&
    Number.isFinite(hipsNode.position.z)
  ) {
    return [hipsNode.position.x, hipsNode.position.y, hipsNode.position.z];
  }
  return [0, 0, 0];
}

/**
 * Đổi các track `.quaternion` của toàn bộ 50 xương chuẩn hoá trong `CONTROLLED_BONES`
 * (thân, chi, 30 ngón tay, cổ/đầu) cùng track dịch hông `.position` của `hips`
 * từ một `AnimationClip` sang định dạng `RetargetedClip` dùng chung với `sampleRetargetedClip`.
 *
 * `createVRMAnimationClip` trả track `<hipsNode>.position` ở toạ độ tuyệt đối đã nhân tỉ lệ
 * theo chiều cao hông đích (`humanoidY / animationY`) và đổi dấu XZ cho VRM 0.x. Trừ đi
 * `normalizedRestPose.hips.position` để lưu đúng độ lệch `[dx, dy, dz]` khớp `useAvatarAnimation`.
 */
export function vrmAnimationClipToRetargetedClip(
  animationClip: VrmaAnimationClipLike,
  targetVrm: VRM,
  clipName = animationClip.name || "vrma",
): RetargetedClip {
  const nodeToBone = new Map<string, ControlledBone>();
  for (const bone of CONTROLLED_BONES) {
    const node = targetVrm.humanoid.getNormalizedBoneNode(bone);
    if (node?.name) nodeToBone.set(node.name, bone);
  }

  const hipsNodeName = targetVrm.humanoid.getNormalizedBoneNode("hips")?.name ?? null;
  const hipsRest = resolveTargetHipsRestPosition(targetVrm);

  const tracks: RetargetedClip["tracks"] = {};
  let hipsPosition: RetargetedPositionTrack | undefined;

  for (const track of animationClip.tracks) {
    if (track.name.endsWith(QUATERNION_SUFFIX)) {
      const nodeName = track.name.slice(0, -QUATERNION_SUFFIX.length);
      const bone = nodeToBone.get(nodeName);
      if (!bone) continue;
      tracks[bone] = {
        times: Array.from(track.times),
        values: Array.from(track.values),
      };
    } else if (
      hipsNodeName &&
      track.name === `${hipsNodeName}${POSITION_SUFFIX}` &&
      track.times.length > 0 &&
      track.values.length >= 3
    ) {
      const times: number[] = [];
      const values: number[] = [];
      const count = Math.min(track.times.length, Math.floor(track.values.length / 3));
      let allFinite = true;
      for (let i = 0; i < count; i += 1) {
        const t = track.times[i];
        const dx = track.values[i * 3] - hipsRest[0];
        const dy = track.values[i * 3 + 1] - hipsRest[1];
        const dz = track.values[i * 3 + 2] - hipsRest[2];
        if (!Number.isFinite(t) || !Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) {
          allFinite = false;
          break;
        }
        times.push(t);
        values.push(dx, dy, dz);
      }
      if (allFinite && times.length > 0 && values.length >= 3) {
        hipsPosition = { times, values };
      }
    }
  }

  if (Object.keys(tracks).length === 0) {
    throw new Error(`VRMA clip "${clipName}" has no mapped controlled humanoid quaternion tracks`);
  }

  // K212: Trích kênh biểu cảm (preset + custom), blink & hướng nhìn (VRMLookAtQuaternionProxy) từ clip VRMA.
  const extractedAux = extractVrmaChannels(animationClip, {
    expressionManager: targetVrm.expressionManager as never,
  });
  const hasAuxChannels =
    extractedAux.hasExpressionChannel ||
    extractedAux.hasBlinkChannel ||
    extractedAux.hasLookAtChannel;

  const retargeted: RetargetedClip = {
    name: clipName,
    duration: animationClip.duration,
    tracks,
  };
  if (hipsPosition) {
    retargeted.hipsPosition = hipsPosition;
  }
  if (hasAuxChannels) {
    retargeted.auxChannels = extractedAux;
  }
  return retargeted;
}

const hangAngles = new WeakMap<object, number | undefined>();

/** Góc dạng tay an toàn của thân này, đo lưới một lần cho mỗi model. */
function hangAngleOf(targetVrm: VRM): number | undefined {
  if (!hangAngles.has(targetVrm)) {
    let angle: number | undefined;
    try {
      const rest = computeAvatarArmRestPose(targetVrm);
      // Góc đo được có thể bị chặn bởi cẳng tay chạm áo khoác trong khi bàn tay còn hở xa: phần hở dư đó
      // (quá 2 cm, cánh tay dài chừng 0,5 m) được hạ tiếp, nếu không tay buông bị xoè ra.
      const spare = Math.max(0, rest.handClearanceMeters - 0.02) / 0.5;
      if (!rest.fallbackUsed) angle = Math.PI / 2 - rest.armDownAngle - spare;
    } catch {
      // Lưới hay rig lạ không đo được thì không mở tay, clip vẫn phải nạp.
    }
    hangAngles.set(targetVrm, angle);
  }
  return hangAngles.get(targetVrm);
}

/** `tayHongRa`, `tayHongCao` của thân: một số cho cả hai tay, hoặc `[trái, phải]`. */
function perSide(value: unknown): number | [number, number] {
  const meters = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return Array.isArray(value) ? [meters(value[0]), meters(value[1])] : meters(value);
}

const mouthGaps = new WeakMap<object, ReturnType<typeof measureMouthGap>>();

/** Phép đo tay che miệng của thân này: quét lưới một lần, mọi clip che miệng dùng chung. */
function mouthGapOf(targetVrm: VRM): ReturnType<typeof measureMouthGap> {
  if (!mouthGaps.has(targetVrm)) mouthGaps.set(targetVrm, measureMouthGap(targetVrm));
  return mouthGaps.get(targetVrm) ?? null;
}

/**
 * Giữ chỗ chạm mặt/ngực của clip trên thân đích. Khung nguồn: thân dựng cho clip `lyra_*` của dự án,
 * còn lại lấy khung trong tệp. Không đọc được khung nguồn hay đích thì để nguyên góc khớp.
 */
export function adaptClipToBody(clip: RetargetedClip, targetVrm: VRM, fileJson?: unknown): RetargetedClip {
  const source: HandRig | null = AUTHORED_ON_REFERENCE.has(clip.name) ? AUTHORING_RIG : readVrmaRig(fileJson);
  const rest = (targetVrm.humanoid as unknown as {
    normalizedRestPose?: Record<string, { position?: readonly number[] } | undefined>;
  } | undefined)?.normalizedRestPose;
  const vrm0 = targetVrm.meta?.metaVersion === "0";
  const rig = rest && buildHandRig(rest, vrm0);
  if (!rig || !source) return clip;
  const retargeted = retargetHandsToBody(clip, rig, { source, hangAngle: hangAngleOf(targetVrm), vrm0 });
  // Khai báo riêng của nhân vật trong `scenes[0].extras`; không khai thì giữ nguyên clip.
  const own = (targetVrm.scene as { userData?: { dangTay?: unknown; tayTuaHong?: unknown; tayHongRa?: unknown; khuyuHongRa?: unknown; tayHongCao?: unknown } } | undefined)?.userData;
  let adapted = spreadArms(retargeted, rig, Number(own?.dangTay) || 0, vrm0);
  if (MOUTH_COVERS.has(clip.name) && !isAuthoringBody(rig)) {
    try {
      const gapOf = mouthGapOf(targetVrm);
      if (gapOf) adapted = fitHandToMouth(adapted, rig, gapOf, vrm0);
    } catch {
      // Lưới hay rig lạ không đo được thì tay giữ chỗ cũ.
    }
  }
  const hipRest = HIP_RESTS[clip.name];
  if (!hipRest || (hipRest.declaredOnly && !own?.tayTuaHong)) return adapted;
  return fitHandsToHips(adapted, rig, (pose) => {
    try {
      return measureHipSides(targetVrm, pose);
    } catch {
      // Lưới hay rig lạ không đo được thì giữ clip, clip vẫn phải nạp.
      return null;
    }
  }, vrm0, hipRest, {
    out: perSide(own?.tayHongRa),
    elbow: Number(own?.khuyuHongRa) || 0,
    raise: perSide(own?.tayHongCao),
  });
}

/** Chặn cổ tay, cẳng tay, khuỷu trong giới hạn người (sau khi đã đặt lại tay theo thân). */
export function limitClipToJoints(clip: RetargetedClip, targetVrm: VRM): RetargetedClip {
  const rest = (targetVrm.humanoid as unknown as {
    normalizedRestPose?: Record<string, { position?: readonly number[] } | undefined>;
  } | undefined)?.normalizedRestPose;
  const length = (bone: string, fallback: number) => Math.hypot(...(rest?.[bone]?.position ?? [fallback]));
  const tracks = limitClipArms(clip.tracks, {
    clipName: clip.name,
    vrm0: targetVrm.meta?.metaVersion === "0",
    arm: {
      upper: length("leftLowerArm", 0.24),
      lower: length("leftHand", 0.231),
      hand: length("leftMiddleProximal", 0.075),
    },
  });
  return tracks === clip.tracks ? clip : { ...clip, tracks: tracks as RetargetedClip["tracks"] };
}

/** Chuyển `VRMAnimation` sang `RetargetedClip` qua `createVRMAnimationClip` (đã tạo sẵn lookAt proxy). */
export function extractVrmaRetargetedClip(
  vrmAnimation: VRMAnimation,
  targetVrm: VRM,
  clipName = "vrma",
  fileJson?: unknown,
): RetargetedClip {
  ensureVrmLookAtQuaternionProxy(targetVrm);
  const animationClip = createVRMAnimationClip(
    vrmAnimation,
    targetVrm,
  ) as unknown as VrmaAnimationClipLike;
  const clip = adaptClipToBody(vrmAnimationClipToRetargetedClip(animationClip, targetVrm, clipName), targetVrm, fileJson);
  const aux = clip.auxChannels;
  if (!aux || MOUTH_KEPT_CLIPS.has(clip.name)) return limitClipToJoints(clip, targetVrm);
  const manager = targetVrm.expressionManager as { getExpression?: (name: string) => unknown } | undefined;
  const auxChannels = closeClipMouth(aux, (name) => !!manager?.getExpression?.(name), MOUTH_CEILINGS[clip.name]);
  return limitClipToJoints({ ...clip, auxChannels }, targetVrm);
}

function resolveClipName(pathHint?: string, gltf?: GltfSceneResult): string {
  const clean = (pathHint ?? "").trim().split(/[?#]/, 1)[0] ?? "";
  const base = clean.split("/").pop()?.replace(/\.vrma$/i, "");
  if (base) return base;
  const gltfName = gltf?.animations?.[0]?.name?.trim();
  return gltfName || "vrma";
}

function createVrmaGltfLoader(): GLTFLoader {
  const loader = new GLTFLoader();
  loader.register((parser) => new VRMAnimationLoaderPlugin(parser as never));
  return loader;
}

function finishLoadedVrma(gltf: GltfSceneResult, targetVrm: VRM, pathHint?: string): RetargetedClip {
  const vrmAnimations = (gltf.userData?.vrmAnimations ?? []) as VRMAnimation[];
  const vrmAnimation = vrmAnimations[0];
  if (!vrmAnimation) {
    throw new Error(`VRMA "${pathHint ?? "buffer"}" does not contain a VRMAnimation`);
  }
  const fileJson = (gltf as { parser?: { json?: unknown } }).parser?.json;
  return extractVrmaRetargetedClip(vrmAnimation, targetVrm, resolveClipName(pathHint, gltf), fileJson);
}

function normalizeArrayBuffer(input: ArrayBuffer | ArrayBufferView): ArrayBuffer {
  if (input instanceof ArrayBuffer) return input;
  const view = ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    : new Uint8Array(input);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy.buffer;
}

/** Phân tích buffer `.vrma` đã tải sẵn thành `RetargetedClip` khớp VRM đích (tiện cho test Node & worker). */
export function parseVrmaBuffer(
  buffer: ArrayBuffer | ArrayBufferView,
  targetVrm: VRM,
  pathHint?: string,
): Promise<RetargetedClip> {
  const loader = createVrmaGltfLoader() as GltfLoaderWithParse;
  const normalized = normalizeArrayBuffer(buffer);
  return new Promise((resolve, reject) => {
    if (typeof loader.parse !== "function") {
      reject(new Error("GLTFLoader.parse is unavailable in this environment"));
      return;
    }
    loader.parse(
      normalized,
      "",
      (gltf: GltfSceneResult) => {
        try {
          resolve(finishLoadedVrma(gltf, targetVrm, pathHint));
        } catch (error) {
          reject(error);
        }
      },
      reject,
    );
  });
}

/** Nạp file `.vrma` từ URL qua `GLTFLoader` + `VRMAnimationLoaderPlugin`. */
export function loadVrmaClip(path: string, targetVrm: VRM): Promise<RetargetedClip> {
  const loader = createVrmaGltfLoader();
  return new Promise((resolve, reject) => {
    loader.load(
      path,
      (gltf) => {
        try {
          resolve(finishLoadedVrma(gltf as unknown as GltfSceneResult, targetVrm, path));
        } catch (error) {
          reject(error);
        }
      },
      undefined,
      reject,
    );
  });
}
