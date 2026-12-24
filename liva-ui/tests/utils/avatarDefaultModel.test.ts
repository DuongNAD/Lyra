import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_WIDGET_MODEL } from '../../src/utils/widgetAvatarConfig';
import {
  BELLATRIX_DEFAULT_ENABLED,
  BELLATRIX_VRM_FILENAME,
  BELLATRIX_VRM_PATH,
  BELLATRIX_VRM_RELATIVE_PATH,
  LEGACY_BELLATRIX_K184_FILENAME,
  LEGACY_BELLATRIX_K184_PATH,
  LEGACY_BELLATRIX_TO15_FILENAME,
  LEGACY_BELLATRIX_026_PATH,
  LEGACY_BELLATRIX_025_PATH,
  LEGACY_BELLATRIX_TO15_PATH,
  LEGACY_DEFAULT_VRM_PATH,
  normalizeModelAssetPath,
  resolveAvatarModelCandidates,
  shouldPreferBellatrix,
} from '../../src/utils/avatarDefaultModel';

const EXPECTED_BELLATRIX_FALLBACK_CHAIN = [
  BELLATRIX_VRM_PATH,
  LEGACY_BELLATRIX_026_PATH,
  LEGACY_BELLATRIX_025_PATH,
  LEGACY_BELLATRIX_TO15_PATH,
  LEGACY_BELLATRIX_K184_PATH,
  LEGACY_DEFAULT_VRM_PATH,
];

describe('avatarDefaultModel (mặc định Bellatrix 0.2.7 kèm chuỗi lùi 0.2.6 → 0.2.5-can-mat → to15 → k184 → Liva.vrm)', () => {
  it('bật mặc định Bellatrix 0.2.7 ở cả WidgetApp và CupApp kèm đủ chuỗi đường lùi 0.2.6 → 0.2.5-can-mat → to15 → k184 → Liva.vrm', () => {
    expect(BELLATRIX_DEFAULT_ENABLED).toBe(true);
    expect(BELLATRIX_VRM_FILENAME).toBe('bellatrix-0.2.7.vrm');
    expect(BELLATRIX_VRM_PATH).toBe('/models/vrm/bellatrix-0.2.7.vrm');
    expect(BELLATRIX_VRM_RELATIVE_PATH).toBe('models/vrm/bellatrix-0.2.7.vrm');
    expect(LEGACY_BELLATRIX_TO15_FILENAME).toBe('bellatrix-0.2.3-mieng-to15.vrm');
    expect(LEGACY_BELLATRIX_TO15_PATH).toBe('/models/vrm/bellatrix-0.2.3-mieng-to15.vrm');
    expect(LEGACY_BELLATRIX_K184_FILENAME).toBe('bellatrix-0.2.0-k184.vrm');
    expect(shouldPreferBellatrix({ filename: 'Liva.vrm' }, { search: '' })).toBe(true);

    const fromBellatrixPath = resolveAvatarModelCandidates(
      { filename: BELLATRIX_VRM_RELATIVE_PATH },
      { search: '' }
    );
    expect(fromBellatrixPath.primaryPath).toBe(BELLATRIX_VRM_PATH);
    expect(fromBellatrixPath.candidates).toEqual(EXPECTED_BELLATRIX_FALLBACK_CHAIN);

    const from026 = resolveAvatarModelCandidates({ filename: 'models/vrm/bellatrix-0.2.6.vrm' }, { search: '' });
    expect(from026.candidates).toEqual(EXPECTED_BELLATRIX_FALLBACK_CHAIN);

    const from025 = resolveAvatarModelCandidates({ filename: LEGACY_BELLATRIX_025_PATH }, { search: '' });
    expect(from025.candidates).toEqual(EXPECTED_BELLATRIX_FALLBACK_CHAIN);

    const fromLegacyTo15 = resolveAvatarModelCandidates(
      { filename: `models/vrm/${LEGACY_BELLATRIX_TO15_FILENAME}` },
      { search: '' }
    );
    expect(fromLegacyTo15.primaryPath).toBe(BELLATRIX_VRM_PATH);
    expect(fromLegacyTo15.candidates).toEqual(EXPECTED_BELLATRIX_FALLBACK_CHAIN);

    const fromLegacyK184 = resolveAvatarModelCandidates(
      { filename: `models/vrm/${LEGACY_BELLATRIX_K184_FILENAME}` },
      { search: '' }
    );
    expect(fromLegacyK184.primaryPath).toBe(BELLATRIX_VRM_PATH);
    expect(fromLegacyK184.candidates).toEqual(EXPECTED_BELLATRIX_FALLBACK_CHAIN);

    const fromLegacyDefault = resolveAvatarModelCandidates(
      { filename: 'Liva.vrm' },
      { search: '' }
    );
    expect(fromLegacyDefault.primaryPath).toBe(BELLATRIX_VRM_PATH);
    expect(fromLegacyDefault.candidates).toEqual(EXPECTED_BELLATRIX_FALLBACK_CHAIN);

    const cupSrc = fs.readFileSync(path.resolve(__dirname, '../../src/cup/CupApp.vue'), 'utf8');
    expect(DEFAULT_WIDGET_MODEL.filename).toBe(BELLATRIX_VRM_RELATIVE_PATH);
    expect(cupSrc).toContain("from '../utils/avatarDefaultModel'");
    expect(cupSrc).toContain('filename: BELLATRIX_VRM_RELATIVE_PATH');
    expect(cupSrc).toContain('path: BELLATRIX_VRM_RELATIVE_PATH');
    expect(cupSrc).not.toContain('bellatrix-0.2.3-mieng-to15.vrm');
  });

  it('cho phép quay về Liva.vrm tường minh qua ?model=liva hoặc preferBellatrix: false', () => {
    const byQueryLiva = resolveAvatarModelCandidates(
      { filename: 'models/vrm/Liva.vrm' },
      { search: '?model=liva' }
    );
    expect(byQueryLiva.primaryPath).toBe(LEGACY_DEFAULT_VRM_PATH);
    expect(byQueryLiva.candidates).toEqual([LEGACY_DEFAULT_VRM_PATH]);

    const byFlagFalse = resolveAvatarModelCandidates(
      { filename: 'Liva.vrm', preferBellatrix: false },
      { search: '' }
    );
    expect(byFlagFalse.candidates).toEqual([LEGACY_DEFAULT_VRM_PATH]);

    const byQueryLivaOverridesBellatrix = resolveAvatarModelCandidates(
      { filename: BELLATRIX_VRM_RELATIVE_PATH },
      { search: '?model=liva' }
    );
    expect(byQueryLivaOverridesBellatrix.primaryPath).toBe(LEGACY_DEFAULT_VRM_PATH);
    expect(byQueryLivaOverridesBellatrix.candidates).toEqual([LEGACY_DEFAULT_VRM_PATH]);

    const byQueryLivaOverridesTo15 = resolveAvatarModelCandidates(
      { filename: LEGACY_BELLATRIX_TO15_PATH },
      { search: '?model=liva' }
    );
    expect(byQueryLivaOverridesTo15.primaryPath).toBe(LEGACY_DEFAULT_VRM_PATH);
    expect(byQueryLivaOverridesTo15.candidates).toEqual([LEGACY_DEFAULT_VRM_PATH]);
  });

  it('hỗ trợ bí danh bellatrix và giữ nguyên đường dẫn tuỳ chỉnh / lỗi khi thiếu cấu hình', () => {
    const byName = resolveAvatarModelCandidates({ filename: 'bellatrix' }, { search: '' });
    expect(byName.primaryPath).toBe(BELLATRIX_VRM_PATH);
    expect(byName.candidates).toEqual(EXPECTED_BELLATRIX_FALLBACK_CHAIN);

    expect(normalizeModelAssetPath(BELLATRIX_VRM_FILENAME).path).toBe(BELLATRIX_VRM_PATH);
    expect(normalizeModelAssetPath('http://example.com/a.vrm').path).toBe(
      'http://example.com/a.vrm'
    );
    expect(normalizeModelAssetPath('C:\\models\\custom.vrm').path).toBe(
      'file:///C:/models/custom.vrm'
    );

    const custom = resolveAvatarModelCandidates(
      { filename: 'custom.vrm' },
      { preferBellatrix: true, search: '' }
    );
    expect(custom.candidates).toEqual(['/models/vrm/custom.vrm']);

    const empty = resolveAvatarModelCandidates(undefined, { search: '' });
    expect(empty.primaryPath).toBeNull();
    expect(empty.candidates).toEqual([]);

    const emptyWithExplicitPrefer = resolveAvatarModelCandidates(undefined, {
      preferBellatrix: true,
      search: '',
    });
    expect(emptyWithExplicitPrefer.candidates).toEqual(EXPECTED_BELLATRIX_FALLBACK_CHAIN);
  });
});
