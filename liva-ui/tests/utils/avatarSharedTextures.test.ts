import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { shareImages } from '../../src/utils/avatarSharedTextures';

/** Nhân vật giả: mỗi ảnh là một chuỗi byte, texture thứ i dùng ảnh thứ i. */
function character(images: string[]) {
  const scene = new THREE.Object3D();
  const textures = images.map(() => new THREE.Texture());
  for (const map of textures) scene.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ map })));
  const getDependency = vi.fn(async (_: 'bufferView', index: number) => new TextEncoder().encode(images[index]).buffer as ArrayBuffer);
  const parser = {
    json: { textures: images.map((_, source) => ({ source })), images: images.map((_, bufferView) => ({ bufferView })) },
    associations: new Map(textures.map((texture, index) => [texture, { textures: index }])),
    getDependency,
  };
  return { gltf: { scene, parser }, textures, sources: textures.map((texture) => texture.source), getDependency };
}

describe('dùng chung ảnh giữa các bộ đồ', () => {
  it('bộ mới dùng lại ảnh cùng nội dung của bộ cũ, ảnh riêng thì giữ', async () => {
    const old = character(['tóc', 'mặt', 'áo cũ']);
    const next = character(['áo mới', 'mặt', 'tóc']);
    const images = await shareImages(next.gltf, await shareImages(old.gltf));

    expect(next.textures.map((texture) => texture.source)).toEqual([next.sources[0], old.sources[1], old.sources[0]]);
    expect(next.textures[1].source).toBe(old.sources[1]);
    // Bộ thứ ba vẫn lần theo được ảnh gốc; ảnh của áo cũ thì thôi giữ.
    expect(new Set(images.values())).toEqual(new Set([next.sources[0], old.sources[1], old.sources[0]]));
  });

  it('nhân vật đã vẽ rồi thì chỉ ghi nhớ, không đổi ảnh', async () => {
    const shown = character(['mặt', 'mặt']);
    const images = await shareImages(shown.gltf);
    expect(shown.textures.map((texture) => texture.source)).toEqual(shown.sources);
    expect([...images.values()]).toEqual([shown.sources[0]]);
  });

  it('hai ảnh giống nhau trong cùng một bộ cũng chỉ giữ một', async () => {
    const { gltf, textures, sources } = character(['mặt', 'mặt']);
    await shareImages(gltf, new Map());
    expect(textures[1].source).toBe(sources[0]);
  });

  it('không biết ảnh đến từ đâu thì để nguyên', async () => {
    const { gltf, textures, sources, getDependency } = character(['tóc']);
    gltf.parser.associations.clear();
    expect((await shareImages(gltf, new Map())).size).toBe(0);
    expect((await shareImages({ scene: gltf.scene }, new Map())).size).toBe(0);
    expect(textures[0].source).toBe(sources[0]);
    expect(getDependency).not.toHaveBeenCalled();
  });
});
