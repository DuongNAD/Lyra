import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick, ref } from 'vue';
import { mount } from '@vue/test-utils';
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import avatarAnimations from '../../src/assets/avatar-animations.json';
import {
  ALL_LYRA_VRMA_CLIP_KEYS,
  LYRA_K219_STATE_CLIP_KEYS,
  LYRA_K221_LOCOMOTION_CLIP_KEYS,
  getAllLyraClipPaths,
  getAvatarAnimationByKey,
  resolveLyraClipForEmotion,
  resolveLyraClipForIntent,
} from '../../src/utils/avatarAnimationRegistry';
import {
  DEFAULT_FULL_AVATAR_CLIP_PATHS,
  DEFAULT_MIXAMO_CLIP_PATHS,
} from '../../src/composables/mixamoClipLoader';
import { parseVrmaBuffer } from '../../src/composables/vrmaClipLoader';
import {
  CONTROLLED_BONES,
  HEAD_PRIORITY_CLIP_STATES,
  useAvatarAnimation,
  type ControlledBone,
} from '../../src/composables/useAvatarAnimation';
import {
  useWidgetAvatarControl,
  type AvatarEngineApi,
} from '../../src/composables/useWidgetAvatarControl';
import { MockCupTransport } from '../../src/cup/CupTransport';

const { cupEngineMock } = vi.hoisted(() => ({
  cupEngineMock: {
    startAudioLipSync: vi.fn(),
    stopAudioLipSync: vi.fn(),
    onBargeIn: vi.fn(),
    setThinking: vi.fn(),
    setListening: vi.fn(),
    setSpeaking: vi.fn(),
    playGesture: vi.fn(),
    setExpression: vi.fn(),
    moveTo: vi.fn(),
    jump: vi.fn(),
    stopMoving: vi.fn(),
    setVisemeTimeline: vi.fn(),
    scheduleChunk: vi.fn(),
    syncClock: vi.fn(),
    flush: vi.fn(),
    resetVisemes: vi.fn(),
  },
}));

vi.mock('../../src/components/VRMEngine.vue', () => ({
  default: defineComponent({
    name: 'VRMEngineStubK219',
    setup(_props, { expose }) {
      expose(cupEngineMock);
      return () => h('div', { 'data-testid': 'cup-vrm-stub' });
    },
  }),
}));

import CupApp from '../../src/cup/CupApp.vue';

const PUBLIC_DIR = path.resolve(__dirname, '../../public');

function createNormalizedVrmStub(): { vrm: VRM; nodes: Map<ControlledBone, THREE.Object3D> } {
  const nodes = new Map<ControlledBone, THREE.Object3D>();
  const scene = new THREE.Group();
  for (const bone of CONTROLLED_BONES) {
    const obj = new THREE.Object3D();
    obj.name = `J_Bip_${bone}`;
    if (bone === 'hips') obj.position.set(0, 0.92, 0);
    scene.add(obj);
    nodes.set(bone, obj);
  }
  const vrm = {
    scene,
    meta: { metaVersion: '1' },
    humanoid: {
      getNormalizedBoneNode: (bone: string) => nodes.get(bone as ControlledBone) ?? null,
      getRawBoneNode: (bone: string) => nodes.get(bone as ControlledBone) ?? null,
      normalizedRestPose: { hips: { position: [0, 0.92, 0] } },
    },
  } as unknown as VRM;
  return { vrm, nodes };
}

function readGlbJsonChunk(filePath: string): Record<string, unknown> {
  const buf = fs.readFileSync(filePath);
  expect(buf.subarray(0, 4).toString('ascii')).toBe('glTF');
  const jsonLen = buf.readUInt32LE(12);
  const chunkType = buf.subarray(16, 20).toString('ascii');
  expect(chunkType).toBe('JSON');
  const raw = buf.subarray(20, 20 + jsonLen).toString('utf8');
  return JSON.parse(raw) as Record<string, unknown>;
}

describe('K219 + K221 — Nạp 8 clip trạng thái và 5 clip di chuyển sống động Lyra vào liva-ui', () => {
  it('chuyển toàn bộ đường dẫn chính sang /animations/lyra/*.vrma và đã gỡ sạch 6 tệp mixamo/*.fbx khỏi repo', () => {
    expect(LYRA_K219_STATE_CLIP_KEYS).toHaveLength(8);
    expect(LYRA_K221_LOCOMOTION_CLIP_KEYS).toHaveLength(5);
    expect(ALL_LYRA_VRMA_CLIP_KEYS).toHaveLength(59);

    for (const entry of avatarAnimations) {
      if (entry.clip) {
        expect(entry.clip).not.toMatch(/^\/animations\/mixamo\/.+\.fbx$/);
      }
    }

    expect(DEFAULT_MIXAMO_CLIP_PATHS).toEqual({
      idle: '/animations/lyra/lyra_idle_breathe.vrma',
      walk: '/animations/lyra/lyra_walk.vrma',
      run: '/animations/lyra/lyra_run.vrma',
      jump: '/animations/lyra/lyra_jump_small.vrma',
      wave: '/animations/lyra/lyra_wave_hello.vrma',
      thinking: '/animations/lyra/lyra_thinking.vrma',
    });

    const allPaths = getAllLyraClipPaths();
    for (const key of [...LYRA_K219_STATE_CLIP_KEYS, ...LYRA_K221_LOCOMOTION_CLIP_KEYS]) {
      const clipPath = allPaths[key];
      expect(clipPath).toMatch(/^\/animations\/lyra\/.+\.vrma$/);
      expect(DEFAULT_FULL_AVATAR_CLIP_PATHS[key]).toBe(clipPath);
      const diskPath = path.join(PUBLIC_DIR, clipPath.replace(/^\//, ''));
      expect(fs.existsSync(diskPath), `Thiếu tệp ${clipPath}`).toBe(true);
    }

    // Đã gỡ 6 tệp Mixamo .fbx khỏi repo công khai (KA11 / #269)
    expect(fs.existsSync(path.join(PUBLIC_DIR, 'animations/mixamo/idle.fbx'))).toBe(false);
    expect(fs.existsSync(path.join(PUBLIC_DIR, 'animations/mixamo/walk.fbx'))).toBe(false);
    // Không chiếm quyền look-at của người dùng trong trạng thái thở nhàn rỗi
    expect(HEAD_PRIORITY_CLIP_STATES.has('idle_breathe')).toBe(false);
    expect(HEAD_PRIORITY_CLIP_STATES.has('talk_idle')).toBe(true);
    expect(HEAD_PRIORITY_CLIP_STATES.has('listen_nod')).toBe(true);
  });

  it('nạp và giải mã được trọn bộ 8 clip K219 + 5 clip K221 thật, đồng thời lyra_talk_idle.vrma có 0 kênh viseme miệng', async () => {
    const { vrm } = createNormalizedVrmStub();
    const allPaths = getAllLyraClipPaths();

    for (const key of [...LYRA_K219_STATE_CLIP_KEYS, ...LYRA_K221_LOCOMOTION_CLIP_KEYS]) {
      const diskPath = path.join(PUBLIC_DIR, allPaths[key].replace(/^\//, ''));
      const bytes = fs.readFileSync(diskPath);
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const clip = await parseVrmaBuffer(ab, vrm, allPaths[key]);
      expect(clip.duration, `${key} phải có thời lượng > 0.4s`).toBeGreaterThan(0.4);
      expect(Object.keys(clip.tracks).length, `${key} phải có track xương`).toBeGreaterThan(0);
    }

    // Kiểm soát khẩu hình K219: lyra_talk_idle.vrma không ghi bất kỳ viseme miệng nào
    const talkIdlePath = path.join(PUBLIC_DIR, 'animations/lyra/lyra_talk_idle.vrma');
    const glbJson = readGlbJsonChunk(talkIdlePath);
    const vrmaExt = (glbJson.extensions as Record<string, unknown> | undefined)
      ?.VRMC_vrm_animation as Record<string, unknown> | undefined;
    const expressions = vrmaExt?.expressions as
      | { preset?: Record<string, unknown>; custom?: Record<string, unknown> }
      | undefined;
    const presetKeys = Object.keys(expressions?.preset ?? {});
    const mouthKeys = presetKeys.filter((k) => /^(aa|ih|ou|ee|oh|mouth|jaw)/i.test(k));
    expect(mouthKeys).toEqual([]);
  });

  it('setSpeaking phủ mượt lyra_talk_idle và setListening ưu tiên lyra_listen_nod có dự phòng listen', async () => {
    const { vrm, nodes } = createNormalizedVrmStub();
    const loadClip = async (rel: string) => {
      const bytes = fs.readFileSync(path.join(PUBLIC_DIR, rel));
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      return parseVrmaBuffer(ab, vrm, `/${rel}`);
    };

    const idleClip = await loadClip('animations/lyra/lyra_idle_breathe.vrma');
    const talkClip = await loadClip('animations/lyra/lyra_talk_idle.vrma');
    const listenNodClip = await loadClip('animations/lyra/lyra_listen_nod.vrma');
    const legacyListenClip = await loadClip('animations/lyra/lyra_listen_attentive.vrma');
    const walkClip = await loadClip('animations/lyra/lyra_walk.vrma');

    const anim = useAvatarAnimation();
    anim.registerClip('idle', idleClip);
    anim.registerClip('talk_idle', talkClip);
    anim.registerClip('listen_nod', listenNodClip);
    anim.registerClip('listen', legacyListenClip);
    anim.registerClip('walk', walkClip);

    // 1. Khi bật nói: trọng số tăng mượt (smootherstep 0 -> 1 trong 0.6s) và kích hoạt kênh talk_idle
    expect(anim.getSpeakingWeight()).toBe(0);
    anim.setSpeaking(true);
    let prevWeight = 0;
    let midWeight = 0;
    for (let i = 0; i < 42; i += 1) {
      anim.update(vrm, 1 / 60);
      const w = anim.getSpeakingWeight();
      expect(w).toBeGreaterThanOrEqual(prevWeight);
      if (i === 17) midWeight = w;
      prevWeight = w;
    }
    expect(midWeight).toBeGreaterThan(0.1);
    expect(midWeight).toBeLessThan(0.9);
    expect(anim.getSpeakingWeight()).toBe(1);
    const armDuringSpeak = nodes.get('rightUpperArm')!.quaternion.clone();

    // Tắt nói -> hạ mượt về 0
    anim.setSpeaking(false);
    for (let i = 0; i < 42; i += 1) {
      anim.update(vrm, 1 / 60);
    }
    expect(anim.getSpeakingWeight()).toBe(0);
    const armDuringIdle = nodes.get('rightUpperArm')!.quaternion.clone();
    expect(armDuringSpeak.angleTo(armDuringIdle)).toBeGreaterThan(0.005);

    // 2. Khi đang đi bộ mà bật nói: chỉ phủ thân trên, chân vẫn chạy chu kỳ bước walk
    anim.setState('walk');
    anim.setSpeaking(true);
    let legMovement = 0;
    let lastLegQuat: THREE.Quaternion | null = null;
    for (let i = 0; i < 36; i += 1) {
      anim.update(vrm, 1 / 60);
      const q = nodes.get('leftUpperLeg')!.quaternion.clone();
      if (lastLegQuat) {
        legMovement += lastLegQuat.angleTo(q);
      }
      lastLegQuat = q;
    }
    expect(legMovement).toBeGreaterThan(0.05);
    anim.setSpeaking(false);
    anim.setState('idle');

    // 3. Khi bật lắng nghe: ưu tiên listen_nod, và nếu không có listen_nod vẫn rơi về listen
    anim.setListening(true);
    for (let i = 0; i < 42; i += 1) {
      anim.update(vrm, 1 / 60);
    }
    expect(anim.getListeningWeight()).toBe(1);

    const animFallback = useAvatarAnimation();
    animFallback.registerClip('idle', idleClip);
    animFallback.registerClip('listen', legacyListenClip);
    animFallback.setListening(true);
    for (let i = 0; i < 42; i += 1) {
      animFallback.update(vrm, 1 / 60);
    }
    expect(animFallback.getListeningWeight()).toBe(1);
  });

  it('dáng đi không gù, tay không giơ như xin đồ: lưng gần thẳng, cánh tay vung thấp', async () => {
    const measure = async (rel: string) => {
      const { vrm } = createNormalizedVrmStub();
      const bytes = fs.readFileSync(path.join(PUBLIC_DIR, rel));
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const clip = await parseVrmaBuffer(ab, vrm, `/${rel}`);
      const times = Array.from({ length: 32 }, (_, i) => (i / 32) * clip.duration);
      const at = (bone: ControlledBone, time: number) => {
        const track = clip.tracks[bone];
        if (!track) return new THREE.Quaternion();
        const next = Math.max(1, track.times.findIndex((value) => value >= time));
        const span = track.times[next] - track.times[next - 1];
        const from = new THREE.Quaternion().fromArray(track.values, (next - 1) * 4);
        const to = new THREE.Quaternion().fromArray(track.values, next * 4);
        return from.slerp(to, (time - track.times[next - 1]) / span);
      };
      const deg = THREE.MathUtils.radToDeg;
      let lean = 0;
      let maxElbow = 0;
      for (const time of times) {
        const chest = at('hips', time).multiply(at('spine', time)).multiply(at('chest', time));
        const up = new THREE.Vector3(0, 1, 0).applyQuaternion(chest);
        lean += deg(Math.atan2(up.z, up.y)) / times.length;
        maxElbow = Math.max(maxElbow, deg(at('leftLowerArm', time).angleTo(new THREE.Quaternion())));
      }
      return { lean, maxElbow };
    };

    const walk = await measure('animations/lyra/lyra_walk.vrma');
    expect(Math.abs(walk.lean)).toBeLessThan(2.5);
    expect(walk.maxElbow).toBeLessThan(28);
    const run = await measure('animations/lyra/lyra_run.vrma');
    expect(run.lean).toBeGreaterThan(0);
    expect(run.lean).toBeLessThan(9);
  });

  it('K221 + K210 chuyển trạng thái idle -> walk -> run -> jump -> idle mượt không giật trên clip thật', async () => {
    const { vrm, nodes } = createNormalizedVrmStub();
    const loadClip = async (rel: string) => {
      const bytes = fs.readFileSync(path.join(PUBLIC_DIR, rel));
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      return parseVrmaBuffer(ab, vrm, `/${rel}`);
    };

    const anim = useAvatarAnimation();
    anim.registerClip('idle', await loadClip('animations/lyra/lyra_idle_breathe.vrma'));
    anim.registerClip('walk', await loadClip('animations/lyra/lyra_walk.vrma'));
    anim.registerClip('run', await loadClip('animations/lyra/lyra_run.vrma'));
    anim.registerClip('jump', await loadClip('animations/lyra/lyra_jump_small.vrma'));
    anim.registerClip('come_closer', await loadClip('animations/lyra/lyra_come_closer.vrma'));
    anim.registerClip('step_back', await loadClip('animations/lyra/lyra_step_back.vrma'));

    const trackedBones: ControlledBone[] = [
      'spine',
      'chest',
      'leftUpperLeg',
      'rightUpperLeg',
      'leftUpperArm',
      'rightUpperArm',
    ];

    const prevQuats = new Map<ControlledBone, THREE.Quaternion>();
    let maxFrameDeltaDeg = 0;
    let totalLegTravelRad = 0;

    const runPhase = (frames: number) => {
      for (let i = 0; i < frames; i += 1) {
        anim.update(vrm, 1 / 60);
        for (const bone of trackedBones) {
          const curr = nodes.get(bone)!.quaternion.clone();
          const prev = prevQuats.get(bone);
          if (prev) {
            const angleRad = prev.angleTo(curr);
            const deg = (angleRad * 180) / Math.PI;
            if (deg > maxFrameDeltaDeg) {
              maxFrameDeltaDeg = deg;
            }
            if (bone === 'leftUpperLeg' || bone === 'rightUpperLeg') {
              totalLegTravelRad += angleRad;
            }
          }
          prevQuats.set(bone, curr);
        }
      }
    };

    // Khởi tạo khung đầu ổn định ở idle rồi chạy đủ chuỗi chuyển trạng thái K210
    anim.setState('idle');
    runPhase(10);
    maxFrameDeltaDeg = 0;

    anim.setState('walk');
    runPhase(30);
    anim.setState('run');
    runPhase(30);
    anim.setState('jump');
    runPhase(30);
    anim.setState('idle');
    runPhase(30);

    // Chuyển trạng thái mượt: không có bước nhảy góc > 25° trong 1 khung 60fps
    expect(maxFrameDeltaDeg).toBeLessThan(25);
    // Chân thực sự chuyển động rõ ràng qua các pha walk/run/jump
    expect(totalLegTravelRad).toBeGreaterThan(1.0);

    // Hai clip bước tới/lùi K221 chạy được qua playGesture
    for (const stepKey of ['come_closer', 'step_back'] as const) {
      anim.playGesture(stepKey);
      let moved = false;
      for (let i = 0; i < 25; i += 1) {
        anim.update(vrm, 1 / 60);
        const leg = nodes.get('leftUpperLeg')!.rotation;
        const spine = nodes.get('spine')!.rotation;
        if (Math.abs(leg.x) + Math.abs(spine.x) + Math.abs(spine.z) > 0.01) {
          moved = true;
        }
      }
      expect(moved, `${stepKey} phải tạo chuyển động cơ thể thật`).toBe(true);
    }
  });

  it('nối đầy đủ K219/K221 trong CupApp (speaking -> setSpeaking, sleep -> sleep_in, wake -> wake_up) và useWidgetAvatarControl', async () => {
    vi.clearAllMocks();
    const transport = new MockCupTransport();
    const wrapper = mount(CupApp, {
      props: {
        transport,
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    await nextTick();
    transport.emitControl({
      type: 'status',
      connection: 'connected',
      paired: true,
      server_host: '127.0.0.1',
      server_port: 9443,
    });
    await nextTick();

    const vm = wrapper.vm as unknown as {
      handleEnvelope: (env: unknown) => void;
    };

    // Speaking state bật setSpeaking(true) thay vì playGesture('explain') một lần
    vm.handleEnvelope({
      protocol_version: 1,
      seq_id: 1,
      sent_at_ms: 1000,
      message: { type: 'state', data: { state: 'speaking' } },
    });
    expect(cupEngineMock.setSpeaking).toHaveBeenLastCalledWith(true);
    expect(cupEngineMock.setListening).toHaveBeenLastCalledWith(false);
    expect(cupEngineMock.playGesture).not.toHaveBeenCalledWith('explain');

    // Listening state tắt setSpeaking và bật setListening (dùng listen_nod)
    vm.handleEnvelope({
      protocol_version: 1,
      seq_id: 2,
      sent_at_ms: 2000,
      message: { type: 'state', data: { state: 'listening' } },
    });
    expect(cupEngineMock.setSpeaking).toHaveBeenLastCalledWith(false);
    expect(cupEngineMock.setListening).toHaveBeenLastCalledWith(true);

    // Flush tắt setSpeaking
    vm.handleEnvelope({
      protocol_version: 1,
      seq_id: 3,
      sent_at_ms: 3000,
      message: { type: 'flush', data: { min_turn_epoch: 2, reason: 'barge_in' } },
    });
    expect(cupEngineMock.setSpeaking).toHaveBeenLastCalledWith(false);

    // Mất kết nối -> ngủ (sleep_in); kết nối lại -> thức dậy (wake_up)
    transport.emitControl({
      type: 'status',
      connection: 'reconnecting',
      paired: true,
      server_host: '127.0.0.1',
      server_port: 9443,
      attempt: 1,
      backoff_ms: 1000,
    });
    await nextTick();
    expect(cupEngineMock.playGesture).toHaveBeenLastCalledWith('sleep_in');
    expect(cupEngineMock.setSpeaking).toHaveBeenLastCalledWith(false);

    transport.emitControl({
      type: 'status',
      connection: 'connected',
      paired: true,
      server_host: '127.0.0.1',
      server_port: 9443,
    });
    await nextTick();
    expect(cupEngineMock.playGesture).toHaveBeenLastCalledWith('wake_up');

    wrapper.unmount();

    // Kiểm tra cảm xúc, ý định và bước tới/lùi trên useWidgetAvatarControl
    expect(resolveLyraClipForEmotion('sad')).toBe('sad_comfort');
    expect(resolveLyraClipForEmotion('surprised')).toBe('surprised_react');
    expect(resolveLyraClipForIntent('laugh')).toBe('laugh');
    expect(resolveLyraClipForIntent('sleep_in')).toBe('sleep_in');
    expect(resolveLyraClipForIntent('wake_up')).toBe('wake_up');
    expect(getAvatarAnimationByKey('come_closer')?.clip).toBe(
      '/animations/lyra/lyra_come_closer.vrma',
    );
    expect(getAvatarAnimationByKey('step_back')?.clip).toBe(
      '/animations/lyra/lyra_step_back.vrma',
    );

    const widgetEngine: AvatarEngineApi = {
      setExpression: vi.fn(),
      playGesture: vi.fn(),
      moveTo: vi.fn(),
      stopMoving: vi.fn(),
      setWander: vi.fn(),
      setThinking: vi.fn(),
      setListening: vi.fn(),
      setSpeaking: vi.fn(),
    };
    const isThinking = ref(false);
    const toolPresentationActive = ref(false);
    const engineRef = ref<AvatarEngineApi | null>(widgetEngine);
    let api!: ReturnType<typeof useWidgetAvatarControl>;

    const Host = defineComponent({
      setup() {
        api = useWidgetAvatarControl({ isThinking, toolPresentationActive, engineRef });
        return () => null;
      },
    });
    const hostWrapper = mount(Host);

    api.applyAvatarEmotion('sad');
    expect(widgetEngine.playGesture).toHaveBeenLastCalledWith('sad_comfort', 'model');
    api.applyAvatarEmotion('surprised');
    expect(widgetEngine.playGesture).toHaveBeenLastCalledWith('surprised_react', 'model');
    expect(api.executeConversationIntent('laugh')).toBe(true);
    expect(widgetEngine.playGesture).toHaveBeenLastCalledWith('laugh');

    api.executeAvatarAction('come_closer', 500);
    expect(widgetEngine.moveTo).toHaveBeenLastCalledWith(0.55, 0.9, { reason: 'được-gọi' });
    expect(widgetEngine.playGesture).toHaveBeenLastCalledWith('come_closer', 'model');

    api.executeAvatarAction('step_back', 500);
    expect(widgetEngine.moveTo).toHaveBeenLastCalledWith(0.88, 1, { reason: 'được-gọi' });
    expect(widgetEngine.playGesture).toHaveBeenLastCalledWith('step_back', 'model');

    hostWrapper.unmount();
  });
});
