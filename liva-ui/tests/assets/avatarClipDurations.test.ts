import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import registry from '../../src/assets/avatar-animations.json';

/** Độ dài (ms) của tệp `.vrma`: mốc thời gian lớn nhất trong các sampler. */
function clipMs(path: string): number {
  const data = readFileSync(path);
  const json = JSON.parse(data.subarray(20, 20 + data.readUInt32LE(12)).toString('utf8')) as {
    accessors: { max?: number[] }[];
    animations: { samplers: { input: number }[] }[];
  };
  return 1000 * Math.max(...json.animations.flatMap((a) => a.samplers.map((s) => json.accessors[s.input].max![0])));
}

/**
 * Mục đã ghi theo clip đang dựng lại ở nhánh `lead/r19-co-tay`: tệp trong nhánh này còn độ dài cũ.
 * Trộn nhánh đó xong thì mục hết lệch và bài kiểm đòi xoá khỏi đây.
 */
const WAITING_FOR_CLIP: ReadonlySet<string> = new Set(['apologize']);

describe('durationMs trong avatar-animations.json khớp độ dài tệp .vrma', () => {
  // Mục có `preferredClip` lấy thời lượng theo clip tại máy (không nằm trong git) nên không đối chiếu được.
  const entries = (registry as { key: string; clip: string | null; preferredClip?: string; durationMs: number }[])
    .filter((e) => e.clip?.endsWith('.vrma') && !e.preferredClip);

  it('lệch không quá 100 ms', () => {
    expect(entries.length).toBeGreaterThan(30);
    const off = entries.filter((e) => {
      const file = resolve(process.cwd(), 'public', `.${e.clip}`);
      expect(existsSync(file), e.clip!).toBe(true);
      return Math.abs(clipMs(file) - e.durationMs) > 100;
    });
    expect(off.map((e) => e.key).sort()).toEqual([...WAITING_FOR_CLIP].sort());
  });
});
