/**
 * avatarLighting.ts — Bộ đèn và tone mapping của trình vẽ avatar, chọn theo loại vật liệu
 * =======================================================================================
 * Dùng chung cho cả hai đường vẽ: worker (`avatarWorker.ts`) và đường dự phòng (`use3DModel.ts`).
 *
 * - Bộ `toon` (tham khảo PR #266): dành cho model có vật liệu MToon (`Liva.vrm`, VRoid MToon).
 *   Một đèn chính trắng gần chính diện (`2.7`) + ambient trắng (`π − 2.7`), tổng cường độ đúng `π`
 *   để phía sáng giữ nguyên màu texture và không bị ngả xanh tím bởi đèn phụ.
 * - Bộ `pbr` (hiệu chỉnh cho Bellatrix PBR & FBX): dành cho model VRM toàn vật liệu glTF/PBR
 *   (`MeshStandardMaterial`, không có `isMToonMaterial`) và FBX. Giữ đủ 3 hướng đèn + hemisphere
 *   để mặt dưới không tối nhưng đổi đèn fill sang trắng mát trung tính (`0xf0f4ff`) thay cho
 *   `0x8888ff` để da Bellatrix không bị ám tím.
 *
 * Hai bộ cùng nằm sẵn trong scene và chỉ bật/tắt `visible` (không thêm draw call).
 */
import * as THREE from 'three';

export type AvatarLightRig = 'toon' | 'pbr';

/** Cường độ đèn chính của bộ `toon` (đơn vị three.js r155+: đèn 1 cho 1/π trên mặt trắng). */
export const TOON_KEY_INTENSITY = 2.7;
/** Ambient của bộ `toon`: phần còn lại để tổng đúng π, làm dịu phía khuất mà không đổi màu phía sáng. */
export const TOON_AMBIENT_INTENSITY = Math.PI - TOON_KEY_INTENSITY;
/** Hướng đèn chính `toon`: hơi phải, hơi cao, gần trục camera (z = 5.8). */
export const TOON_KEY_POSITION: Readonly<[number, number, number]> = [0.5, 1.5, 2];

/** Cường độ & vị trí bộ đèn `pbr` trung tính cho Bellatrix PBR / FBX. */
export const PBR_AMBIENT_INTENSITY = 0.45;
export const PBR_HEMI_INTENSITY = 0.65;
export const PBR_KEY_INTENSITY = 1.35;
export const PBR_FILL_INTENSITY = 0.45;
export const PBR_FILL_COLOR = 0xf0f4ff;
export const PBR_RIM_INTENSITY = 0.55;

/** Tone mapping của renderer avatar: NoToneMapping giữ đúng màu texture đã vẽ sẵn & nhẹ GPU. */
export const AVATAR_TONE_MAPPING = THREE.NoToneMapping;

export interface AvatarLights {
  readonly toon: readonly THREE.Light[];
  readonly pbr: readonly THREE.Light[];
}

function createToonLights(): THREE.Light[] {
  const key = new THREE.DirectionalLight(0xffffff, TOON_KEY_INTENSITY);
  key.name = 'avatarToonKey';
  key.position.set(...TOON_KEY_POSITION);
  const ambient = new THREE.AmbientLight(0xffffff, TOON_AMBIENT_INTENSITY);
  ambient.name = 'avatarToonAmbient';
  return [key, ambient];
}

function createPbrLights(): THREE.Light[] {
  const ambient = new THREE.AmbientLight(0xffffff, PBR_AMBIENT_INTENSITY);
  ambient.name = 'avatarPbrAmbient';
  const hemi = new THREE.HemisphereLight(0xffffff, 0x555560, PBR_HEMI_INTENSITY);
  hemi.name = 'avatarPbrHemi';
  const key = new THREE.DirectionalLight(0xffffff, PBR_KEY_INTENSITY);
  key.name = 'avatarPbrKey';
  key.position.set(1, 1.6, 1.8);
  // Đèn phụ trung tính từ dưới-trái: nâng sáng vùng bóng PBR mà không ám tím da Bellatrix.
  const fill = new THREE.DirectionalLight(PBR_FILL_COLOR, PBR_FILL_INTENSITY);
  fill.name = 'avatarPbrFill';
  fill.position.set(-1.2, -0.3, 0.8);
  // Đèn viền từ sau-trên: tách đường nét nhân vật khỏi nền.
  const rim = new THREE.DirectionalLight(0xffffff, PBR_RIM_INTENSITY);
  rim.name = 'avatarPbrRim';
  rim.position.set(0, 2.4, -2.0);
  return [ambient, hemi, key, fill, rim];
}

/** Bật đúng một bộ đèn, tắt bộ còn lại. */
export function setAvatarLightRig(lights: AvatarLights, rig: AvatarLightRig): void {
  for (const light of lights.toon) light.visible = rig === 'toon';
  for (const light of lights.pbr) light.visible = rig === 'pbr';
}

/** Thêm cả hai bộ đèn vào scene (một lần), bật bộ `rig`. */
export function addAvatarLights(scene: THREE.Object3D, rig: AvatarLightRig): AvatarLights {
  const lights: AvatarLights = { toon: createToonLights(), pbr: createPbrLights() };
  for (const light of [...lights.toon, ...lights.pbr]) scene.add(light);
  setAvatarLightRig(lights, rig);
  return lights;
}

/**
 * Chọn bộ đèn theo vật liệu thực có trong model:
 * - Có ít nhất một vật liệu MToon (`isMToonMaterial === true`) → `'toon'`
 * - Không có MToon (VRM toàn PBR như Bellatrix, hoặc FBX) → `'pbr'`
 */
export function lightRigForModel(root: THREE.Object3D | null | undefined): AvatarLightRig {
  if (!root || typeof root.traverse !== 'function') return 'pbr';
  let hasMToon = false;
  root.traverse((obj) => {
    if (hasMToon) return;
    const material = (obj as { material?: unknown }).material;
    const materials = Array.isArray(material) ? material : [material];
    hasMToon = materials.some(
      (m) => !!m && (m as { isMToonMaterial?: boolean }).isMToonMaterial === true
    );
  });
  return hasMToon ? 'toon' : 'pbr';
}
