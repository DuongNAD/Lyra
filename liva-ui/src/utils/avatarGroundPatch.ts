/**
 * Mảnh đất nhỏ dưới chân nhân vật, đổi theo thời tiết (chủ dự án 22/12/2026: "theo đất thời tiết đi").
 *
 * Vẽ hoàn toàn bằng mã (không tệp ảnh), dùng chung cho cả `avatarWorker.ts` và `use3DModel.ts`.
 * Đơn vị trong nhóm là mét ở cỡ nhân vật thật; nơi gọi đặt `group.scale` bằng `avatarScale`.
 * Mảnh đất hiện khi nhân vật đứng yên và mờ/thu lại khi đi hoặc nhảy, để không có mảng đất trượt theo chân.
 */
import * as THREE from 'three';
import type { GroundWeather, GroundWeatherKind } from './groundWeather';

type Rgb = readonly [number, number, number];

interface GroundLook {
  top: Rgb;
  rim: Rgb;
  soil: Rgb;
  grassBase: Rgb;
  grassTip: Rgb;
  /** 0 = không cỏ, 1 = cỏ kín mặt đất; mưa và tuyết chỉ còn cỏ quanh viền. */
  grassHeight: number;
  grassFrom: number;
  flowers: boolean;
  wet: boolean;
  drops: number;
  flakes: number;
  mist: boolean;
}

const RADIUS = 0.42;
const DEPTH = 0.075;
const BLADES = 900;
const SEGMENTS = 72;
const NIGHT: Rgb = [0.5, 0.56, 0.71];

const MEADOW: GroundLook = {
  top: [0.36, 0.55, 0.27],
  rim: [0.3, 0.46, 0.22],
  soil: [0.45, 0.33, 0.24],
  grassBase: [0.24, 0.45, 0.2],
  grassTip: [0.62, 0.8, 0.38],
  grassHeight: 1,
  grassFrom: 0,
  flowers: true,
  wet: false,
  drops: 0,
  flakes: 0,
  mist: false,
};

export const GROUND_LOOKS: Readonly<Record<GroundWeatherKind, GroundLook>> = {
  clear: MEADOW,
  cloudy: {
    ...MEADOW,
    top: [0.35, 0.47, 0.32],
    rim: [0.29, 0.4, 0.27],
    grassBase: [0.24, 0.38, 0.25],
    grassTip: [0.52, 0.64, 0.42],
    flowers: false,
  },
  fog: {
    ...MEADOW,
    top: [0.47, 0.55, 0.49],
    rim: [0.4, 0.48, 0.43],
    soil: [0.48, 0.43, 0.39],
    grassBase: [0.37, 0.47, 0.4],
    grassTip: [0.65, 0.72, 0.64],
    flowers: false,
    mist: true,
  },
  rain: {
    ...MEADOW,
    top: [0.3, 0.36, 0.4],
    rim: [0.25, 0.31, 0.27],
    soil: [0.3, 0.23, 0.18],
    grassBase: [0.16, 0.31, 0.2],
    grassTip: [0.4, 0.58, 0.36],
    grassFrom: 0.74,
    flowers: false,
    wet: true,
    drops: 26,
  },
  storm: {
    ...MEADOW,
    top: [0.23, 0.28, 0.33],
    rim: [0.2, 0.25, 0.23],
    soil: [0.25, 0.2, 0.17],
    grassBase: [0.13, 0.25, 0.18],
    grassTip: [0.32, 0.47, 0.32],
    grassFrom: 0.74,
    flowers: false,
    wet: true,
    drops: 44,
  },
  snow: {
    ...MEADOW,
    top: [0.95, 0.97, 1],
    rim: [0.78, 0.85, 0.96],
    soil: [0.47, 0.4, 0.38],
    grassBase: [0.62, 0.72, 0.76],
    grassTip: [0.93, 0.96, 1],
    grassHeight: 0.7,
    grassFrom: 0.86,
    flowers: false,
    flakes: 30,
  },
};

function seeded(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Viền đất gợn tự nhiên thay vì hình tròn hoàn hảo. */
function edgeRadius(angle: number): number {
  return (
    RADIUS *
    (1 +
      0.028 * Math.sin(angle * 3 + 0.7) +
      0.03 * Math.sin(angle * 5 + 2.1) +
      0.016 * Math.sin(angle * 11 + 0.3))
  );
}

const srgb = (c: Rgb, tint: Rgb): THREE.Color => {
  const color = new THREE.Color();
  color.setRGB(c[0] * tint[0], c[1] * tint[1], c[2] * tint[2], THREE.SRGBColorSpace);
  return color;
};

const basic = (extra: Record<string, unknown>) =>
  new THREE.MeshBasicMaterial({ transparent: true, toneMapped: false, ...extra });

export interface GroundSpot {
  x: number;
  y: number;
  z: number;
  scale: number;
  /** `false` khi đang nhảy hoặc bị nhấc lên. */
  grounded: boolean;
  /** Vừa đáp sau khi bị xách: thảm hiện ngay, không chờ đứng yên. */
  landed?: boolean;
}

/** Phải đứng yên bấy nhiêu giây mới coi là dừng, để nhịp bước không làm mảnh đất nhấp nháy. */
const SETTLE_SECONDS = 0.15;
const MOVE_EPSILON = 1e-4;

export interface AvatarGroundPatch {
  readonly group: THREE.Group;
  setWeather(weather: GroundWeather): void;
  /** `standing` = nhân vật đang đứng yên trên đất. */
  update(deltaSeconds: number, standing: boolean): void;
  /**
   * Bám theo chỗ đứng: đứng yên thì mảnh đất hiện ngay dưới chân; bắt đầu đi thì nó ở lại chỗ cũ
   * rồi mờ dần, và chỉ dời sang chỗ mới khi đã mờ hẳn.
   */
  track(deltaSeconds: number, spot: GroundSpot): void;
  readonly visibility: number;
  dispose(): void;
}

export function createAvatarGroundPatch(initial: GroundWeather): AvatarGroundPatch {
  const group = new THREE.Group();
  group.name = 'avatarGroundPatch';
  let opacity = 0;
  let time = 0;
  let look = GROUND_LOOKS[initial.kind];
  const fades: Array<{ material: THREE.MeshBasicMaterial; base: number }> = [];
  const add = (mesh: THREE.Mesh, base = 1, order = 1) => {
    mesh.renderOrder = order;
    mesh.frustumCulled = false;
    fades.push({ material: mesh.material as THREE.MeshBasicMaterial, base });
    group.add(mesh);
    return mesh;
  };

  // Mặt đất + thành đất: một lưới, màu theo đỉnh.
  const RINGS = [0, 0.35, 0.7, 0.92, 1];
  const positions: number[] = [];
  const indices: number[] = [];
  const row = SEGMENTS + 1;
  for (const ring of RINGS) {
    for (let i = 0; i < row; i++) {
      const a = (i / SEGMENTS) * Math.PI * 2;
      const r = edgeRadius(a) * ring;
      positions.push(Math.cos(a) * r, ring === 1 ? -0.008 : -0.002, Math.sin(a) * r);
    }
  }
  for (const [ratio, drop] of [
    [0.992, -0.02],
    [0.985, -0.026],
    [0.9, -0.8 * DEPTH],
    [0.72, -DEPTH],
  ]) {
    for (let i = 0; i < row; i++) {
      const a = (i / SEGMENTS) * Math.PI * 2;
      const r = edgeRadius(a) * ratio;
      const rough = 0.007 * Math.sin(i * 2.7) + 0.005 * Math.sin(i * 5.3);
      positions.push(Math.cos(a) * r, drop + (ratio < 0.98 ? rough : 0), Math.sin(a) * r);
    }
  }
  const rows = RINGS.length + 4;
  for (let j = 0; j < rows - 1; j++) {
    for (let i = 0; i < SEGMENTS; i++) {
      const p = j * row + i;
      indices.push(p, p + 1, p + row, p + 1, p + row + 1, p + row);
    }
  }
  const earthGeometry = new THREE.BufferGeometry();
  earthGeometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  const earthColors = new THREE.Float32BufferAttribute(new Float32Array(positions.length), 3);
  earthGeometry.setAttribute('color', earthColors);
  earthGeometry.setIndex(indices);
  // Vẽ trước bóng chân (renderOrder 0) để bóng nằm trên mặt đất.
  // Chỉ vẽ mặt ngoài: nếu vẽ hai mặt thì lúc đang mờ, thành đất phía sau lộ qua mặt trên.
  add(new THREE.Mesh(earthGeometry, basic({ vertexColors: true })), 1, -3);

  // Cỏ: gộp thành một lưới tam giác, tốn đúng một lần vẽ.
  const random = seeded(20261222);
  const blades: Array<{ x: number; z: number; ratio: number; shade: number }> = [];
  const bladePositions = new Float32Array(BLADES * 9);
  const bladeGeometry = new THREE.BufferGeometry();
  const bladePositionAttribute = new THREE.Float32BufferAttribute(bladePositions, 3);
  const bladeColors = new THREE.Float32BufferAttribute(new Float32Array(BLADES * 9), 3);
  for (let i = 0; i < BLADES; i++) {
    const a = random() * Math.PI * 2;
    const ratio = Math.sqrt(random()) * 0.98;
    const r = edgeRadius(a) * ratio;
    blades.push({ x: Math.cos(a) * r, z: Math.sin(a) * r, ratio, shade: 0.82 + random() * 0.36 });
  }
  bladeGeometry.setAttribute('position', bladePositionAttribute);
  bladeGeometry.setAttribute('color', bladeColors);
  const grass = add(
    new THREE.Mesh(bladeGeometry, basic({ vertexColors: true, side: THREE.DoubleSide })),
    1,
    -2
  );

  // Hoa nhỏ, chỉ khi trời quang.
  const flowerGeometry = new THREE.CircleGeometry(0.0085, 10);
  const flowers = new THREE.Group();
  const flowerMaterial = basic({ color: 0xffffff });
  fades.push({ material: flowerMaterial, base: 1 });
  for (const [x, z, h] of [
    [-0.27, 0.12, 0.052],
    [-0.21, 0.22, 0.045],
    [0.26, 0.17, 0.055],
    [0.31, 0.02, 0.05],
    [-0.33, -0.02, 0.05],
    [0.14, 0.3, 0.042],
  ]) {
    const flower = new THREE.Mesh(flowerGeometry, flowerMaterial);
    flower.position.set(x, h, z);
    flower.renderOrder = 3;
    flowers.add(flower);
  }
  group.add(flowers);

  // Vũng nước: vòng gợn loang ra rồi mờ dần.
  const rippleGeometry = new THREE.RingGeometry(0.82, 1, 40);
  const ripples = Array.from({ length: 5 }, (_, i) => {
    const mesh = new THREE.Mesh(
      rippleGeometry,
      basic({ color: 0xdcecff, opacity: 0, depthWrite: false })
    );
    mesh.rotation.x = -Math.PI / 2;
    const a = i * 2.4 + 0.5;
    mesh.position.set(Math.cos(a) * 0.22, 0.004, Math.sin(a) * 0.2);
    mesh.renderOrder = 3;
    group.add(mesh);
    return mesh;
  });

  // Mưa/tuyết rơi trong phạm vi mảnh đất, gộp vào một lưới.
  const MAX_FALL = 44;
  const fallAttribute = new THREE.Float32BufferAttribute(new Float32Array(MAX_FALL * 18), 3);
  const fallGeometry = new THREE.BufferGeometry();
  fallGeometry.setAttribute('position', fallAttribute);
  const falling = add(
    new THREE.Mesh(
      fallGeometry,
      basic({ color: 0xcfe2f7, side: THREE.DoubleSide, depthWrite: false })
    ),
    0.85,
    4
  );
  const fallSeeds = Array.from({ length: MAX_FALL }, () => ({
    a: random() * Math.PI * 2,
    r: Math.sqrt(random()) * RADIUS * 0.95,
    phase: random(),
  }));

  // Sương: vài dải mỏng trôi sát đất.
  const mist = new THREE.Group();
  const mistGeometry = new THREE.CircleGeometry(1, 40);
  const mistColors = new Float32Array(mistGeometry.getAttribute('position').count * 4).fill(1);
  for (let i = 1; i < mistColors.length / 4; i++) mistColors[i * 4 + 3] = 0;
  mistGeometry.setAttribute('color', new THREE.Float32BufferAttribute(mistColors, 4));
  const mistMaterial = basic({ color: 0xf2f6fa, vertexColors: true, depthWrite: false });
  fades.push({ material: mistMaterial, base: 0.8 });
  for (let i = 0; i < 4; i++) {
    const puff = new THREE.Mesh(mistGeometry, mistMaterial);
    puff.scale.set(0.3, 0.055 + 0.01 * i, 1);
    puff.position.set(0, 0.04 + 0.02 * i, 0.3 - 0.17 * i);
    puff.renderOrder = 4;
    mist.add(puff);
  }
  group.add(mist);

  function setWeather(weather: GroundWeather) {
    look = GROUND_LOOKS[weather.kind];
    const tint: Rgb = weather.isDay ? [1, 1, 1] : NIGHT;
    const top = srgb(look.top, tint);
    const rim = srgb(look.rim, tint);
    const soil = srgb(look.soil, tint);
    const deep = soil.clone().multiplyScalar(0.55);
    // Bóng mềm của thân người ở giữa mảnh đất, để hai chân bám đất.
    const center = top.clone().multiplyScalar(0.5);
    const rowColors = [center, top.clone().multiplyScalar(0.84), top, top, rim, rim, soil, soil, deep];
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < row; i++) {
        const c = rowColors[j];
        // Vân đất chỉ ở thành bên; mặt trên để phẳng cho khỏi hiện tia toả từ tâm.
        const grain = j < 6 ? 1 : 0.86 + 0.24 * Math.abs(Math.sin(i * 12.9898 + j * 78.233));
        earthColors.setXYZ(j * row + i, c.r * grain, c.g * grain, c.b * grain);
      }
    }
    earthColors.needsUpdate = true;

    const base = srgb(look.grassBase, tint);
    const tip = srgb(look.grassTip, tint);
    const next = seeded(7);
    blades.forEach((blade, i) => {
      const lean = (next() - 0.5) * 0.02;
      const grown = blade.ratio >= look.grassFrom;
      const nearFeet = Math.min(1, 0.35 + blade.ratio * 0.9);
      const height = grown ? (0.022 + next() * 0.036) * nearFeet * look.grassHeight : 0;
      const half = grown ? 0.0032 + next() * 0.0016 : 0;
      const p = i * 3;
      bladePositionAttribute.setXYZ(p, blade.x - half, -0.004, blade.z);
      bladePositionAttribute.setXYZ(p + 1, blade.x + half, -0.004, blade.z);
      bladePositionAttribute.setXYZ(p + 2, blade.x + lean, height, blade.z + lean * 0.4);
      const shade = blade.shade * (0.72 + 0.28 * Math.min(1, blade.ratio * 1.8));
      bladeColors.setXYZ(p, base.r * shade, base.g * shade, base.b * shade);
      bladeColors.setXYZ(p + 1, base.r * shade, base.g * shade, base.b * shade);
      bladeColors.setXYZ(p + 2, tip.r * shade, tip.g * shade, tip.b * shade);
    });
    bladePositionAttribute.needsUpdate = true;
    bladeColors.needsUpdate = true;
    grass.visible = look.grassHeight > 0;

    flowerMaterial.color.copy(srgb([1, 0.97, 0.86], tint));
    flowers.visible = look.flowers;
    for (const ripple of ripples) ripple.visible = look.wet;
    falling.visible = look.drops + look.flakes > 0;
    (falling.material as THREE.MeshBasicMaterial).color.copy(
      srgb(
        // Ban ngày tuyết ngả xanh nhạt: màn hình nền sáng thì hạt trắng tinh sẽ chìm mất.
        look.flakes
          ? weather.isDay
            ? [0.72, 0.83, 0.96]
            : [0.94, 0.97, 1]
          : weather.isDay
            ? [0.36, 0.55, 0.82]
            : [0.66, 0.78, 0.95],
        [1, 1, 1]
      )
    );
    mist.visible = look.mist;
    mistMaterial.color.copy(srgb([0.93, 0.95, 0.97], weather.isDay ? [1, 1, 1] : [0.55, 0.62, 0.8]));
  }

  function updateFalling() {
    const count = look.drops || look.flakes;
    const snow = look.flakes > 0;
    for (let i = 0; i < MAX_FALL; i++) {
      const seed = fallSeeds[i];
      const v = i * 6;
      if (i >= count) {
        for (let k = 0; k < 6; k++) fallAttribute.setXYZ(v + k, 0, -1, 0);
        continue;
      }
      const t = (time * (snow ? 0.16 : 1.5) + seed.phase) % 1;
      const y = 0.8 * (1 - t);
      const x = Math.cos(seed.a) * seed.r + (snow ? Math.sin(time * 0.9 + seed.phase * 9) * 0.025 : 0);
      const z = Math.sin(seed.a) * seed.r;
      // Hạt nhỏ dần ở hai đầu quãng rơi để không hiện/mất đột ngột.
      const grow = Math.min(1, t * 6, (1 - t) * 8);
      // Nhân vật cao khoảng 200 điểm ảnh: hạt mảnh hơn mức này thì không còn nhìn thấy.
      const size = 0.8 + seed.phase * 0.4;
      const w = (snow ? 0.0095 : 0.0034) * grow * size;
      const h = (snow ? 0.0095 : 0.042) * grow * size;
      fallAttribute.setXYZ(v, x - w, y, z);
      fallAttribute.setXYZ(v + 1, x, y - h, z);
      fallAttribute.setXYZ(v + 2, x + w, y, z);
      fallAttribute.setXYZ(v + 3, x - w, y, z);
      fallAttribute.setXYZ(v + 4, x + w, y, z);
      fallAttribute.setXYZ(v + 5, x, y + h, z);
    }
    fallAttribute.needsUpdate = true;
  }

  function update(deltaSeconds: number, standing: boolean) {
    const dt = Number.isFinite(deltaSeconds) ? Math.min(Math.max(deltaSeconds, 0), 0.1) : 0;
    time += dt;
    // Hiện chậm (0,5 giây), mất nhanh (0,2 giây) để mảnh đất không kịp trượt theo bước chân.
    const step = dt / (standing ? 0.5 : 0.2);
    opacity = standing ? Math.min(1, opacity + step) : Math.max(0, opacity - step);
    group.visible = opacity > 0.001;
    if (!group.visible) return;
    for (const { material, base } of fades) material.opacity = base * opacity;
    if (look.wet) {
      ripples.forEach((ripple, i) => {
        const t = (time * 0.7 + i * 0.23) % 1;
        const r = 0.012 + t * 0.07;
        ripple.scale.set(r, r, 1);
        (ripple.material as THREE.MeshBasicMaterial).opacity = opacity * 0.7 * (1 - t);
      });
    }
    if (falling.visible) updateFalling();
    if (look.mist) {
      mist.children.forEach((puff, i) => {
        puff.position.x = Math.sin(time * 0.22 + i * 1.9) * 0.09;
      });
    }
  }

  let lastX = Number.NaN;
  let stillFor = 0;
  function track(deltaSeconds: number, spot: GroundSpot) {
    const moved = !(Math.abs(spot.x - lastX) <= MOVE_EPSILON * spot.scale);
    lastX = spot.x;
    stillFor = moved || !spot.grounded ? 0 : stillFor + Math.max(0, deltaSeconds);
    if (spot.landed) {
      stillFor = SETTLE_SECONDS;
      opacity = 1;
    }
    const standing = stillFor >= SETTLE_SECONDS;
    if (opacity <= 0.001) group.position.set(spot.x, spot.y, spot.z);
    group.scale.set(spot.scale, spot.scale, spot.scale);
    const here = Math.abs(group.position.x - spot.x) <= 0.02 * spot.scale;
    if (here && standing) group.position.y = spot.y;
    update(deltaSeconds, standing && here);
  }

  setWeather(initial);
  update(0, false);

  return {
    group,
    setWeather,
    update,
    track,
    get visibility() {
      return opacity;
    },
    dispose() {
      group.traverse((object) => {
        const mesh = object as THREE.Mesh;
        mesh.geometry?.dispose();
        (mesh.material as THREE.Material | undefined)?.dispose();
      });
      group.clear();
    },
  };
}
