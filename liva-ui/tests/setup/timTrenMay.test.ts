/** Màn cài: dùng lại mô hình đã có sẵn trên máy. */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const ROOT = path.resolve(__dirname, '../../..');
const BODY = (
  fs.readFileSync(path.join(ROOT, 'liva-ui/public/setup.html'), 'utf-8').match(/<body[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? ''
).replace(/<script[\s\S]*?<\/script>/gi, '');

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const flush = async () => {
  for (let i = 0; i < 40; i += 1) await Promise.resolve();
};
const tep = (dest: string, present = false) => ({
  group: 'stt', dest, path: `C:\\Lyra\\${dest}`, url: `https://huggingface.co/a/b/resolve/main/${dest}`,
  bytes: 1024 ** 2, sha256: 'a'.repeat(64), license: 'MIT', licenseUrl: 'https://x.test', present,
});

type Tra = { found?: unknown; use?: () => Promise<unknown>; sau?: boolean[] };
async function mount({ found = [], use, sau = [false, false] }: Tra) {
  document.body.innerHTML = BODY;
  let daChep = false;
  let nghe: ((ev: unknown) => void) | null = null;
  const lenh: string[] = [];
  const invoke = vi.fn(async (_cmd: string, args?: { command?: string }) => {
    const c = args?.command ?? '';
    lenh.push(c);
    if (c === 'setup:status') {
      const sources = [tep('m/a.onnx', daChep && sau[0]), tep('m/b.onnx', daChep && sau[1])];
      const missing = sources.filter((f) => !f.present).map((f) => ({ ...f, downloadable: true }));
      return { profile: 'minimal', blocking: missing.length > 0, profiles: [], groups: [], missing, sources };
    }
    if (c === 'setup:find_local') return { found, foundBytes: 1024 ** 2, missingFiles: 2 };
    if (c === 'setup:use_local') {
      nghe?.({ payload: { data: { progress: { index: 1, total_files: 1, dest: 'm/a.onnx', overall_downloaded: 50, overall_total: 100 } } } });
      const kq = await use?.();
      daChep = true;
      return kq;
    }
    if (c === 'setup:fetch') return { downloaded: 0, failed: [], router: { attempted: true, chatReady: true } };
    return {};
  });
  const listen = vi.fn(async (_n: string, cb: (ev: unknown) => void) => {
    nghe = cb;
    return () => undefined;
  });
  (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke }, event: { listen }, window: {} };
  vi.resetModules();
  // @ts-expect-error — tệp script tĩnh JS thuần trong public/setup.js
  await import('../../public/setup.js');
  await flush();
  return { lenh };
}
const THAY = [{ dest: 'm/a.onnx', bytes: 1024 ** 2, place: 'Tải xuống', path: 'C:\\Users\\<b>\\Downloads\\x' }];

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI__;
});

describe('tìm mô hình có sẵn trên máy', () => {
  it('chỉ tìm khi người dùng bấm, và chưa chép gì khi mới tìm', async () => {
    const { lenh } = await mount({ found: THAY });
    expect(el('tim-san').hidden).toBe(false);
    expect(lenh).not.toContain('setup:find_local');
    el('tim-san').click();
    await flush();
    expect(lenh).toContain('setup:find_local');
    expect(lenh).not.toContain('setup:use_local');
    expect(el('may-nay-chu').textContent).toContain('1/2 tệp còn thiếu');
    expect(el('may-nay-ds').textContent).toContain('a.onnx');
    expect(el('may-nay-ds').querySelector('b')).toBeNull();
    expect(el('dung-san').hidden).toBe(false);
  });

  it('không thấy gì thì nói rõ đã tìm ở đâu và không có nút dùng', async () => {
    await mount({});
    el('tim-san').click();
    await flush();
    expect(el('may-nay-chu').textContent).toContain('Không thấy tệp nào');
    expect(el('may-nay-chu').textContent).toContain('Ollama');
    expect(el('dung-san').hidden).toBe(true);
  });

  it('chép một phần: báo tệp bị từ chối, không tự tải phần còn lại', async () => {
    const { lenh } = await mount({
      found: THAY, sau: [true, false],
      use: async () => {
        expect(el('tiendo').textContent).toContain('Đang chép [1/1]');
        expect(el('huy').hidden).toBe(false);
        expect(el<HTMLButtonElement>('tai').disabled).toBe(true);
        return { copied: ['m/a.onnx'], failed: ['m/b.onnx: sai mã'], cancelled: false };
      },
    });
    el('tim-san').click();
    await flush();
    el('dung-san').click();
    await flush();
    expect(el('may-nay-chu').textContent).toContain('Đã dùng lại 1 tệp');
    expect(el('may-nay-chu').textContent).toContain('1 tệp không dùng được');
    expect(el('huy').hidden).toBe(true);
    expect(el<HTMLButtonElement>('tai').disabled).toBe(false);
    expect(lenh).not.toContain('setup:fetch');
  });

  it('chép đủ thì nạp mô hình luôn; lỗi thì hiện lỗi và mở khoá nút', async () => {
    const a = await mount({ found: THAY, sau: [true, true], use: async () => ({ copied: ['m/a.onnx', 'm/b.onnx'], failed: [], cancelled: false }) });
    el('tim-san').click();
    await flush();
    el('dung-san').click();
    await flush();
    expect(a.lenh).toContain('setup:fetch');

    await mount({ found: THAY, use: async () => { throw new Error('hết chỗ'); } });
    el('tim-san').click();
    await flush();
    el('dung-san').click();
    await flush();
    expect(el('may-nay-chu').textContent).toContain('hết chỗ');
    expect(el<HTMLButtonElement>('tim-san').disabled).toBe(false);
  });
});
