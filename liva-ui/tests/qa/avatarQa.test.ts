import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import {
  ALL_LYRA_VRMA_CLIP_KEYS,
  AVATAR_ANIMATION_REGISTRY,
  AVATAR_QA_THRESHOLDS,
  QA_CHECK_IDS,
  VrmSpringSolver,
  computeHighFrequencyEnergyRatio,
  createSyntheticVrmRig,
  evaluateClipOnRig,
  getAllLyraClipPaths,
  loadVrmRigFromGlb,
  loadVrmaClipFromGlb,
  parseGlb,
  renderAvatarQaReportHtml,
  runAvatarQaSuite,
  segmentToSegmentDistance,
  serializeAvatarQaReportJson,
  simplex2DBuggyPrePr274,
  simplex2DFixedPr274,
  type LoadedVrmaClip,
  type VrmRigData,
} from '../../src/qa';

const LYRA_CLIPS_DIR = path.resolve(__dirname, '../../public/animations/lyra');

/** Dựng một tệp GLB nhị phân chuẩn glTF 2.0 từ đối tượng JSON + buffer BIN tuỳ chọn. */
function buildTestGlb(jsonObj: Record<string, unknown>, binBytes: Uint8Array = new Uint8Array(0)): Uint8Array {
  const enc = new TextEncoder();
  const rawJson = enc.encode(JSON.stringify(jsonObj));
  const jsonPad = (4 - (rawJson.byteLength % 4)) % 4;
  const jsonLen = rawJson.byteLength + jsonPad;

  const hasBin = binBytes.byteLength > 0;
  const binPad = hasBin ? (4 - (binBytes.byteLength % 4)) % 4 : 0;
  const binLen = hasBin ? binBytes.byteLength + binPad : 0;

  const totalLen = 12 + 8 + jsonLen + (hasBin ? 8 + binLen : 0);
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);

  view.setUint32(0, 0x46546c67, true); // 'glTF'
  view.setUint32(4, 2, true); // version 2
  view.setUint32(8, totalLen, true);

  let off = 12;
  view.setUint32(off, jsonLen, true);
  view.setUint32(off + 4, 0x4e4f534a, true); // 'JSON'
  off += 8;
  out.set(rawJson, off);
  for (let i = 0; i < jsonPad; i += 1) out[off + rawJson.byteLength + i] = 0x20;
  off += jsonLen;

  if (hasBin) {
    view.setUint32(off, binLen, true);
    view.setUint32(off + 4, 0x004e4942, true); // 'BIN\0'
    off += 8;
    out.set(binBytes, off);
  }
  return out;
}

function readRealVrmaClip(key: string): LoadedVrmaClip {
  const allPaths = getAllLyraClipPaths();
  const rel = allPaths[key as keyof typeof allPaths];
  const filePath = path.join(LYRA_CLIPS_DIR, path.basename(rel));
  const buf = fs.readFileSync(filePath);
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const def = AVATAR_ANIMATION_REGISTRY.find((d) => d.key === key);
  return loadVrmaClipFromGlb(bytes, key, { path: rel, loop: Boolean(def?.loop) });
}

function makeConstantClip(
  key: string,
  opts: {
    durationS?: number;
    loop?: boolean;
    boneRotations?: Record<string, { times: number[]; values: number[] }>;
    hipsTranslation?: { times: number[]; values: number[] } | null;
    expressions?: Record<string, { times: number[]; values: number[] }>;
    lookAtRotation?: { times: number[]; values: number[] } | null;
  } = {},
): LoadedVrmaClip {
  const dur = opts.durationS ?? 2.0;
  return {
    key,
    path: `/synthetic/${key}.vrma`,
    loop: opts.loop ?? false,
    durationS: dur,
    restHipsY: 0.9,
    boneRotations: opts.boneRotations ?? {
      hips: { times: [0, dur], values: [0, 0, 0, 1, 0, 0, 0, 1] },
    },
    hipsTranslation: opts.hipsTranslation ?? null,
    expressions: opts.expressions ?? {},
    lookAtRotation: opts.lookAtRotation ?? null,
  };
}

describe('KA22 — glbRigLoader (GLB, VRM 1.0, VRM 0.x & 33 clip VRMA thật)', () => {
  it('từ chối GLB quá ngắn, sai magic hoặc thiếu JSON chunk', () => {
    expect(() => parseGlb(new Uint8Array(8))).toThrow(/quá ngắn/);
    const badMagic = new Uint8Array(24);
    expect(() => parseGlb(badMagic)).toThrow(/GLB hợp lệ/);

    // GLB đúng magic nhưng chỉ có BIN chunk, không có JSON
    const noJson = new Uint8Array(24);
    const v = new DataView(noJson.buffer);
    v.setUint32(0, 0x46546c67, true);
    v.setUint32(4, 2, true);
    v.setUint32(8, 24, true);
    v.setUint32(12, 4, true);
    v.setUint32(16, 0x004e4942, true);
    expect(() => parseGlb(noJson)).toThrow(/chunk JSON/);
  });

  it('nạp được VRM 1.0 đầy đủ (matrix transform, VRMC_springBone sphere + capsule) và VRM 0.x', () => {
    const matIdentity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0.9, 0, 1];
    const vrm1Glb = buildTestGlb({
      asset: { version: '2.0' },
      nodes: [
        { name: 'hips', matrix: matIdentity, children: [1, 2, 3] },
        { name: 'head', translation: [0, 0.55, 0], children: [4, 5] },
        { name: 'leftFoot', translation: [0.1, -0.82, 0] },
        { name: 'rightFoot', translation: [-0.1, -0.82, 0] },
        { name: 'hair0', translation: [0.08, 0.05, -0.05], children: [5] },
        { name: 'hair1', translation: [0, -0.1, 0] },
      ],
      extensions: {
        VRMC_vrm: {
          humanoid: {
            humanBones: {
              hips: { node: 0 },
              head: { node: 1 },
              leftFoot: { node: 2 },
              rightFoot: { node: 3 },
            },
          },
          expressions: {
            preset: { aa: {}, blink: {} },
            custom: { wink: {} },
          },
          lookAt: {
            rangeMapHorizontalOuter: { inputMaxValue: 85, outputScale: 12 },
          },
        },
        VRMC_springBone: {
          colliders: [
            { node: 1, shape: { sphere: { offset: [0, 0.02, 0], radius: 0.09 } } },
            {
              node: 0,
              shape: { capsule: { offset: [0, 0.1, 0], tail: [0, 0.35, 0], radius: 0.11 } },
            },
          ],
          colliderGroups: [{ colliders: [0, 1] }],
          springs: [
            {
              name: 'HairBack',
              joints: [
                { node: 4, hitRadius: 0.015, stiffness: 1.0, gravityPower: 0.2 },
                { node: 5, hitRadius: 0.015, stiffness: 0.8, gravityPower: 0.25 },
              ],
              colliderGroups: [0],
            },
          ],
        },
      },
    });

    const rig1 = loadVrmRigFromGlb(vrm1Glb, 'test-vrm1', 'Test VRM 1.0', '/test.vrm');
    expect(rig1.vrmVersion).toBe('1.0');
    expect(rig1.springs).toHaveLength(1);
    expect(rig1.colliders).toHaveLength(2);
    expect(rig1.expressions).toContain('aa');
    expect(rig1.expressions).toContain('wink');
    expect(rig1.lookAtLimits.maxHorizontalOuterDeg).toBe(85);

    // VRM 0.x (trục quay 180° quanh Y và blendShapeMaster)
    const vrm0Glb = buildTestGlb({
      asset: { version: '2.0' },
      nodes: [
        { name: 'hips', translation: [0, 0.88, 0.02], children: [1, 2, 3] },
        { name: 'head', translation: [0, 0.56, 0] },
        { name: 'leftFoot', translation: [0.09, -0.8, 0] },
        { name: 'rightFoot', translation: [-0.09, -0.8, 0] },
      ],
      extensions: {
        VRM: {
          humanoid: {
            humanBones: [
              { bone: 'hips', node: 0 },
              { bone: 'head', node: 1 },
              { bone: 'leftFoot', node: 2 },
              { bone: 'rightFoot', node: 3 },
            ],
          },
          blendShapeMaster: {
            blendShapeGroups: [
              { presetName: 'a', name: 'A' },
              { presetName: 'joy', name: 'Joy' },
              { name: 'customSmile' },
            ],
          },
        },
      },
    });
    const rig0 = loadVrmRigFromGlb(vrm0Glb, 'test-vrm0', 'Test VRM 0.x');
    expect(rig0.vrmVersion).toBe('0.x');
    expect(rig0.boneRestWorldPos.hips[2]).toBeCloseTo(-0.02, 4);
    expect(rig0.expressions).toContain('aa');
    expect(rig0.expressions).toContain('happy');
    expect(rig0.expressions).toContain('customSmile');

    // Không có extension VRM nào -> ném lỗi rõ ràng
    const plainGlb = buildTestGlb({ asset: { version: '2.0' }, nodes: [{ name: 'root' }] });
    expect(() => loadVrmRigFromGlb(plainGlb, 'bad', 'Bad')).toThrow(/VRMC_vrm/);
    expect(() => loadVrmaClipFromGlb(plainGlb, 'bad_clip')).toThrow(/VRMC_vrm_animation/);
  });

  it('nạp thành công đủ 33 tệp .vrma thật của Lyra trong liva-ui/public/animations/lyra/', () => {
    expect(ALL_LYRA_VRMA_CLIP_KEYS).toHaveLength(33);
    for (const key of ALL_LYRA_VRMA_CLIP_KEYS) {
      const clip = readRealVrmaClip(key);
      expect(clip.durationS).toBeGreaterThan(0.2);
      expect(Object.keys(clip.boneRotations).length).toBeGreaterThan(10);
    }
  });
});

describe('KA22 — VrmSpringSolver (Verlet 60 Hz & collider)', () => {
  it('ổn định ở 60 Hz với rig mẫu, bắt dãn chuỗi và bắt xuyên collider', () => {
    const emptyRig: VrmRigData = { ...createSyntheticVrmRig(), springs: [], colliders: [] };
    const emptySolver = new VrmSpringSolver(emptyRig);
    const emptyStats = emptySolver.step(1 / 30, new Map());
    expect(emptyStats.hasNonFinite).toBe(false);
    expect(emptyStats.maxStretchRatio).toBe(0);

    const rig = createSyntheticVrmRig();
    const solver = new VrmSpringSolver(rig);
    const boneWorld = new Map<string, { position: THREE.Vector3; quaternion: THREE.Quaternion }>();
    for (const [b, pos] of Object.entries(rig.boneRestWorldPos)) {
      boneWorld.set(b, {
        position: new THREE.Vector3(pos[0], pos[1], pos[2]),
        quaternion: new THREE.Quaternion(),
      });
    }

    const normalStats = solver.step(1 / 30, boneWorld, 2, 1.0);
    expect(normalStats.hasNonFinite).toBe(false);
    expect(normalStats.maxStretchRatio).toBeLessThan(0.02);

    const stretchedStats = solver.step(1 / 30, boneWorld, 2, 1.5);
    expect(stretchedStats.maxStretchRatio).toBeGreaterThan(0.45);

    // Tiêm NaN vào xương đầu mà chuỗi tóc bám lên -> phát hiện non-finite
    boneWorld.set('head', {
      position: new THREE.Vector3(Number.NaN, 1.45, 0),
      quaternion: new THREE.Quaternion(),
    });
    const nanStats = solver.step(1 / 30, boneWorld, 2, 1.0);
    expect(nanStats.hasNonFinite).toBe(true);
  });

  it('phát hiện xuyên collider hình cầu và viên nang khi đầu lò xo bị kẹp bên trong', () => {
    const base = createSyntheticVrmRig();
    const crampedRig: VrmRigData = {
      ...base,
      colliders: [
        {
          id: 99,
          attachedBone: 'head',
          shape: 'sphere',
          restOffsetWorld: [0, 1.45, 0],
          radius: 0.4, // bán kính quá lớn bao trùm luôn cả gốc tóc -> sau tái chuẩn vẫn bị xuyên sâu
        },
        {
          id: 100,
          attachedBone: 'chest',
          shape: 'capsule',
          restOffsetWorld: [0, 1.15, 0],
          restTailWorld: [0, 1.45, 0],
          radius: 0.35,
        },
        {
          id: 101,
          attachedBone: 'leftUpperArm', // không thuộc đầu/thân -> nhánh bỏ qua ở bước đo xuyên thân
          shape: 'sphere',
          restOffsetWorld: [0.18, 1.35, 0],
          radius: 0.05,
        },
      ],
      springs: [
        {
          name: 'TrappedHair',
          attachedBone: 'head',
          colliderIds: [99, 100, 101],
          joints: [
            {
              nodeIndex: 1,
              name: 'root',
              restWorldPos: [0, 1.45, 0],
              hitRadius: 0.02,
              stiffness: 1,
              gravityPower: 0.1,
              gravityDir: [0, -1, 0],
              dragForce: 0.4,
            },
            {
              nodeIndex: 2,
              name: 'tip',
              restWorldPos: [0, 1.35, 0],
              hitRadius: 0.02,
              stiffness: 1,
              gravityPower: 0.1,
              gravityDir: [0, -1, 0],
              dragForce: 0.4,
            },
          ],
        },
      ],
    };
    const solver = new VrmSpringSolver(crampedRig);
    const boneWorld = new Map<string, { position: THREE.Vector3; quaternion: THREE.Quaternion }>();
    for (const [b, pos] of Object.entries(crampedRig.boneRestWorldPos)) {
      boneWorld.set(b, {
        position: new THREE.Vector3(pos[0], pos[1], pos[2]),
        quaternion: new THREE.Quaternion(),
      });
    }
    const stats = solver.step(1 / 30, boneWorld, 2, 1.0);
    expect(stats.maxPenetrationM).toBeGreaterThan(0.1);
    expect(stats.maxPenetrationBone).toBe('head');
  });
});

describe('KA22 — Hàm toán học hình học & phổ tần cao', () => {
  it('segmentToSegmentDistance tính đúng khoảng cách giữa 2 đoạn thẳng', () => {
    // Hai đoạn song song cách nhau 0.5 m
    const d1 = segmentToSegmentDistance(
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0, 1, 0),
      new THREE.Vector3(0.5, 0, 0),
      new THREE.Vector3(0.5, 1, 0),
    );
    expect(d1).toBeCloseTo(0.5, 5);

    // Hai đoạn cắt nhau tại (0.5, 0.5, 0)
    const d2 = segmentToSegmentDistance(
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(1, 1, 0),
      new THREE.Vector3(0, 1, 0),
      new THREE.Vector3(1, 0, 0),
    );
    expect(d2).toBeCloseTo(0, 5);

    // Điểm - điểm suy biến
    const d3 = segmentToSegmentDistance(
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(3, 4, 0),
      new THREE.Vector3(3, 4, 0),
    );
    expect(d3).toBeCloseTo(5, 5);
  });

  it('computeHighFrequencyEnergyRatio phân biệt sóng chậm vs rung tần cao', () => {
    expect(computeHighFrequencyEnergyRatio([1, 2], 30, 6)).toBe(0);
    expect(computeHighFrequencyEnergyRatio([5, 5, 5, 5, 5, 5], 30, 6)).toBe(0);

    // Sóng sin 1 Hz ở 30 Hz -> gần như 0% năng lượng >= 6 Hz
    const slow = Array.from({ length: 120 }, (_, i) => Math.sin((2 * Math.PI * 1 * i) / 30));
    expect(computeHighFrequencyEnergyRatio(slow, 30, 6)).toBeLessThan(0.05);

    // Sóng xen kẽ 15 Hz (Nyquist) -> ~100% năng lượng >= 6 Hz
    const fast = Array.from({ length: 120 }, (_, i) => (i % 2 === 0 ? 1 : -1));
    expect(computeHighFrequencyEnergyRatio(fast, 30, 6)).toBeGreaterThan(0.95);
  });
});

describe('KA22 — Hiệu chuẩn (a) PR #274, (b) 8/8 tiêm lỗi, và các biên giải phẫu', () => {
  const rig = createSyntheticVrmRig();
  const idleClip = readRealVrmaClip('idle_breathe');

  it('chạy suite đầy đủ trên rig mẫu × clip thật: đạt đối chứng #274 và bắt trúng 8/8 lỗi tiêm giả', () => {
    const sampleKeys = ['idle_breathe', 'greet', 'thinking', 'shy', 'sleep_in', 'walk', 'jump'];
    const clips = sampleKeys.map(readRealVrmaClip);

    const report = runAvatarQaSuite([rig], clips, {
      sampleRateHz: 30,
      runCalibration: true,
      gitCommit: 'test1234',
    });

    expect(report.schemaVersion).toBe('ka22-v1');
    expect(report.models).toHaveLength(1);
    expect(report.models[0].clips).toHaveLength(sampleKeys.length);
    expect(report.calibration).toBeDefined();

    // (a) Đối chứng PR #274: trước #274 ĐỎ -> sau #274 XANH
    const pr = report.calibration!.pr274Contrast;
    expect(pr.passed).toBe(true);
    expect(pr.beforeStatus).toBe('fail');
    expect(pr.afterStatus).toBe('pass');
    expect(pr.beforeMaxStepDeg).toBeGreaterThan(0.35);
    expect(pr.afterMaxStepDeg).toBeLessThan(0.1);

    // (b) 8/8 ca tiêm lỗi bắt trúng hoàn toàn
    expect(report.calibration!.faultInjections).toHaveLength(8);
    expect(report.calibration!.allFaultsCaught).toBe(true);
    for (const c of report.calibration!.faultInjections) {
      expect(c.passed).toBe(true);
    }

    // (c) Có ghi chú giải thích cảnh báo trên main
    expect(report.calibration!.mainFindingsNotes.length).toBeGreaterThan(0);

    // Kiểm hàm đối chứng trực tiếp
    expect(Math.abs(simplex2DFixedPr274(0.5, 1.2))).toBeLessThanOrEqual(1.0);
    expect(Number.isFinite(simplex2DBuggyPrePr274(0.5, 1.2))).toBe(true);
  });

  it('bắt chính xác các lỗi khớp, khung bao, chân lún, lookAt quá giới hạn và lỗi vòng lặp', () => {
    const qKneeHyper = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.6, 0, 0));
    const qCervicalOver = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 1.8, 0));
    const qWristOver = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, 1.9));
    const qShoulderOver = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, 3.05));
    const qLookOver = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 2.2, 0));

    const brokenClip = makeConstantClip('broken_probe', {
      durationS: 0.1, // quá ngắn -> fail coverage_loop
      loop: true,
      boneRotations: {
        hips: { times: [0, 0.1], values: [0, 0, 0, 1, 0, 0.7, 0, 0.714] }, // lệch vòng lặp ~90°
        leftLowerLeg: {
          times: [0, 0.1],
          values: [
            qKneeHyper.x, qKneeHyper.y, qKneeHyper.z, qKneeHyper.w,
            qKneeHyper.x, qKneeHyper.y, qKneeHyper.z, qKneeHyper.w,
          ],
        },
        head: {
          times: [0, 0.1],
          values: [
            qCervicalOver.x, qCervicalOver.y, qCervicalOver.z, qCervicalOver.w,
            qCervicalOver.x, qCervicalOver.y, qCervicalOver.z, qCervicalOver.w,
          ],
        },
        leftHand: {
          times: [0, 0.1],
          values: [
            qWristOver.x, qWristOver.y, qWristOver.z, qWristOver.w,
            qWristOver.x, qWristOver.y, qWristOver.z, qWristOver.w,
          ],
        },
        leftUpperArm: {
          times: [0, 0.1],
          values: [
            qShoulderOver.x, qShoulderOver.y, qShoulderOver.z, qShoulderOver.w,
            qShoulderOver.x, qShoulderOver.y, qShoulderOver.z, qShoulderOver.w,
          ],
        },
      },
      hipsTranslation: { times: [0, 0.1], values: [0, 0.5, 0, 5.0, 0.5, 0] }, // lún sàn + văng khung bao + lệch vòng lặp hông
      lookAtRotation: {
        times: [0, 0.1],
        values: [
          qLookOver.x, qLookOver.y, qLookOver.z, qLookOver.w,
          qLookOver.x, qLookOver.y, qLookOver.z, qLookOver.w,
        ],
      },
    });

    const rep = evaluateClipOnRig(rig, brokenClip, null, { noiseFn: simplex2DFixedPr274 });
    expect(rep.checks.nan_inf_bounds.status).toBe('fail');
    expect(rep.checks.joint_limits.status).toBe('fail');
    expect(rep.checks.foot_contact_skate.status).toBe('fail');
    expect(rep.checks.face_lip_blink_lookat.status).toBe('fail');
    expect(rep.checks.coverage_loop.status).toBe('fail');
    expect(rep.status).toBe('fail');

    // Nhảy góc đột ngột giữa clip (midclip_step_deg)
    const qMidJump = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 1.3, 0));
    const midJumpClip = makeConstantClip('mid_jump', {
      durationS: 2.0,
      boneRotations: {
        spine: {
          times: [0, 0.99, 1.0, 2.0],
          values: [
            0, 0, 0, 1,
            0, 0, 0, 1,
            qMidJump.x, qMidJump.y, qMidJump.z, qMidJump.w,
            qMidJump.x, qMidJump.y, qMidJump.z, qMidJump.w,
          ],
        },
      },
    });
    const jumpRep = evaluateClipOnRig(rig, midJumpClip, null, { noiseFn: simplex2DFixedPr274 });
    expect(jumpRep.checks.jitter_transition.status).toBe('fail');
    expect(jumpRep.checks.jitter_transition.issues[0]?.metric).toBe('midclip_step_deg');
  });

  it('xuất JSON chuẩn và HTML ma trận 100% offline, escape XSS an toàn và hiển thị khe KA23', () => {
    const xssRig: VrmRigData = {
      ...rig,
      label: '<script>alert("xss")</script> Model',
    };
    const report = runAvatarQaSuite([xssRig], [idleClip], {
      sampleRateHz: 30,
      runCalibration: true,
      gitCommit: 'abc99999',
    });
    const reportWithVisual = { ...report, visualChecks: { sheet: 'ka23-sample', score: 0.98 } };

    const jsonStr = serializeAvatarQaReportJson(reportWithVisual);
    const parsed = JSON.parse(jsonStr);
    expect(parsed.schemaVersion).toBe('ka22-v1');
    expect(Object.keys(parsed.checkDefinitions)).toEqual([...QA_CHECK_IDS]);
    expect(parsed.thresholds.sampleRateHz).toBe(AVATAR_QA_THRESHOLDS.sampleRateHz);

    const html = renderAvatarQaReportHtml(reportWithVisual);
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('100% offline');
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert("xss")</script>');
    expect(html).toContain('Kiểm bằng ảnh (KA23)');
    expect(html).toContain('data-filter="fail"');
    // Tuyệt đối không chèn CDN/font/script ngoài mạng
    expect(html).not.toMatch(/https?:\/\//i);
  });
});
