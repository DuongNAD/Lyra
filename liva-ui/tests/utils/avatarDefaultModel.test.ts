import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BELLATRIX_DEFAULT_ENABLED,
  BELLATRIX_VRM_FILENAME,
  BELLATRIX_VRM_PATH,
  BELLATRIX_VRM_RELATIVE_PATH,
  LEGACY_DEFAULT_VRM_PATH,
  normalizeModelAssetPath,
  resolveAvatarModelCandidates,
  shouldPreferBellatrix,
} from '../../src/utils/avatarDefaultModel';

describe('avatarDefaultModel (K190 — mặc định Bellatrix K184 sau duyệt 15:41 kèm đường lùi Liva.vrm)', () => {
  it('bật mặc định Bellatrix K184 ở cả WidgetApp và CupApp kèm đường lùi bắt buộc về Liva.vrm', () => {
    expect(BELLATRIX_DEFAULT_ENABLED).toBe(true);
    expect(shouldPreferBellatrix({ filename: 'Liva.vrm' }, { search: '' })).toBe(true);

    const fromBellatrixPath = resolveAvatarModelCandidates(
      { filename: BELLATRIX_VRM_RELATIVE_PATH },
      { search: '' }
    );
    expect(fromBellatrixPath.primaryPath).toBe(BELLATRIX_VRM_PATH);
    expect(fromBellatrixPath.candidates).toEqual([BELLATRIX_VRM_PATH, LEGACY_DEFAULT_VRM_PATH]);

    const fromLegacyDefault = resolveAvatarModelCandidates(
      { filename: 'Liva.vrm' },
      { search: '' }
    );
    expect(fromLegacyDefault.primaryPath).toBe(BELLATRIX_VRM_PATH);
    expect(fromLegacyDefault.candidates).toEqual([BELLATRIX_VRM_PATH, LEGACY_DEFAULT_VRM_PATH]);

    const widgetSrc = fs.readFileSync(path.resolve(__dirname, '../../src/WidgetApp.vue'), 'utf8');
    const cupSrc = fs.readFileSync(path.resolve(__dirname, '../../src/cup/CupApp.vue'), 'utf8');
    expect(widgetSrc).toContain(`filename: '${BELLATRIX_VRM_RELATIVE_PATH}'`);
    expect(cupSrc).toContain(`filename: '${BELLATRIX_VRM_RELATIVE_PATH}'`);
    expect(cupSrc).toContain(`path: '${BELLATRIX_VRM_RELATIVE_PATH}'`);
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
  });

  it('hỗ trợ bí danh bellatrix và giữ nguyên đường dẫn tuỳ chỉnh / lỗi khi thiếu cấu hình', () => {
    const byName = resolveAvatarModelCandidates({ filename: 'bellatrix' }, { search: '' });
    expect(byName.primaryPath).toBe(BELLATRIX_VRM_PATH);
    expect(byName.candidates).toEqual([BELLATRIX_VRM_PATH, LEGACY_DEFAULT_VRM_PATH]);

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
    expect(emptyWithExplicitPrefer.candidates).toEqual([
      BELLATRIX_VRM_PATH,
      LEGACY_DEFAULT_VRM_PATH,
    ]);
  });
});
