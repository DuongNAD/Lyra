import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as THREE from 'three';
import {
  applyAvatarTexturePolicy,
  resolveClampedAnisotropy,
  type WebGLRendererLike,
} from '../../src/utils/avatarTexturePolicy';
import {
  CUP_DESKTOP_TEXTURE_ANISOTROPY,
  CUP_PI_TEXTURE_ANISOTROPY,
  DEFAULT_AVATAR_RENDER_PROFILE,
  PI_AVATAR_RENDER_PROFILE,
} from '../../src/cup/cupRenderProfile';

function makeRenderer(maxAnisotropy: number): WebGLRendererLike {
  return {
    capabilities: {
      getMaxAnisotropy: () => maxAnisotropy,
    },
  };
}

function makeFakeTexture(overrides: Record<string, unknown> = {}) {
  return {
    isTexture: true,
    generateMipmaps: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    anisotropy: 1,
    needsUpdate: false,
    ...overrides,
  };
}

function makeFakeRoot(materials: Array<Record<string, unknown> | Array<Record<string, unknown>>>) {
  const root = new THREE.Group();
  for (const mat of materials) {
    const mesh = new THREE.Mesh();
    (mesh as unknown as { material: unknown }).material = mat;
    root.add(mesh);
  }
  return root;
}

describe('KA7 avatarTexturePolicy — mipmap & lọc dị hướng theo hồ sơ Pi/Desktop', () => {
  it('resolveClampedAnisotropy kẹp chặt vào giới hạn GPU và rơi về 1 khi thiếu capabilities hoặc tham số lỗi', () => {
    expect(resolveClampedAnisotropy(8, makeRenderer(16))).toBe(8);
    expect(resolveClampedAnisotropy(4, makeRenderer(16))).toBe(4);
    expect(resolveClampedAnisotropy(8, makeRenderer(4))).toBe(4);
    expect(resolveClampedAnisotropy(4, makeRenderer(2))).toBe(2);
    expect(resolveClampedAnisotropy(8, makeRenderer(1))).toBe(1);
    expect(resolveClampedAnisotropy(8, null)).toBe(1);
    expect(resolveClampedAnisotropy(8, undefined)).toBe(1);
    expect(resolveClampedAnisotropy(8, {})).toBe(1);
    expect(resolveClampedAnisotropy(0, makeRenderer(16))).toBe(1);
    expect(resolveClampedAnisotropy(-4, makeRenderer(16))).toBe(1);
    expect(resolveClampedAnisotropy(Number.NaN, makeRenderer(16))).toBe(1);
    expect(resolveClampedAnisotropy(8, makeRenderer(Number.NaN))).toBe(1);
  });

  it('thấy texture nằm trong uniforms của ShaderMaterial (MToon three-vrm: map là getter trên prototype)', () => {
    const map = makeFakeTexture();
    const shade = makeFakeTexture();
    class MToonLike {
      uniforms = {
        map: { value: map },
        shadeMultiplyTexture: { value: shade },
        rimMultiplyTexture: { value: null },
        litFactor: { value: { r: 1, g: 1, b: 1 } },
      };
      get map() {
        return this.uniforms.map.value;
      }
    }
    const root = makeFakeRoot([new MToonLike() as unknown as Record<string, unknown>]);

    const stats = applyAvatarTexturePolicy(root, makeRenderer(16), DEFAULT_AVATAR_RENDER_PROFILE);

    expect(stats.inspectedTextures).toBe(2);
    expect(stats.updatedTextures).toBe(2);
    for (const tex of [map, shade]) {
      expect(tex.minFilter).toBe(THREE.LinearMipmapLinearFilter);
      expect(tex.generateMipmaps).toBe(true);
      expect(tex.anisotropy).toBe(CUP_DESKTOP_TEXTURE_ANISOTROPY);
      expect(tex.needsUpdate).toBe(true);
    }
  });

  it('áp đúng mipmap trilinear + anisotropy=8 cho hồ sơ desktop và anisotropy=4 cho hồ sơ pi trên đủ khe PBR & MToon', () => {
    const sharedAlbedo = makeFakeTexture();
    const normalMap = makeFakeTexture();
    const roughnessMap = makeFakeTexture();
    const shadeTex = makeFakeTexture();
    const rimTex = makeFakeTexture();
    const matcapTex = makeFakeTexture();

    const pbrMat = {
      map: sharedAlbedo,
      normalMap,
      roughnessMap,
    };
    const mtoonMat = {
      map: sharedAlbedo, // Dùng chung texture để kiểm chống lặp (dedup)
      shadeMultiplyTexture: shadeTex,
      rimMultiplyTexture: rimTex,
      matcapTexture: matcapTex,
    };
    const root = makeFakeRoot([pbrMat, [mtoonMat]]);

    const desktopStats = applyAvatarTexturePolicy(
      root,
      makeRenderer(16),
      DEFAULT_AVATAR_RENDER_PROFILE
    );

    expect(desktopStats).toEqual({
      inspectedTextures: 6,
      updatedTextures: 6,
      skippedTextures: 0,
      appliedAnisotropy: CUP_DESKTOP_TEXTURE_ANISOTROPY,
      maxAnisotropy: 16,
      mipmapsEnabled: true,
    });

    for (const tex of [sharedAlbedo, normalMap, roughnessMap, shadeTex, rimTex, matcapTex]) {
      expect(tex.generateMipmaps).toBe(true);
      expect(tex.minFilter).toBe(THREE.LinearMipmapLinearFilter);
      expect(tex.magFilter).toBe(THREE.LinearFilter);
      expect(tex.anisotropy).toBe(8);
      expect(tex.needsUpdate).toBe(true);
    }

    // Lần gọi lặp cùng cấu hình phải idempotent (0 texture phải upload lại)
    for (const tex of [sharedAlbedo, normalMap, roughnessMap, shadeTex, rimTex, matcapTex]) {
      tex.needsUpdate = false;
    }
    const repeatStats = applyAvatarTexturePolicy(
      root,
      makeRenderer(16),
      DEFAULT_AVATAR_RENDER_PROFILE
    );
    expect(repeatStats.updatedTextures).toBe(0);
    expect(sharedAlbedo.needsUpdate).toBe(false);

    // Chuyển sang hồ sơ Pi: hạ anisotropy xuống 4, vẫn giữ mipmap trilinear
    const piStats = applyAvatarTexturePolicy(root, makeRenderer(16), PI_AVATAR_RENDER_PROFILE);
    expect(piStats.appliedAnisotropy).toBe(CUP_PI_TEXTURE_ANISOTROPY);
    expect(piStats.updatedTextures).toBe(6);
    expect(sharedAlbedo.anisotropy).toBe(4);
    expect(sharedAlbedo.generateMipmaps).toBe(true);
    expect(sharedAlbedo.minFilter).toBe(THREE.LinearMipmapLinearFilter);
    expect(sharedAlbedo.needsUpdate).toBe(true);
  });

  it('hỗ trợ tắt mipmap (textureMipmaps=false) và kẹp anisotropy theo phần cứng GPU yếu', () => {
    const tex = makeFakeTexture({
      generateMipmaps: true,
      minFilter: THREE.LinearMipmapLinearFilter,
      anisotropy: 8,
    });
    const root = makeFakeRoot([{ map: tex }]);

    const stats = applyAvatarTexturePolicy(root, makeRenderer(2), {
      textureMipmaps: false,
      textureAnisotropy: 8,
    });

    expect(stats.mipmapsEnabled).toBe(false);
    expect(stats.appliedAnisotropy).toBe(2);
    expect(stats.maxAnisotropy).toBe(2);
    expect(stats.updatedTextures).toBe(1);
    expect(tex.generateMipmaps).toBe(false);
    expect(tex.minFilter).toBe(THREE.LinearFilter);
    expect(tex.magFilter).toBe(THREE.LinearFilter);
    expect(tex.anisotropy).toBe(2);
    expect(tex.needsUpdate).toBe(true);
  });

  it('bỏ qua an toàn envMap, Cube/Video/Depth/RenderTarget và không ép generateMipmaps lên CompressedTexture hay DataTexture', () => {
    const envMap = makeFakeTexture();
    const cubeTex = makeFakeTexture({ isCubeTexture: true });
    const videoTex = makeFakeTexture({ isVideoTexture: true });
    const depthTex = makeFakeTexture({ isDepthTexture: true });
    const rtTex = makeFakeTexture({ isRenderTargetTexture: true });

    const compressedWithMips = makeFakeTexture({
      isCompressedTexture: true,
      generateMipmaps: false,
      mipmaps: [{ width: 1024 }, { width: 512 }, { width: 256 }],
    });
    const compressedNoMips = makeFakeTexture({
      isCompressedTexture: true,
      generateMipmaps: false,
      mipmaps: [{ width: 1024 }],
    });
    const nearestLutDataTex = makeFakeTexture({
      isDataTexture: true,
      generateMipmaps: false,
      minFilter: THREE.NearestFilter,
    });
    const linearDataTex = makeFakeTexture({
      isDataTexture: true,
      generateMipmaps: false,
      minFilter: THREE.LinearFilter,
    });

    const root = makeFakeRoot([
      {
        envMap,
        map: compressedWithMips,
        normalMap: compressedNoMips,
        aoMap: cubeTex,
        emissiveMap: videoTex,
        bumpMap: depthTex,
        alphaMap: rtTex,
        roughnessMap: nearestLutDataTex,
        metalnessMap: linearDataTex,
      },
    ]);

    const stats = applyAvatarTexturePolicy(root, makeRenderer(16), PI_AVATAR_RENDER_PROFILE);

    expect(stats.inspectedTextures).toBe(9);
    // envMap + cube + video + depth + rt + nearestLutDataTex = 6 skipped
    expect(stats.skippedTextures).toBe(6);
    // compressedWithMips + compressedNoMips + linearDataTex = 3 updated
    expect(stats.updatedTextures).toBe(3);

    // Không chạm envMap/cube/video/depth/rt/nearest LUT
    expect(envMap.anisotropy).toBe(1);
    expect(envMap.needsUpdate).toBe(false);
    expect(cubeTex.needsUpdate).toBe(false);
    expect(videoTex.needsUpdate).toBe(false);
    expect(depthTex.needsUpdate).toBe(false);
    expect(rtTex.needsUpdate).toBe(false);
    expect(nearestLutDataTex.minFilter).toBe(THREE.NearestFilter);
    expect(nearestLutDataTex.anisotropy).toBe(1);
    expect(nearestLutDataTex.needsUpdate).toBe(false);

    // CompressedTexture không bao giờ bị ép generateMipmaps=true
    expect(compressedWithMips.generateMipmaps).toBe(false);
    expect(compressedWithMips.minFilter).toBe(THREE.LinearMipmapLinearFilter);
    expect(compressedWithMips.anisotropy).toBe(4);

    expect(compressedNoMips.generateMipmaps).toBe(false);
    expect(compressedNoMips.minFilter).toBe(THREE.LinearFilter);
    expect(compressedNoMips.anisotropy).toBe(4);

    // DataTexture tuyến tính chỉ nhận anisotropy, không bị ép generateMipmaps=true
    expect(linearDataTex.generateMipmaps).toBe(false);
    expect(linearDataTex.anisotropy).toBe(4);
    expect(linearDataTex.needsUpdate).toBe(true);
  });

  it('xử lý an toàn khi root là null/undefined', () => {
    const stats = applyAvatarTexturePolicy(null, makeRenderer(8), PI_AVATAR_RENDER_PROFILE);
    expect(stats).toEqual({
      inspectedTextures: 0,
      updatedTextures: 0,
      skippedTextures: 0,
      appliedAnisotropy: 4,
      maxAnisotropy: 8,
      mipmapsEnabled: true,
    });
  });

  it('đã nối dây vào CẢ HAI đường dựng hình (avatarWorker.ts và use3DModel.ts)', () => {
    const uiRoot = resolve(__dirname, '../..');
    const workerSrc = readFileSync(resolve(uiRoot, 'src/workers/avatarWorker.ts'), 'utf8');
    const mainSrc = readFileSync(resolve(uiRoot, 'src/composables/use3DModel.ts'), 'utf8');

    expect(workerSrc).toContain("from '../utils/avatarTexturePolicy'");
    expect(workerSrc).toContain(
      'applyAvatarTexturePolicy(loadedVRM.scene, renderer, activeRenderProfile)'
    );

    expect(mainSrc).toContain("from '../utils/avatarTexturePolicy'");
    expect(mainSrc).toContain('applyAvatarTexturePolicy(loadedVRM.scene, renderer, activeProfile)');
  });
});
