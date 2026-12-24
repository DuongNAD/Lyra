/**
 * Hoạt cảnh thay đồ: một vòng sáng quét từ chân lên đầu, dưới vòng đã là bộ mới, trên vòng còn bộ cũ.
 *
 * Mỗi bộ đồ là một tệp VRM trọn vẹn nên lúc quét có hai nhân vật chồng khít nhau trong cảnh. Nhân vật cũ vẫn
 * do mọi lớp động tác điều khiển; nhân vật mới chép tư thế, nét mặt và hướng nhìn từng khung ({@link mirrorPose}),
 * nên hết vòng quét đổi vai không giật. Phần thấy được chia bằng mặt cắt ngang của three (`clippingPlanes`).
 */
import * as THREE from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';

export const OUTFIT_SCAN_SECONDS = 1.7;
/** Quãng quét theo mét ở cỡ gốc: từ dưới đế giày tới quá đỉnh đầu. */
const SCAN_FROM = -0.04;
const SCAN_TO = 1.72;
const RING_RADIUS = 0.4;
const SPARKS = 48;
const COLOR = new THREE.Color(0x4ff0ff);
const ACCENT = new THREE.Color(0xff4fd8);

type MaterialOwner = THREE.Object3D & { material?: THREE.Material | THREE.Material[] };

function materialsOf(root: THREE.Object3D): THREE.Material[] {
  const found = new Set<THREE.Material>();
  root.traverse((object) => {
    const { material } = object as MaterialOwner;
    for (const m of Array.isArray(material) ? material : material ? [material] : []) found.add(m);
  });
  return [...found];
}

/**
 * Gán hoặc bỏ mặt cắt cho mọi vật liệu. Đổi mặt cắt bắt three chọn lại shader nên khung kế tiếp nặng thêm;
 * có `pause` thì chờ nó sau mỗi vật liệu để trải ra nhiều khung.
 */
export async function setClipping(root: THREE.Object3D, plane: THREE.Plane | null, pause?: () => Promise<void>): Promise<void> {
  for (const material of materialsOf(root)) {
    material.clippingPlanes = plane ? [plane] : null;
    await pause?.();
  }
}

/** Ảnh bề mặt của mọi vật liệu, cả những ảnh MToon giữ trong uniforms. */
export function texturesOf(root: THREE.Object3D): THREE.Texture[] {
  const found = new Set<THREE.Texture>();
  for (const material of materialsOf(root)) {
    const uniforms = (material as { uniforms?: Record<string, { value?: unknown }> }).uniforms ?? {};
    for (const value of [...Object.values(material), ...Object.values(uniforms).map((u) => u?.value)]) {
      if ((value as THREE.Texture | null)?.isTexture) found.add(value as THREE.Texture);
    }
  }
  return [...found];
}

/** Chép tư thế (xương chuẩn hoá), nét mặt và hướng nhìn từ `from` sang `to`. */
export function mirrorPose(from: VRM, to: VRM): void {
  const source = from.humanoid;
  const target = to.humanoid;
  for (const name of Object.keys(target.normalizedHumanBones) as VRMHumanBoneName[]) {
    const a = source.getNormalizedBoneNode(name);
    const b = target.getNormalizedBoneNode(name);
    if (!a || !b) continue;
    b.quaternion.copy(a.quaternion);
    if (name !== 'hips') continue;
    // Hông dời theo độ lệch so với thế nghỉ, tỉ lệ theo chiều cao hông mỗi thân.
    const restA = source.normalizedRestPose.hips?.position;
    const restB = target.normalizedRestPose.hips?.position;
    if (!restA || !restB) continue;
    const ratio = restA[1] > 0 ? restB[1] / restA[1] : 1;
    b.position.set(
      restB[0] + (a.position.x - restA[0]) * ratio,
      restB[1] + (a.position.y - restA[1]) * ratio,
      restB[2] + (a.position.z - restA[2]) * ratio,
    );
  }
  const faceFrom = from.expressionManager;
  const faceTo = to.expressionManager;
  if (faceFrom && faceTo) {
    for (const { expressionName } of faceTo.expressions) {
      faceTo.setValue(expressionName, faceFrom.getValue(expressionName) ?? 0);
    }
  }
  if (from.lookAt && to.lookAt) {
    to.lookAt.yaw = from.lookAt.yaw;
    to.lookAt.pitch = from.lookAt.pitch;
  }
}

const RING_VERTEX = `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
/** Vành sáng: một nét liền ở giữa, vạch đứt chạy quanh, mờ dần lên trên và xuống dưới. */
const RING_FRAGMENT = `
uniform vec3 uColor; uniform vec3 uAccent; uniform float uTime; uniform float uFade; varying vec2 vUv;
void main(){
  float d = abs(vUv.y - 0.5) * 2.0;
  float line = smoothstep(0.09, 0.02, d);
  float dash = step(0.55, fract(vUv.x * 36.0 + uTime * 1.6)) * smoothstep(0.34, 0.26, abs(d - 0.42) + 0.14);
  float veil = pow(1.0 - d, 2.2) * 0.18;
  vec3 color = uColor * (line * 1.25 + veil) + uAccent * dash * 0.85;
  gl_FragColor = vec4(color * uFade, 1.0);
}`;
const DISC_FRAGMENT = `
uniform vec3 uColor; uniform float uTime; uniform float uFade; varying vec2 vUv;
void main(){
  float r = length(vUv - 0.5) * 2.0;
  float wave = 0.72 + 0.28 * sin(r * 34.0 - uTime * 9.0);
  gl_FragColor = vec4(uColor * smoothstep(1.0, 0.1, r) * 0.16 * wave * uFade, 1.0);
}`;

function glow(fragmentShader: string): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: RING_VERTEX,
    fragmentShader,
    uniforms: { uColor: { value: COLOR }, uAccent: { value: ACCENT }, uTime: { value: 0 }, uFade: { value: 0 } },
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    transparent: true,
    side: THREE.DoubleSide,
  });
}

export interface OutfitScan {
  /** Nằm trong gốc nhân vật (`avatarRoot`) nên theo cỡ và vị trí của nhân vật. */
  readonly group: THREE.Group;
  readonly keepBelow: THREE.Plane;
  readonly keepAbove: THREE.Plane;
  /** Chạy tiếp một khung; `true` khi đã quét xong. */
  update(deltaSeconds: number): boolean;
  dispose(): void;
}

/** Vòng quét và hai mặt cắt đi cùng; người gọi gán mặt cắt cho hai nhân vật bằng {@link setClipping}. */
export function createOutfitScan(root: THREE.Object3D, seconds = OUTFIT_SCAN_SECONDS): OutfitScan {
  const group = new THREE.Group();
  root.add(group);
  const lights = [glow(RING_FRAGMENT), glow(DISC_FRAGMENT)] as const;
  const ringGeometry = new THREE.CylinderGeometry(RING_RADIUS, RING_RADIUS, 0.12, 48, 1, true);
  const discGeometry = new THREE.CircleGeometry(RING_RADIUS, 40);
  const ring = new THREE.Mesh(ringGeometry, lights[0]);
  const disc = new THREE.Mesh(discGeometry, lights[1]);
  disc.rotation.x = -Math.PI / 2;
  const seeds = Array.from({ length: SPARKS }, (_, i) => {
    const angle = i * 2.399963;
    const radius = RING_RADIUS * (0.55 + 0.5 * ((i * 0.618) % 1));
    return { x: Math.cos(angle) * radius, z: Math.sin(angle) * radius, speed: 0.25 + 0.55 * ((i * 0.377) % 1), phase: (i * 0.731) % 1 };
  });
  const positions = new THREE.BufferAttribute(new Float32Array(SPARKS * 3), 3);
  const sparkGeometry = new THREE.BufferGeometry();
  sparkGeometry.setAttribute('position', positions);
  const sparkMaterial = new THREE.PointsMaterial({
    color: COLOR, size: 0.014, transparent: true, opacity: 0, blending: THREE.AdditiveBlending, depthWrite: false,
  });
  for (const part of [ring, disc, new THREE.Points(sparkGeometry, sparkMaterial)]) {
    part.frustumCulled = false;
    group.add(part);
  }
  group.visible = false;

  // Chưa quét: cắt sạch nhân vật mới, giữ nguyên nhân vật cũ.
  const keepBelow = new THREE.Plane(new THREE.Vector3(0, -1, 0), -1e4);
  const keepAbove = new THREE.Plane(new THREE.Vector3(0, 1, 0), 1e4);
  let elapsed = 0;

  function place(progress: number) {
    const height = SCAN_FROM + (SCAN_TO - SCAN_FROM) * progress;
    group.position.y = height;
    const worldY = root.position.y + height * root.scale.y;
    keepBelow.constant = worldY;
    keepAbove.constant = -worldY;
  }

  return {
    group,
    keepBelow,
    keepAbove,
    update(deltaSeconds) {
      elapsed += deltaSeconds;
      group.visible = true;
      const t = Math.min(1, elapsed / seconds);
      // Vào ra êm, giữa đều tay.
      place(t * t * (3 - 2 * t));
      const fade = Math.min(1, t / 0.08, (1 - t) / 0.1);
      for (const { uniforms } of lights) {
        uniforms.uTime.value = elapsed;
        uniforms.uFade.value = fade;
      }
      sparkMaterial.opacity = 0.9 * fade;
      seeds.forEach((seed, i) => {
        const life = (seed.phase + elapsed * seed.speed * 2) % 1;
        positions.setXYZ(i, seed.x, life * 0.34 - 0.06, seed.z);
      });
      positions.needsUpdate = true;
      return t >= 1;
    },
    dispose() {
      // Mặt cắt còn gán trên nhân vật mới tới khi được gỡ: để nó không cắt gì nữa.
      keepBelow.constant = 1e4;
      root.remove(group);
      for (const resource of [ringGeometry, discGeometry, sparkGeometry, sparkMaterial, ...lights]) resource.dispose();
    },
  };
}
