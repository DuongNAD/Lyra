/**
 * Con bướm nhỏ cho động tác `fidget_butterfly`: hai cặp cánh phẳng, một lưới, một lần gọi vẽ. Tạo khi
 * động tác bắt đầu, giải phóng khi hết. Đồng hồ là kênh `ih` thô của chính clip (0..1 = đầu tới cuối
 * clip; lớp nhép môi bỏ khẩu hình của clip nên kênh này không lên mặt), nên khớp ở mọi tốc độ phát.
 * Đường bay đi theo các hướng nhìn đã dựng trong `scripts/avatar-clips/clips_c.py`.
 */
import * as THREE from 'three';

export const BUTTERFLY_GESTURE = 'fidget_butterfly';
/** Độ dài clip (giây), mốc đậu và rời ngón. */
const CLIP_S = 8.2;
const LAND_S = 3.25;
const LEAVE_S = 5.35;
const GONE_S = 7.3;
const FLAP_HZ = 9;
/** Đậu rồi thì cánh mở khép chậm. */
const REST_HZ = 2.5;

/** (giây, quay sang trái, ngước lên) tính bằng độ: nơi mắt Lyra đang dõi. */
const GAZE = [
  [0.25, 42, 20], [0.45, 30, 17], [0.9, 24, 12], [1.25, 12, 20], [1.6, -2, 10], [1.95, -16, 16], [2.35, -26, 6],
  [2.8, -22, 2], [5.35, -16, 4], [5.6, 6, 22], [6.0, -4, 28], [6.45, 10, 20], [7.3, 34, 30],
] as const;

/** Nửa cánh bên phải trong mặt phẳng cánh (x ra ngoài, z tới trước), đơn vị mét; tâm quạt là gốc. */
const WING = [
  [0.001, 0.006], [0.012, 0.019], [0.028, 0.022], [0.027, 0.01], [0.012, 0.001],
  [0.022, -0.007], [0.018, -0.018], [0.007, -0.017], [0.001, -0.006],
] as const;
const INNER = new THREE.Color().setRGB(217 / 255, 251 / 255, 246 / 255, THREE.SRGBColorSpace);
const EDGE = new THREE.Color().setRGB(53 / 255, 198 / 255, 201 / 255, THREE.SRGBColorSpace);
const BODY = new THREE.Color().setRGB(29 / 255, 85 / 255, 96 / 255, THREE.SRGBColorSpace);

interface ButterflyVrm {
  readonly scene: THREE.Object3D;
  readonly meta?: { metaVersion?: string };
  readonly humanoid?: { getRawBoneNode: (name: never) => THREE.Object3D | null | undefined } | null;
}

/** Đỉnh: mỗi cánh một quạt tam giác từ gốc, cộng một thân hình thoi mảnh. */
function build() {
  const position: number[] = [];
  const color: number[] = [];
  const side: number[] = [];
  const push = (x: number, y: number, z: number, c: THREE.Color, s: number) => {
    position.push(x, y, z);
    color.push(c.r, c.g, c.b);
    side.push(s);
  };
  for (const s of [1, -1]) {
    for (let i = 0; i + 1 < WING.length; i++) {
      push(0, 0, 0, INNER, s);
      push(s * WING[i]![0], 0, WING[i]![1], EDGE, s);
      push(s * WING[i + 1]![0], 0, WING[i + 1]![1], EDGE, s);
    }
  }
  const body = [[0, 0.012], [0.0022, 0], [0, -0.014], [0, 0.012], [0, -0.014], [-0.0022, 0]] as const;
  for (const [x, z] of body) push(x, 0.001, z, BODY, 0);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(color, 3));
  const material = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide, toneMapped: false });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'lyra-butterfly';
  mesh.frustumCulled = false;
  const vertices = geometry.getAttribute('position');
  return { mesh, geometry, material, vertices, base: Float32Array.from(position), side: Int8Array.from(side) };
}

const smooth = (a: number, b: number, t: number) => {
  const x = Math.min(1, Math.max(0, (t - a) / (b - a)));
  return x * x * (3 - 2 * x);
};

function gaze(t: number): [number, number] {
  const next = GAZE.findIndex(([at]) => at > t);
  const b = GAZE[next < 0 ? GAZE.length - 1 : next]!;
  const a = GAZE[Math.max(0, (next < 0 ? GAZE.length : next) - 1)]!;
  const k = a === b ? 0 : smooth(a[0], b[0], t);
  return [a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
}

export function createButterfly() {
  let made: ReturnType<typeof build> | null = null;
  let flap = 0;

  function dispose(): void {
    if (!made) return;
    made.mesh.parent?.remove(made.mesh);
    made.geometry.dispose();
    made.material.dispose();
    made = null;
  }

  return {
    dispose,
    /** Gọi mỗi khung sau khi xương đã đặt xong. `clock` = kênh `ih` thô của clip. */
    update(
      parent: THREE.Object3D,
      vrm: ButterflyVrm,
      gesture: string | null | undefined,
      clock: number | undefined,
      delta: number,
    ): void {
      const t = (clock ?? 0) * CLIP_S;
      if (gesture !== BUTTERFLY_GESTURE || t <= 0.2 || t >= GONE_S) return dispose();
      const bone = (name: string) => vrm.humanoid?.getRawBoneNode(name as never) ?? null;
      const head = bone('head');
      const tip = bone('rightIndexDistal');
      const mid = bone('rightIndexIntermediate');
      if (!head || !tip || !mid) return dispose();
      if (!made) {
        made = build();
        parent.add(made.mesh);
      }
      vrm.scene.updateWorldMatrix(true, true);
      const scale = vrm.scene.getWorldScale(new THREE.Vector3()).x || 1;
      const basis = vrm.scene.getWorldQuaternion(new THREE.Quaternion());
      const flip = vrm.meta?.metaVersion === '0' ? -1 : 1;

      // Đang bay: trên tia nhìn, cách mắt chừng 42 cm, chao nhẹ.
      const [yawDeg, pitchDeg] = gaze(t);
      const yaw = (yawDeg * Math.PI) / 180;
      const pitch = (pitchDeg * Math.PI) / 180;
      const fly = new THREE.Vector3(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch))
        .multiplyScalar(0.42);
      fly.x = (fly.x + 0.022 * Math.sin(7.1 * t)) * flip;
      fly.y += 0.018 * Math.sin(9.7 * t + 1) + 0.06;
      fly.z *= flip;
      fly.multiplyScalar(scale).applyQuaternion(basis).add(head.getWorldPosition(new THREE.Vector3()));

      // Đậu: đầu ngón trỏ, nhích lên trên một chút.
      const end = tip.getWorldPosition(new THREE.Vector3());
      end.multiplyScalar(2).sub(mid.getWorldPosition(new THREE.Vector3()));
      end.y += 0.007 * scale;

      const perched = smooth(2.3, LAND_S, t) * (1 - smooth(LEAVE_S, LEAVE_S + 0.55, t));
      made.mesh.position.lerpVectors(fly, end, perched);
      made.mesh.position.y += 0.035 * scale * Math.sin(Math.PI * perched);

      const settled = perched > 0.97;
      flap += delta * (settled ? REST_HZ : FLAP_HZ) * Math.PI * 2;
      const angle = settled ? 0.75 + 0.35 * Math.sin(flap) : 0.25 + 0.95 * Math.sin(flap);
      const { base, side, mesh, vertices } = made;
      for (let i = 0; i < side.length; i++) {
        if (side[i] === 0) continue;
        const x = base[i * 3]!;
        vertices.setXYZ(i, x * Math.cos(angle), Math.abs(x) * Math.sin(angle), base[i * 3 + 2]!);
      }
      vertices.needsUpdate = true;
      // Nghiêng mặt cánh về phía người xem.
      const turn = settled ? 0.5 * flip : 0.5 * Math.sin(1.9 * t);
      mesh.quaternion.setFromEuler(new THREE.Euler(0.75, turn, 0));
      mesh.quaternion.premultiply(basis);
      const size = scale * smooth(0.2, 0.7, t) * (1 - smooth(GONE_S - 0.5, GONE_S, t));
      mesh.scale.set(size, size, size);
    },
    /** Con bướm đang có (cho kiểm thử). */
    mesh: () => made?.mesh ?? null,
  };
}
