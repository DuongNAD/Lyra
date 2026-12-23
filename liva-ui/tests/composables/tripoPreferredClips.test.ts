import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FULL_AVATAR_CLIP_PATHS,
  loadMixamoAnimationSet,
} from '../../src/composables/mixamoClipLoader';
import {
  AVATAR_ANIMATION_REGISTRY,
  getPreferredClipPaths,
} from '../../src/utils/avatarAnimationRegistry';

const clipFor = (path: string) => ({ name: path, duration: 1, tracks: {} }) as never;

describe('clip ưu tiên ngoài git (Tripo) — preferredClip có đường lùi', () => {
  it('nạp được clip ưu tiên thì dùng nó, không đụng tới clip mặc định', async () => {
    const loader = vi.fn(async (path: string) => clipFor(path));
    const result = await loadMixamoAnimationSet(
      {} as never,
      { idle: '/animations/lyra/idle.vrma', walk: '/animations/lyra/walk.vrma' },
      loader,
      { idle: '/animations/tripo/idle.vrma' },
    );

    expect((result.clips.idle as { name: string }).name).toBe('/animations/tripo/idle.vrma');
    expect((result.clips.walk as { name: string }).name).toBe('/animations/lyra/walk.vrma');
    expect(result.preferredUsed).toEqual(['idle']);
    expect(result.preferredMisses).toEqual({});
    expect(result.failures).toEqual({});
    expect(loader).toHaveBeenCalledTimes(2);
    expect(loader).not.toHaveBeenCalledWith('/animations/lyra/idle.vrma', expect.anything());
  });

  it('thiếu tệp ưu tiên (bản clone không có clip Tripo) thì quay về clip mặc định, không tính là lỗi', async () => {
    const loader = vi.fn(async (path: string) => {
      if (path.startsWith('/animations/tripo/')) throw new Error('404 tripo');
      return clipFor(path);
    });
    const result = await loadMixamoAnimationSet(
      {} as never,
      { idle: '/animations/lyra/idle.vrma' },
      loader,
      { idle: '/animations/tripo/idle.vrma' },
    );

    expect((result.clips.idle as { name: string }).name).toBe('/animations/lyra/idle.vrma');
    expect(result.failures).toEqual({});
    expect(result.preferredUsed).toEqual([]);
    expect(result.preferredMisses).toEqual({ idle: '404 tripo' });
  });

  it('cả hai đều hỏng thì báo lỗi của clip mặc định như trước', async () => {
    const loader = vi.fn(async (path: string) => {
      throw path.startsWith('/animations/tripo/') ? new Error('tripo hỏng') : 'mặc định hỏng';
    });
    const result = await loadMixamoAnimationSet(
      {} as never,
      { idle: '/animations/lyra/idle.vrma' },
      loader,
      { idle: '/animations/tripo/idle.vrma' },
    );

    expect(result.clips.idle).toBeUndefined();
    expect(result.failures).toEqual({ idle: 'mặc định hỏng' });
    expect(result.preferredMisses).toEqual({ idle: 'tripo hỏng' });
  });

  it('bỏ qua clip ưu tiên của trạng thái không có trong bộ đường dẫn, và trùng đường dẫn thì chỉ nạp một lần', async () => {
    const loader = vi.fn(async (path: string) => clipFor(path));
    const result = await loadMixamoAnimationSet(
      {} as never,
      { idle: '/animations/lyra/idle.vrma' },
      loader,
      { wave: '/animations/tripo/wave.vrma', idle: '/animations/lyra/idle.vrma' },
    );

    expect(Object.keys(result.clips)).toEqual(['idle']);
    expect(result.preferredUsed).toEqual([]);
    expect(loader).toHaveBeenCalledTimes(1);
  });
});

describe('sổ đăng ký: preferredClip', () => {
  const preferred = getPreferredClipPaths();

  it('mọi clip ưu tiên nằm trong /animations/tripo/ và là .vrma', () => {
    expect(Object.keys(preferred).length).toBeGreaterThan(0);
    for (const path of Object.values(preferred)) {
      expect(path).toMatch(/^\/animations\/tripo\/[a-z0-9_]+\.vrma$/);
    }
  });

  // Clip ngoài git che clip trong repo trên máy có tệp: khoá mới muốn dùng phải được so bằng mắt rồi thêm vào đây.
  it('chỉ walk, idle_breathe và bow được che clip trong repo bằng clip Tripo', () => {
    const keys = AVATAR_ANIMATION_REGISTRY.filter((def) => def.preferredClip).map((def) => def.key);
    expect(keys.sort()).toEqual(['bow', 'idle_breathe', 'walk']);
  });

  it('khoá nào có preferredClip cũng có clip dự phòng, và có mặt trong bộ clip mặc định app nạp', () => {
    for (const def of AVATAR_ANIMATION_REGISTRY) {
      if (!def.preferredClip) continue;
      expect(def.clip, def.key).toBeTruthy();
      expect(preferred[def.key], def.key).toBe(def.preferredClip);
      expect(DEFAULT_FULL_AVATAR_CLIP_PATHS[def.key as keyof typeof DEFAULT_FULL_AVATAR_CLIP_PATHS], def.key).toBeTruthy();
    }
  });

  it('clip dự phòng của các khoá có preferredClip vẫn là clip Lyra trong repo', () => {
    for (const def of AVATAR_ANIMATION_REGISTRY) {
      if (!def.preferredClip) continue;
      expect(def.clip, def.key).not.toMatch(/^\/animations\/tripo\//);
    }
  });
});
