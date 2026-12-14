import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';

const { fbxLoadMock, gltfParseRef, gltfLoadMock, createVRMAnimationClipMock } = vi.hoisted(() => ({
  fbxLoadMock: vi.fn(),
  gltfParseRef: {
    impl: null as null | ((buf: ArrayBuffer, path: string, onLoad: (g: unknown) => void, onErr: (e: unknown) => void) => void),
    omitParse: false,
  },
  gltfLoadMock: vi.fn(),
  createVRMAnimationClipMock: vi.fn(),
}));

vi.mock('three/examples/jsm/loaders/FBXLoader.js', () => ({
  FBXLoader: class MockFBXLoader {
    load = fbxLoadMock;
  },
}));

vi.mock('three/examples/jsm/loaders/GLTFLoader.js', () => ({
  GLTFLoader: class MockGLTFLoader {
    register = vi.fn();
    load = gltfLoadMock;
    constructor() {
      if (!gltfParseRef.omitParse) {
        (this as unknown as { parse?: unknown }).parse = (
          buf: ArrayBuffer,
          path: string,
          onLoad: (g: unknown) => void,
          onErr: (e: unknown) => void,
        ) => {
          if (gltfParseRef.impl) {
            gltfParseRef.impl(buf, path, onLoad, onErr);
          }
        };
      }
    }
  },
}));

vi.mock('@pixiv/three-vrm-animation', () => {
  class MockVRMLookAtQuaternionProxy {
    name = '';
    type = 'VRMLookAtQuaternionProxy';
    constructor(public lookAt: unknown) {}
  }
  return {
    createVRMAnimationClip: (...args: unknown[]) => createVRMAnimationClipMock(...args),
    VRMAnimationLoaderPlugin: vi.fn(),
    VRMLookAtQuaternionProxy: MockVRMLookAtQuaternionProxy,
  };
});

import { translateA11y } from '../../src/composables/a11yLabels';
import { useI18n } from '../../src/composables/useI18n';
import {
  attachFontSizeStorageSync,
  DEFAULT_FONT_SIZE,
  FONT_SIZE_STORAGE_KEY,
  readStoredFontSize,
  setFontSize,
  useFontSize,
} from '../../src/composables/useFontSize';
import {
  attachVoiceAudioSettingsSync,
  listAudioInputDevices,
  readStoredInputDeviceId,
  VOICE_INPUT_DEVICE_STORAGE_KEY,
  VOICE_TTS_SPEED_STORAGE_KEY,
  VOICE_TTS_VOLUME_STORAGE_KEY,
  WAKE_FLOOR_STORAGE_KEY,
  writeStoredInputDeviceId,
} from '../../src/composables/useVoiceAudioSettings';
import {
  ensureVrmLookAtQuaternionProxy,
  isVrmaPath,
  loadVrmaClip,
  parseVrmaBuffer,
  vrmAnimationClipToRetargetedClip,
} from '../../src/composables/vrmaClipLoader';
import {
  loadAvatarClip,
  loadMixamoAnimationSet,
  loadMixamoClip,
  retargetMixamoClip,
} from '../../src/composables/mixamoClipLoader';

describe('K240 — a11yLabels.ts thứ tự ưu tiên ngôn ngữ thực tế', () => {
  const { setPreviewLanguage } = useI18n();
  const originalDocLang = document.documentElement.lang;

  afterEach(() => {
    setPreviewLanguage(null);
    document.documentElement.lang = originalDocLang;
  });

  it('ưu tiên tham số lang > previewLang > <html lang="en*"> > mặc định vi-VN', () => {
    setPreviewLanguage(null);
    document.documentElement.lang = 'en-GB';
    expect(translateA11y('wg_send')).toBe('Send message');

    document.documentElement.lang = 'fr-FR';
    expect(translateA11y('wg_send')).toBe('Gửi tin nhắn');

    setPreviewLanguage('en-US');
    expect(translateA11y('wg_send')).toBe('Send message');

    expect(translateA11y('wg_send', 'vi-VN')).toBe('Gửi tin nhắn');
    expect(translateA11y('wg_send', 'en-US')).toBe('Send message');
  });
});

describe('K240 — useFontSize.ts phòng lỗi localStorage & đồng bộ StorageEvent', () => {
  const origLocalStorage = globalThis.localStorage;
  const origWindow = globalThis.window;

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: origLocalStorage,
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: origWindow,
    });
    localStorage.clear();
    setFontSize('medium');
    vi.restoreAllMocks();
  });

  it('lùi về mặc định khi thiếu localStorage hoặc getItem/setItem văng lỗi hạn mức', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: undefined,
    });
    expect(readStoredFontSize()).toBe(DEFAULT_FONT_SIZE);

    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: () => {
          throw new Error('SecurityError');
        },
        setItem: () => {
          throw new Error('QuotaExceededError');
        },
      },
    });
    expect(readStoredFontSize()).toBe(DEFAULT_FONT_SIZE);

    const opt = setFontSize('large');
    expect(opt.id).toBe('large');
    expect(useFontSize().fontSize.value).toBe('large');
    expect(document.documentElement.getAttribute('data-font-size')).toBe('large');
  });

  it('attachFontSizeStorageSync bỏ qua key lạ, cập nhật key đúng và trả no-op khi thiếu window', () => {
    const detach = attachFontSizeStorageSync();
    setFontSize('medium');

    window.dispatchEvent(
      new StorageEvent('storage', { key: 'unrelated_key', newValue: 'large' }),
    );
    expect(useFontSize().fontSize.value).toBe('medium');

    window.dispatchEvent(
      new StorageEvent('storage', { key: FONT_SIZE_STORAGE_KEY, newValue: 'small' }),
    );
    expect(useFontSize().fontSize.value).toBe('small');
    detach();

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: undefined,
    });
    const noopDetach = attachFontSizeStorageSync();
    expect(() => noopDetach()).not.toThrow();
  });
});

describe('K240 — useVoiceAudioSettings.ts chịu lỗi localStorage/enumerateDevices và đồng bộ đa cửa sổ', () => {
  const origLocalStorage = globalThis.localStorage;
  const origMediaDevices = navigator.mediaDevices;
  const origWindow = globalThis.window;

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: origLocalStorage,
    });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: origMediaDevices,
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: origWindow,
    });
    localStorage.clear();
  });

  it('chịu lỗi thiếu localStorage hoặc lỗi truy cập storage mà không văng ngoại lệ', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: undefined,
    });
    expect(readStoredInputDeviceId()).toBe('');
    expect(writeStoredInputDeviceId('mic-1')).toBe('mic-1');

    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: () => {
          throw new Error('blocked');
        },
        setItem: () => {
          throw new Error('quota');
        },
      },
    });
    expect(readStoredInputDeviceId()).toBe('');
    expect(writeStoredInputDeviceId('mic-2')).toBe('mic-2');
  });

  it('listAudioInputDevices trả mục mặc định khi enumerateDevices từ chối quyền và khử trùng lặp ID', async () => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: vi.fn().mockRejectedValue(new Error('NotAllowedError')),
      },
    });
    const fallbackOnly = await listAudioInputDevices('Default Mic', 'Mic');
    expect(fallbackOnly).toEqual([{ deviceId: '', label: 'Default Mic', isDefault: true }]);

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        enumerateDevices: vi.fn().mockResolvedValue([
          { kind: 'audiooutput', deviceId: 'spk-1', label: 'Speaker' },
          { kind: 'audioinput', deviceId: 'default', label: 'System' },
          { kind: 'audioinput', deviceId: 'mic-a', label: '   ' },
          { kind: 'audioinput', deviceId: 'mic-a', label: 'Duplicate' },
          { kind: 'audioinput', deviceId: 'mic-b', label: 'USB Mic' },
        ]),
      },
    });
    const list = await listAudioInputDevices('Mặc định', 'Micro');
    expect(list.map((d) => [d.deviceId, d.label])).toEqual([
      ['', 'Mặc định'],
      ['mic-a', 'Micro 1'],
      ['mic-b', 'USB Mic'],
    ]);
  });

  it('attachVoiceAudioSettingsSync phát đúng 4 khoá cài đặt và an toàn khi thiếu window', () => {
    const handlers = {
      onInputDeviceChange: vi.fn(),
      onTtsVolumeChange: vi.fn(),
      onTtsSpeedChange: vi.fn(),
      onWakeSpeechFloorChange: vi.fn(),
    };
    const detach = attachVoiceAudioSettingsSync(handlers);

    window.dispatchEvent(new StorageEvent('storage', { key: VOICE_INPUT_DEVICE_STORAGE_KEY, newValue: 'mic-9' }));
    window.dispatchEvent(new StorageEvent('storage', { key: VOICE_TTS_VOLUME_STORAGE_KEY, newValue: '2.5' }));
    window.dispatchEvent(new StorageEvent('storage', { key: VOICE_TTS_SPEED_STORAGE_KEY, newValue: '0.2' }));
    window.dispatchEvent(new StorageEvent('storage', { key: WAKE_FLOOR_STORAGE_KEY, newValue: '0.03' }));
    window.dispatchEvent(new StorageEvent('storage', { key: 'other_key', newValue: 'x' }));

    expect(handlers.onInputDeviceChange).toHaveBeenCalledWith('mic-9');
    expect(handlers.onTtsVolumeChange).toHaveBeenCalledWith(1);
    expect(handlers.onTtsSpeedChange).toHaveBeenCalledWith(0.75);
    expect(handlers.onWakeSpeechFloorChange).toHaveBeenCalledWith(0.03);
    detach();

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: undefined,
    });
    const noop = attachVoiceAudioSettingsSync(handlers);
    expect(() => noop()).not.toThrow();
  });
});

function createFakeVrm(options?: {
  withNormalizedRestPose?: boolean;
  hipsPos?: [number, number, number] | null;
  metaVersion?: string;
}): VRM {
  let hipsNode: THREE.Object3D | null = null;
  if (options?.hipsPos !== null) {
    hipsNode = new THREE.Object3D();
    hipsNode.name = 'Normalized_Hips';
    const [hx, hy, hz] = options?.hipsPos ?? [0, 1.0, 0];
    hipsNode.position.set(hx, hy, hz);
  }
  const spineNode = new THREE.Object3D();
  spineNode.name = 'Normalized_Spine';
  const boneMap: Record<string, THREE.Object3D | null> = {
    hips: hipsNode,
    spine: spineNode,
  };

  return {
    meta: { metaVersion: options?.metaVersion ?? '1' },
    scene: new THREE.Group(),
    lookAt: {},
    expressionManager: {
      getExpressionTrackName: (name: string) => (name === 'happy' ? 'Expr_happy.weight' : null),
    },
    humanoid: {
      ...(options?.withNormalizedRestPose
        ? { normalizedRestPose: { hips: { position: [0, 0.95, 0] } } }
        : {}),
      getNormalizedBoneNode: (bone: string) => boneMap[bone] ?? null,
    },
  } as unknown as VRM;
}

describe('K240 — vrmaClipLoader.ts nhánh biên hips rest, giá trị NaN, auxChannels và lỗi parse', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    gltfParseRef.impl = null;
    gltfParseRef.omitParse = false;
  });

  it('kiểm tra isVrmaPath và ensureVrmLookAtQuaternionProxy khi thiếu lookAt hoặc đã có proxy không tên', () => {
    expect(isVrmaPath('  /anims/Wave.VRMA?v=2#top ')).toBe(true);
    expect(isVrmaPath('/anims/Wave.fbx')).toBe(false);

    const noLookAtVrm = { scene: new THREE.Group(), lookAt: null } as unknown as VRM;
    expect(ensureVrmLookAtQuaternionProxy(noLookAtVrm)).toBeNull();

    const existingProxy = { type: 'VRMLookAtQuaternionProxy', name: '' };
    const vrmWithUnnamedProxy = {
      lookAt: {},
      scene: { children: [existingProxy], add: vi.fn() },
    } as unknown as VRM;
    const found = ensureVrmLookAtQuaternionProxy(vrmWithUnnamedProxy);
    expect(found).toBe(existingProxy);
    expect(existingProxy.name).toBe('VRMLookAtQuaternionProxy');
  });

  it('lùi sang hipsNode.position / [0,0,0], loại track hips NaN và đính kèm auxChannels khi có biểu cảm', () => {
    // 1. Không có normalizedRestPose → dùng hipsNode.position; track hips chứa NaN bị loại sạch
    const vrmFallbackHips = createFakeVrm({ withNormalizedRestPose: false, hipsPos: [0, 0.9, 0] });
    const clipWithNaNHips = vrmAnimationClipToRetargetedClip(
      {
        name: '',
        duration: 1.0,
        tracks: [
          { name: 'Normalized_Spine.quaternion', times: [0, 1], values: [0, 0, 0, 1, 0, 0, 0, 1] },
          { name: 'UnknownBone.quaternion', times: [0], values: [0, 0, 0, 1] },
          { name: 'Normalized_Hips.position', times: [0, 1], values: [0, 0.9, 0, Number.NaN, 1.0, 0] },
          { name: 'Expr_happy.weight', times: [0, 1], values: [0, 0.8] },
        ],
      },
      vrmFallbackHips,
    );
    expect(clipWithNaNHips.name).toBe('vrma');
    expect(clipWithNaNHips.hipsPosition).toBeUndefined();
    expect(clipWithNaNHips.auxChannels?.hasExpressionChannel).toBe(true);

    // 2. Thiếu cả normalizedRestPose lẫn hips node → fallback [0,0,0] vẫn retarget spine bình thường
    const vrmNoHips = createFakeVrm({ withNormalizedRestPose: false, hipsPos: null });
    const clipNoHips = vrmAnimationClipToRetargetedClip(
      {
        name: 'idle_clip',
        duration: 0.5,
        tracks: [
          { name: 'Normalized_Spine.quaternion', times: [0], values: [0, 0, 0, 1] },
        ],
      },
      vrmNoHips,
    );
    expect(clipNoHips.tracks.spine).toBeDefined();
    expect(clipNoHips.hipsPosition).toBeUndefined();
  });

  it('parseVrmaBuffer báo lỗi khi thiếu GLTFLoader.parse, hỗ trợ Uint8Array sub-view và fallback tên clip từ gltf / "vrma"', async () => {
    const vrm = createFakeVrm({ withNormalizedRestPose: true });

    gltfParseRef.omitParse = true;
    await expect(parseVrmaBuffer(new ArrayBuffer(8), vrm)).rejects.toThrow(
      'GLTFLoader.parse is unavailable',
    );
    gltfParseRef.omitParse = false;

    // Uint8Array cắt từ giữa buffer + pathHint rỗng → lấy tên từ gltf.animations[0].name
    createVRMAnimationClipMock.mockReturnValue({
      name: 'ignored',
      duration: 1.0,
      tracks: [{ name: 'Normalized_Spine.quaternion', times: [0], values: [0, 0, 0, 1] }],
    });
    gltfParseRef.impl = (_buf, _p, onLoad) => {
      onLoad({
        userData: { vrmAnimations: [{}] },
        animations: [{ name: '  GreetingClip  ' }],
      });
    };
    const backing = new Uint8Array([1, 2, 3, 4, 5, 6]).subarray(2, 5);
    const clip1 = await parseVrmaBuffer(backing, vrm, '   ');
    expect(clip1.name).toBe('GreetingClip');

    // Không có pathHint lẫn gltf.animations[0].name → mặc định "vrma"
    gltfParseRef.impl = (_buf, _p, onLoad) => {
      onLoad({ userData: { vrmAnimations: [{}] }, animations: [{ name: '   ' }] });
    };
    const clip2 = await parseVrmaBuffer(new ArrayBuffer(4), vrm);
    expect(clip2.name).toBe('vrma');

    // gltf không chứa vrmAnimations → reject qua nhánh catch của loadVrmaClip
    gltfLoadMock.mockImplementationOnce((_p, onLoad) => {
      onLoad({ userData: { vrmAnimations: [] } });
    });
    await expect(loadVrmaClip('/anims/empty.vrma', vrm)).rejects.toThrow(
      'does not contain a VRMAnimation',
    );
  });
});

describe('K240 — mixamoClipLoader.ts nhánh lỗi FBX rỗng, lỗi retarget, VRM0 xzSign và loadAvatarClip', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('loadMixamoClip từ chối FBX không có clip và truyền lỗi khi FBX không có track xương hợp lệ', async () => {
    const vrm = createFakeVrm({ withNormalizedRestPose: false, hipsPos: [0, 1.0, 0], metaVersion: '0' });

    fbxLoadMock.mockImplementationOnce((_p, onLoad) => {
      onLoad(Object.assign(new THREE.Group(), { animations: [] }));
    });
    await expect(loadMixamoClip('/anims/empty.fbx', vrm)).rejects.toThrow(
      'does not contain an animation clip',
    );

    // Có clip nhưng không khớp xương humanoid nào → nhánh catch trong loadMixamoClip bắt và reject
    fbxLoadMock.mockImplementationOnce((_p, onLoad) => {
      const root = Object.assign(new THREE.Group(), {
        animations: [{ name: 'bad_clip', duration: 1, tracks: [] }],
      });
      onLoad(root);
    });
    await expect(loadMixamoClip('/anims/unmapped.fbx', vrm)).rejects.toThrow(
      'has no mapped humanoid quaternion tracks',
    );
  });

  it('retargetMixamoClip tính xzSign=-1 cho VRM0 khi dùng targetHips.position.y và loadMixamoAnimationSet ghi nhận chuỗi lỗi phi-Error', async () => {
    const vrm0 = createFakeVrm({ withNormalizedRestPose: false, hipsPos: [0, 0.8, 0], metaVersion: '0' });
    const root = new THREE.Group();
    const hips = new THREE.Object3D();
    hips.name = 'mixamorigHips';
    hips.position.set(0, 80, 0);
    const spine = new THREE.Object3D();
    spine.name = 'mixamorigSpine';
    hips.add(spine);
    root.add(hips);
    root.updateMatrixWorld(true);

    const retargeted = retargetMixamoClip(
      root,
      {
        name: 'walk',
        duration: 1.0,
        tracks: [
          { name: 'mixamorigSpine.quaternion', times: [0, 1], values: [0, 0, 0, 1, 0, 0, 0, 1] },
          { name: 'mixamorigHips.position', times: [0, 1], values: [0, 80, 0, 10, 85, 20] },
        ],
      },
      vrm0,
    );
    expect(retargeted.hipsPosition).toBeDefined();
    // Với VRM 0.x (xzSign = -1) và scale = 0.8/80 = 0.01: dx = -0.1, dy = +0.05, dz = -0.2
    expect(retargeted.hipsPosition!.values[3]).toBeCloseTo(-0.1, 5);
    expect(retargeted.hipsPosition!.values[4]).toBeCloseTo(0.05, 5);
    expect(retargeted.hipsPosition!.values[5]).toBeCloseTo(-0.2, 5);

    // loadMixamoAnimationSet ghi nhận lỗi kiểu string (không phải Error instance)
    const result = await loadMixamoAnimationSet(
      vrm0,
      { idle: '/a.vrma', walk: '/b.fbx' },
      async (path) => {
        if (path.endsWith('.vrma')) throw 'raw string failure';
        return retargeted;
      },
    );
    expect(result.failures.idle).toBe('raw string failure');
    expect(result.clips.walk).toBe(retargeted);

    // loadAvatarClip điều hướng đúng .vrma sang GLTFLoader và .fbx sang FBXLoader
    gltfLoadMock.mockImplementationOnce((_p, _ok, _prog, onErr) => onErr(new Error('vrma net err')));
    await expect(loadAvatarClip('/x.vrma', vrm0)).rejects.toThrow('vrma net err');
    fbxLoadMock.mockImplementationOnce((_p, _ok, _prog, onErr) => onErr(new Error('fbx net err')));
    await expect(loadAvatarClip('/x.fbx', vrm0)).rejects.toThrow('fbx net err');
  });
});
