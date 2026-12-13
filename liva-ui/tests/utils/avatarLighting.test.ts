import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  AVATAR_TONE_MAPPING,
  PBR_FILL_COLOR,
  TOON_AMBIENT_INTENSITY,
  TOON_KEY_INTENSITY,
  addAvatarLights,
  lightRigForModel,
  setAvatarLightRig,
} from '../../src/utils/avatarLighting';

describe('avatarLighting (K190 — chọn bộ đèn theo vật liệu MToon vs PBR)', () => {
  it('chọn bộ đèn toon cho model MToon (Liva.vrm) và pbr cho model toàn PBR (Bellatrix/FBX)', () => {
    const toonRoot = new THREE.Group();
    const toonMat = new THREE.MeshBasicMaterial();
    (toonMat as unknown as { isMToonMaterial?: boolean }).isMToonMaterial = true;
    toonRoot.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), toonMat));

    const pbrRoot = new THREE.Group();
    pbrRoot.add(
      new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial())
    );

    expect(lightRigForModel(toonRoot)).toBe('toon');
    expect(lightRigForModel(pbrRoot)).toBe('pbr');
    expect(lightRigForModel(null)).toBe('pbr');
  });

  it('bộ toon có tổng cường độ đúng π và NoToneMapping; bộ pbr trung tính không ám tím 0x8888ff', () => {
    expect(AVATAR_TONE_MAPPING).toBe(THREE.NoToneMapping);
    expect(TOON_KEY_INTENSITY + TOON_AMBIENT_INTENSITY).toBeCloseTo(Math.PI, 6);
    expect(PBR_FILL_COLOR).not.toBe(0x8888ff);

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
