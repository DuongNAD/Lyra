import { describe, it, expect, vi } from 'vitest';
import {
  quaternionToEulerYXZ,
  eulerYXZToQuaternion,
  isTextureTransformBind,
  detectFace25dModel,
  configureFace25dMaterials,
  Face25dBlinkController,
  quantizeBlinkScalar,
  resolveFace25dEmotion,
  resolveFace25dMouth,
  computeFace25dIrisUvOffset,
  applyFace25dIrisUvOffset,
  clampFace25dIdleHeadRotation,
  Face25dController,
  type Face25dMaterialLike,
  type Face25dVrmLike,
  type Face25dHeadNodeLike,
} from '../../src/utils/avatarFace25d';

function makeMat(name: string, withMap = true, withUniform = false): Face25dMaterialLike {
  return {
    name,
    map: withMap
      ? {
          wrapS: 0,
          wrapT: 0,
          flipY: true,
          needsUpdate: false,
          offset: {
            x: 0,
            y: 0,
            set(x: number, y: number) {
              this.x = x;
              this.y = y;
            },
          },
        }
      : null,
    uniforms: withUniform ? { outlineWidthFactor: { value: 1 } } : undefined,
  };
}

describe('KD9 — avatarFace25d các nhánh biên toán học, phát hiện vật liệu, chớp & kẹp đầu', () => {
  it('quaternionToEulerYXZ xử lý điểm kỳ dị gimbal-lock (pitch = ±π/2) và quaternion suy biến (0,0,0,0)', () => {
    // Pitch = +90° (m23 = -1) -> vào nhánh gimbal lock (z = 0)
    const qPlus = eulerYXZToQuaternion(Math.PI / 2, 0.4, 0);
    const ePlus = quaternionToEulerYXZ(qPlus);
    expect(ePlus.x).toBeCloseTo(Math.PI / 2, 4);
    expect(ePlus.z).toBe(0);

    // Pitch = -90° (m23 = +1) -> vào nhánh gimbal lock (z = 0)
    const qMinus = eulerYXZToQuaternion(-Math.PI / 2, -0.3, 0);
    const eMinus = quaternionToEulerYXZ(qMinus);
    expect(eMinus.x).toBeCloseTo(-Math.PI / 2, 4);
    expect(eMinus.z).toBe(0);

    // Quaternion suy biến toàn 0 -> không sinh NaN
    const eZero = quaternionToEulerYXZ({ x: 0, y: 0, z: 0, w: 0 });
    expect(Number.isFinite(eZero.x)).toBe(true);
    expect(Number.isFinite(eZero.y)).toBe(true);
    expect(Number.isFinite(eZero.z)).toBe(true);
    expect(eZero.x).toBeCloseTo(0, 6);
    expect(eZero.y).toBeCloseTo(0, 6);
    expect(eZero.z).toBeCloseTo(0, 6);
  });

  it('isTextureTransformBind từ chối mọi đối tượng thiếu material/offset/scale', () => {
    expect(isTextureTransformBind(null)).toBe(false);
    expect(isTextureTransformBind('bind')).toBe(false);
    expect(isTextureTransformBind({ material: null, offset: [0, 0], scale: [1, 1] })).toBe(false);
    expect(isTextureTransformBind({ material: {}, offset: null, scale: [1, 1] })).toBe(false);
    expect(isTextureTransformBind({ material: {}, offset: [0, 0], scale: null })).toBe(false);
    expect(isTextureTransformBind({ material: {}, offset: [0, 0], scale: [1, 1] })).toBe(true);
  });

  it('detectFace25dModel & configureFace25dMaterials hỗ trợ expressionMap, mảng đa vật liệu, uniforms và disabled no-op', () => {
    expect(detectFace25dModel(null).enabled).toBe(false);
    expect(
      detectFace25dModel({
        expressionManager: { setValue: vi.fn() },
      }).enabled,
    ).toBe(false);

    // Trường hợp disabled -> configureFace25dMaterials trả về toàn 0
    const disabledDet = detectFace25dModel(undefined);
    expect(configureFace25dMaterials({}, disabledDet)).toEqual({
      disabledOutlineCount: 0,
      configuredAlphaTestCount: 0,
      configuredIrisCount: 0,
    });

    const eyeMat = makeMat('Mat_EyeL', true, true);
    const irisMat = makeMat('Mat_Iris', true, true);
    const irisNoMap = makeMat('M_IrisR', false, false);
    const mouthMat = makeMat('Mat_Mouth', false, false);

    const meshMulti = {
      isMesh: true,
      renderOrder: 5,
      material: [null, irisMat, eyeMat, mouthMat, irisNoMap] as unknown as Face25dMaterialLike[],
    };
    const nonMesh = { isMesh: false, material: eyeMat };

    // Dùng `expressionMap` thay vì `expressions`, kèm expression dùng `.name` và expression thiếu binds
    const vrm: Face25dVrmLike = {
      expressionManager: {
        expressionMap: {
          blink: {
            name: 'blink',
            binds: [{ material: eyeMat, offset: [0.5, 0], scale: [1, 1] }],
          },
          irisBind: {
            expressionName: 'irisCustom',
            binds: [{ material: irisMat, offset: [0, 0], scale: [1, 1] }],
          },
          aa: {
            expressionName: 'aa',
            binds: [{ material: mouthMat, offset: [0.25, 0], scale: [1, 1] }],
          },
          happy: {
            expressionName: 'happy',
            binds: undefined,
          },
        },
        setValue: vi.fn(),
      },
      scene: {
        traverse(cb) {
          cb(nonMesh);
          cb(meshMulti);
        },
      },
    };

    const det = detectFace25dModel(vrm);
    expect(det.enabled).toBe(true);
    expect(det.eyeMaterials).toContain(eyeMat);
    expect(det.irisMaterials).toContain(irisMat);
    expect(det.irisMaterials).toContain(irisNoMap);
    expect(det.mouthMaterials).toContain(mouthMat);
    expect(det.hasEyeHalfClose).toBe(false);

    const cfg = configureFace25dMaterials(vrm, det);
    expect(cfg.disabledOutlineCount).toBe(4);
    expect(cfg.configuredIrisCount).toBe(2);
    expect(eyeMat.uniforms?.outlineWidthFactor?.value).toBe(0);
    expect(irisMat.uniforms?.outlineWidthFactor?.value).toBe(0);
    expect(meshMulti.renderOrder).toBe(5); // Giữ max(5, irisRenderOrder=1)
    expect(vrm.expressionManager?.expressionMap?.happy.overrideBlink).toBe('block');
    expect(vrm.expressionManager?.expressionMap?.blink.isBinary).toBe(true);
  });

  it('Face25dBlinkController xử lý triggerNow, reset, double-blink, disableAutoBlink và lượng tử hoá externalBlink', () => {
    const blink = new Face25dBlinkController({
      minIntervalS: 1.0,
      maxIntervalS: 1.0,
      doubleBlinkChance: 1.0,
      doubleBlinkGapS: 0.2,
      halfCloseDurationS: 0.05,
      closedDurationS: 0.08,
      halfOpenDurationS: 0.05,
      rng: () => 0.1,
    });

    // triggerNow chuyển sang closing_half, gọi lại khi đang chớp không reset phase
    blink.triggerNow();
    const s1 = blink.step(0.02, { hasEyeHalfClose: true });
    expect(s1.phase).toBe('closing_half');
    expect(s1.eyeHalfClose).toBe(1);
    blink.triggerNow(); // no-op vì phase != 'open'
    const s2 = blink.step(0.04, { hasEyeHalfClose: true });
    expect(s2.phase).toBe('closed');
    expect(s2.blink).toBe(1);

    // reset đưa về open
    blink.reset();
    expect(blink.step(0, { disableAutoBlink: true }).phase).toBe('open');

    // Chạy hết một chu kỳ đầy đủ với doubleBlinkChance=1 -> kích nhánh pendingDoubleBlink
    let sawDoubleGap = false;
    blink.step(0.25);
    blink.step(0.25);
    blink.step(0.25);
    blink.step(0.25); // 1.0s -> closing_half + pendingDoubleBlink=true
    blink.step(0.06); // closed
    blink.step(0.09); // opening_half
    const backOpen = blink.step(0.06); // open + nextBlinkWaitS = doubleBlinkGapS (0.2s)
    expect(backOpen.phase).toBe('open');
    const secondBlink = blink.step(0.21);
    if (secondBlink.phase === 'closing_half') sawDoubleGap = true;
    expect(sawDoubleGap).toBe(true);

    // quantizeBlinkScalar với relaxedActive & hasEyeHalfClose=false
    expect(quantizeBlinkScalar(0.1, { relaxedActive: true })).toEqual({
      phase: 'open',
      blink: 0,
      eyeHalfClose: 0,
      eyeColumn: 1,
    });
    expect(quantizeBlinkScalar(0.5, { relaxedActive: false, hasEyeHalfClose: false })).toEqual({
      phase: 'closing_half',
      blink: 0,
      eyeHalfClose: 0,
      eyeColumn: 0,
    });
    expect(quantizeBlinkScalar(0.5, { relaxedActive: true, hasEyeHalfClose: true })).toEqual({
      phase: 'closing_half',
      blink: 0,
      eyeHalfClose: 0,
      eyeColumn: 1,
    });
    expect(quantizeBlinkScalar(0.9, { relaxedActive: true })).toEqual({
      phase: 'closed',
      blink: 1,
      eyeHalfClose: 0,
      eyeColumn: 3,
    });
    // externalBlink khi disableAutoBlink=true kể cả giá trị thấp (< 0.25)
    expect(
      blink.step(0.016, { disableAutoBlink: true, externalBlink: 0.1, relaxedActive: false }),
    ).toEqual({
      phase: 'open',
      blink: 0,
      eyeHalfClose: 0,
      eyeColumn: 0,
    });
  });

  it('clampFace25dIdleHeadRotation hỗ trợ quaternion không có hàm .set() và gọi rotation.setFromQuaternion', () => {
    const bigQ = eulerYXZToQuaternion(0.8, 0.9, 0.5);
    const setFromQuaternion = vi.fn();
    const headNode: Face25dHeadNodeLike = {
      quaternion: { x: bigQ.x, y: bigQ.y, z: bigQ.z, w: bigQ.w },
      rotation: { order: 'YXZ', setFromQuaternion },
    };

    const clamped = clampFace25dIdleHeadRotation(headNode, true, true, 25);
    expect(clamped).toBe(true);
    expect(setFromQuaternion).toHaveBeenCalledTimes(1);
    const eulerAfter = quaternionToEulerYXZ(headNode.quaternion);
    expect(Math.abs(eulerAfter.y)).toBeLessThanOrEqual((25 * Math.PI) / 180 + 1e-4);
    expect(Math.abs(eulerAfter.x)).toBeLessThanOrEqual((25 * Math.PI) / 180 + 1e-4);

    // Không phải Face25d hoặc không phải idle -> không đụng quaternion
    expect(clampFace25dIdleHeadRotation(headNode, false, true)).toBe(false);
    expect(clampFace25dIdleHeadRotation(null, true, true)).toBe(false);
  });

  it('Face25dController.reset, update(dt=NaN/0), getRawBoneNode fallback, cảm xúc và iris UV', () => {
    // Controller disabled -> reset & update đều no-op an toàn
    const disabledCtrl = Face25dController.fromVrm(null);
    expect(disabledCtrl.enabled).toBe(false);
    expect(() => disabledCtrl.reset()).not.toThrow();
    expect(disabledCtrl.update(0.016).enabled).toBe(false);

    // Helper độc lập: resolveFace25dEmotion & resolveFace25dMouth & iris UV
    expect(resolveFace25dEmotion(undefined)).toBeNull();
    expect(resolveFace25dEmotion({ happy: Number.NaN, sad: 0.2 })).toBeNull();
    expect(resolveFace25dMouth(undefined, { activeEmotion: 'sad', hasMouthFrown: true }).activeExpression).toBe(
      'mouthFrown',
    );
    expect(computeFace25dIrisUvOffset(undefined)).toEqual({ u: 0, v: 0 });
    expect(
      computeFace25dIrisUvOffset({ normalizedX: 1, normalizedY: 1 }, { invertU: true, invertV: false }),
    ).toEqual({ u: -0.12, v: 0.1 });

    const irisNoMap = makeMat('Mat_Iris_NoMap', false);
    applyFace25dIrisUvOffset([irisNoMap], { u: 0.05, v: -0.05 });

    // Controller enabled dùng getRawBoneNode fallback + reset về (0,0)
    const eyeMat = makeMat('Mat_Eye');
    const irisMat = makeMat('Mat_Iris');
    const mouthMat = makeMat('Mat_Mouth');
    const setValue = vi.fn();
    const rawHead: Face25dHeadNodeLike = {
      quaternion: eulerYXZToQuaternion(0, 1.0, 0),
    };
    const vrm: Face25dVrmLike = {
      expressionManager: {
        expressions: [
          { expressionName: 'blink', binds: [{ material: eyeMat, offset: [0.5, 0], scale: [1, 1] }] },
          { expressionName: 'aa', binds: [{ material: mouthMat, offset: [0.25, 0], scale: [1, 1] }] },
        ],
        setValue,
      },
      scene: {
        traverse(cb) {
          cb({ isMesh: true, material: irisMat });
        },
      },
      humanoid: {
        getNormalizedBoneNode: () => null,
        getRawBoneNode: () => rawHead,
      },
    };

    const ctrl = Face25dController.fromVrm(vrm, { irisLookAt: { smoothTauS: 0 } });
    expect(ctrl.enabled).toBe(true);
    const frame = ctrl.update(Number.NaN, {
      lookAt: { normalizedX: 1, normalizedY: -1 },
      isIdleMotion: true,
    });
    expect(frame.enabled).toBe(true);
    expect(frame.headClamped).toBe(true);
    expect(frame.irisUv.u).toBeCloseTo(0.12, 4);
    expect(irisMat.map?.offset.x).toBeCloseTo(0.12, 4);

    // reset trả iris UV về 0,0
    ctrl.reset();
    expect(irisMat.map?.offset.x).toBe(0);
    expect(irisMat.map?.offset.y).toBe(0);
  });
});
