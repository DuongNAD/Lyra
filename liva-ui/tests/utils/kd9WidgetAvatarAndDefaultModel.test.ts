import { describe, it, expect, afterEach } from 'vitest';
import {
  DEFAULT_WIDGET_MODEL,
  DEFAULT_LIVE2D_MODEL,
  isLive2DModelRef,
  resolveEngineFromConfig,
  normalizeModelConfig,
} from '../../src/utils/widgetAvatarConfig';
import {
  BELLATRIX_VRM_FILENAME,
  BELLATRIX_VRM_PATH,
  LEGACY_BELLATRIX_K184_FILENAME,
  LEGACY_BELLATRIX_K184_PATH,
  LEGACY_DEFAULT_VRM_FILENAME,
  LEGACY_DEFAULT_VRM_PATH,
  BELLATRIX_DEFAULT_ENABLED,
  normalizeModelAssetPath,
  shouldPreferBellatrix,
  resolveAvatarModelCandidates,
} from '../../src/utils/avatarDefaultModel';
import type { GatewayPayload, WidgetModelConfig } from '../../src/types/gateway';

describe('KD9 — widgetAvatarConfig hành vi phân loại & chuẩn hoá 2D/3D', () => {
  it('nhận diện chính xác các tham chiếu Live2D từ chuỗi và object, bỏ qua null/rỗng/VRM', () => {
    expect(isLive2DModelRef(null)).toBe(false);
    expect(isLive2DModelRef(undefined)).toBe(false);
    expect(isLive2DModelRef('')).toBe(false);
    expect(isLive2DModelRef('   ')).toBe(false);

    expect(isLive2DModelRef('models\\live2d\\pio\\index.json')).toBe(true);
    expect(isLive2DModelRef('/assets/live2d/haru.moc')).toBe(true);
    expect(isLive2DModelRef('custom/model.moc3')).toBe(true);
    expect(isLive2DModelRef('custom/avatar.json')).toBe(true);
    expect(isLive2DModelRef('/models/vrm/bellatrix.vrm')).toBe(false);

    expect(isLive2DModelRef({ filename: 'x', type: '2D' } as WidgetModelConfig)).toBe(true);
    expect(isLive2DModelRef({ filename: 'x', format: 'live2d' } as WidgetModelConfig)).toBe(true);
    expect(isLive2DModelRef({ filename: 'x', format: 'JSON' } as WidgetModelConfig)).toBe(true);
    // Không đặt type/format nhưng filename trỏ tới file Live2D
    expect(isLive2DModelRef({ filename: 'assets/live2d/shizuku.vrm' } as WidgetModelConfig)).toBe(true);
    expect(isLive2DModelRef({ filename: 'models/vrm/custom.vrm' } as WidgetModelConfig)).toBe(false);
    expect(isLive2DModelRef({ filename: '   ' } as WidgetModelConfig)).toBe(false);
    expect(isLive2DModelRef({} as WidgetModelConfig)).toBe(false);
  });

  it('resolveEngineFromConfig suy luận 2D/3D theo thứ tự ưu tiên và lùi an toàn về 3D', () => {
    expect(resolveEngineFromConfig({ ui: { avatarMode: '2d' } })).toBe('2D');
    expect(resolveEngineFromConfig({ avatarMode: '3d' })).toBe('3D');
    expect(resolveEngineFromConfig({ avatar: { engineMode: '2D' } })).toBe('2D');

    // Khi avatarMode là 'auto' hoặc trống -> dựa vào activeModel
    expect(
      resolveEngineFromConfig({
        avatar: { engineMode: 'auto' },
        activeModel: { filename: 'a.vrm', type: '3d', format: 'vrm' },
      }),
    ).toBe('3D');
    expect(
      resolveEngineFromConfig({
        activeModel: { filename: 'a.fbx', format: 'fbx' } as WidgetModelConfig,
      }),
    ).toBe('3D');
    expect(
      resolveEngineFromConfig({
        ui: { activeModel: { filename: '/assets/models/pio/index.json', type: '2d' } },
      }),
    ).toBe('2D');
    // activeModel 2d nhưng thiếu filename -> lùi an toàn 3D
    expect(
      resolveEngineFromConfig({
        activeModel: { filename: '', type: '2d' },
      }),
    ).toBe('3D');
    expect(resolveEngineFromConfig({} as GatewayPayload)).toBe('3D');
  });

  it('normalizeModelConfig ở chế độ 3D chặn Live2D và suy luận định dạng .fbx/.glb/.gltf/.vrm', () => {
    const customVrm: WidgetModelConfig = {
      filename: 'models/vrm/custom.vrm',
      type: '3d',
      format: 'vrm',
    };
    expect(normalizeModelConfig({ ui: { activeModel: customVrm } }, '3D')).toEqual(customVrm);

    // activeModel bị đặt nhầm Live2D -> bỏ qua và dùng avatar.vrmModel
    expect(
      normalizeModelConfig(
        {
          activeModel: { filename: 'models/live2d/pio/index.json', type: '2d', format: 'json' },
          avatar: { vrmModel: 'custom/lyra.FBX' },
        },
        '3D',
      ),
    ).toEqual({ filename: 'custom/lyra.FBX', type: '3d', format: 'fbx' });

    expect(
      normalizeModelConfig({ avatar: { vrmModel: 'custom/lyra.glb' } }, '3D'),
    ).toEqual({ filename: 'custom/lyra.glb', type: '3d', format: 'glb' });

    expect(
      normalizeModelConfig({ avatar: { vrmModel: 'custom/lyra.gltf' } }, '3D'),
    ).toEqual({ filename: 'custom/lyra.gltf', type: '3d', format: 'glb' });

    expect(
      normalizeModelConfig({ avatar: { vrmModel: 'custom/lyra.vrm' } }, '3D'),
    ).toEqual({ filename: 'custom/lyra.vrm', type: '3d', format: 'vrm' });

    // Nếu vrmModel cũng là đường dẫn Live2D hoặc rỗng -> rơi về DEFAULT_WIDGET_MODEL
    expect(
      normalizeModelConfig({ avatar: { vrmModel: 'models/live2d/pio/index.json' } }, '3D'),
    ).toEqual(DEFAULT_WIDGET_MODEL);
    expect(normalizeModelConfig({}, '3D')).toEqual(DEFAULT_WIDGET_MODEL);
  });

  it('normalizeModelConfig ở chế độ 2D nâng cấp đường dẫn Live2D cũ chưa đóng gói và giữ model tuỳ biến', () => {
    // activeModel mang đường dẫn legacy (kể cả dấu gạch chéo ngược Windows) -> đổi về DEFAULT_LIVE2D_MODEL
    expect(
      normalizeModelConfig(
        {
          ui: {
            avatarMode: '2D',
            activeModel: { filename: 'models\\live2d\\pio\\index.json', type: '2d', format: 'json' },
          },
        },
      ),
    ).toEqual(DEFAULT_LIVE2D_MODEL);

    // activeModel 2D tuỳ biến hợp lệ -> giữ nguyên
    const custom2d: WidgetModelConfig = {
      filename: '/assets/models/custom/model3.json',
      type: '2d',
      format: 'json',
    };
    expect(normalizeModelConfig({ activeModel: custom2d }, '2D')).toEqual(custom2d);

    // Không có activeModel -> dùng avatar.live2dModel (legacy đổi về mặc định, custom giữ nguyên)
    expect(
      normalizeModelConfig({ avatar: { live2dModel: 'models/live2d/pio/index.json' } }, '2D'),
    ).toEqual(DEFAULT_LIVE2D_MODEL);

    expect(
      normalizeModelConfig({ avatar: { live2dModel: ' /assets/models/haru/index.json ' } }, '2D'),
    ).toEqual({
      filename: '/assets/models/haru/index.json',
      type: '2d',
      format: 'json',
    });

    // Không có bất kỳ đường dẫn 2D nào -> mặc định DEFAULT_LIVE2D_MODEL
    expect(normalizeModelConfig({}, '2D')).toEqual(DEFAULT_LIVE2D_MODEL);
  });
});

describe('KD9 — avatarDefaultModel chuẩn hoá đường dẫn & ưu tiên Bellatrix/Liva', () => {
  const globalTarget = globalThis as unknown as { LIVA_PREFER_BELLATRIX?: boolean };

  afterEach(() => {
    delete globalTarget.LIVA_PREFER_BELLATRIX;
  });

  it('normalizeModelAssetPath xử lý đủ URL, đường dẫn Windows, đường dẫn tương đối và tên tệp', () => {
    expect(normalizeModelAssetPath('bellatrix')).toEqual({
      path: BELLATRIX_VRM_PATH,
      reason: 'bellatrix model',
    });
    expect(normalizeModelAssetPath(BELLATRIX_VRM_FILENAME.toUpperCase())).toEqual({
      path: BELLATRIX_VRM_PATH,
      reason: 'bellatrix model',
    });
    expect(normalizeModelAssetPath('https://localhost:5173/m.vrm')).toEqual({
      path: 'https://localhost:5173/m.vrm',
      reason: 'absolute/url',
    });
    expect(normalizeModelAssetPath('file:///E:/models/lyra.vrm')).toEqual({
      path: 'file:///E:/models/lyra.vrm',
      reason: 'absolute/url',
    });
    expect(normalizeModelAssetPath('E:\\AI_Models\\lyra.vrm')).toEqual({
      path: 'file:///E:/AI_Models/lyra.vrm',
      reason: 'windows absolute path',
    });
    expect(normalizeModelAssetPath('/custom/lyra.vrm')).toEqual({
      path: '/custom/lyra.vrm',
      reason: 'absolute path',
    });
    expect(normalizeModelAssetPath('models/vrm/Liva.vrm')).toEqual({
      path: '/models/vrm/Liva.vrm',
      reason: 'public asset path',
    });
    expect(normalizeModelAssetPath('alt/custom.vrm')).toEqual({
      path: '/alt/custom.vrm',
      reason: 'relative folder path',
    });
    expect(normalizeModelAssetPath('guest.vrm')).toEqual({
      path: '/models/vrm/guest.vrm',
      reason: 'config filename',
    });
  });

  it('shouldPreferBellatrix tuân thủ thứ tự ưu tiên: options > config > global > query param > mặc định', () => {
    expect(shouldPreferBellatrix({ preferBellatrix: true }, { preferBellatrix: false })).toBe(false);
    expect(shouldPreferBellatrix({ preferBellatrix: false }, {})).toBe(false);
    expect(shouldPreferBellatrix(undefined, { globalPreferBellatrix: true })).toBe(true);

    globalTarget.LIVA_PREFER_BELLATRIX = true;
    expect(shouldPreferBellatrix(undefined, { search: '?model=liva' })).toBe(true);
    delete globalTarget.LIVA_PREFER_BELLATRIX;

    expect(shouldPreferBellatrix(undefined, { search: '?model=liva' })).toBe(false);
    expect(shouldPreferBellatrix(undefined, { search: `?vrm=${LEGACY_DEFAULT_VRM_FILENAME}` })).toBe(false);
    expect(shouldPreferBellatrix(undefined, { search: '?model=bellatrix' })).toBe(true);
    expect(shouldPreferBellatrix(undefined, { search: `?vrm=${BELLATRIX_VRM_FILENAME}` })).toBe(true);
    expect(shouldPreferBellatrix(undefined, { search: `?model=${LEGACY_BELLATRIX_K184_FILENAME}` })).toBe(true);
    expect(shouldPreferBellatrix(undefined, { search: '?model=custom_other' })).toBe(BELLATRIX_DEFAULT_ENABLED);
  });

  it('resolveAvatarModelCandidates tạo đúng chuỗi lùi 3 tầng và nhánh ép Liva tường minh', () => {
    expect(resolveAvatarModelCandidates(undefined, { preferBellatrix: false })).toEqual({
      primaryPath: null,
      candidates: [],
      reason: 'missing model config',
    });

    expect(resolveAvatarModelCandidates({}, { preferBellatrix: true })).toEqual({
      primaryPath: BELLATRIX_VRM_PATH,
      candidates: [BELLATRIX_VRM_PATH, LEGACY_BELLATRIX_K184_PATH, LEGACY_DEFAULT_VRM_PATH],
      reason: 'bellatrix default with k184 and legacy fallback',
    });

    // Bellatrix nhưng người dùng ép ?model=liva -> rơi thẳng về Liva.vrm
    expect(
      resolveAvatarModelCandidates({ filename: LEGACY_BELLATRIX_K184_PATH }, { search: '?model=liva' }),
    ).toEqual({
      primaryPath: LEGACY_DEFAULT_VRM_PATH,
      candidates: [LEGACY_DEFAULT_VRM_PATH],
      reason: 'explicit legacy override',
    });

    // Cấu hình cũ Liva.vrm?v=1 với preferBellatrix=true -> ưu tiên 0.2.3-mieng-to15 -> k184 -> Liva.vrm?v=1
    expect(
      resolveAvatarModelCandidates({ path: '/models/vrm/Liva.vrm?v=1' }, { preferBellatrix: true }),
    ).toEqual({
      primaryPath: BELLATRIX_VRM_PATH,
      candidates: [BELLATRIX_VRM_PATH, LEGACY_BELLATRIX_K184_PATH, '/models/vrm/Liva.vrm?v=1'],
      reason: 'bellatrix preferred over legacy default',
    });

    // Model tuỳ biến khác -> giữ nguyên 1 ứng viên duy nhất
    expect(
      resolveAvatarModelCandidates({ mainModel: 'custom-hero.vrm' }, { preferBellatrix: true }),
    ).toEqual({
      primaryPath: '/models/vrm/custom-hero.vrm',
      candidates: ['/models/vrm/custom-hero.vrm'],
      reason: 'config filename',
    });
  });
});
