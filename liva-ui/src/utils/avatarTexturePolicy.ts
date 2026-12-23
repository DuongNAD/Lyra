/**
 * avatarTexturePolicy.ts — Chính sách mipmap & lọc dị hướng theo hồ sơ cho ảnh VRM (KA7)
 * =======================================================================================
 * Áp thống nhất trên CẢ HAI đường dựng hình (`avatarWorker.ts` OffscreenCanvas Worker và
 * `use3DModel.ts` luồng chính) ngay sau khi nạp mô hình:
 * - Bật mipmap trilinear (`generateMipmaps = true`, `LinearMipmapLinearFilter`, `LinearFilter`)
 *   giúp triệt hiện tượng nhấp nháy/răng cưa texture và tăng cục bộ bộ nhớ đệm texel;
 * - Bật lọc dị hướng (anisotropic filtering) theo hồ sơ:
 *   - Hồ sơ `default` (máy bàn): `8` (đo A/B trên PC đạt độ nét bằng 16× trên góc nhìn chân dung);
 *   - Hồ sơ `pi` (Raspberry Pi 5 V3D 7.1): `4` (giữ 97–98 % độ nét góc xiên với nửa số tap);
 *   - Luôn kẹp an toàn vào `[1, renderer.capabilities.getMaxAnisotropy()]` để không bao giờ vượt
 *     giới hạn phần cứng WebGL hoặc văng lỗi khi driver không mở `EXT_texture_filter_anisotropic`.
 * - Chừa an toàn các texture không thuộc ảnh 2D thông thường (`envMap`, CubeTexture, DepthTexture,
 *   Framebuffer/RenderTargetTexture, VideoTexture, CompressedTexture và DataTexture).
 */

import * as THREE from 'three';
import type { AvatarRenderProfileConfig } from '../cup/cupRenderProfile';

const FALLBACK_LINEAR_FILTER = 1006;
const FALLBACK_LINEAR_MIPMAP_LINEAR_FILTER = 1008;

export type TexturePolicyProfile = Pick<
  AvatarRenderProfileConfig,
  'textureMipmaps' | 'textureAnisotropy'
>;

export interface WebGLCapabilitiesLike {
  getMaxAnisotropy?: () => number;
}

export interface WebGLRendererLike {
  capabilities?: WebGLCapabilitiesLike;
}

export interface AvatarTexturePolicyStats {
  /** Tổng số đối tượng `Texture` duy nhất tìm thấy trên các vật liệu của mô hình. */
  inspectedTextures: number;
  /** Số texture đã thay đổi ít nhất một thuộc tính lọc và đánh dấu `needsUpdate = true`. */
  updatedTextures: number;
  /** Số texture bỏ qua (vd. `envMap`, Cube/Video/Depth/RenderTargetTexture). */
  skippedTextures: number;
  /** Mức anisotropy thực tế đã áp sau khi kẹp vào phần cứng. */
  appliedAnisotropy: number;
  /** Giới hạn `maxAnisotropy` đọc được từ `renderer.capabilities` (rơi về 1 nếu không có). */
  maxAnisotropy: number;
  /** Cờ bật/tắt mipmap từ hồ sơ. */
  mipmapsEnabled: boolean;
}

interface TextureLike {
  isTexture?: boolean;
  isCubeTexture?: boolean;
  isDepthTexture?: boolean;
  isFramebufferTexture?: boolean;
  isRenderTargetTexture?: boolean;
  isVideoTexture?: boolean;
  isCompressedTexture?: boolean;
  isDataTexture?: boolean;
  mipmaps?: unknown[];
  generateMipmaps?: boolean;
  minFilter?: number;
  magFilter?: number;
  anisotropy?: number;
  needsUpdate?: boolean;
}

function readMaxAnisotropy(renderer: WebGLRendererLike | null | undefined): number {
  const raw = renderer?.capabilities?.getMaxAnisotropy?.();
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 1) {
    return 1;
  }
  return Math.max(1, Math.floor(raw));
}

/**
 * Kẹp mức lọc dị hướng yêu cầu vào đoạn hợp lệ `[1, maxAnisotropy]` của GPU hiện tại.
 * Giá trị `NaN`, `<= 1` hoặc khi thiếu `capabilities` luôn rơi an toàn về `1`.
 */
export function resolveClampedAnisotropy(
  requested: number,
  renderer: WebGLRendererLike | null | undefined
): number {
  const maxAniso = readMaxAnisotropy(renderer);
  if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 1) {
    return 1;
  }
  return Math.max(1, Math.min(Math.floor(requested), maxAniso));
}

function isTextureObject(value: unknown): value is TextureLike {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as TextureLike).isTexture === true
  );
}

/**
 * Liệt kê các khe có thể chứa texture của một vật liệu. `MToonMaterial` của three-vrm là `ShaderMaterial`:
 * `map`, `shadeMultiplyTexture`… là getter trên prototype nên `Object.entries` không thấy, texture thật
 * nằm ở `material.uniforms.<khe>.value`.
 */
function textureSlots(mat: Record<string, unknown>): Array<[string, unknown]> {
  const slots = Object.entries(mat);
  const uniforms = mat.uniforms;
  if (uniforms && typeof uniforms === 'object') {
    for (const [name, uniform] of Object.entries(uniforms as Record<string, unknown>)) {
      if (uniform && typeof uniform === 'object') {
        slots.push([name, (uniform as { value?: unknown }).value]);
      }
    }
  }
  return slots;
}

function shouldSkipTexture(slotName: string, tex: TextureLike): boolean {
  if (slotName === 'envMap') return true;
  if (
    tex.isCubeTexture ||
    tex.isDepthTexture ||
    tex.isFramebufferTexture ||
    tex.isRenderTargetTexture ||
    tex.isVideoTexture
  ) {
    return true;
  }
  return false;
}

/**
 * Duyệt mọi vật liệu (PBR `MeshStandardMaterial`, `MToonMaterial`, `MeshBasicMaterial`, …)
 * trong cây `root` và áp chính sách mipmap + lọc dị hướng theo `profile`.
 */
export function applyAvatarTexturePolicy(
  root: THREE.Object3D | null | undefined,
  renderer: WebGLRendererLike | null | undefined,
  profile: TexturePolicyProfile
): AvatarTexturePolicyStats {
  const maxAnisotropy = readMaxAnisotropy(renderer);
  const appliedAnisotropy = resolveClampedAnisotropy(profile.textureAnisotropy, renderer);
  const mipmapsEnabled = Boolean(profile.textureMipmaps);

  const linearFilter =
    typeof THREE.LinearFilter === 'number' ? THREE.LinearFilter : FALLBACK_LINEAR_FILTER;
  const trilinearFilter =
    typeof THREE.LinearMipmapLinearFilter === 'number'
      ? THREE.LinearMipmapLinearFilter
      : FALLBACK_LINEAR_MIPMAP_LINEAR_FILTER;

  const stats: AvatarTexturePolicyStats = {
    inspectedTextures: 0,
    updatedTextures: 0,
    skippedTextures: 0,
    appliedAnisotropy,
    maxAnisotropy,
    mipmapsEnabled,
  };

  if (!root || typeof root.traverse !== 'function') {
    return stats;
  }

  const seen = new Set<TextureLike>();

  root.traverse((object) => {
    const mesh = object as THREE.Object3D & {
      material?: unknown;
    };
    if (!mesh.material) return;

    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of materials) {
      if (!mat || typeof mat !== 'object') continue;

      for (const [slotName, value] of textureSlots(mat as Record<string, unknown>)) {
        if (!isTextureObject(value)) continue;
        if (seen.has(value)) continue;
        seen.add(value);
        stats.inspectedTextures += 1;

        if (shouldSkipTexture(slotName, value)) {
          stats.skippedTextures += 1;
          continue;
        }

        let changed = false;

        if (value.isCompressedTexture) {
          // Ảnh nén GPU (vd. KTX2 sau này): WebGL không chạy `gl.generateMipmap` tự động.
          // Chỉ dùng trilinear khi tệp nén đã chứa sẵn chuỗi mipmap (> 1 cấp), vẫn áp anisotropy.
          const hasBakedMipmaps = Array.isArray(value.mipmaps) && value.mipmaps.length > 1;
          const targetMin = mipmapsEnabled && hasBakedMipmaps ? trilinearFilter : linearFilter;
          if (value.minFilter !== targetMin) {
            value.minFilter = targetMin;
            changed = true;
          }
          if (value.magFilter !== linearFilter) {
            value.magFilter = linearFilter;
            changed = true;
          }
          if (value.anisotropy !== appliedAnisotropy) {
            value.anisotropy = appliedAnisotropy;
            changed = true;
          }
        } else if (value.isDataTexture) {
          // DataTexture (vd. bảng tra cứu LUT/ramp): không ép đổi generateMipmaps hay NearestFilter;
          // chỉ áp anisotropy khi texture vốn đã dùng lọc tuyến tính.
          const isLinearlyFiltered =
            value.minFilter === linearFilter || value.minFilter === trilinearFilter;
          if (isLinearlyFiltered && value.anisotropy !== appliedAnisotropy) {
            value.anisotropy = appliedAnisotropy;
            changed = true;
          } else {
            stats.skippedTextures += 1;
            continue;
          }
        } else {
          // Ảnh 2D chuẩn từ VRM/glTF (albedo, normal, roughness/metalness, emissive, MToon shade/matcap/rim)
          const targetMin = mipmapsEnabled ? trilinearFilter : linearFilter;
          if (value.generateMipmaps !== mipmapsEnabled) {
            value.generateMipmaps = mipmapsEnabled;
            changed = true;
          }
          if (value.minFilter !== targetMin) {
            value.minFilter = targetMin;
            changed = true;
          }
          if (value.magFilter !== linearFilter) {
            value.magFilter = linearFilter;
            changed = true;
          }
          if (value.anisotropy !== appliedAnisotropy) {
            value.anisotropy = appliedAnisotropy;
            changed = true;
          }
        }

        if (changed) {
          value.needsUpdate = true;
          stats.updatedTextures += 1;
        }
      }
    }
  });

  return stats;
}
