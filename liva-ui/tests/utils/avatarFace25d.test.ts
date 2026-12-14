import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  VRMExpression,
  VRMExpressionManager,
  VRMExpressionMorphTargetBind,
  VRMExpressionTextureTransformBind,
} from '@pixiv/three-vrm-core';
import {
  FACE_25D_ATLAS_SPEC,
  FACE_25D_EXPRESSION_BINDS,
  FACE_25D_IDLE_HEAD_MAX_DEG,
  FACE_25D_IDLE_HEAD_MAX_RAD,
  FACE_25D_MOUTH_EXPRESSIONS,
  FACE_25D_VISEME_NAMES,
  Face25dController,
  clampFace25dIdleHeadRotation,
  computeFace25dIrisUvOffset,
  configureFace25dMaterials,
  detectFace25dModel,
  resolveFace25dMouth,
  type Face25dMaterialLike,
  type Face25dVrmLike,
} from '../../src/utils/avatarFace25d';

/** Dựng một VRM 1.0 Mặt 2.5D thật bằng `@pixiv/three-vrm-core@3.5.2` (khớp 100% đặc tả TD9). */
function createRealThreeVrmFace25dFixture(): {
  vrm: Face25dVrmLike;
  em: VRMExpressionManager;
  matEyeL: THREE.MeshBasicMaterial & Face25dMaterialLike;
  matEyeR: THREE.MeshBasicMaterial & Face25dMaterialLike;
  matIris: THREE.MeshBasicMaterial & Face25dMaterialLike;
  matMouth: THREE.MeshBasicMaterial & Face25dMaterialLike;
  meshIris: THREE.Mesh;
  meshEyeL: THREE.Mesh;
  meshMouth: THREE.Mesh;
  headBone: THREE.Object3D;
} {
  const mkTex = (): THREE.Texture => {
    const tex = new THREE.Texture();
    tex.flipY = false;
    tex.offset.set(0, 0);
    tex.repeat.set(1, 1);
    return tex;
  };

  const eyeTex = mkTex();
  const irisTex = mkTex();
  const mouthTex = mkTex();

  const matEyeL = new THREE.MeshBasicMaterial({ name: 'Mat_EyeL', map: eyeTex }) as THREE.MeshBasicMaterial &
    Face25dMaterialLike;
  matEyeL.outlineWidthMode = 'worldCoordinates';
  matEyeL.outlineWidthFactor = 0.002;

  const matEyeR = new THREE.MeshBasicMaterial({ name: 'Mat_EyeR', map: mkTex() }) as THREE.MeshBasicMaterial &
    Face25dMaterialLike;
  matEyeR.outlineWidthMode = 'worldCoordinates';
  matEyeR.outlineWidthFactor = 0.002;

  const matIris = new THREE.MeshBasicMaterial({ name: 'Mat_Iris', map: irisTex }) as THREE.MeshBasicMaterial &
    Face25dMaterialLike;
  matIris.outlineWidthMode = 'worldCoordinates';
  matIris.outlineWidthFactor = 0.002;

  const matMouth = new THREE.MeshBasicMaterial({ name: 'Mat_Mouth', map: mouthTex }) as THREE.MeshBasicMaterial &
    Face25dMaterialLike;
  matMouth.outlineWidthMode = 'worldCoordinates';
  matMouth.outlineWidthFactor = 0.002;

  const scene = new THREE.Group();
  const geo = new THREE.PlaneGeometry(0.1, 0.1);
  const meshIris = new THREE.Mesh(geo, matIris);
  const meshEyeL = new THREE.Mesh(geo, matEyeL);
  const meshEyeR = new THREE.Mesh(geo, matEyeR);
  const meshMouth = new THREE.Mesh(geo, matMouth);
  scene.add(meshIris, meshEyeL, meshEyeR, meshMouth);

  const headBone = new THREE.Object3D();
  headBone.name = 'Head';
  scene.add(headBone);

  const em = new VRMExpressionManager();
  for (const [name, spec] of Object.entries(FACE_25D_EXPRESSION_BINDS)) {
    const expr = new VRMExpression(name);
    expr.isBinary = spec.isBinary;
    expr.overrideBlink = spec.overrideBlink;
    const targets: THREE.Material[] =
      spec.targetGroup === 'eye'
        ? [matEyeL, matEyeR]
        : spec.targetGroup === 'eyeLeft'
          ? [matEyeL]
          : spec.targetGroup === 'eyeRight'
            ? [matEyeR]
            : [matMouth];
    for (const mat of targets) {
      expr.addBind(
        new VRMExpressionTextureTransformBind({
          material: mat,
          offset: new THREE.Vector2(spec.offset[0], spec.offset[1]),
          scale: new THREE.Vector2(spec.scale[0], spec.scale[1]),
        })
      );
    }
    em.registerExpression(expr);
  }

  const vrm: Face25dVrmLike = {
    scene,
    expressionManager: em as unknown as Face25dVrmLike['expressionManager'],
    humanoid: {
      getNormalizedBoneNode: (bone: string) => (bone === 'head' ? headBone : null),
    },
  };

  return { vrm, em, matEyeL, matEyeR, matIris, matMouth, meshIris, meshEyeL, meshMouth, headBone };
}

/** Dựng một fixture mô phỏng Bellatrix k184 (chỉ dùng MorphTargetBind, 0 TextureTransformBind). */
function createBellatrixMorphOnlyFixture(): {
  vrm: Face25dVrmLike;
  em: VRMExpressionManager;
  faceMat: THREE.MeshBasicMaterial & Face25dMaterialLike;
  headBone: THREE.Object3D;
} {
  const geo = new THREE.PlaneGeometry(0.1, 0.1);
  const faceMat = new THREE.MeshBasicMaterial({ name: 'FaceEyelids_SKIN' }) as THREE.MeshBasicMaterial &
    Face25dMaterialLike;
  faceMat.outlineWidthMode = 'worldCoordinates';
  faceMat.outlineWidthFactor = 0.0015;
  const mesh = new THREE.Mesh(geo, faceMat);
  mesh.morphTargetInfluences = [0, 0];

  const scene = new THREE.Group();
  const headBone = new THREE.Object3D();
  scene.add(mesh, headBone);

  const em = new VRMExpressionManager();
  const blink = new VRMExpression('blink');
  blink.addBind(new VRMExpressionMorphTargetBind({ primitives: [mesh], index: 0, weight: 1 }));
  em.registerExpression(blink);
  const happy = new VRMExpression('happy');
  happy.addBind(new VRMExpressionMorphTargetBind({ primitives: [mesh], index: 1, weight: 1 }));
  em.registerExpression(happy);

  return {
    vrm: {
      scene,
      expressionManager: em as unknown as Face25dVrmLike['expressionManager'],
      humanoid: {
        getNormalizedBoneNode: (bone: string) => (bone === 'head' ? headBone : null),
      },
    },
    em,
    faceMat,
    headBone,
  };
}

describe('avatarFace25d (TD4 — Mặt 2.5D VRM 1.0 theo đặc tả TD9)', () => {
  it('chỉ bật với model có textureTransformBind và giữ Bellatrix (morph-only) không đổi 100%', () => {
    const bellatrix = createBellatrixMorphOnlyFixture();
    const detBell = detectFace25dModel(bellatrix.vrm);
    expect(detBell.enabled).toBe(false);
    expect(detBell.textureTransformExpressionNames).toHaveLength(0);

    // Đặt sẵn đầu xoay 42° & viền MToon: Face25dController KHÔNG được đụng Bellatrix
    bellatrix.headBone.rotation.set(0, (42 * Math.PI) / 180, 0, 'YXZ');
    bellatrix.headBone.quaternion.setFromEuler(bellatrix.headBone.rotation);

    const bellCtrl = Face25dController.fromVrm(bellatrix.vrm);
    expect(bellCtrl.enabled).toBe(false);
    const tel = bellCtrl.update(1 / 60, {
      emotions: { happy: 0.9 },
      visemes: { aa: 0.8 },
      isIdleMotion: true,
    });
    expect(tel.enabled).toBe(false);
    expect(tel.headClamped).toBe(false);
    // Viền MToon & góc đầu Bellatrix giữ nguyên tuyệt đối
    expect(bellatrix.faceMat.outlineWidthMode).toBe('worldCoordinates');
    expect(bellatrix.faceMat.outlineWidthFactor).toBe(0.0015);
    const bellEuler = new THREE.Euler().setFromQuaternion(bellatrix.headBone.quaternion, 'YXZ');
    expect((bellEuler.y * 180) / Math.PI).toBeCloseTo(42, 4);
    expect(bellatrix.em.getValue('happy')).toBe(0);

    // Ngược lại, model Mặt 2.5D được nhận diện và tắt viền MToon + bật alphaTest + sắp renderOrder
    const face25d = createRealThreeVrmFace25dFixture();
    const det25d = detectFace25dModel(face25d.vrm);
    expect(det25d.enabled).toBe(true);
    expect(det25d.hasEyeHalfClose).toBe(true);
    expect(det25d.hasMouthSmile).toBe(true);
    expect(det25d.hasMouthFrown).toBe(true);
    expect(det25d.irisMaterials).toHaveLength(1);

    const cfg = configureFace25dMaterials(face25d.vrm, det25d);
    expect(cfg.disabledOutlineCount).toBe(4);
    expect(face25d.matEyeL.outlineWidthMode).toBe('none');
    expect(face25d.matEyeL.outlineWidthFactor).toBe(0);
    expect(face25d.matMouth.outlineWidthMode).toBe('none');
    expect(face25d.matEyeL.alphaTest).toBeCloseTo(0.5, 4);
    expect(face25d.matMouth.alphaTest).toBeCloseTo(0.5, 4);
    expect(face25d.matIris.map?.wrapS).toBe(THREE.ClampToEdgeWrapping);
    expect(face25d.matIris.map?.wrapT).toBe(THREE.ClampToEdgeWrapping);
    expect(face25d.meshIris.renderOrder).toBeLessThan(face25d.meshEyeL.renderOrder);
  });

  it('chớp mắt 240 khung liền (60 FPS) không trượt ô, không nhấp nháy và đúng cột rời rạc trên three-vrm thật', () => {
    const { vrm, em, matEyeL, matEyeR } = createRealThreeVrmFace25dFixture();
    // PRNG cố định (0.2 -> khoảng nghỉ ~2.6s, chớp đôi tắt) để kiểm 240 khung (4.0s) có đủ 1 chu kỳ chớp đầy đủ
    const ctrl = Face25dController.fromVrm(vrm, {
      blink: { rng: () => 0.2, minIntervalS: 1.0, maxIntervalS: 2.0, doubleBlinkChance: 0 },
    });

    const validUOffsets = new Set([0, 0.25, 0.5, 0.75]);
    const validVOffsets = new Set([0, 0.25, 0.5, 0.75]);
    const seenPhases = new Set<string>();
    const phaseTransitions: string[] = [];
    const phaseRunLengths: number[] = [];
    let prevPhase = '';
    let currentRun = 0;
    let blinkClosedFrames = 0;

    for (let frame = 0; frame < 240; frame++) {
      const tel = ctrl.update(1 / 60, {});
      em.update();

      const uL = Number((matEyeL.map!.offset.x).toFixed(4));
      const vL = Number((matEyeL.map!.offset.y).toFixed(4));
      const uR = Number((matEyeR.map!.offset.x).toFixed(4));
      const vR = Number((matEyeR.map!.offset.y).toFixed(4));

      // Tuyệt đối không trượt ô (chỉ rơi đúng bội số 0.25) và hai mắt đồng bộ
      expect(validUOffsets.has(uL)).toBe(true);
      expect(validVOffsets.has(vL)).toBe(true);
      expect(uL).toBe(uR);
      expect(vL).toBe(vR);

      // Mọi trọng số ghi vào expressionManager đều nhị phân 0 hoặc 1 (khắc phục bẫy actualWeight < 1)
      for (const w of Object.values(tel.appliedWeights)) {
        expect(w === 0 || w === 1).toBe(true);
      }

      seenPhases.add(tel.blink.phase);
      if (tel.blink.phase === 'closed') {
        blinkClosedFrames += 1;
        expect(uL).toBe(0.5);
      }
      if (tel.blink.phase !== prevPhase) {
        if (currentRun > 0) phaseRunLengths.push(currentRun);
        phaseTransitions.push(tel.blink.phase);
        prevPhase = tel.blink.phase;
        currentRun = 1;
      } else {
        currentRun += 1;
      }
    }
    if (currentRun > 0) phaseRunLengths.push(currentRun);

    // Phải đi đủ các pha mở -> lim dim -> nhắm -> lim dim -> mở theo đúng thứ tự tuần tự, không nhấp nháy 1 khung
    expect(seenPhases.has('open')).toBe(true);
    expect(seenPhases.has('closing_half')).toBe(true);
    expect(seenPhases.has('closed')).toBe(true);
    expect(seenPhases.has('opening_half')).toBe(true);
    expect(blinkClosedFrames).toBeGreaterThanOrEqual(12);
    const validNext: Record<string, string> = {
      open: 'closing_half',
      closing_half: 'closed',
      closed: 'opening_half',
      opening_half: 'open',
    };
    for (let i = 1; i < phaseTransitions.length; i++) {
      expect(phaseTransitions[i]).toBe(validNext[phaseTransitions[i - 1]]);
    }
    // Mọi pha hoàn chỉnh đều giữ tối thiểu 2 khung liên tiếp (0 nhấp nháy từng khung)
    for (let i = 0; i < phaseRunLengths.length - 1; i++) {
      expect(phaseRunLengths[i]).toBeGreaterThanOrEqual(2);
    }
  });

  it('biểu cảm cười híp mắt (happy ^^) đặt overrideBlink=block và gọi đúng tên 5 cảm xúc chuẩn VRM 1.0', () => {
    const { vrm, em, matEyeL } = createRealThreeVrmFace25dFixture();
    const ctrl = Face25dController.fromVrm(vrm);

    // Kiểm 5 cảm xúc: happy, sad, surprised, relaxed, angry (vượt tối thiểu 3 cảm xúc)
    const cases: Array<{
      name: 'happy' | 'sad' | 'surprised' | 'relaxed' | 'angry';
      intensity: number;
      expectedOffset: [number, number];
      expectBlockBlink: boolean;
    }> = [
      { name: 'happy', intensity: 0.85, expectedOffset: [0.0, 0.25], expectBlockBlink: true },
      { name: 'sad', intensity: 0.75, expectedOffset: [0.0, 0.5], expectBlockBlink: false },
      { name: 'surprised', intensity: 0.8, expectedOffset: [0.0, 0.75], expectBlockBlink: false },
      { name: 'relaxed', intensity: 0.7, expectedOffset: [0.25, 0.0], expectBlockBlink: false },
      { name: 'angry', intensity: 0.8, expectedOffset: [0.75, 0.25], expectBlockBlink: true },
    ];

    for (const c of cases) {
      // Kèm externalBlink=1.0 để thử thật hành vi overrideBlink='block' vs cộng vectơ cột
      const tel = ctrl.update(1 / 60, {
        emotions: { [c.name]: c.intensity },
        externalBlink: 1.0,
        disableAutoBlink: true,
      });
      em.update();

      expect(tel.activeEmotion).toBe(c.name);
      expect(em.getValue(c.name)).toBe(1);
      expect(tel.blinkBlocked).toBe(c.expectBlockBlink);

      if (c.expectBlockBlink) {
        // Cười híp (happy) & angry chặn blink: giữ nguyên ô cảm xúc, KHÔNG dịch cột +0.5
        expect(em.getExpression(c.name)?.overrideBlink).toBe('block');
        expect(matEyeL.map!.offset.x).toBeCloseTo(c.expectedOffset[0], 4);
        expect(matEyeL.map!.offset.y).toBeCloseTo(c.expectedOffset[1], 4);
      } else {
        // Sad/surprised/relaxed cộng vectơ cột +0.5 sạch (relaxed 0.25 + 0.50 = 0.75 cột 3, 0 tràn!)
        expect(matEyeL.map!.offset.x).toBeCloseTo(c.expectedOffset[0] + 0.5, 4);
        expect(matEyeL.map!.offset.y).toBeCloseTo(c.expectedOffset[1], 4);
      }
    }

    // Cười nhẹ khi nói (happy=0.30 < 0.65) không bật híp mắt
    const soft = ctrl.update(1 / 60, { emotions: { happy: 0.3 }, disableAutoBlink: true });
    expect(soft.activeEmotion).toBeNull();
  });

  it('khẩu hình argmax đủ 5 nguyên âm aa/ih/ou/ee/oh + khép miệng khi âm lượng thấp + Winner-Take-All chống cộng sai', () => {
    const { vrm, em, matMouth } = createRealThreeVrmFace25dFixture();
    const ctrl = Face25dController.fromVrm(vrm);

    const expectedOffsets: Record<(typeof FACE_25D_VISEME_NAMES)[number], [number, number]> = {
      aa: [0.25, 0.0],
      ih: [0.5, 0.0],
      ou: [0.75, 0.0],
      ee: [0.0, 0.5],
      oh: [0.25, 0.5],
    };

    // 1. Khi có nhiều nguyên âm cùng khác 0 (và cả happy đang bật), chọn đúng 1 argmax và không cộng với mouthSmile
    for (const winner of FACE_25D_VISEME_NAMES) {
      const tel = ctrl.update(1 / 60, {
        emotions: { happy: 0.9 },
        visemes: {
          aa: 0.3,
          ih: 0.3,
          ou: 0.3,
          ee: 0.3,
          oh: 0.3,
          [winner]: 0.92,
          audioVolume: 0.5,
        },
      });
      em.update();

      expect(tel.mouth.activeExpression).toBe(winner);
      const activeCount = FACE_25D_MOUTH_EXPRESSIONS.reduce((acc, k) => acc + tel.mouth.weights[k], 0);
      expect(activeCount).toBe(1);
      expect(em.getValue(winner)).toBe(1);
      expect(em.getValue('mouthSmile')).toBe(0);
      expect(matMouth.map!.offset.x).toBeCloseTo(expectedOffsets[winner][0], 4);
      expect(matMouth.map!.offset.y).toBeCloseTo(expectedOffsets[winner][1], 4);
    }

    // 2. Khi âm lượng thấp (< 0.06), cưỡng bức về khép miệng (neutral [0,0]) dù raw viseme còn nhiễu
    const lowVol = resolveFace25dMouth({ aa: 0.7, audioVolume: 0.02 });
    expect(lowVol.activeExpression).toBeNull();
    expect(lowVol.weights.aa).toBe(0);

    ctrl.update(1 / 60, {
      visemes: { aa: 0.6, audioVolume: 0.01 },
    });
    em.update();
    expect(matMouth.map!.offset.x).toBeCloseTo(0, 4);
    expect(matMouth.map!.offset.y).toBeCloseTo(0, 4);

    // 3. Im lặng + cảm xúc happy -> bật duy nhất mouthSmile ([0.5, 0.5])
    const silentHappy = ctrl.update(1 / 60, {
      emotions: { happy: 0.9 },
      visemes: { audioVolume: 0.0 },
    });
    em.update();
    expect(silentHappy.mouth.activeExpression).toBe('mouthSmile');
    expect(matMouth.map!.offset.x).toBeCloseTo(0.5, 4);
    expect(matMouth.map!.offset.y).toBeCloseTo(0.5, 4);
  });

  it('dịch UV lớp tròng mắt (Mat_Iris) trong khoảng ±10–15% bề rộng mắt và không xung đột với blink', () => {
    const { vrm, em, matIris, matEyeL } = createRealThreeVrmFace25dFixture();
    const ctrl = Face25dController.fromVrm(vrm, {
      irisLookAt: { maxShiftU: 0.14, maxShiftV: 0.11, smoothTauS: 0 },
    });

    // Nhìn hết biên phải (+60°) và lên (+50°) → kẹp chặt trong ±0.14 / ±0.11
    const rightUp = computeFace25dIrisUvOffset(
      { yawDeg: 60, pitchDeg: 50 },
      { maxShiftU: 0.14, maxShiftV: 0.11 }
    );
    expect(rightUp.u).toBeCloseTo(0.14, 5);
    expect(rightUp.v).toBeCloseTo(-0.11, 5); // flipY=false: nhìn lên -> V âm
    expect(Math.abs(rightUp.u)).toBeGreaterThanOrEqual(FACE_25D_ATLAS_SPEC.iris.minShiftFraction);
    expect(Math.abs(rightUp.u)).toBeLessThanOrEqual(FACE_25D_ATLAS_SPEC.iris.maxShiftU);

    // Áp cùng lúc với blink trên Mat_EyeL: clearAppliedWeight của em.update() không xoá offset của Mat_Iris
    ctrl.update(1 / 60, {
      lookAt: { normalizedX: -1, normalizedY: -1 },
      externalBlink: 1.0,
      disableAutoBlink: true,
    });
    em.update();

    expect(matEyeL.map!.offset.x).toBeCloseTo(0.5, 4);
    expect(matIris.map!.offset.x).toBeCloseTo(-0.14, 4);
    expect(matIris.map!.offset.y).toBeCloseTo(0.11, 4);
    expect(matIris.map!.wrapS).toBe(THREE.ClampToEdgeWrapping);
    expect(matIris.map!.wrapT).toBe(THREE.ClampToEdgeWrapping);
  });

  it('kẹp góc xoay đầu ở ±25° trong động tác nghỉ khi là Mặt 2.5D và giữ nguyên ngoài idle', () => {
    const { vrm, headBone } = createRealThreeVrmFace25dFixture();
    const ctrl = Face25dController.fromVrm(vrm);

    // Đặt góc đầu lệch +40° yaw, -35° pitch trong động tác nghỉ -> bị kẹp đúng ±25°
    headBone.rotation.set((-35 * Math.PI) / 180, (40 * Math.PI) / 180, (25 * Math.PI) / 180, 'YXZ');
    headBone.quaternion.setFromEuler(headBone.rotation);

    const telIdle = ctrl.update(1 / 60, { isIdleMotion: true });
    expect(telIdle.headClamped).toBe(true);
    const clamped = new THREE.Euler().setFromQuaternion(headBone.quaternion, 'YXZ');
    expect(clamped.y).toBeCloseTo(FACE_25D_IDLE_HEAD_MAX_RAD, 5);
    expect(clamped.x).toBeCloseTo(-FACE_25D_IDLE_HEAD_MAX_RAD, 5);
    expect((Math.abs(clamped.y) * 180) / Math.PI).toBeCloseTo(FACE_25D_IDLE_HEAD_MAX_DEG, 3);

    // Khi góc đang trong ±25° (ví dụ +22°): giữ nguyên ổn định
    headBone.rotation.set(0, (22 * Math.PI) / 180, 0, 'YXZ');
    headBone.quaternion.setFromEuler(headBone.rotation);
    expect(clampFace25dIdleHeadRotation(headBone, true, true)).toBe(false);

    // Ngoài động tác nghỉ (isIdleMotion = false): không kẹp
    headBone.rotation.set(0, (40 * Math.PI) / 180, 0, 'YXZ');
    headBone.quaternion.setFromEuler(headBone.rotation);
    const telActive = ctrl.update(1 / 60, { isIdleMotion: false });
    expect(telActive.headClamped).toBe(false);
    const afterActive = new THREE.Euler().setFromQuaternion(headBone.quaternion, 'YXZ');
    expect((afterActive.y * 180) / Math.PI).toBeCloseTo(40, 3);
  });
});
