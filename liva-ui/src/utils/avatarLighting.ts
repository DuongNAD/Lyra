/**
 * avatarLighting.ts — Bộ đèn và tone mapping của trình vẽ avatar, chọn theo loại vật liệu
 * =======================================================================================
 * Dùng chung cho cả hai đường vẽ: worker (`avatarWorker.ts`) và đường dự phòng (`use3DModel.ts`).
 *
 * - Bộ `toon` (tham khảo PR #266): dành cho model có vật liệu chủ đạo là MToon (`Liva.vrm`, VRoid).
 *   Một đèn chính trắng gần chính diện (`2.7`) + ambient trắng (`π − 2.7`), tổng cường độ đúng `π`
 *   để phía sáng giữ nguyên màu texture và không bị ngả xanh tím bởi đèn phụ.
 * - Bộ `pbr` (hiệu chỉnh đơn vị vật lý Three.js r155+ cho Bellatrix K184 PBR & FBX):
 *   dành cho model VRM vật liệu chủ đạo là glTF/PBR (`MeshStandardMaterial`, vd. Bellatrix có
 *   14/15 vật liệu PBR và chỉ 1 vật liệu MToon ở khoang miệng) và FBX. Bộ đèn 5 nguồn cũ trên
 *   `main` chỉ cho bức xạ mặt trước `~1,38 / π ≈ 0,44` kèm fill tím `0x8888ff` làm áo trắng và da
 *   Bellatrix bị tối/xám tím. Bộ `pbr` hiệu chỉnh đưa bức xạ phía sáng lên `~π` với đèn chính ấm nhẹ
 *   gần trục camera, đèn phụ trung tính `0xf4f7ff`, hemisphere sàn sáng `0xd8dee9` và rim tách viền.
 *
 * Hai bộ cùng nằm sẵn trong scene và chỉ bật/tắt `visible` (không thêm draw call hay PMREM tốn GPU Pi).
 */
import * as THREE from 'three';

export type AvatarLightRig = 'toon' | 'pbr';

/** Cường độ đèn chính của bộ `toon` (đơn vị three.js r155+: đèn 1 cho 1/π trên mặt trắng). */
export const TOON_KEY_INTENSITY = 2.7;
/** Ambient của bộ `toon`: phần còn lại để tổng đúng π, làm dịu phía khuất mà không đổi màu phía sáng. */
export const TOON_AMBIENT_INTENSITY = Math.PI - TOON_KEY_INTENSITY;
/** Hướng đèn chính `toon`: hơi phải, hơi cao, gần trục camera (z = 5.8). */
export const TOON_KEY_POSITION: Readonly<[number, number, number]> = [0.5, 1.5, 2];

/** Cường độ & màu bộ đèn `pbr` chuẩn đơn vị vật lý Three.js r155+ cho Bellatrix PBR / FBX. */
export const PBR_AMBIENT_INTENSITY = 0.95;
export const PBR_HEMI_INTENSITY = 0.85;
export const PBR_HEMI_GROUND_COLOR = 0xd8dee9;
export const PBR_KEY_INTENSITY = 1.75;
export const PBR_KEY_COLOR = 0xfffbf6;
export const PBR_FILL_INTENSITY = 0.7;
export const PBR_FILL_COLOR = 0xf4f7ff;
export const PBR_RIM_INTENSITY = 0.7;

/**
 * Đèn viền lạnh mức vừa (1,5–2,0) cho trang Cốc PC khung bán thân (KA12 / KA4):
 * quét sau-ngang hai bên để tách tóc và vai khỏi nền đen tuyệt đối `#000000` mà vẫn giữ chi tiết vải trắng.
 * Tách riêng khỏi `lights.pbr` (`avatarPbrRim`) để giữ nguyên bộ đèn `#327` trên desktop & hồ sơ Pi.
 */
export const CUP_COOL_RIM_RIGHT_COLOR = 0x9ed4ff;
export const CUP_COOL_RIM_RIGHT_INTENSITY = 1.8;
export const CUP_COOL_RIM_RIGHT_POSITION: Readonly<[number, number, number]> = [1.85, 1.65, -1.25];
export const CUP_COOL_RIM_LEFT_COLOR = 0xbbe0ff;
export const CUP_COOL_RIM_LEFT_INTENSITY = 1.5;
export const CUP_COOL_RIM_LEFT_POSITION: Readonly<[number, number, number]> = [-1.85, 1.55, -1.25];

export interface CupCoolRimLights {
  readonly right: THREE.DirectionalLight;
  readonly left: THREE.DirectionalLight;
}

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
  const hemi = new THREE.HemisphereLight(0xffffff, PBR_HEMI_GROUND_COLOR, PBR_HEMI_INTENSITY);
  hemi.name = 'avatarPbrHemi';
  const key = new THREE.DirectionalLight(PBR_KEY_COLOR, PBR_KEY_INTENSITY);
  key.name = 'avatarPbrKey';
  key.position.set(0.9, 1.5, 2.4);
  // Đèn phụ trung tính từ trước-trái: làm sáng da & áo trắng Bellatrix tự nhiên, bỏ hoàn toàn ám tím 0x8888ff.
  const fill = new THREE.DirectionalLight(PBR_FILL_COLOR, PBR_FILL_INTENSITY);
  fill.name = 'avatarPbrFill';
  fill.position.set(-1.6, 0.5, 1.6);
  // Đèn viền từ sau-trên: tách đường nét nhân vật khỏi nền tối của cốc/desktop.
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

/** Tạo cặp đèn viền lạnh mức vừa (KA12) cho vật liệu PBR trên nền đen Cốc. */
export function createCupCoolRimLights(): CupCoolRimLights {
  const right = new THREE.DirectionalLight(CUP_COOL_RIM_RIGHT_COLOR, CUP_COOL_RIM_RIGHT_INTENSITY);
  right.name = 'avatarCupCoolRimRight';
  right.position.set(...CUP_COOL_RIM_RIGHT_POSITION);
  const left = new THREE.DirectionalLight(CUP_COOL_RIM_LEFT_COLOR, CUP_COOL_RIM_LEFT_INTENSITY);
  left.name = 'avatarCupCoolRimLeft';
  left.position.set(...CUP_COOL_RIM_LEFT_POSITION);
  return { right, left };
}

/**
 * Bật/tắt đèn viền lạnh mức vừa (KA12) theo bộ đèn hiện hành:
 * - Khi tắt và chưa từng tạo: trả `null` ngay, không thêm đèn vào scene (0 chi phí trên desktop & Pi).
 * - Chỉ bật hiển thị khi `enabled === true` và `rig === 'pbr'` (giữ nguyên tổng cường độ `π` của bộ `toon`).
 */
export function setCupCoolRimLights(
  scene: THREE.Object3D,
  existing: CupCoolRimLights | null,
  enabled: boolean,
  rig: AvatarLightRig,
): CupCoolRimLights | null {
  if (!enabled && !existing) {
    return null;
  }
  const lights = existing ?? createCupCoolRimLights();
  if (!existing) {
    scene.add(lights.right);
    scene.add(lights.left);
  }
  const visible = enabled && rig === 'pbr';
  lights.right.visible = visible;
  lights.left.visible = visible;
  return lights;
}

/**
 * Chọn bộ đèn theo vật liệu chủ đạo thực có trong model (đếm từng vật liệu duy nhất):
 * - Đa số là MToon (`mtoonCount > 0 && mtoonCount >= pbrCount`, vd. `Liva.vrm`, VRoid) → `'toon'`
 * - Đa số là PBR (`MeshStandardMaterial` / `MeshPhysicalMaterial` không phải MToon, vd. Bellatrix
 *   có 14 vật liệu PBR + 1 vật liệu MToon ở khoang miệng, hoặc FBX) → `'pbr'`
 */
export function lightRigForModel(root: THREE.Object3D | null | undefined): AvatarLightRig {
  if (!root || typeof root.traverse !== 'function') return 'pbr';
  const seen = new Set<unknown>();
  let mtoonCount = 0;
  let pbrCount = 0;
  root.traverse((obj) => {
    const material = (obj as { material?: unknown }).material;
    const materials = Array.isArray(material) ? material : [material];
    for (const m of materials) {
      if (!m || typeof m !== 'object' || seen.has(m)) continue;
      seen.add(m);
      const mat = m as {
        isMToonMaterial?: boolean;
        isMeshStandardMaterial?: boolean;
        isMeshPhysicalMaterial?: boolean;
      };
      if (mat.isMToonMaterial === true) {
        mtoonCount += 1;
      } else if (mat.isMeshStandardMaterial === true || mat.isMeshPhysicalMaterial === true) {
        pbrCount += 1;
      }
    }
  });
  return mtoonCount > 0 && mtoonCount >= pbrCount ? 'toon' : 'pbr';
}
