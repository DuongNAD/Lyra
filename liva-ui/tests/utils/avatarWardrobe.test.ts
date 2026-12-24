import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  WARDROBE_STORAGE_KEY,
  dressModel,
  loadWardrobe,
  parseSelection,
  parseWardrobe,
  useWardrobe,
  wardrobeFor,
} from '../../src/utils/avatarWardrobe';

const bo = (id: string, tep: string, extra: Record<string, unknown> = {}) => ({
  id,
  ten: id,
  tep,
  nhan_vat: 'b',
  ...extra,
});
const doc = (...danhSachBo: unknown[]) => ({ schemaVersion: 'liva-tu-do-v1', danhSachBo });
const OUTFITS = parseWardrobe(doc(bo('trang', 'trang.vrm'), bo('den', 'den.vrm')));
const reply = (body: () => Promise<unknown>, ok = true) =>
  vi.fn().mockResolvedValue({ ok, json: body });

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

describe('avatarWardrobe', () => {
  it('JSON sai dạng thì coi như không có tủ đồ', () => {
    for (const raw of [null, 1, 'x', [], {}, { schemaVersion: 'v9', danhSachBo: [bo('a', 'a.vrm')] }, doc()]) {
      expect(parseWardrobe(raw)).toEqual([]);
    }
    expect(parseWardrobe(doc(null, 3, { id: 'a' }, bo('', 'a.vrm'), bo('b', 'b.vrm', { nhan_vat: 1 })))).toEqual([]);
  });

  it('chỉ nhận tên tệp .vrm trần', () => {
    const bad = [
      '../a.vrm', 'a/../b.vrm', 'sub/a.vrm', '/a.vrm', 'C:\\a.vrm', 'a\\b.vrm', 'https://x.test/a.vrm',
      'file:a.vrm', 'a..b.vrm', '.a.vrm', 'a.glb', 'a.vrm?x=1', '%2e%2e%2fa.vrm', '',
    ];
    expect(parseWardrobe(doc(...bad.map((tep, i) => bo(`b${i}`, tep))))).toEqual([]);
  });

  it('ảnh nhỏ xấu bị bỏ, bộ vẫn dùng được; id trùng chỉ lấy một', () => {
    const [a, b, ...rest] = parseWardrobe(
      doc(bo('a', 'a.vrm', { anh_nho: '../x.png' }), bo('b', 'b.vrm', { anh_nho: 'b.png', so_tam_giac: 5 }), bo('a', 'c.vrm')),
    );
    expect(a.anhNho).toBeUndefined();
    expect(b).toMatchObject({ anhNho: 'b.png', soTamGiac: 5 });
    expect(rest).toEqual([]);
  });

  it('thiếu tệp, HTTP lỗi, JSON hỏng hay mất mạng đều trả danh sách rỗng', async () => {
    vi.stubGlobal('fetch', reply(async () => doc(bo('a', 'a.vrm')), false));
    expect(await loadWardrobe()).toEqual([]);
    vi.stubGlobal('fetch', reply(async () => Promise.reject(new SyntaxError('<!DOCTYPE'))));
    expect(await loadWardrobe()).toEqual([]);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    expect(await loadWardrobe()).toEqual([]);
  });

  it('chỉ có tủ đồ khi nhân vật hiện tại có từ hai bộ; không đủ thì giữ nguyên model', () => {
    const other = parseWardrobe(doc(bo('trang', 'trang.vrm'), bo('x', 'x.vrm', { nhan_vat: 'khac' })));
    expect(wardrobeFor(other, {}, 'models/vrm/trang.vrm')).toBeNull();
    expect(wardrobeFor(OUTFITS, {}, 'models/vrm/la.vrm')).toBeNull();
    expect(wardrobeFor(OUTFITS, {}, 'D:/khac/trang.vrm')).toBeNull();
    const model = { filename: 'models/vrm/trang.vrm' };
    expect(dressModel(model, [], { b: 'den' })).toBe(model);
    expect(dressModel(model, OUTFITS, {})).toBe(model);
    expect(dressModel(model, OUTFITS, { b: 'mat-roi' })).toBe(model);
    expect(dressModel(model, OUTFITS, { b: 'den' })).toEqual({ filename: 'models/vrm/den.vrm' });
  });

  it('model mặc định lên bản mới mà tu-do.json còn ghi bản cũ thì vẫn có tủ đồ', () => {
    const closet = parseWardrobe(doc(bo('noel', 'lyra-noel.vrm'), bo('goc', 'bellatrix-0.2.6.vrm')));
    const model = { filename: 'models/vrm/bellatrix-0.2.7.vrm' };
    expect(wardrobeFor(closet, {}, model.filename)?.worn.id).toBe('goc');
    expect(dressModel(model, closet, { b: 'goc' })).toBe(model);
    expect(dressModel(model, closet, { b: 'noel' })).toEqual({ filename: 'models/vrm/lyra-noel.vrm' });
    // Tệp khác của Bellatrix không phải bản mặc định, nhân vật khác cũng không được nhận vơ.
    expect(wardrobeFor(closet, {}, 'models/vrm/bellatrix-bo-co-ban.vrm')).toBeNull();
    expect(wardrobeFor(closet, {}, 'models/vrm/kochab-0.2.7.vrm')).toBeNull();
  });

  it('lựa chọn hỏng trong localStorage bị bỏ', () => {
    expect(parseSelection('{hỏng')).toEqual({});
    expect(parseSelection('{"a":1,"b":"c"}')).toEqual({ b: 'c' });
  });

  it('nhớ lựa chọn, đồng bộ qua sự kiện storage, trả về bộ cũ khi nạp hỏng', async () => {
    vi.stubGlobal('fetch', reply(async () => doc(bo('trang', 'trang.vrm'), bo('den', 'den.vrm'), bo('do', 'do.vrm'))));
    const wardrobe = useWardrobe();
    await vi.waitFor(() => expect(wardrobe.outfits.value).toHaveLength(3));

    wardrobe.select('b', 'den');
    expect(useWardrobe().selection.value).toEqual({ b: 'den' });
    window.dispatchEvent(new StorageEvent('storage', { key: WARDROBE_STORAGE_KEY, newValue: '{"b":"do"}' }));
    expect(wardrobe.selection.value).toEqual({ b: 'do' });

    // Đang mặc `den`, bấm `do` thì hỏng: về `den`.
    expect(wardrobe.revert('/models/vrm/do.vrm', '/models/vrm/den.vrm', 'models/vrm/trang.vrm')?.id).toBe('do');
    expect(wardrobe.selection.value).toEqual({ b: 'den' });
    // Mở app với bộ đã lưu bị mất tệp: về tệp trong cấu hình.
    expect(wardrobe.revert('/models/vrm/den.vrm', null, 'models/vrm/trang.vrm')?.id).toBe('den');
    expect(wardrobe.selection.value).toEqual({});
    // Lỗi của model gốc hoặc model ngoài tủ đồ thì không đụng.
    expect(wardrobe.revert('/models/vrm/trang.vrm', null, 'models/vrm/trang.vrm')).toBeNull();
    expect(wardrobe.revert('/models/vrm/la.vrm', null, 'models/vrm/la.vrm')).toBeNull();
  });
});
