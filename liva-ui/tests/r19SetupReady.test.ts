/**
 * r19SetupReady.test.ts — màn Chuẩn bị lần đầu không được báo sẵn sàng khi chưa chắc.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HTML = fs.readFileSync(path.resolve(__dirname, '../public/setup.html'), 'utf-8');
const BODY = HTML.match(/<body[^>]*>([\s\S]*?)<\/body>/i)![1].replace(/<script[\s\S]*?<\/script>/gi, '');

type Kq = Record<string, unknown>;
interface Opts {
  missing?: boolean;
  status?: Kq;
  fetch?: (emit: (data: Kq) => void) => Promise<Kq>;
  listen?: () => Promise<never>;
  openDashboard?: () => Promise<unknown>;
}

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};
const el = (id: string) => document.getElementById(id) as HTMLElement;
const text = (id: string) => el(id).textContent ?? '';
const button = (id: string) => el(id) as HTMLButtonElement;
const bar = () => (el('thanh') as HTMLProgressElement).value;

async function mount(opts: Opts = {}) {
  document.body.innerHTML = BODY;
  const close = vi.fn().mockResolvedValue(undefined);
  let handler: (ev: unknown) => void = () => {};
  const emit = (data: Kq) => handler({ payload: { data } });
  const listen =
    opts.listen ??
    (async (_name: string, cb: (ev: unknown) => void) => {
      handler = cb;
      return () => {};
    });
  const invoke = vi.fn(async (cmd: string, args?: Kq) => {
    if (cmd === 'open_dashboard') return opts.openDashboard?.();
    if (cmd === 'native_ipc_call_stream') return opts.fetch!(emit);
    if (args?.command === 'setup:status') {
      return {
        profile: 'minimal',
        blocking: Boolean(opts.missing),
        profiles: [],
        groups: [],
        missing: opts.missing
          ? [{ group: 'chat', dest: 'a.gguf', bytes: 1000, downloadable: true }]
          : [],
        ...opts.status,
      };
    }
    return {};
  });
  (window as unknown as Kq).__TAURI__ = {
    core: { invoke },
    event: { listen },
    window: { getCurrentWindow: () => ({ close }) },
  };
  vi.resetModules();
  // @ts-expect-error — tệp script tĩnh JS thuần trong public/setup.js
  await import('../public/setup.js');
  await flush();
  return { invoke, close };
}

const download = async () => {
  button('tai').disabled = false;
  button('tai').click();
  await flush();
};

const progress = { progress: { overall_downloaded: 30, overall_total: 100, index: 1, total_files: 2, dest: 'a.gguf' } };
const done = (router: Kq, extra: Kq = {}) => async () => ({ cancelled: false, failed: [], router, ...extra });

beforeEach(() => {
  document.body.innerHTML = '';
});
afterEach(() => {
  delete (window as unknown as Kq).__TAURI__;
  delete (window as unknown as Kq).__LIVA_SETUP__;
});

describe('R19 — trạng thái sẵn sàng', () => {
  it('đủ tệp nhưng chưa biết model đã nạp: không nhận là sẵn sàng', async () => {
    await mount();
    expect(text('mota')).toContain('Đã tải đủ mô hình');
    expect(text('mota')).toContain('chưa biết');
    expect(text('mota')).not.toContain('sẵn sàng');
  });

  it('đang nạp rồi chatReady=true: báo đang nạp, sau đó mới báo sẵn sàng và 100%', async () => {
    let xong: (v: Kq) => void = () => {};
    await mount({
      fetch: (emit) => {
        emit({ phase: 'loading_router' });
        return new Promise((r) => {
          xong = r;
        });
      },
    });
    await download();
    expect(text('mota')).toContain('Đang nạp mô hình');
    expect(text('mota')).not.toContain('sẵn sàng');
    xong({ cancelled: false, failed: [], router: { attempted: true, loaded: true, chatReady: true } });
    await flush();
    expect(text('mota')).toContain('sẵn sàng trò chuyện');
    expect(bar()).toBe(100);
  });

  it('chatReady=false sau khi tải: hiện lý do, không báo sẵn sàng', async () => {
    await mount({
      fetch: done({ attempted: true, loaded: false, chatReady: false, reason: 'không nạp được <b>x.gguf</b>' }),
    });
    await download();
    expect(text('mota')).toContain('chưa nạp được mô hình trò chuyện: không nạp được <b>x.gguf</b>');
    expect(text('mota')).not.toContain('sẵn sàng');
    expect(el('mota').querySelector('b')).toBeNull();
  });
});

describe('R19 — giọng nói sau khi tải', () => {
  const router = { attempted: true, loaded: true, chatReady: true };

  it.each([
    ['nạp được Trúc Ly', { ready: true, name: 'Trúc Ly' }, 'Giọng đọc: Trúc Ly.'],
    ['chỉ có Piper', { ready: true, name: 'Piper' }, 'Giọng đọc: giọng tiêu chuẩn.'],
    ['chưa nạp được', { ready: false, name: null, reason: 'x' }, 'Chưa nạp được giọng đọc'],
  ])('%s', async (_ten, voice, cau) => {
    await mount({ fetch: done(router, { voice }) });
    await download();
    expect(text('mota')).toContain('sẵn sàng trò chuyện');
    expect(text('mota')).toContain(cau);
  });

  it('bộ nhớ dài hạn vừa tải: nói rõ sẽ bật từ lần mở sau', async () => {
    await mount({ fetch: done(router, { memoryNeedsRestart: true }) });
    await download();
    expect(text('mota')).toContain('Bộ nhớ dài hạn sẽ bật từ lần mở Lyra sau.');
  });

  it('lõi cũ không gửi trạng thái giọng: không nhắc tới', async () => {
    await mount({ fetch: done(router) });
    await download();
    expect(text('mota')).not.toContain('iọng đọc');
    expect(text('mota')).not.toContain('Bộ nhớ dài hạn');
  });

  it('mô tả gói: Trúc Ly thuộc gói Cơ bản, gói Gọn thì không', async () => {
    const goi = (id: string) => ({ id, totalBytes: 1, missingBytes: 0, missingDownloadableFiles: 0, downloadableFiles: 1, manualFiles: 0 });
    await mount({ status: { profiles: ['minimal', 'gọn', 'full'].map(goi) } });
    const ten = [...document.querySelectorAll('.profile-title')].map((e) => e.textContent ?? '');
    expect(ten[0]).toMatch(/^Cơ bản — .*nói bằng giọng Trúc Ly/);
    expect(ten[1]).toMatch(/^Gọn — .*không tải giọng Trúc Ly/);
    expect(ten[2]).toMatch(/^Đầy đủ — gói Cơ bản, thêm/);
  });
});

describe('R19 — tải lỗi và huỷ', () => {
  it('không đăng ký được listener: mở lại các nút và báo lỗi', async () => {
    await mount({ missing: true, listen: () => Promise.reject(new Error('cấm listen')) });
    await download();
    expect(text('mota')).toContain('cấm listen');
    expect(button('tai').disabled).toBe(false);
    expect(button('chon-thu-muc').disabled).toBe(false);
    expect(el('huy').hidden).toBe(true);
    expect(bar()).toBe(0);
  });

  it('huỷ: giữ tiến độ thật và câu báo huỷ sau khi làm mới', async () => {
    await mount({
      missing: true,
      fetch: async (emit) => {
        emit(progress);
        return { cancelled: true, failed: [], router: { attempted: false, chatReady: false } };
      },
    });
    await download();
    expect(bar()).toBe(30);
    expect(text('mota')).toContain('Đã huỷ tải');
    expect(button('tai').disabled).toBe(false);
  });

  it('lỗi tải ném ra: giữ tiến độ và thông báo lỗi', async () => {
    await mount({
      missing: true,
      fetch: async (emit) => {
        emit(progress);
        throw new Error('mất mạng');
      },
    });
    await download();
    expect(bar()).toBe(30);
    expect(text('mota')).toContain('Tải hỏng');
    expect(text('mota')).toContain('mất mạng');
  });

  it('có tệp hỏng: giữ tiến độ, câu kết và danh sách tệp', async () => {
    await mount({
      missing: true,
      fetch: async (emit) => {
        emit(progress);
        return { cancelled: false, failed: ['a.gguf: HTTP 500'] };
      },
    });
    await download();
    expect(bar()).toBe(30);
    expect(text('mota')).toContain('1 file tải hỏng');
    expect(text('tiendo')).toContain('HTTP 500');
  });
});

describe('R19 — nút bỏ qua', () => {
  it('mở Dashboard lỗi: giữ cửa sổ và hiện lỗi', async () => {
    const { close } = await mount({ openDashboard: () => Promise.reject(new Error('không có cửa sổ')) });
    button('bo').click();
    await flush();
    expect(close).not.toHaveBeenCalled();
    expect(el('thongbao-thumuc').hidden).toBe(false);
    expect(text('thongbao-thumuc')).toContain('không có cửa sổ');
  });

  it('mở Dashboard được: đóng cửa sổ', async () => {
    const { close } = await mount();
    button('bo').click();
    await flush();
    expect(close).toHaveBeenCalledTimes(1);
  });
});

const PIPER = { key: 'tts-vi', name: 'Piper', ready: false, required: false, broken: '' };

describe('R19 — espeak-ng', () => {
  it('gói không có giọng Piper: thiếu espeak-ng không phải là lỗi', async () => {
    await mount({ status: { espeakFound: false } });
    expect(el('canhbao-espeak').hidden).toBe(true);
  });

  it('thiếu: hiện cách cài trên Windows, không khoá việc tải/chat', async () => {
    await mount({ missing: true, status: { espeakFound: false, groups: [PIPER] } });
    expect(el('canhbao-espeak').hidden).toBe(false);
    expect(text('canhbao-espeak')).toContain('winget install');
    expect(button('tai').disabled).toBe(false);
    expect(button('bo').disabled).toBe(false);
  });

  it.each([
    ['có espeak-ng', { espeakFound: true, groups: [PIPER] }],
    ['lõi cũ không gửi trường', { groups: [PIPER] }],
  ])('%s: không cảnh báo', async (_ten, status) => {
    await mount({ status });
    expect(el('canhbao-espeak').hidden).toBe(true);
  });
});
