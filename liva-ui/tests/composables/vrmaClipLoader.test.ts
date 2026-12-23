import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { FBXLoader } from "three/examples/jsm/loaders/FBXLoader.js";
import type { VRM } from "@pixiv/three-vrm";
import {
  VRMAnimation,
  VRMLookAtQuaternionProxy,
} from "@pixiv/three-vrm-animation";
import {
  CONTROLLED_BONES,
  sampleHipsPosition,
  sampleRetargetedClip,
} from "../../src/composables/mixamoRetarget";
import {
  loadAvatarClip,
  loadMixamoAnimationSet,
} from "../../src/composables/mixamoClipLoader";
import {
  ensureVrmLookAtQuaternionProxy,
  extractVrmaRetargetedClip,
  adaptClipToBody,
  isVrmaPath,
  loadVrmaClip,
  parseVrmaBuffer,
  vrmAnimationClipToRetargetedClip,
} from "../../src/composables/vrmaClipLoader";

function createSyntheticVrm(
  metaVersion: "0" | "1" = "1",
  withLookAt = true,
  bonesToMap: readonly string[] = CONTROLLED_BONES,
): VRM {
  const scene = new THREE.Group();
  const boneMap = new Map<string, THREE.Object3D>();
  for (const bone of bonesToMap) {
    const node = new THREE.Object3D();
    node.name = `J_Bip_${bone}`;
    scene.add(node);
    boneMap.set(bone, node);
  }
  return {
    scene,
    meta: { metaVersion },
    humanoid: {
      getNormalizedBoneNode: (bone: string) => boneMap.get(bone) ?? null,
      normalizedRestPose: {
        hips: {
          position: [0, 0.9, 0],
        },
      },
    },
    lookAt: withLookAt ? ({ yaw: 0, pitch: 0 } as never) : undefined,
  } as unknown as VRM;
}

describe("vrmaClipLoader", () => {
  it("detects .vrma paths case-insensitively and ignores query/hash", () => {
    expect(isVrmaPath("/animations/vrma/wave.vrma")).toBe(true);
    expect(isVrmaPath("/animations/vrma/WAVE.VRMA?v=2#clip")).toBe(true);
    expect(isVrmaPath("/animations/mixamo/wave.fbx")).toBe(false);
    expect(isVrmaPath("/animations/vrma/wave.fbx")).toBe(false);
    expect(isVrmaPath("")).toBe(false);
  });

  it("adds VRMLookAtQuaternionProxy once when lookAt exists and keeps its standard name", () => {
    const vrmNoLookAt = createSyntheticVrm("1", false);
    expect(ensureVrmLookAtQuaternionProxy(vrmNoLookAt)).toBeNull();

    const vrm = createSyntheticVrm("1", true);
    const first = ensureVrmLookAtQuaternionProxy(vrm);
    expect(first).toBeInstanceOf(VRMLookAtQuaternionProxy);
    expect(first?.name).toBe("VRMLookAtQuaternionProxy");

    first!.name = "";
    const second = ensureVrmLookAtQuaternionProxy(vrm);
    expect(second).toBe(first);
    expect(second?.name).toBe("VRMLookAtQuaternionProxy");
    expect(
      vrm.scene.children.filter((c) => c instanceof VRMLookAtQuaternionProxy),
    ).toHaveLength(1);
  });

  it("converts a synthetic THREE.AnimationClip keeping CONTROLLED_BONES (incl. head/neck/fingers) and hipsPosition delta", () => {
    const vrm = createSyntheticVrm("1", false, CONTROLLED_BONES);
    const syntheticClip = new THREE.AnimationClip("synth_wave", 2.0, [
      new THREE.QuaternionKeyframeTrack(
        "J_Bip_leftUpperArm.quaternion",
        [0, 1],
        [0, 0, 0, 1, 0, 0.5, 0, 0.8660254],
      ),
      new THREE.VectorKeyframeTrack("J_Bip_hips.position", [0, 1], [0, 0.9, 0, 0.05, 0.85, -0.02]),
      new THREE.QuaternionKeyframeTrack("J_Bip_head.quaternion", [0], [0, 0.2, 0, 0.98]),
      new THREE.QuaternionKeyframeTrack("J_Bip_neck.quaternion", [0], [0, 0, 0, 1]),
      new THREE.QuaternionKeyframeTrack("J_Bip_rightIndexProximal.quaternion", [0], [0, 0, 0.4, 0.9165]),
      new THREE.QuaternionKeyframeTrack("J_Bip_spine.quaternion", [0], [0, 0, 0, 1]),
      new THREE.QuaternionKeyframeTrack("Unmapped_Bone.quaternion", [0], [0, 0, 0, 1]),
    ]);

    const retargeted = vrmAnimationClipToRetargetedClip(syntheticClip, vrm);
    expect(retargeted.name).toBe("synth_wave");
    expect(retargeted.duration).toBe(2.0);
    expect(Object.keys(retargeted.tracks)).toEqual([
      "leftUpperArm",
      "head",
      "neck",
      "rightIndexProximal",
      "spine",
    ]);
    expect(retargeted.tracks.leftUpperArm?.times).toEqual([0, 1]);
    expect(retargeted.hipsPosition).toBeDefined();
    const hipsAt1 = sampleHipsPosition(retargeted, 1, false);
    expect(hipsAt1?.[0]).toBeCloseTo(0.05, 5);
    expect(hipsAt1?.[1]).toBeCloseTo(-0.05, 5);
    expect(hipsAt1?.[2]).toBeCloseTo(-0.02, 5);

    const unmappedOnlyClip = new THREE.AnimationClip("unmapped_only", 1.0, [
      new THREE.QuaternionKeyframeTrack("Unmapped_Bone.quaternion", [0], [0, 0, 0, 1]),
    ]);
    expect(() => vrmAnimationClipToRetargetedClip(unmappedOnlyClip, vrm)).toThrow(
      /no mapped controlled humanoid quaternion tracks/i,
    );
  });

  it("extracts VRMAnimation via createVRMAnimationClip with zero lookAt warnings, VRM 0.x flip, head/fingers and hipsPosition", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const vrmAnimation = new VRMAnimation();
      vrmAnimation.duration = 1.5;
      vrmAnimation.restHipsPosition.set(0, 0.9, 0);
      vrmAnimation.humanoidTracks.translation.set(
        "hips",
        new THREE.VectorKeyframeTrack("hips.position", [0, 1.5], [0, 0.9, 0, 0.04, 0.84, 0.02]),
      );
      vrmAnimation.humanoidTracks.rotation.set(
        "leftUpperArm",
        new THREE.QuaternionKeyframeTrack(
          "leftUpperArm.quaternion",
          [0, 1.5],
          [0.1, 0.2, 0.3, 0.9, -0.1, 0.2, -0.3, 0.9],
        ),
      );
      vrmAnimation.humanoidTracks.rotation.set(
        "head",
        new THREE.QuaternionKeyframeTrack(
          "head.quaternion",
          [0, 1.5],
          [0, 0.1, 0, 0.99, 0, 0, 0, 1],
        ),
      );
      vrmAnimation.humanoidTracks.rotation.set(
        "neck",
        new THREE.QuaternionKeyframeTrack("neck.quaternion", [0], [0, 0, 0, 1]),
      );
      vrmAnimation.humanoidTracks.rotation.set(
        "rightIndexProximal",
        new THREE.QuaternionKeyframeTrack("rightIndexProximal.quaternion", [0], [0, 0, 0.3, 0.95]),
      );
      vrmAnimation.humanoidTracks.rotation.set(
        "spine",
        new THREE.QuaternionKeyframeTrack("spine.quaternion", [0], [0, 0, 0, 1]),
      );

      const vrm1 = createSyntheticVrm("1", true, CONTROLLED_BONES);
      const clip1 = extractVrmaRetargetedClip(vrmAnimation, vrm1, "custom");
      expect(warnSpy).not.toHaveBeenCalled();
      expect(clip1.name).toBe("custom");
      expect(clip1.duration).toBe(1.5);
      expect(Object.keys(clip1.tracks)).toEqual([
        "leftUpperArm",
        "head",
        "neck",
        "rightIndexProximal",
        "spine",
      ]);
      expect(clip1.tracks.leftUpperArm?.values.slice(0, 4)).toEqual(
        [0.1, 0.2, 0.3, 0.9].map(Math.fround),
      );
      const hips1 = sampleHipsPosition(clip1, 1.5, false);
      expect(hips1?.[0]).toBeCloseTo(0.04, 4);
      expect(hips1?.[1]).toBeCloseTo(-0.06, 4);
      expect(hips1?.[2]).toBeCloseTo(0.02, 4);

      const vrm0 = createSyntheticVrm("0", true, CONTROLLED_BONES);
      const clip0 = extractVrmaRetargetedClip(vrmAnimation, vrm0, "v0");
      expect(warnSpy).not.toHaveBeenCalled();
      // VRM 0.x negates x and z (even indices 0 and 2) while preserving y and w
      expect(clip0.tracks.leftUpperArm?.values.slice(0, 4)).toEqual(
        [-0.1, 0.2, -0.3, 0.9].map(Math.fround),
      );
      // VRM 0.x also negates hips translation X and Z while preserving Y delta
      const hips0 = sampleHipsPosition(clip0, 1.5, false);
      expect(hips0?.[0]).toBeCloseTo(-0.04, 4);
      expect(hips0?.[1]).toBeCloseTo(-0.06, 4);
      expect(hips0?.[2]).toBeCloseTo(-0.02, 4);

      const emptyAnim = new VRMAnimation();
      emptyAnim.duration = 1.0;
      expect(() => extractVrmaRetargetedClip(emptyAnim, vrm1, "empty_anim")).toThrow(
        /no mapped controlled humanoid quaternion tracks/i,
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("parses real wave.vrma, nod.vrma, and walk.vrma buffers including head/neck and hipsPosition", async () => {
    const loadReal = async (filename: string) => {
      const fullPath = path.resolve(__dirname, "../../public/animations/vrma", filename);
      const bytes = fs.readFileSync(fullPath);
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const vrm = createSyntheticVrm("1", true, CONTROLLED_BONES);
      const clip = await parseVrmaBuffer(buffer, vrm, `/animations/vrma/${filename}`);
      return { clip, vrm };
    };

    const { clip: waveClip, vrm: waveVrm } = await loadReal("wave.vrma");
    expect(waveClip.name).toBe("wave");
    expect(waveClip.duration).toBeGreaterThan(0);
    expect(Object.keys(waveClip.tracks)).toContain("rightUpperArm");
    expect(Object.keys(waveClip.tracks)).toContain("spine");
    expect(
      waveVrm.scene.children.some((c) => c instanceof VRMLookAtQuaternionProxy),
    ).toBe(true);
    const wavePose = sampleRetargetedClip(waveClip, waveClip.duration * 0.5, false);
    expect(wavePose.rightUpperArm?.every((n) => Number.isFinite(n))).toBe(true);

    const { clip: nodClip } = await loadReal("nod.vrma");
    expect(Object.keys(nodClip.tracks)).toContain("head");
    expect(Object.keys(nodClip.tracks)).toContain("neck");

    const { clip: walkClip } = await loadReal("walk.vrma");
    expect(walkClip.hipsPosition).toBeDefined();
    expect(walkClip.hipsPosition!.times.length).toBeGreaterThan(1);
    const walkHips = sampleHipsPosition(walkClip, walkClip.duration * 0.25, true);
    expect(walkHips).not.toBeNull();
    expect(Math.abs(walkHips![1])).toBeGreaterThan(0.01);
  });

  it("rejects invalid buffers and glTF scenes without VRMAnimation", async () => {
    const vrm = createSyntheticVrm("1", false);
    const bad = new Uint8Array([1, 2, 3, 4]).buffer;
    await expect(parseVrmaBuffer(bad, vrm, "broken.vrma")).rejects.toThrow();

    const parseSpy = vi
      .spyOn(GLTFLoader.prototype, "parse")
      .mockImplementationOnce((_buf, _path, onLoad) => {
        onLoad({ userData: {}, animations: [] } as never);
      });
    await expect(parseVrmaBuffer(new ArrayBuffer(8), vrm, "empty.vrma")).rejects.toThrow(
      /does not contain a VRMAnimation/i,
    );
    parseSpy.mockRestore();
  });

  it("dispatches .vrma via GLTFLoader and .fbx via FBXLoader in loadMixamoAnimationSet", async () => {
    const vrmAnim = new VRMAnimation();
    vrmAnim.duration = 2;
    vrmAnim.humanoidTracks.rotation.set(
      "leftUpperArm",
      new THREE.QuaternionKeyframeTrack("leftUpperArm.quaternion", [0], [0, 0, 0, 1]),
    );
    const gltfSpy = vi
      .spyOn(GLTFLoader.prototype, "load")
      .mockImplementationOnce((_url, onLoad) => {
        onLoad({ userData: { vrmAnimations: [vrmAnim] }, animations: [] } as never);
      });

    const sourceRoot = new THREE.Group();
    const fbxArm = new THREE.Object3D();
    fbxArm.name = "mixamorig:LeftArm";
    sourceRoot.add(fbxArm);
    sourceRoot.animations = [
      {
        name: "idle_fbx",
        duration: 1,
        tracks: [
          {
            name: "mixamorig:LeftArm.quaternion",
            times: [0],
            values: [0, 0, 0, 1],
          },
        ],
      },
    ];
    const fbxSpy = vi
      .spyOn(FBXLoader.prototype, "load")
      .mockImplementationOnce((_url, onLoad) => {
        onLoad(sourceRoot);
      });

    const vrm = createSyntheticVrm("1", true);
    const { clips, failures } = await loadMixamoAnimationSet(vrm, {
      wave: "/animations/vrma/wave.vrma",
      idle: "/animations/mixamo/idle.fbx",
    });

    expect(failures).toEqual({});
    expect(clips.wave?.duration).toBe(2);
    expect(clips.idle?.name).toBe("idle_fbx");
    expect(gltfSpy).toHaveBeenCalledWith(
      "/animations/vrma/wave.vrma",
      expect.any(Function),
      undefined,
      expect.any(Function),
    );
    expect(fbxSpy).toHaveBeenCalledWith(
      "/animations/mixamo/idle.fbx",
      expect.any(Function),
      undefined,
      expect.any(Function),
    );

    const directSpy = vi
      .spyOn(GLTFLoader.prototype, "load")
      .mockImplementation((_url, onLoad) => {
        onLoad({ userData: {}, animations: [] } as never);
      });
    await expect(loadVrmaClip("/animations/vrma/missing.vrma", vrm)).rejects.toThrow(
      /does not contain a VRMAnimation/i,
    );
    await expect(loadAvatarClip("/animations/vrma/missing.vrma", vrm)).rejects.toThrow(
      /does not contain a VRMAnimation/i,
    );

    directSpy.mockRestore();
    gltfSpy.mockRestore();
    fbxSpy.mockRestore();
  });
});

describe('adaptClipToBody', () => {
  const rest = Object.fromEntries(Object.entries({
    hips: [0, 0.95, 0], spine: [0, 0.08, 0], chest: [0, 0.08, 0], neck: [0, 0.22, 0], head: [0, 0.08, 0],
    leftUpperArm: [0.11, -0.13, 0], leftLowerArm: [0.21, 0, 0], leftHand: [0.21, 0, 0], leftMiddleProximal: [0.06, 0, 0],
    rightUpperArm: [-0.11, -0.13, 0], rightLowerArm: [-0.21, 0, 0], rightHand: [-0.21, 0, 0], rightMiddleProximal: [-0.06, 0, 0],
  }).map(([bone, position]) => [bone, { position }]));
  // Tay phải đưa lên trước mặt.
  const clip = (name: string) => ({
    name,
    duration: 1,
    tracks: {
      rightUpperArm: { times: [0], values: [0, 0, 0.605, 0.796] },
      rightLowerArm: { times: [0], values: [0, 0.94, 0, 0.342] },
    },
  }) as unknown as Parameters<typeof adaptClipToBody>[0];
  const vrm = (humanoid: unknown) => ({ humanoid, meta: { metaVersion: '1' } }) as unknown as Parameters<typeof adaptClipToBody>[1];

  it('để nguyên clip khi không biết khung đích hoặc khung nguồn', () => {
    const lyra = clip('lyra_chuckle');
    expect(adaptClipToBody(lyra, vrm({}))).toBe(lyra);
    expect(adaptClipToBody(lyra, vrm(undefined))).toBe(lyra);
    const other = clip('clip_cua_nguoi_dung');
    expect(adaptClipToBody(other, vrm({ normalizedRestPose: rest }))).toBe(other);
  });

  it('clip lyra đặt lại tay theo thân, kể cả khi phép đo lưới ném lỗi', () => {
    const lyra = clip('lyra_chuckle');
    const broken = vrm({
      normalizedRestPose: rest,
      getNormalizedBoneNode: () => { throw new Error('rig la'); },
      getRawBoneNode: () => null,
    });
    Object.assign(broken, { scene: {} });
    const out = adaptClipToBody(lyra, broken);
    expect(out).not.toBe(lyra);
    expect(adaptClipToBody(lyra, vrm({ normalizedRestPose: rest }))).not.toBe(lyra);
  });
});
