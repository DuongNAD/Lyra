import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  AVATAR_TONE_MAPPING,
  PBR_AMBIENT_INTENSITY,
  PBR_FILL_COLOR,
  PBR_HEMI_GROUND_COLOR,
  PBR_KEY_INTENSITY,
  TOON_AMBIENT_INTENSITY,
  TOON_KEY_INTENSITY,
  addAvatarLights,
  lightRigForModel,
  setAvatarLightRig,
} from '../../src/utils/avatarLighting';

describe('avatarLighting (K190 — chọn bộ đèn theo vật liệu chủ đạo MToon vs PBR)', () => {
  it('chọn bộ đèn toon cho model MToon (Liva.vrm) và pbr cho model chủ đạo PBR như Bellatrix K184 (14 PBR + 1 MToon miệng)', () => {
    const toonRoot = new THREE.Group();
    const toonMat = new THREE.MeshBasicMaterial();
    (toonMat as unknown as { isMToonMaterial?: boolean }).isMToonMaterial = true;
    toonRoot.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), toonMat));

    const pbrRoot = new THREE.Group();
    pbrRoot.add(
      new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial())
    );

    // Mô phỏng đúng thành phần vật liệu thật của bellatrix-0.2.0-k184.vrm: 14 MeshStandardMaterial + 1 MToon (Bellatrix_Mouth)
    const bellatrixRoot = new THREE.Group();
    for (let i = 0; i < 14; i += 1) {
      bellatrixRoot.add(
        new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial())
      );
    }
    const mouthMToon = new THREE.MeshBasicMaterial();
    (mouthMToon as unknown as { isMToonMaterial?: boolean }).isMToonMaterial = true;
    bellatrixRoot.add(new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), mouthMToon));

    expect(lightRigForModel(toonRoot)).toBe('toon');
    expect(lightRigForModel(pbrRoot)).toBe('pbr');
    expect(lightRigForModel(bellatrixRoot)).toBe('pbr');
    expect(lightRigForModel(null)).toBe('pbr');
  });

  it('bộ toon có tổng cường độ đúng π và NoToneMapping; bộ pbr chuẩn r155+ sáng trung tính không ám tím 0x8888ff', () => {
    expect(AVATAR_TONE_MAPPING).toBe(THREE.NoToneMapping);
    expect(TOON_KEY_INTENSITY + TOON_AMBIENT_INTENSITY).toBeCloseTo(Math.PI, 6);
    expect(PBR_FILL_COLOR).not.toBe(0x8888ff);
    expect(PBR_HEMI_GROUND_COLOR).not.toBe(0x444444);
    expect(PBR_AMBIENT_INTENSITY + PBR_KEY_INTENSITY).toBeGreaterThanOrEqual(2.5);

    const scene = new THREE.Scene();
    const lights = addAvatarLights(scene, 'toon');
    expect(lights.toon.every((l) => l.visible)).toBe(true);
    expect(lights.pbr.every((l) => !l.visible)).toBe(true);

    const pbrFill = lights.pbr.find((l) => l.name === 'avatarPbrFill');
    expect(pbrFill).toBeDefined();
    expect((pbrFill as THREE.DirectionalLight).color.getHex()).toBe(PBR_FILL_COLOR);

    setAvatarLightRig(lights, 'pbr');
    expect(lights.toon.every((l) => !l.visible)).toBe(true);
    expect(lights.pbr.every((l) => l.visible)).toBe(true);
  });
});
