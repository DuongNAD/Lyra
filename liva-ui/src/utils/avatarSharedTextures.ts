/**
 * Các bộ đồ của một nhân vật là những tệp VRM trọn vẹn nhưng ảnh tóc, mặt, phụ kiện giống hệt nhau từng byte.
 * Cho bộ mới dùng lại ảnh đã có trên chip đồ hoạ thì khỏi đẩy lên lần nữa: trên Pi mỗi ảnh 2048 giữ luồng vẽ
 * khoảng 60 ms. Dọn bộ cũ không làm mất ảnh, vì three đếm số texture đang dùng mỗi `Source`.
 */
import type * as THREE from 'three';
import { texturesOf } from './avatarOutfitScan';

interface GltfWithParser {
  readonly scene: THREE.Object3D;
  readonly parser?: {
    readonly json?: { textures?: { source?: number }[]; images?: { bufferView?: number }[] };
    readonly associations?: Map<unknown, { textures?: number } | undefined>;
    getDependency(type: 'bufferView', index: number): Promise<ArrayBuffer>;
  };
}

/** Ảnh đang có trên chip đồ hoạ, theo mã băm của tệp ảnh. */
export type SharedImages = ReadonlyMap<string, THREE.Source>;

async function hashOf(bytes: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Trỏ các texture của `gltf` vào ảnh cùng nội dung trong `known`; trả về ảnh của chính `gltf` để lượt sau dùng.
 * Gọi sau `applyAvatarTexturePolicy`: hàm đó đặt `needsUpdate`, đặt trên ảnh dùng chung thì ảnh bị đẩy lên lại.
 * Nhân vật đã vẽ rồi thì bỏ `known`, chỉ ghi nhớ: đổi `source` lúc đó làm three đếm sai khi dọn.
 */
export async function shareImages(gltf: GltfWithParser, known?: SharedImages): Promise<SharedImages> {
  const own = new Map<string, THREE.Source>();
  const { parser } = gltf;
  if (!parser?.json || !globalThis.crypto?.subtle) return own;
  const hashes = new Map<number, Promise<string>>();
  for (const texture of texturesOf(gltf.scene)) {
    const image = parser.json.textures?.[parser.associations?.get(texture)?.textures ?? -1]?.source;
    const view = parser.json.images?.[image ?? -1]?.bufferView;
    if (view === undefined) continue;
    let pending = hashes.get(view);
    if (!pending) {
      pending = parser.getDependency('bufferView', view).then(hashOf);
      hashes.set(view, pending);
    }
    const hash = await pending;
    const source = own.get(hash) ?? known?.get(hash) ?? texture.source;
    own.set(hash, source);
    if (known) texture.source = source;
  }
  return own;
}
