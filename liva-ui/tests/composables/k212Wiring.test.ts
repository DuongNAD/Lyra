import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import { VRMAnimation } from '@pixiv/three-vrm-animation';
import {
  CONTROLLED_BONES,
  useAvatarAnimation,
} from '../../src/composables/useAvatarAnimation';
import {
  extractVrmaRetargetedClip,
  vrmAnimationClipToRetargetedClip,
} from '../../src/composables/vrmaClipLoader';
import { DEFAULT_LOOKAT_PROXY_NAME } from '../../src/utils/avatarVrmaChannels';
import { use3DModel } from '../../src/composables/use3DModel';

function quatFromYawPitchDeg(yawDeg: number, pitchDeg: number): [number, number, number, number] {
  const hy = (yawDeg * Math.PI) / 360;
  const hx = (pitchDeg * Math.PI) / 360;
  const cy = Math.cos(hy);
  const sy = Math.sin(hy);
  const cx = Math.cos(hx);
  const sx = Math.sin(hx);
  return [cy * sx, sy * cx, -sy * sx, cy * cx];
}

function makeK212Vrm(cameraTarget: THREE.Object3D) {
  const scene = new THREE.Group();
  const nodes = new Map<string, THREE.Object3D>();
  for (const bone of CONTROLLED_BONES) {
    const n = new THREE.Object3D();
    n.name = `J_Bip_${bone}`;
    scene.add(n);
    nodes.set(bone, n);
  }

  const exprValues = new Map<string, number>();
  const happyExpr = { overrideBlink: 'block' as 'none' | 'block' | 'blend' };
  const setValueSpy = vi.fn((name: string, weight: number) => {
    exprValues.set(name, weight);
  });
  const getValueSpy = vi.fn((name: string) => exprValues.get(name) ?? 0);
  const applyYawPitchSpy = vi.fn();
  const springResetSpy = vi.fn();
  const updateSpy = vi.fn();

  const vrm = {
    scene,
    meta: { metaVersion: '1' },
    humanoid: {
      getNormalizedBoneNode: (name: string) => nodes.get(name) ?? null,
      normalizedRestPose: { hips: { position: [0, 0.9, 0] } },
    },
    expressionManager: {
      getExpressionTrackName: (name: string) => `VRMExpression_${name}.weight`,
      getExpression: (name: string) => (name === 'happy' ? happyExpr : undefined),
      expressionMap: { happy: happyExpr, relaxed: {}, blink: {}, bustLift: {} },
      setValue: setValueSpy,
      getValue: getValueSpy,
    },
    lookAt: {
      target: cameraTarget as THREE.Object3D | null,
      yaw: 0,
      pitch: 0,
      applier: { applyYawPitch: applyYawPitchSpy },
    },
    springBoneManager: {
      reset: springResetSpy,
    },
    update: updateSpy,
  } as unknown as VRM;

  return {
    vrm,
    exprValues,
    happyExpr,
    setValueSpy,
    getValueSpy,
    applyYawPitchSpy,
    springResetSpy,
    updateSpy,
  };
}

describe('P2-3 — Nối dây K212 (avatarVrmaChannels: biểu cảm + lookAt + nhịp chớp nền + lò xo dt thật)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('vrmaClipLoader trích đủ auxChannels (biểu cảm preset + custom, blink và VRMLookAtQuaternionProxy) sang RetargetedClip', () => {
    const camTarget = new THREE.Object3D();
    const { vrm } = makeK212Vrm(camTarget);
    const qLook = quatFromYawPitchDeg(24, -8);
    const clip = new THREE.AnimationClip('lyra_happy_v2', 1.6, [
      new THREE.QuaternionKeyframeTrack('J_Bip_hips.quaternion', [0, 1.6], [0, 0, 0, 1, 0, 0, 0, 1]),
      new THREE.NumberKeyframeTrack('VRMExpression_happy.weight', [0, 0.8, 1.6], [0.2, 0.8, 0.2]),
      new THREE.NumberKeyframeTrack('VRMExpression_bustLift.weight', [0, 0.8, 1.6], [0, 0.5, 0]),
      new THREE.NumberKeyframeTrack('VRMExpression_blink.weight', [0, 0.4, 0.5, 0.6, 1.6], [0, 0, 1, 0, 0]),
      new THREE.QuaternionKeyframeTrack(
        `${DEFAULT_LOOKAT_PROXY_NAME}.quaternion`,
        [0, 1.6],
        [...qLook, ...qLook]
      ),
    ]);

    const retargeted = vrmAnimationClipToRetargetedClip(clip, vrm, 'lyra_happy_v2');
    expect(retargeted.auxChannels).toBeDefined();
    expect(retargeted.auxChannels?.hasExpressionChannel).toBe(true);
    expect(retargeted.auxChannels?.hasBlinkChannel).toBe(true);
    expect(retargeted.auxChannels?.hasLookAtChannel).toBe(true);
    expect(Object.keys(retargeted.auxChannels?.expressions ?? {})).toEqual(
      expect.arrayContaining(['happy', 'bustLift', 'blink'])
    );

    // Đường extractVrmaRetargetedClip qua createVRMAnimationClip (tạo sẵn VRMLookAtQuaternionProxy)
    const vrmAnim = new VRMAnimation();
    vrmAnim.duration = 1.2;
    vrmAnim.humanoidTracks.rotation.set(
      'hips',
      new THREE.QuaternionKeyframeTrack('hips.quaternion', [0, 1.2], [0, 0, 0, 1, 0, 0, 0, 1])
    );
    vrmAnim.expressionTracks.preset.set(
      'happy',
      new THREE.NumberKeyframeTrack('happy.weight', [0, 1.2], [0.3, 0.7])
    );
    vrmAnim.lookAtTrack = new THREE.QuaternionKeyframeTrack(
      'lookAt.quaternion',
      [0, 1.2],
      [...qLook, ...qLook]
    );
    const fromVrmAnim = extractVrmaRetargetedClip(vrmAnim, vrm, 'lyra_happy_live');
    expect(fromVrmAnim.auxChannels?.hasExpressionChannel).toBe(true);
    expect(fromVrmAnim.auxChannels?.hasLookAtChannel).toBe(true);
  });

  it('useAvatarAnimation lấy mẫu auxChannels theo đúng clip ưu tiên và tăng clipChangeVersion khi đổi clip', () => {
    const camTarget = new THREE.Object3D();
    const { vrm } = makeK212Vrm(camTarget);
    const qLook = quatFromYawPitchDeg(18, -6);
    const clip = vrmAnimationClipToRetargetedClip(
      new THREE.AnimationClip('wave_expr', 1.0, [
        new THREE.QuaternionKeyframeTrack('J_Bip_rightUpperArm.quaternion', [0, 1], [0, 0, 0, 1, 0, 0, 0, 1]),
        new THREE.NumberKeyframeTrack('VRMExpression_happy.weight', [0, 1], [0.65, 0.65]),
        new THREE.QuaternionKeyframeTrack(`${DEFAULT_LOOKAT_PROXY_NAME}.quaternion`, [0, 1], [...qLook, ...qLook]),
      ]),
      vrm,
      'wave_expr'
    );

    const anim = useAvatarAnimation();
    anim.registerClip('wave', clip);
    anim.update(vrm, 0.1);
    const v0 = anim.getClipChangeVersion?.() ?? 0;
    expect(anim.getActiveAuxChannelsSample?.()).toBeNull();

    anim.playGesture('wave');
    anim.update(vrm, 0.3);
    const v1 = anim.getClipChangeVersion?.() ?? 0;
    expect(v1).toBeGreaterThan(v0);

    const sample = anim.getActiveAuxChannelsSample?.();
    expect(sample).not.toBeNull();
    expect(sample?.expressions.happy).toBeCloseTo(0.65, 4);
    expect(sample?.clipOwnsLookAt).toBe(true);
    expect(sample?.lookAt?.yawDeg).toBeCloseTo(18, 2);
    expect(sample?.lookAt?.pitchDeg).toBeCloseTo(-6, 2);

    // Kết thúc gesture: mẫu quay về null và tăng clipChangeVersion
    anim.update(vrm, 0.8);
    expect(anim.getActiveAuxChannelsSample?.()).toBeNull();
    expect(anim.getClipChangeVersion?.()).toBeGreaterThan(v1);
  });

  it('use3DModel: biểu cảm clip + chớp mắt nền max(clip, auto) không gọi getValue(blink), giữ lip-sync, nhường & trả lookAt.target, lò xo không reset', async () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});
    vi.spyOn(THREE.Clock.prototype, 'getDelta').mockReturnValue(0.05);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);

    let fakeNow = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);

    const camTarget = new THREE.Object3D();
    const {
      vrm,
      exprValues,
      happyExpr,
      getValueSpy,
      applyYawPitchSpy,
      springResetSpy,
      updateSpy,
    } = makeK212Vrm(camTarget);

    // Nạp clip gesture 'wave' có happy + bustLift + aa (phải bị bỏ qua!) + blink + lookAt
    const qClipLook = quatFromYawPitchDeg(28, -9);
    const waveClip = vrmAnimationClipToRetargetedClip(
      new THREE.AnimationClip('lyra_happy_v2', 1.5, [
        new THREE.QuaternionKeyframeTrack('J_Bip_rightUpperArm.quaternion', [0, 1.5], [0, 0, 0, 1, 0, 0, 0, 1]),
        new THREE.NumberKeyframeTrack('VRMExpression_happy.weight', [0, 1.5], [0.55, 0.55]),
        new THREE.NumberKeyframeTrack('VRMExpression_bustLift.weight', [0, 1.5], [0.45, 0.45]),
        new THREE.NumberKeyframeTrack('VRMExpression_aa.weight', [0, 1.5], [0.95, 0.95]),
        new THREE.NumberKeyframeTrack(
          'VRMExpression_blink.weight',
          [0, 0.25, 0.35, 0.45, 1.5],
          [0, 0, 1.0, 0, 0]
        ),
        new THREE.QuaternionKeyframeTrack(
          `${DEFAULT_LOOKAT_PROXY_NAME}.quaternion`,
          [0, 1.5],
          [...qClipLook, ...qClipLook]
        ),
      ]),
      vrm,
      'lyra_happy_v2'
    );

    const mixamoLoader = await import('../../src/composables/mixamoClipLoader');
    vi.spyOn(mixamoLoader, 'loadMixamoAnimationSet').mockResolvedValue({
      clips: { wave: waveClip },
      failures: {},
    });

    const model = use3DModel();
    model.vrm.value = vrm;
    model.setSaccadesEnabled(false);
    await model.loadAnimationClips({ wave: '/animations/vrma/lyra_happy_v2.vrma' });

    const step = (frames: number) => {
      for (let i = 0; i < frames; i += 1) {
        fakeNow += 50;
        const cb = rafQueue.pop();
        cb?.(fakeNow);
      }
    };

    model.startRenderLoop();
    model.updateLookAt(-20, 10); // camera/user gaze khác hẳn clip lookAt (+28, -9)
    step(2);
    expect(vrm.lookAt?.target).toBe(camTarget);

    // Phát clip có kênh biểu cảm + blink + lookAt, đồng thời tắt lip-sync (khẩu hình phải giữ 0!)
    model.playGesture('wave');
    step(7); // t = 0.35 s -> đỉnh blink của clip = 1.0

    // 1. Biểu cảm nền của clip + custom bustLift được áp, happy.overrideBlink chuyển sang 'blend'
    expect(exprValues.get('happy')).toBeCloseTo(0.55, 2);
    expect(exprValues.get('bustLift')).toBeCloseTo(0.45, 2);
    expect(happyExpr.overrideBlink).toBe('blend');
    expect(exprValues.get('blink')).toBeCloseTo(1.0, 2);

    // 2. Lip-sync độc quyền: clip cố ghi aa=0.95 vẫn bị chặn về 0 khi không nói
    expect(exprValues.get('aa')).toBe(0);

    // 3. Clip chiếm quyền lookAt: vrm.lookAt.target === null và góc nhìn khớp (+28°, -9°), không bị (-20°, +10°) đè
    expect(vrm.lookAt?.target).toBeNull();
    expect(vrm.lookAt?.yaw).toBeCloseTo(28, 1);
    expect(vrm.lookAt?.pitch).toBeCloseTo(-9, 1);
    const lastYawCall = applyYawPitchSpy.mock.calls.at(-1);
    expect(lastYawCall?.[0]).toBeCloseTo(28, 1);

    // 4. Sau pha nhắm (t = 0.55 s): chớp xong mắt mở lại về 0 (không kẹt nhắm!)
    step(4);
    expect(exprValues.get('blink')).toBe(0);

    // 5. Tới t = 1.0 s (khi clip blink = 0 nhưng nhịp chớp nền 0.90 s đang ở đỉnh): mắt vẫn chớp theo max(0, auto)!
    let sawAutoBlinkDuringClip = false;
    for (let i = 0; i < 10; i += 1) {
      step(1);
      if ((exprValues.get('blink') ?? 0) > 0.8) sawAutoBlinkDuringClip = true;
    }
    expect(sawAutoBlinkDuringClip).toBe(true);

    // 6. Hết clip (> 1.5 s): lookAt.target trả lại camTarget, bustLift/happy về 0, lò xo KHÔNG bao giờ bị reset
    step(15);
    expect(vrm.lookAt?.target).toBe(camTarget);
    expect(exprValues.get('bustLift')).toBe(0);
    // Mặt tan chậm hơn tay: cử chỉ xong còn giữ nụ cười nhẹ, khoảng 2 s sau thì hết.
    expect(exprValues.get('happy')).toBeCloseTo(0.55 * 0.45, 2);
    // Đang giữ mặt, nơi khác đổi đích nhìn (màn hình ảo, liếc trời): không được ghi đè lại.
    const otherTarget = new THREE.Object3D();
    vrm.lookAt!.target = otherTarget;
    step(5);
    expect(exprValues.get('happy')).toBeGreaterThan(0);
    expect(vrm.lookAt?.target).toBe(otherTarget);
    step(40);
    expect(exprValues.get('happy')).toBe(0);
    expect(vrm.lookAt?.target).toBe(otherTarget);
    expect(springResetSpy).not.toHaveBeenCalled();
    expect(updateSpy).toHaveBeenCalled();
    // Tuyệt đối không bao giờ đọc getValue('blink') trong đường chớp mắt
    expect(getValueSpy.mock.calls.filter(([name]) => name === 'blink')).toHaveLength(0);

    model.stopRenderLoop();
    model.dispose();
  });
});
