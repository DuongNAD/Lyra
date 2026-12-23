import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { defineComponent, ref } from 'vue';
import { mount } from '@vue/test-utils';
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import avatarAnimations from '../../src/assets/avatar-animations.json';
import {
  ALL_LYRA_VRMA_CLIP_KEYS,
  AVATAR_ANIMATION_REGISTRY,
  LYRA_CLIP_KEYS,
  LYRA_K217_CLIP_KEYS,
  getAllLyraClipPaths,
  getAvatarAnimationByKey,
  getLyraClipPaths,
  resolveLyraClipForEmotion,
  resolveLyraClipForIntent,
} from '../../src/utils/avatarAnimationRegistry';
import { AVATAR_ACTIONS, AVATAR_EMOTIONS } from '../../src/utils/avatarControlTags';
import {
  DEFAULT_FULL_AVATAR_CLIP_PATHS,
  DEFAULT_LYRA_CLIP_PATHS,
  DEFAULT_MIXAMO_CLIP_PATHS,
} from '../../src/composables/mixamoClipLoader';
import { parseVrmaBuffer } from '../../src/composables/vrmaClipLoader';
import {
  CONTROLLED_BONES,
  useAvatarAnimation,
  type ControlledBone,
} from '../../src/composables/useAvatarAnimation';
import {
  useWidgetAvatarControl,
  type AvatarEngineApi,
} from '../../src/composables/useWidgetAvatarControl';

const LYRA_DIR = path.resolve(__dirname, '../../public/animations/lyra');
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

/** Trọng số lớn nhất của một kênh biểu cảm (node translation.x) trong tệp VRMA. */
function expressionPeak(clipPath: string, name: 'happy' | 'sad'): number {
  const buf = fs.readFileSync(path.join(PUBLIC_DIR, clipPath.replace(/^\//, '')));
  const jsonLength = buf.readUInt32LE(12);
  const gltf = JSON.parse(buf.subarray(20, 20 + jsonLength).toString('utf8'));
  const node = gltf.extensions?.VRMC_vrm_animation?.expressions?.preset?.[name]?.node;
  if (node === undefined) return 0;
  const binStart = 28 + jsonLength;
  let peak = 0;
  for (const animation of gltf.animations) {
    for (const channel of animation.channels) {
      if (channel.target.node !== node || channel.target.path !== 'translation') continue;
      const accessor = gltf.accessors[animation.samplers[channel.sampler].output];
      const view = gltf.bufferViews[accessor.bufferView];
      const start = binStart + (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
      for (let i = 0; i < accessor.count; i += 1) {
        peak = Math.max(peak, buf.readFloatLE(start + i * (view.byteStride ?? 12)));
      }
    }
  }
  return peak;
}

describe('K217 — Nạp trọn bộ 20 clip sống động Lyra, thay Mixamo trùng việc và nối ý định/cảm xúc', () => {
  it('có đủ 79 tệp .vrma hợp lệ (20 K217 + 8 K219 + 5 K221 + 8 tâm trạng + 18 đợt 23/12 + dáng nghĩ chống cằm + 9 động tác đứng yên + 10 động tác màn ảo, magic glTF) trong public/animations/lyra/ và không trùng ID/key trong avatar-animations.json', () => {
    const files = fs.readdirSync(LYRA_DIR).filter((f) => f.endsWith('.vrma')).sort();
    expect(files).toHaveLength(79);

    for (const file of files) {
      const buf = fs.readFileSync(path.join(LYRA_DIR, file));
      expect(buf.byteLength).toBeGreaterThan(1024);
      // glTF binary header "glTF"
      expect(buf.subarray(0, 4).toString('ascii')).toBe('glTF');
    }

    const ids = new Set<number>();
    const keys = new Set<string>();
    for (const entry of AVATAR_ANIMATION_REGISTRY) {
      expect(ids.has(entry.id)).toBe(false);
      expect(keys.has(entry.key)).toBe(false);
      ids.add(entry.id);
      keys.add(entry.key);
    }

    const lyraPaths = getLyraClipPaths();
    expect(Object.keys(lyraPaths)).toHaveLength(75);
    expect(LYRA_K217_CLIP_KEYS).toHaveLength(20);
    for (const key of LYRA_CLIP_KEYS) {
      const clipPath = lyraPaths[key];
      expect(clipPath).toMatch(/^\/animations\/lyra\/.+\.vrma$/);
      const diskPath = path.join(PUBLIC_DIR, clipPath.replace(/^\//, ''));
      expect(fs.existsSync(diskPath)).toBe(true);
    }

    const allPaths = getAllLyraClipPaths();
    expect(Object.keys(allPaths)).toHaveLength(78);
    const coveredFiles = new Set<string>();
    for (const key of ALL_LYRA_VRMA_CLIP_KEYS) {
      const clipPath = allPaths[key];
      expect(clipPath).toMatch(/^\/animations\/lyra\/.+\.vrma$/);
      const diskPath = path.join(PUBLIC_DIR, clipPath.replace(/^\//, ''));
      expect(fs.existsSync(diskPath)).toBe(true);
      coveredFiles.add(path.basename(diskPath));
    }
    expect(coveredFiles.size).toBe(78);
  });

  it('không clip nào trong registry mang happy và sad cùng lúc trên 0,1', () => {
    const paths = new Set(
      AVATAR_ANIMATION_REGISTRY.flatMap((e) => [e.clip, e.fingerClip]).filter(
        (p): p is string => typeof p === 'string' && p.endsWith('.vrma'),
      ),
    );
    expect(paths.size).toBeGreaterThan(30);
    for (const clipPath of paths) {
      const happy = expressionPeak(clipPath, 'happy');
      const sad = expressionPeak(clipPath, 'sad');
      expect(happy > 0.1 && sad > 0.1, `${clipPath}: happy ${happy}, sad ${sad}`).toBe(false);
    }
    // Chốt lại chính phép đọc: phải đọc ra số thật, không phải 0 vì đọc hụt (clip an ủi cười nhẹ 0,18).
    expect(expressionPeak('/animations/lyra/lyra_sad_comfort.vrma', 'happy')).toBeCloseTo(0.18, 1);
  });

  it('thay hai clip Mixamo trùng việc (wave, thinking) sang clip sống động Lyra VRMA và giữ tương thích hợp đồng PERSONA_LIVA', () => {
    const waveEntry = avatarAnimations.find((e) => e.key === 'wave');
    const thinkingEntry = avatarAnimations.find((e) => e.key === 'thinking');
    const happyEntry = avatarAnimations.find((e) => e.key === 'happy');

    expect(waveEntry?.clip).toBe('/animations/lyra/lyra_wave_hello.vrma');
    expect(thinkingEntry?.clip).toBe('/animations/lyra/lyra_thinking.vrma');
    expect(happyEntry?.clip).toBe('/animations/lyra/lyra_happy_v2.vrma');

    expect(DEFAULT_MIXAMO_CLIP_PATHS.wave).toBe('/animations/lyra/lyra_wave_hello.vrma');
    expect(DEFAULT_MIXAMO_CLIP_PATHS.thinking).toBe('/animations/lyra/lyra_thinking.vrma');
    expect(DEFAULT_FULL_AVATAR_CLIP_PATHS.wave).toBe('/animations/lyra/lyra_wave_hello.vrma');
    expect(DEFAULT_FULL_AVATAR_CLIP_PATHS.thinking).toBe('/animations/lyra/lyra_thinking.vrma');
    expect(DEFAULT_LYRA_CLIP_PATHS.greet).toBe('/animations/lyra/lyra_greet_cup.vrma');
    expect(DEFAULT_FULL_AVATAR_CLIP_PATHS.explain).toBe('/animations/lyra/lyra_speak_explain_v2.vrma');

    // Không mục nào trong avatar-animations.json còn trỏ về mixamo/wave.fbx hoặc mixamo/thinking.fbx
    for (const entry of avatarAnimations) {
      expect(entry.clip).not.toBe('/animations/mixamo/wave.fbx');
      expect(entry.clip).not.toBe('/animations/mixamo/thinking.fbx');
    }

    // Khớp tuyệt đối 11 thẻ LLM của PERSONA_LIVA (mọi khoá K217 mới phải có modelSelectable: false)
    const allowedTags = new Set<string>([...AVATAR_EMOTIONS, ...AVATAR_ACTIONS]);
    for (const entry of avatarAnimations) {
      if (entry.modelSelectable) {
        expect(allowedTags.has(entry.key)).toBe(true);
      } else {
        expect(allowedTags.has(entry.key)).toBe(false);
      }
    }
  });

  it('nạp và phát sống được toàn bộ 20 tệp VRMA qua vrmaClipLoader + useAvatarAnimation.playGesture()', async () => {
    const { vrm, nodes } = createNormalizedVrmStub();
    const lyraPaths = getLyraClipPaths();

    for (const key of LYRA_CLIP_KEYS) {
      const diskPath = path.join(PUBLIC_DIR, lyraPaths[key].replace(/^\//, ''));
      const bytes = fs.readFileSync(diskPath);
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const clip = await parseVrmaBuffer(ab, vrm, lyraPaths[key]);
      expect(clip.duration, `${key} phải có thời lượng > 0`).toBeGreaterThan(0.4);
      expect(Object.keys(clip.tracks).length, `${key} phải có track xương`).toBeGreaterThan(0);

      if (key === 'greet' || key === 'explain' || key === 'bow') {
        const anim = useAvatarAnimation();
        anim.registerClip(key, clip);
        anim.playGesture(key);
        let moved = false;
        for (let i = 0; i < 30; i += 1) {
          anim.update(vrm, 1 / 60);
          const head = nodes.get('head')!.rotation;
          const rArm = nodes.get('rightUpperArm')!.rotation;
          if (Math.abs(head.x) + Math.abs(head.y) + Math.abs(rArm.x) + Math.abs(rArm.z) > 0.01) {
            moved = true;
          }
        }
        expect(moved, `${key} phải lái chuyển động thật trên VRM`).toBe(true);
      }
    }
  });

  it('ánh xạ cảm xúc và ý định hội thoại sang đúng clip Lyra và gọi xuống engine qua useWidgetAvatarControl', () => {
    expect(resolveLyraClipForEmotion('happy')).toBe('happy');
    expect(resolveLyraClipForEmotion('sad')).toBe('sad_comfort');
    expect(resolveLyraClipForEmotion('surprised')).toBe('surprised_react');
    expect(resolveLyraClipForEmotion('angry')).toBe('hands_on_hips');
    expect(resolveLyraClipForEmotion('relaxed')).toBe('sleepy');
    expect(resolveLyraClipForEmotion('neutral')).toBeNull();

    expect(resolveLyraClipForIntent('greet')).toBe('greet');
    expect(resolveLyraClipForIntent('thanks')).toBe('bow');
    expect(resolveLyraClipForIntent('goodbye')).toBe('wave_bye');
    expect(resolveLyraClipForIntent('dunno')).toBe('shrug');
    expect(resolveLyraClipForIntent('speaking')).toBe('talk_idle');
    expect(resolveLyraClipForIntent('listening')).toBe('listen_nod');
    expect(getAvatarAnimationByKey('think_curious')?.clip).toBe('/animations/lyra/lyra_think_curious.vrma');

    const engine: AvatarEngineApi = {
      setExpression: vi.fn(),
      playGesture: vi.fn(),
      stopMoving: vi.fn(),
      setWander: vi.fn(),
      setThinking: vi.fn(),
    };
    const isThinking = ref(false);
    const toolPresentationActive = ref(false);
    const engineRef = ref<AvatarEngineApi | null>(engine);
    let api!: ReturnType<typeof useWidgetAvatarControl>;

    const Host = defineComponent({
      setup() {
        api = useWidgetAvatarControl({ isThinking, toolPresentationActive, engineRef });
        return () => null;
      },
    });
    const wrapper = mount(Host);

    api.applyAvatarEmotion('happy');
    expect(engine.setExpression).toHaveBeenCalledWith('happy');
    expect(engine.playGesture).toHaveBeenCalledWith('happy', 'model');

    const fired = api.executeConversationIntent('thanks');
    expect(fired).toBe(true);
    expect(engine.playGesture).toHaveBeenLastCalledWith('bow');

    // Gọi lặp ngay trong cooldown -> bị chặn
    expect(api.executeConversationIntent('thanks')).toBe(false);

    wrapper.unmount();
  });
});
