import * as THREE from "three";
import { FBXLoader } from "three/examples/jsm/loaders/FBXLoader.js";
import type { VRM } from "@pixiv/three-vrm";
import {
  MixamoRetargeter,
  mixamoBoneToVrm,
  type HipsPositionBinding,
  type QuaternionTuple,
  type RetargetBinding,
  type RetargetedClip,
  type SourceAnimationClip,
} from "./mixamoRetarget";
import type { AvatarClipState, ControlledBone } from "./useAvatarAnimation";
import { getLyraClipPaths } from "../utils/avatarAnimationRegistry";
import { isVrmaPath, loadVrmaClip } from "./vrmaClipLoader";

/**
 * 6 trạng thái clip cơ bản. Từ K217 + K219 + K221, toàn bộ 6 trạng thái nền (`idle`, `walk`,
 * `run`, `jump`, `wave`, `thinking`) đều dùng clip sống động VRMA nội bộ Lyra (`/animations/lyra/`)
 * thay cho tệp Mixamo FBX.
 */
export const DEFAULT_MIXAMO_CLIP_PATHS: Partial<Record<AvatarClipState, string>> = {
  idle: "/animations/lyra/lyra_idle_breathe.vrma",
  walk: "/animations/lyra/lyra_walk.vrma",
  run: "/animations/lyra/lyra_run.vrma",
  jump: "/animations/lyra/lyra_jump_small.vrma",
  wave: "/animations/lyra/lyra_wave_hello.vrma",
  thinking: "/animations/lyra/lyra_thinking.vrma",
};

/** 30 clip cử chỉ/trạng thái sống động VRMA của Lyra tại `public/animations/lyra/` (K217 + K219 + K221). */
export const DEFAULT_LYRA_CLIP_PATHS: Partial<Record<AvatarClipState, string>> =
  getLyraClipPaths();

/** Các clip đầu/cổ VRMA (K190, K206, K217, K219). */
export const DEFAULT_VRMA_HEAD_CLIP_PATHS: Partial<Record<AvatarClipState, string>> = {
  nod: "/animations/vrma/lyra_nod_yes.vrma",
  head_shake: "/animations/lyra/lyra_shake_no.vrma",
  listen: "/animations/lyra/lyra_listen_attentive.vrma",
};

/** Bộ đường dẫn đầy đủ (6 clip nền K219/K221 + 30 clip cử chỉ/trạng thái Lyra + clip đầu VRMA). */
export const DEFAULT_FULL_AVATAR_CLIP_PATHS: Partial<Record<AvatarClipState, string>> = {
  ...DEFAULT_MIXAMO_CLIP_PATHS,
  ...DEFAULT_LYRA_CLIP_PATHS,
  ...DEFAULT_VRMA_HEAD_CLIP_PATHS,
};

const toTuple = (value: THREE.Quaternion): QuaternionTuple => [value.x, value.y, value.z, value.w];
const NORMALIZED_REST: QuaternionTuple = [0, 0, 0, 1];

export function retargetMixamoClip(
  sourceRoot: THREE.Object3D,
  sourceClip: SourceAnimationClip,
  targetVrm: VRM,
): RetargetedClip {
  sourceRoot.updateMatrixWorld(true);

  const sourceNodes = new Map<ControlledBone, THREE.Object3D>();
  sourceRoot.traverse((node) => {
    const bone = mixamoBoneToVrm(node.name);
    if (bone && !sourceNodes.has(bone)) sourceNodes.set(bone, node);
  });

  // Target rest = identity. A normalized humanoid bone (three-vrm) has an identity rest rotation, relative
  // to the VRM root, by definition. Reading the live nodes instead took whatever pose they held when the
  // clips loaded: the avatar worker is already playing the procedural idle by then, so the clip's arm-down
  // was added on top of an arm that was already down (upper arm at 141 deg instead of 75), and a turned
  // `avatarRoot` leaked in as well. Arms went through the torso and the sleeves smeared into flat slabs, on
  // every model.
  const bindings: RetargetBinding[] = [];
  for (const [bone, sourceNode] of sourceNodes) {
    if (!targetVrm.humanoid.getNormalizedBoneNode(bone)) continue;
    const sourceWorld = sourceNode.getWorldQuaternion(new THREE.Quaternion());
    bindings.push({
      bone,
      sourceRestLocal: toTuple(sourceNode.quaternion),
      sourceRestWorld: toTuple(sourceWorld),
      targetRestLocal: NORMALIZED_REST,
      targetRestWorld: NORMALIZED_REST,
    });
  }

  let hipsPositionBinding: HipsPositionBinding | undefined;
  const sourceHips = sourceNodes.get("hips");
  const targetHips = targetVrm.humanoid.getNormalizedBoneNode("hips");
  if (sourceHips && targetHips) {
    const humanoidWithRest = targetVrm.humanoid as unknown as {
      normalizedRestPose?: { hips?: { position?: readonly number[] } };
    };
    const restPoseY = humanoidWithRest.normalizedRestPose?.hips?.position?.[1];
    const targetHipsRestY = typeof restPoseY === "number" && Number.isFinite(restPoseY)
      ? restPoseY
      : targetHips.position.y;
    const sourceHipsRestY = sourceHips.position.y;
    if (
      Number.isFinite(sourceHipsRestY) &&
      sourceHipsRestY > 1e-4 &&
      Number.isFinite(targetHipsRestY) &&
      targetHipsRestY > 1e-4
    ) {
      const metaVersion = (targetVrm as unknown as { meta?: { metaVersion?: string } }).meta?.metaVersion;
      hipsPositionBinding = {
        sourceRestPosition: [sourceHips.position.x, sourceHips.position.y, sourceHips.position.z],
        scale: targetHipsRestY / sourceHipsRestY,
        xzSign: metaVersion === "0" ? -1 : 1,
      };
    }
  }

  const clip = new MixamoRetargeter(bindings, hipsPositionBinding).retargetClip(sourceClip);
  if (Object.keys(clip.tracks).length === 0) {
    throw new Error(`Mixamo clip "${sourceClip.name}" has no mapped humanoid quaternion tracks`);
  }
  return clip;
}

export function loadMixamoClip(path: string, targetVrm: VRM): Promise<RetargetedClip> {
  const loader = new FBXLoader();
  return new Promise((resolve, reject) => {
    loader.load(
      path,
      (sourceRoot) => {
        const sourceClip = sourceRoot.animations[0] as SourceAnimationClip | undefined;
        if (!sourceClip) {
          reject(new Error(`Mixamo FBX "${path}" does not contain an animation clip`));
          return;
        }
        try {
          resolve(retargetMixamoClip(sourceRoot, sourceClip, targetVrm));
        } catch (error) {
          reject(error);
        }
      },
      undefined,
      reject,
    );
  });
}

/** Nạp một clip animation theo phần mở rộng (`.vrma` dùng VRMA loader, còn lại dùng Mixamo FBX). */
export function loadAvatarClip(path: string, targetVrm: VRM): Promise<RetargetedClip> {
  return isVrmaPath(path) ? loadVrmaClip(path, targetVrm) : loadMixamoClip(path, targetVrm);
}

/** Chờ vẽ xong một khung. Cửa sổ bị ẩn thì `requestAnimationFrame` không chạy, nên có hạn chờ. */
export function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 50);
    if (typeof requestAnimationFrame !== "function") return;
    requestAnimationFrame(() => {
      clearTimeout(timer);
      // Khung được vẽ sau các callback rAF, nên việc nặng kế tiếp phải sang lượt khác.
      setTimeout(resolve, 0);
    });
  });
}

/**
 * Nạp bộ clip, lần lượt từng clip và nhường một khung hình sau mỗi clip: tính lại cả bộ cho thân hình
 * mới tốn khoảng 1 giây, làm liền một mạch thì nhân vật đứng hình. Với trạng thái có trong `preferred`, thử clip ưu tiên trước; nạp lỗi (thiếu tệp ngoài git,
 * tệp hỏng) thì dùng `paths[state]` như cũ và ghi lý do vào `preferredMisses`, không tính là `failures`.
 * Clip ưu tiên chỉ áp cho trạng thái đã có đường dẫn mặc định trong `paths`.
 */
export async function loadMixamoAnimationSet(
  targetVrm: VRM,
  paths: Partial<Record<AvatarClipState, string>> = DEFAULT_FULL_AVATAR_CLIP_PATHS,
  loader: (path: string, vrm: VRM) => Promise<RetargetedClip> = loadAvatarClip,
  preferred: Partial<Record<AvatarClipState, string>> = {},
): Promise<{
  clips: Partial<Record<AvatarClipState, RetargetedClip>>;
  failures: Partial<Record<AvatarClipState, string>>;
  preferredUsed: AvatarClipState[];
  preferredMisses: Partial<Record<AvatarClipState, string>>;
}> {
  const clips: Partial<Record<AvatarClipState, RetargetedClip>> = {};
  const failures: Partial<Record<AvatarClipState, string>> = {};
  const preferredUsed: AvatarClipState[] = [];
  const preferredMisses: Partial<Record<AvatarClipState, string>> = {};
  const entries = Object.entries(paths) as [AvatarClipState, string][];
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

  const loadOne = async (state: AvatarClipState, path: string) => {
    const preferredPath = preferred[state];
    if (preferredPath && preferredPath !== path) {
      try {
        clips[state] = await loader(preferredPath, targetVrm);
        preferredUsed.push(state);
        return;
      } catch (error) {
        preferredMisses[state] = message(error);
      }
    }
    try {
      clips[state] = await loader(path, targetVrm);
    } catch (error) {
      failures[state] = message(error);
    }
  };
  for (const [state, path] of entries) {
    await loadOne(state, path);
    await nextFrame();
  }

  preferredUsed.sort();
  return { clips, failures, preferredUsed, preferredMisses };
}
