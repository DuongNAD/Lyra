import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GROUND_MODE_STORAGE_KEY,
  GROUND_POLL_MS,
  groundFromClock,
  readGroundMode,
  useAvatarGround,
  writeGroundMode,
} from '../../src/composables/useAvatarGround';

describe('useAvatarGround', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 22, 21, 0));
  });
  afterEach(() => vi.useRealTimers());

  it('mặc định không cho lõi ra mạng và dùng ngày/đêm theo giờ máy', async () => {
    const query = vi.fn().mockResolvedValue({ available: false });
    const handle = useAvatarGround(query);
    handle.start();
    await vi.advanceTimersByTimeAsync(GROUND_POLL_MS * 2);
    expect(query).toHaveBeenCalled();
    expect(query.mock.calls.every(([refresh]) => refresh === false)).toBe(true);
    expect(handle.ground.value).toEqual({ kind: 'clear', isDay: false });
    handle.stop();
  });

  it('bật "Theo thời tiết" từ cửa sổ khác thì hỏi thời tiết và đổi nền ngay', async () => {
    const query = vi.fn(async (refresh: boolean) =>
      refresh ? { available: true, kind: 'rain', isDay: false } : { available: false }
    );
    const handle = useAvatarGround(query);
    handle.start();
    await vi.advanceTimersByTimeAsync(0);
    window.dispatchEvent(
      new StorageEvent('storage', { key: GROUND_MODE_STORAGE_KEY, newValue: 'weather' })
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(query).toHaveBeenLastCalledWith(true);
    expect(handle.ground.value).toEqual({ kind: 'rain', isDay: false });
    handle.stop();
  });

  it('chọn "Không có" thì gỡ nền và thôi hỏi lõi', async () => {
    writeGroundMode('off');
    const query = vi.fn();
    const handle = useAvatarGround(query);
    handle.start();
    await vi.advanceTimersByTimeAsync(GROUND_POLL_MS);
    expect(query).not.toHaveBeenCalled();
    expect(handle.ground.value).toBeNull();
    handle.stop();
  });

  it('lõi lỗi thì quay về ngày/đêm; dừng rồi thì không cập nhật nữa', async () => {
    writeGroundMode('weather');
    const query = vi.fn().mockRejectedValue(new Error('offline'));
    const handle = useAvatarGround(query);
    handle.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(handle.ground.value).toEqual({ kind: 'clear', isDay: false });
    handle.stop();
    const calls = query.mock.calls.length;
    await vi.advanceTimersByTimeAsync(GROUND_POLL_MS * 3);
    expect(query.mock.calls.length).toBe(calls);
  });

  it('giá trị lưu hỏng thì về mức không ra mạng', () => {
    localStorage.setItem(GROUND_MODE_STORAGE_KEY, 'xyz');
    expect(readGroundMode()).toBe('basic');
    expect(groundFromClock(new Date(2026, 5, 1, 12)).isDay).toBe(true);
  });
});
