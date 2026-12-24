/**
 * Tủ đồ (PA1): mỗi bộ là một tệp VRM hoàn chỉnh, đổi đồ = đổi cả tệp.
 * Danh sách nằm ở `/models/vrm/tu-do.json` (ngoài git, mẫu `tu-do.mau.json`). Thiếu hoặc hỏng = không có tủ đồ.
 * Lựa chọn lưu trong localStorage như nền dưới chân; widget nhận đổi qua sự kiện `storage`.
 */
import { getCurrentScope, onScopeDispose, shallowRef } from 'vue';
import { safeFetch } from './fetch';
import { hasOptionalAsset } from './optionalAssets';

export const WARDROBE_URL = '/models/vrm/tu-do.json';
export const WARDROBE_STORAGE_KEY = 'liva_avatar_outfit';

export interface Outfit {
  id: string;
  ten: string;
  tep: string;
  nhanVat: string;
  anhNho?: string;
  soTamGiac?: number;
  /** Tên gọi khác khi nói: "giáng sinh", "nô en". */
  tenKhac?: string[];
}

/** Nhân vật → id bộ đang mặc. */
export type OutfitSelection = Record<string, string>;

// Chỉ tên tệp trần: không thư mục, không URL.
const MODEL_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.vrm$/i;
const IMAGE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(png|jpe?g|webp)$/i;

const isFile = (value: unknown, pattern: RegExp): value is string =>
  typeof value === 'string' && pattern.test(value) && !value.includes('..');

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

export function parseWardrobe(raw: unknown): Outfit[] {
  const { schemaVersion, danhSachBo } = asRecord(raw);
  if ((schemaVersion !== 'liva-tu-do-v1' && schemaVersion !== 1) || !Array.isArray(danhSachBo)) return [];
  const seen = new Set<string>();
  return danhSachBo.flatMap((entry) => {
    const { id, ten, tep, nhan_vat: nhanVat, anh_nho: anhNho, so_tam_giac: soTamGiac, ten_khac: tenKhac } =
      asRecord(entry);
    if (!isText(id) || !isText(ten) || !isText(nhanVat) || !isFile(tep, MODEL_FILE) || seen.has(id)) return [];
    seen.add(id);
    return [{
      id,
      ten,
      tep,
      nhanVat,
      ...(isFile(anhNho, IMAGE_FILE) ? { anhNho } : {}),
      ...(typeof soTamGiac === 'number' ? { soTamGiac } : {}),
      ...(Array.isArray(tenKhac) ? { tenKhac: tenKhac.filter(isText) } : {}),
    }];
  });
}

export async function loadWardrobe(): Promise<Outfit[]> {
  if (!hasOptionalAsset(WARDROBE_URL)) return [];
  try {
    // Máy đang nặng tải thì tệp trong app cũng đọc chậm; hết giờ là mất tủ đồ cả phiên.
    const response = await safeFetch(WARDROBE_URL, undefined, 30_000);
    return response.ok ? parseWardrobe(await response.json()) : [];
  } catch {
    return [];
  }
}

const fileOf = (path: string | null | undefined): string =>
  (path ?? '').replace(/^\/?models\/vrm\//, '').toLowerCase();

/** Bộ ứng với đường dẫn model (`x.vrm` hoặc `[/]models/vrm/x.vrm`). */
export function outfitByPath(outfits: Outfit[], path: string | null | undefined): Outfit | undefined {
  const file = fileOf(path);
  return outfits.find((outfit) => outfit.tep.toLowerCase() === file);
}

const DEFAULT_MODEL_VERSION = /^bellatrix-\d[^/]*\.vrm$/i;

/**
 * Bộ gốc của model trong cấu hình. App lên bản mới thì tên tệp mặc định đổi (`bellatrix-0.2.6` thành `0.2.7`)
 * còn `tu-do.json` trên máy vẫn ghi tên cũ: vẫn là bộ đó, không được mất cả tủ đồ.
 */
function baseOutfit(outfits: Outfit[], modelPath: string | null | undefined): Outfit | undefined {
  const exact = outfitByPath(outfits, modelPath);
  if (exact || !DEFAULT_MODEL_VERSION.test(fileOf(modelPath))) return exact;
  return outfits.find((outfit) => DEFAULT_MODEL_VERSION.test(outfit.tep));
}

/** Các bộ của nhân vật đang dùng và bộ đang mặc; `null` khi không đủ hai bộ để chọn. */
export function wardrobeFor(outfits: Outfit[], selection: OutfitSelection, modelPath: string | null | undefined) {
  const base = baseOutfit(outfits, modelPath);
  if (!base) return null;
  const items = outfits.filter((outfit) => outfit.nhanVat === base.nhanVat);
  if (items.length < 2) return null;
  return { items, worn: items.find((outfit) => outfit.id === selection[base.nhanVat]) ?? base };
}

/** Thay tệp model bằng bộ đang mặc; không có gì để thay thì trả đúng đối tượng cũ. */
export function dressModel<T extends { filename?: string }>(
  model: T,
  outfits: Outfit[],
  selection: OutfitSelection,
): T {
  const worn = wardrobeFor(outfits, selection, model.filename)?.worn;
  if (!worn || worn === baseOutfit(outfits, model.filename)) return model;
  return { ...model, filename: `models/vrm/${worn.tep}` };
}

export function parseSelection(raw: string | null | undefined): OutfitSelection {
  try {
    const entries = Object.entries(asRecord(JSON.parse(raw ?? '{}')));
    return Object.fromEntries(entries.filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch {
    return {};
  }
}

function readSelection(): OutfitSelection {
  try {
    return parseSelection(globalThis.localStorage?.getItem(WARDROBE_STORAGE_KEY));
  } catch {
    return {};
  }
}

export function useWardrobe() {
  const outfits = shallowRef<Outfit[]>([]);
  const selection = shallowRef<OutfitSelection>(readSelection());
  void loadWardrobe().then((list) => {
    outfits.value = list;
  });

  const onStorage = (event: StorageEvent) => {
    if (event.key === WARDROBE_STORAGE_KEY) selection.value = parseSelection(event.newValue);
  };
  globalThis.addEventListener?.('storage', onStorage as EventListener);
  if (getCurrentScope()) {
    onScopeDispose(() => globalThis.removeEventListener?.('storage', onStorage as EventListener));
  }

  /** `id = null`: bỏ lựa chọn, về đúng tệp trong cấu hình. */
  function select(nhanVat: string, id: string | null) {
    const next = { ...selection.value };
    if (id) next[nhanVat] = id;
    else delete next[nhanVat];
    selection.value = next;
    try {
      globalThis.localStorage?.setItem(WARDROBE_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // Hết chỗ lưu hoặc chế độ riêng tư: chỉ mất phần ghi nhớ.
    }
  }

  /**
   * Bộ `failed` nạp hỏng: trả lựa chọn về bộ còn trên màn (`displayed`) và trả bộ hỏng để báo.
   * Trả `null` khi lỗi không thuộc tủ đồ (kể cả model gốc hỏng lúc chưa có gì trên màn).
   */
  function revert(failed: string, displayed: string | null, basePath: string | undefined): Outfit | null {
    const outfit = outfitByPath(outfits.value, failed);
    if (!outfit || (!displayed && outfit === outfitByPath(outfits.value, basePath))) return null;
    const kept = outfitByPath(outfits.value, displayed);
    select(outfit.nhanVat, kept?.nhanVat === outfit.nhanVat ? kept.id : null);
    return outfit;
  }

  return { outfits, selection, select, revert };
}
