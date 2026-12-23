/** Màn cài: nguồn, giấy phép và lối tự tải mô hình. */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ROOT = path.resolve(__dirname, '../../..');
const doc = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const BODY = (doc('liva-ui/public/setup.html').match(/<body[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? '').replace(
  /<script[\s\S]*?<\/script>/gi,
  '',
);
const MANIFEST = JSON.parse(doc('data/models-manifest.json')) as {
  files: { group: string; profile: string; dest: string; url: string | null; bytes: number; sha256: string; license: string; license_url: string }[];
};

type Nguon = { group: string; dest: string; path: string; url: string; bytes: number; sha256: string; license: string; licenseUrl: string; present: boolean };
const nguon = (goc: string, loc: (f: (typeof MANIFEST.files)[number]) => boolean, present = false): Nguon[] =>
  MANIFEST.files.filter(loc).map((f) => ({
    ...f,
    url: f.url ?? '',
    path: goc.includes('\\') ? `${goc}\\${f.dest.replace(/\//g, '\\')}` : `${goc}/${f.dest}`,
    licenseUrl: f.license_url,
    present,
  }));

const el = (id: string) => document.getElementById(id) as HTMLElement;
const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};
type Api = { veTrangThai: () => Promise<void>; lenhTai: (s: Nguon[]) => string };

async function mount(sources: unknown, moLink: () => Promise<unknown> = async () => undefined) {
  document.body.innerHTML = BODY;
  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'plugin:opener|open_url') return moLink();
    if (args?.command === 'setup:status') {
      return { profile: 'minimal', blocking: true, profiles: [], groups: [], missing: [], sources };
    }
    return {};
  });
  (window as unknown as Record<string, unknown>).__TAURI__ = { core: { invoke }, event: {}, window: {} };
  vi.resetModules();
  // @ts-expect-error — tệp script tĩnh JS thuần trong public/setup.js
  await import('../../public/setup.js');
  await flush();
  return { invoke, api: (window as unknown as { __LIVA_SETUP__: Api }).__LIVA_SETUP__ };
}

beforeEach(() => {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(async () => undefined) } });
});
afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI__;
});

const macDinh = nguon('D:\\Lyra', (f) => f.profile === 'minimal');

describe('nguồn và giấy phép', () => {
  it('gói mặc định: mọi nhóm có link kho và link giấy phép, không có cảnh báo phi thương mại', async () => {
    await mount(macDinh);
    const dong = [...document.querySelectorAll('#nguon-list .nguon-dong')];
    expect(dong).toHaveLength(new Set(macDinh.map((f) => f.group)).size);
    for (const d of dong) expect(d.querySelectorAll('a').length).toBeGreaterThanOrEqual(2);
    expect(el('nguon-list').textContent).toContain('unsloth/gemma-4-E4B-it-qat-GGUF');
    expect(el('nguon-list').textContent).not.toContain('phi thương mại');
    expect(el('dong-y').hidden).toBe(false);
    expect(el('dong-y-phi-thuong-mai').hidden).toBe(true);
  });

  it('gói có Piper: nói rõ chỉ dùng phi thương mại', async () => {
    await mount(nguon('D:\\Lyra', (f) => f.group === 'tts-vi'));
    expect(el('nguon-list').textContent).toContain('Chỉ dùng cho mục đích phi thương mại');
    expect(el('dong-y-phi-thuong-mai').hidden).toBe(false);
  });

  it('lõi cũ không gửi danh sách: các mục mới ẩn', async () => {
    await mount(undefined);
    for (const id of ['muc-nguon', 'muc-tu-tai', 'dong-y']) expect(el(id).hidden).toBe(true);
  });

  it('bấm link: mở trình duyệt, không rời cửa sổ; mở không được thì hiện địa chỉ', async () => {
    const { invoke } = await mount(macDinh, () => Promise.reject(new Error('cấm')));
    const a = el('nguon-list').querySelector('a') as HTMLAnchorElement;
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
    a.dispatchEvent(ev);
    await flush();
    expect(ev.defaultPrevented).toBe(true);
    expect(invoke).toHaveBeenCalledWith('plugin:opener|open_url', { url: a.getAttribute('href') });
    expect(el('thongbao-thumuc').textContent).toContain(a.getAttribute('href') as string);
  });

  it('quyền mở link phủ đúng mọi nguồn và giấy phép trong danh sách', () => {
    const quyen = (JSON.parse(doc('liva-desktop/src-tauri/capabilities/setup.json')) as { permissions: unknown[] }).permissions
      .filter((p): p is { identifier: string; allow: { url: string }[] } => typeof p === 'object')
      .filter((p) => p.identifier === 'opener:allow-open-url')
      .flatMap((p) => p.allow.map((a) => a.url));
    expect(quyen.every((u) => /^https:\/\/[^/*]+\/.*\*$/.test(u))).toBe(true);
    const can = MANIFEST.files
      .filter((f) => ['minimal', 'full'].includes(f.profile) || f.group === 'tts-vi')
      .flatMap((f) => [f.url, f.license_url]);
    for (const u of can) expect(quyen.some((q) => u?.startsWith(q.slice(0, -1))), String(u)).toBe(true);
  });
});

describe('tự tải', () => {
  it('chỉ liệt kê tệp còn thiếu, kèm chỗ đặt', async () => {
    const co = macDinh.map((f, i) => ({ ...f, present: i !== 0 }));
    await mount(co);
    const dong = document.querySelectorAll('#tu-tai-list .nguon-dong');
    expect(dong).toHaveLength(1);
    expect(dong[0].querySelector('a')?.getAttribute('href')).toBe(co[0].url);
    expect(dong[0].querySelector('.cho-dat')?.textContent).toBe(co[0].path);
  });

  it('lệnh Windows: đủ tệp thiếu, đúng hash, thoát dấu nháy trong đường dẫn', async () => {
    const { api } = await mount(macDinh);
    const la = nguon("C:\\Nhà O'Brien $x", (f) => f.group === 'vad');
    const lenh = api.lenhTai([...la, ...macDinh.map((f) => ({ ...f, present: true }))]);
    expect(lenh.trim().split('\r\n')).toHaveLength(2);
    expect(lenh).toContain(`'C:\\Nhà O''Brien $x\\models\\silero_vad_v6.onnx' '${la[0].sha256}'`);
  });

  it('lệnh macOS dùng curl và shasum', async () => {
    const { api } = await mount(macDinh);
    const lenh = api.lenhTai(nguon("/Users/o'b", (f) => f.group === 'vad'));
    expect(lenh).toContain('shasum -a 256 -c');
    expect(lenh).toContain(`'/Users/o'\\''b/models/silero_vad_v6.onnx'`);
  });

  it('sao chép được; bị chặn thì hiện lệnh để tự chép', async () => {
    await mount(macDinh);
    el('chep-lenh').click();
    await flush();
    expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(1);
    expect(el('lenh-tai').hidden).toBe(true);
    vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(new Error('cấm'));
    el('chep-lenh').click();
    await flush();
    expect(el('lenh-tai').hidden).toBe(false);
    expect(el('lenh-tai').textContent).toContain(macDinh[0].sha256);
  });

  it('kiểm tra lại khi đã đủ: nhắc mở lại Lyra', async () => {
    await mount(macDinh.map((f) => ({ ...f, present: true })));
    el('kiem-lai').click();
    await flush();
    expect(el('tu-tai-ghichu').textContent).toContain('mở lại Lyra');
    expect((el('chep-lenh') as HTMLButtonElement).disabled).toBe(true);
  });
});
