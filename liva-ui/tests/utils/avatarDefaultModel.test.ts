import { describe, expect, it } from 'vitest';
import {
  BELLATRIX_DEFAULT_ENABLED,
  BELLATRIX_VRM_FILENAME,
  BELLATRIX_VRM_PATH,
  LEGACY_DEFAULT_VRM_PATH,
  normalizeModelAssetPath,
  resolveAvatarModelCandidates,
  shouldPreferBellatrix,
} from '../../src/utils/avatarDefaultModel';

describe('avatarDefaultModel (K190 — chuẩn bị đường dẫn Bellatrix, chưa đổi mặc định Liva.vrm)', () => {
  it('giữ Liva.vrm làm mặc định cho tới khi chủ dự án duyệt ảnh K184', () => {
    expect(BELLATRIX_DEFAULT_ENABLED).toBe(false);
    expect(shouldPreferBellatrix({ filename: 'Liva.vrm' }, { search: '' })).toBe(false);

    const resolved = resolveAvatarModelCandidates({ filename: 'Liva.vrm' }, { search: '' });
    expect(resolved.primaryPath).toBe(LEGACY_DEFAULT_VRM_PATH);
    expect(resolved.candidates).toEqual([LEGACY_DEFAULT_VRM_PATH]);
  });

  it('ưu tiên bellatrix-0.2.0-k184.vrm kèm fallback sạch về Liva.vrm khi bật opt-in hoặc chọn bellatrix', () => {
    const byFlag = resolveAvatarModelCandidates(
      { filename: 'Liva.vrm', preferBellatrix: true },
      { search: '' }
    );
    expect(byFlag.primaryPath).toBe(BELLATRIX_VRM_PATH);
    expect(byFlag.candidates).toEqual([BELLATRIX_VRM_PATH, LEGACY_DEFAULT_VRM_PATH]);

    const byQuery = resolveAvatarModelCandidates(
      { filename: 'models/vrm/Liva.vrm' },
      { search: '?model=bellatrix' }
    );
    expect(byQuery.primaryPath).toBe(BELLATRIX_VRM_PATH);
    expect(byQuery.candidates).toEqual([BELLATRIX_VRM_PATH, LEGACY_DEFAULT_VRM_PATH]);

    const byName = resolveAvatarModelCandidates({ filename: 'bellatrix' }, { search: '' });
    expect(byName.primaryPath).toBe(BELLATRIX_VRM_PATH);
    expect(byName.candidates).toEqual([BELLATRIX_VRM_PATH, LEGACY_DEFAULT_VRM_PATH]);

    const byFile = normalizeModelAssetPath(BELLATRIX_VRM_FILENAME);
    expect(byFile.path).toBe(BELLATRIX_VRM_PATH);

    const byMissingWithPrefer = resolveAvatarModelCandidates(undefined, {
      preferBellatrix: true,
      search: '',
    });
    expect(byMissingWithPrefer.candidates).toEqual([BELLATRIX_VRM_PATH, LEGACY_DEFAULT_VRM_PATH]);
  });

  it('giữ nguyên đường dẫn tuỳ chỉnh (URL, Windows path, model khác) kể cả khi bật preferBellatrix', () => {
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
  });
});
