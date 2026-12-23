/** Tệp tuỳ chọn (ngoài git): bản dựng biết trước tệp nào có, chỉ gọi tệp đó. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getPreferredClipPaths } from '../../src/utils/avatarAnimationRegistry';
import { WARDROBE_URL, loadWardrobe } from '../../src/utils/avatarWardrobe';
import { optionalAssetsPlugin, scanOptionalAssets } from '../../vite.optionalAssets';

const fetched = vi.hoisted(() => ({ urls: [] as string[] }));
vi.mock('../../src/utils/fetch', () => ({
  safeFetch: vi.fn(async (url: string) => {
    fetched.urls.push(url);
    return { ok: true, json: async () => ({ schemaVersion: 1, danhSachBo: [] }) };
  }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  fetched.urls.length = 0;
});

const tripo = (paths: Record<string, string>) => Object.values(paths).filter((p) => p.includes('/tripo/'));

describe('tệp tuỳ chọn', () => {
  it('bản dựng không có tệp nào: không clip tripo, không gọi tủ đồ; clip ngón tay trong git vẫn giữ', async () => {
    vi.stubGlobal('__LIVA_OPTIONAL_ASSETS__', []);
    expect(tripo(getPreferredClipPaths({ hasFingerBones: true }))).toEqual([]);
    expect(Object.keys(getPreferredClipPaths({ hasFingerBones: true }))).toContain('thinking');
    expect(await loadWardrobe()).toEqual([]);
    expect(fetched.urls).toEqual([]);
  });

  it('có tệp nào thì gọi đúng tệp đó', async () => {
    vi.stubGlobal('__LIVA_OPTIONAL_ASSETS__', ['/animations/tripo/walk.vrma', WARDROBE_URL]);
    expect(getPreferredClipPaths()).toEqual({ walk: '/animations/tripo/walk.vrma' });
    await loadWardrobe();
    expect(fetched.urls).toEqual([WARDROBE_URL]);
  });

  it('không khai báo (chạy test) thì gọi như cũ', async () => {
    expect(tripo(getPreferredClipPaths())).toHaveLength(3);
    await loadWardrobe();
    expect(fetched.urls).toEqual([WARDROBE_URL]);
  });

  it('plugin quét thư mục public lúc khởi động, bỏ qua khi chạy test', () => {
    const dir = mkdtempSync(join(tmpdir(), 'liva-opt-'));
    try {
      expect(scanOptionalAssets(dir)).toEqual([]);
      mkdirSync(join(dir, 'animations/tripo'), { recursive: true });
      mkdirSync(join(dir, 'models/vrm'), { recursive: true });
      for (const f of ['animations/tripo/a.vrma', 'animations/tripo/README.md', 'models/vrm/tu-do.json', 'models/vrm/tu-do.mau.json']) {
        writeFileSync(join(dir, f), '');
      }
      expect(scanOptionalAssets(dir)).toEqual(['/animations/tripo/a.vrma', WARDROBE_URL]);
      const config = optionalAssetsPlugin(dir).config as unknown as (c: object, e: { mode: string }) => unknown;
      expect(config({}, { mode: 'test' })).toBeUndefined();
      expect(config({}, { mode: 'production' })).toEqual({
        define: { __LIVA_OPTIONAL_ASSETS__: JSON.stringify(['/animations/tripo/a.vrma', WARDROBE_URL]) },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
