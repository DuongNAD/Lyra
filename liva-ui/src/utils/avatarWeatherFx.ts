/**
 * Mưa và tuyết quanh nhân vật, giọt đậu lòng bàn tay, toé trên đầu vai, hơi thở khi ủ tay.
 * Một lưới duy nhất, bộ đệm cấp phát một lần, không Math.random; dùng chung cho worker và luồng chính.
 * Đơn vị "mét" là mét của nhân vật cỡ thật, nhân với `scale` khi vẽ.
 */
import * as THREE from 'three';
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import type { Sky, SkyKind } from './avatarSky';

/** Trần số hạt: máy thường và hồ sơ máy yếu/Pi. */
export const WEATHER_BUDGET = { normal: 120, weak: 40 } as const;
/** Máy từ chừng này nhân trở xuống coi là yếu. */
const WEAK_CORES = 4;

export function weatherBudget(profile: string, cores?: number): number {
  return profile === 'pi' || (cores !== undefined && cores <= WEAK_CORES) ? WEATHER_BUDGET.weak : WEATHER_BUDGET.normal;
}

/** Hiện dần và tan dần (giây). */
export const SKY_FADE_IN_S = 0.6;
export const SKY_FADE_OUT_S = 1;
/** Động tác bị ngắt (xách gáy, cử chỉ khác) thì mưa/tuyết do nó gây ra tan nhanh. */
export const SKY_CUT_S = 0.3;
/** Hứng ngắn hơn chừng này mà đã hết cử chỉ là bị ngắt (clip dài 6,2 giây). */
const CATCH_DONE_S = 4.5;
/** Phần trần hạt để dành cho giọt trên tay, toé và hơi thở. */
const FX_SHARE = 0.2;
/** Số hạt rơi ở máy thường; bão lấy hết phần trần còn lại. */
const FALLING: Record<SkyKind, number> = { rain: 67, storm: 96, snow: 54 };
/** Tốc độ rơi (m/s): mưa chậm hơn ngoài đời một chút cho nhìn rõ, tuyết lượn. */
const FALL_SPEED: Record<SkyKind, number> = { rain: 1.9, storm: 2.6, snow: 0.3 };
/** Độ nghiêng theo gió (m ngang trên mỗi m rơi). */
const WIND: Record<SkyKind, number> = { rain: 0.13, storm: 0.28, snow: 0 };
/** Giảm chuyển động: thưa và chậm lại. */
const CALM_COUNT = 0.45;
const CALM_SPEED = 0.55;
/** Vùng rơi nửa bề ngang / nửa bề sâu (m); phân bố dồn giữa nên không lộ biên. */
const SPREAD_X = 0.78;
const SPREAD_Z = 0.5;
/** Đỉnh vùng rơi cao hơn khớp đầu chừng này (m): trên cả tóc và tai của model cao nhất. */
export const SPAWN_ABOVE_HEAD = 0.55;

/** Giọt đậu lòng bàn tay mỗi lần hứng. */
export const CATCH_DROPS = 7;
export const CATCH_FLAKES = 5;
const DROP_GAP_S = 0.22;
const DROP_FALL_S = 0.34;
const FLAKE_GAP_S = 0.34;
const FLAKE_FALL_S = 0.9;
export const FLAKE_MELT_S = 1.5;
/** "Giữ tay hứng": lòng ngửa (pháp tuyến hướng lên), gần đứng yên và đủ lâu. Đọc từ tư thế của clip. */
const PALM_UP_MIN = 0.55;
const PALM_STILL_SPEED = 0.3;
const PALM_STILL_S = 0.12;
/** Mặt lòng bàn tay cách đường xương chừng này (m). */
const PALM_SKIN = 0.014;
/** Đẩy hạt trên tay về phía camera để không chìm trong lưới bàn tay (m). */
const PALM_LIFT = 0.016;
const DRAIN_S = 0.7;
const DRIP_GAP_S = 0.11;
const GRAVITY = 2.6;
const BODY_SPLASH_GAP_S = 0.28;
/** Ba lớp mưa gần / giữa / xa: độ dài, độ đậm. */
const RAIN_LAYERS = [
  { length: 1.25, alpha: 0.75 },
  { length: 1, alpha: 0.68 },
  { length: 0.7, alpha: 0.6 },
] as const;
/** Vùng mặt (nửa rộng, nửa cao, m): hạt phía trước không vẽ đè lên. */
const FACE_X = 0.14;
const FACE_Y = 0.15;
/** Mặt đất dưới chân (m): chỉ hạt chạm trong vòng này mới gợn hay nằm lại. */
const GROUND_R = 0.42;
const SNOW_REST_S = 0.5;
/** Tuyết rơi lâu chừng này thì đọng trên tóc và vai. */
export const SETTLED_AFTER_S = 20;
/** Chỗ đọng: xương, lệch ngang, cao, ra trước (m). */
const SETTLED = [
  ['head', -0.055, 0.2, 0.075],
  ['head', 0.04, 0.215, 0.07],
  ['leftUpperArm', 0.015, 0.045, 0.065],
  ['leftUpperArm', -0.035, 0.055, 0.06],
  ['rightUpperArm', -0.015, 0.045, 0.065],
] as const;
const FLAKE_TEXTURE_PX = 64;
/** Vệt mưa không mảnh hơn chừng này trên màn hình (px), ở mọi cỡ nhân vật. */
export const MIN_STREAK_PX = 1.5;
/** Hai luồng hơi: khi tay tới gần miệng, hoặc muộn nhất sau chừng này giây. */
const BREATH_PUFFS = 2;
const BREATH_GAP_S = 1.2;
const BREATH_LATEST_S = 1.6;
const BREATH_NEAR = 0.3;

/** Hình hạt trong shader; phần lẻ của `Star` mang góc xoay (một phần sáu vòng). */
const Shape = { Streak: 0, Drop: 1, Soft: 2, Snow: 3, Star: 4, Ring: 5, Pool: 6 } as const;
const Fx = { Free: 0, Splash: 1, Drop: 2, Flake: 3, Breath: 4, Ripple: 5, Rest: 6 } as const;
type FxType = (typeof Fx)[keyof typeof Fx];

type Rgb = readonly [number, number, number];
const WATER: Rgb = [0.66, 0.76, 0.88];
const SNOW: Rgb = [0.98, 0.99, 1];
const BREATH: Rgb = [0.74, 0.81, 0.91];

const VERTEX = /* glsl */ `
attribute vec4 tint;
attribute vec4 info;
uniform float screenWidth;
varying vec4 vTint;
varying vec3 vInfo;
void main() {
  vTint = tint;
  vInfo = info.xyz;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  // Vệt mưa (info.z = 0): nới hai mép cho đủ bề rộng tối thiểu trên màn hình.
  if (info.z < 0.5) {
    float lack = ${MIN_STREAK_PX.toFixed(1)} / screenWidth * gl_Position.w - info.w * projectionMatrix[0][0];
    gl_Position.x += info.x * max(0.0, lack);
  }
}`;

// Không viền: mưa là vệt xám xanh trong, sáng ở đầu dưới; tuyết trắng có bóng mờ lệch xuống
// nên vẫn thấy trên nền trắng của màn hình phía sau.
const FRAGMENT = /* glsl */ `
uniform sampler2D flake;
varying vec4 vTint;
varying vec3 vInfo;

float snow(vec2 p, float shape, float turn) {
  float r = length(p);
  if (shape < 3.5) return 1.0 - smoothstep(0.25, 1.0, r);
  // Ngoài vòng tròn thì bỏ (xoay quá mép texture sẽ kéo thành vệt chéo); nhân thay vì thoát sớm
  // để GPU vẫn chọn đúng mức mipmap ở mép.
  float c = cos(turn);
  float s = sin(turn);
  return texture2D(flake, mat2(c, s, -s, c) * p * 0.5 + 0.5).a * step(r, 0.98);
}

void main() {
  vec2 p = vInfo.xy;
  float shape = floor(vInfo.z + 0.001);
  vec3 color = vTint.rgb;
  float alpha;
  if (shape < 0.5) {
    float across = abs(p.x);
    alpha = (1.0 - smoothstep(0.75, 1.0, across)) * (1.0 - 0.75 * smoothstep(-0.6, 1.0, p.y)) * (1.0 - smoothstep(0.82, 1.0, -p.y));
    float light = (1.0 - smoothstep(0.0, 0.8, across)) * (1.0 - smoothstep(-0.9, 0.3, p.y));
    color = mix(vec3(0.4, 0.5, 0.65), vec3(0.92, 0.96, 1.0), light);
  } else if (shape < 1.5) {
    float r = length(p);
    alpha = 1.0 - smoothstep(0.6, 1.0, r);
    color = mix(vTint.rgb, vec3(0.93, 0.97, 1.0), 1.0 - smoothstep(0.0, 0.35, r));
  } else if (shape < 2.5) {
    float r = length(p);
    alpha = exp(-3.0 * r * r) * (1.0 - smoothstep(0.8, 1.0, r));
  } else if (shape < 4.5) {
    float turn = fract(vInfo.z + 0.001) * 1.1635;
    vec2 q = p * 1.3;
    float body = snow(q - vec2(0.0, 0.12), shape, turn);
    float shade = snow(q + vec2(-0.08, 0.2), shape, turn) * 0.45;
    alpha = max(body, shade);
    // Bóng đậm màu mà nhạt: nền sáng vẫn rõ như cũ, nền tối chỉ còn một nửa.
    color = mix(vec3(0.33, 0.41, 0.54), vTint.rgb, body / max(alpha, 0.001));
  } else if (shape < 5.5) {
    float r = length(p);
    alpha = smoothstep(0.5, 0.78, r) * (1.0 - smoothstep(0.82, 1.0, r));
  } else {
    float r = length(p);
    float rim = smoothstep(0.4, 0.95, r);
    alpha = (1.0 - smoothstep(0.8, 1.0, r)) * mix(0.5, 0.8, rim);
    color = mix(vec3(0.82, 0.9, 0.98), vec3(0.54, 0.66, 0.82), rim);
  }
  alpha *= vTint.a;
  if (alpha < 0.01) discard;
  gl_FragColor = vec4(color, alpha);
}`;

/** Bông tuyết sáu cánh, mỗi cánh hai nhánh con; vẽ bằng mã nên worker cũng dựng được. */
function flakeTexture(): THREE.DataTexture {
  const n = FLAKE_TEXTURE_PX;
  const data = new Uint8Array(n * n * 4).fill(255);
  const SIN = Math.sin(Math.PI / 3);
  const segment = (x: number, y: number, ax: number, ay: number, bx: number, by: number) => {
    const t = clamp01(((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2));
    return Math.hypot(x - ax - (bx - ax) * t, y - ay - (by - ay) * t);
  };
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const x = ((i + 0.5) / n) * 2 - 1;
      const y = ((j + 0.5) / n) * 2 - 1;
      const r = Math.hypot(x, y);
      // Gập mọi điểm về một cánh (đối xứng sáu và soi gương).
      const angle = Math.abs(((Math.atan2(y, x) + Math.PI * 2) % (Math.PI / 3)) - Math.PI / 6);
      const u = r * Math.cos(angle);
      const v = r * Math.sin(angle);
      const d = Math.min(
        segment(u, v, 0, 0, 0.78, 0),
        segment(u, v, 0.42, 0, 0.42 + 0.24 * 0.5, 0.24 * SIN)
      );
      data[(j * n + i) * 4 + 3] = Math.round(255 * Math.max(clamp01((0.15 - d) / 0.09), clamp01((0.24 - r) / 0.1)));
    }
  }
  const texture = new THREE.DataTexture(data, n, n);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

/** Số giả ngẫu nhiên 0..1 từ hai số nguyên. */
function hash(a: number, b: number): number {
  let t = Math.imul(a ^ 0x5bd1e995, 0x27d4eb2d) ^ Math.imul(b + 0x165667b1, 0x2545f491);
  t = Math.imul(t ^ (t >>> 15), 0x85ebca6b);
  return ((t ^ (t >>> 13)) >>> 0) / 4294967296;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

interface Particle {
  type: FxType;
  age: number;
  life: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  size: number;
  /** Tay nhận giọt/bông (0 trái, 1 phải). */
  hand: number;
}

interface Hand {
  readonly side: 'left' | 'right';
  readonly palm: THREE.Vector3;
  readonly previous: THREE.Vector3;
  seen: boolean;
  still: number;
  holding: boolean;
  /** Vũng nước đọng 0..1. */
  pool: number;
  drip: number;
}

export interface WeatherFrame {
  /** Đang bị xách hoặc rơi: động tác hứng coi như bị ngắt. */
  lifted?: boolean;
  vrm: VRM | null;
  sky: Sky;
  /** Cỡ nhân vật (`avatarScale`). */
  scale: number;
  /** Độ hiện của mảnh đất 0..1: mưa thật mờ đi theo đất khi nhân vật bước đi. */
  ground: number;
}

export interface AvatarWeatherFx {
  update(deltaSeconds: number, frame: WeatherFrame): void;
  /** Số đo để kiểm thử và chẩn đoán. */
  snapshot(): {
    particles: number;
    /** Loại đang rơi (hay vừa rơi). */
    kind: SkyKind;
    intensity: number;
    hits: number;
    lastHit: THREE.Vector3;
    holding: readonly boolean[];
    pools: readonly number[];
    breaths: number;
    splashes: number;
  };
  dispose(): void;
}

export function createAvatarWeatherFx(
  scene: Pick<THREE.Scene, 'add' | 'remove'>,
  options: { budget: number; calm: boolean }
): AvatarWeatherFx {
  const { budget, calm } = options;
  const fxSlots = Math.floor(budget * FX_SHARE);
  const fallSlots = budget - fxSlots;
  const speedScale = calm ? CALM_SPEED : 1;
  // Hai chỗ cuối của phần hiệu ứng dành cho hai vũng nước.
  const particles: Particle[] = Array.from({ length: fxSlots - 2 }, () => ({
    type: Fx.Free as FxType, age: 0, life: 0, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, size: 0, hand: 0,
  }));
  const hands: [Hand, Hand] = (['left', 'right'] as const).map((side) => ({
    side, palm: new THREE.Vector3(), previous: new THREE.Vector3(), seen: false, still: 0, holding: false, pool: 0, drip: 0,
  })) as [Hand, Hand];

  let mesh: THREE.Mesh | null = null;
  let geometry: THREE.BufferGeometry;
  let texture: THREE.DataTexture;
  /**
   * Pha rơi 0..1 và số vòng đã rơi của từng hạt. Cộng dồn theo dt: tính từ tổng thời gian chia chiều cao
   * (đổi theo đầu từng khung) thì app mở lâu hạt nhảy loạn và bay ngược.
   */
  const fall = Float64Array.from({ length: fallSlots }, (_, i) => hash(i, 11));
  const laps = new Int32Array(fallSlots);
  let snowFor = 0;
  let onGround = false;
  let position!: THREE.BufferAttribute;
  let tint!: THREE.BufferAttribute;
  let info!: THREE.BufferAttribute;
  let written = 0;
  let dim = 1;

  let model: VRM | null = null;
  let time = 0;
  let intensity = 0;
  let kind: SkyKind = 'rain';
  /** Loại đang rơi lúc bắt đầu hứng; giữ tới hết động tác. */
  let held: SkyKind | null = null;
  let cut = false;
  let quick = false;
  let gesture: string | null = null;
  let gestureTime = 0;
  let caught = 0;
  let nextCatch = 0;
  let nextBody = 0;
  let bodyTurn = 0;
  let puffs = 0;
  let nextPuff = 0;
  let serial = 0;
  let hits = 0;
  let breaths = 0;
  let splashes = 0;
  const lastHit = new THREE.Vector3();

  const head = new THREE.Vector3();
  const centre = new THREE.Vector3();
  const mouth = new THREE.Vector3();
  const forward = new THREE.Vector3();
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const normal = new THREE.Vector3();
  const quaternion = new THREE.Quaternion();
  let floor = 0;
  let top = 0;

  function build() {
    geometry = new THREE.BufferGeometry();
    position = new THREE.BufferAttribute(new Float32Array(budget * 18), 3);
    tint = new THREE.BufferAttribute(new Float32Array(budget * 24), 4);
    info = new THREE.BufferAttribute(new Float32Array(budget * 24), 4);
    geometry.setAttribute('position', position);
    geometry.setAttribute('tint', tint);
    geometry.setAttribute('info', info);
    texture = flakeTexture();
    mesh = new THREE.Mesh(
      geometry,
      new THREE.ShaderMaterial({
        uniforms: { flake: { value: texture }, screenWidth: { value: 360 } },
        vertexShader: VERTEX,
        fragmentShader: FRAGMENT,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
      })
    );
    // Bề rộng khung vẽ theo px màn hình (CSS), để tính bề rộng tối thiểu của vệt.
    const material = mesh.material as unknown as { uniforms: { screenWidth: { value: number } } };
    const size = new THREE.Vector2();
    mesh.onBeforeRender = (renderer: { getSize?: (target: THREE.Vector2) => THREE.Vector2 }) => {
      const width = renderer.getSize?.(size).x;
      if (width) material.uniforms.screenWidth.value = width;
    };
    mesh.name = 'avatarWeatherFx';
    mesh.renderOrder = 5;
    mesh.frustumCulled = false;
    scene.add(mesh);
  }

  const CORNERS = [-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1];
  /** Một hạt = hai tam giác quay mặt về camera; `shear` là độ lệch ngang giữa đầu và đuôi. */
  function quad(x: number, y: number, z: number, w: number, h: number, shear: number, rgb: Rgb, alpha: number, shape: number) {
    // Hơi thở (Soft) không thuộc mưa tuyết.
    if (shape !== Shape.Soft) alpha *= dim;
    if (written >= budget || alpha <= 0.01) return;
    const base = written * 6;
    for (let i = 0; i < 6; i++) {
      const u = CORNERS[i * 2];
      const v = CORNERS[i * 2 + 1];
      position.setXYZ(base + i, x + u * w + v * shear, y + v * h, z);
      tint.setXYZW(base + i, rgb[0], rgb[1], rgb[2], alpha);
      info.setXYZW(base + i, u, v, shape, w);
    }
    written += 1;
  }

  function bone(vrm: VRM, name: string, out: THREE.Vector3): boolean {
    const key = name as VRMHumanBoneName;
    const node = vrm.humanoid?.getRawBoneNode?.(key) ?? vrm.humanoid?.getNormalizedBoneNode(key);
    if (!node?.getWorldPosition) return false;
    node.getWorldPosition(out);
    return true;
  }

  function readBody(vrm: VRM, s: number): boolean {
    if (!bone(vrm, 'head', head) || !bone(vrm, 'hips', centre)) return false;
    floor = bone(vrm, 'leftFoot', a) && bone(vrm, 'rightFoot', b) ? Math.min(a.y, b.y) - 0.07 * s : head.y - 1.4 * s;
    top = head.y + SPAWN_ABOVE_HEAD * s;
    return true;
  }

  function readHand(vrm: VRM, hand: Hand, dt: number, s: number) {
    const { side } = hand;
    if (
      !bone(vrm, `${side}Hand`, hand.palm) ||
      !bone(vrm, `${side}IndexProximal`, a) ||
      !bone(vrm, `${side}LittleProximal`, b)
    ) {
      hand.holding = false;
      return;
    }
    a.sub(hand.palm);
    b.sub(hand.palm);
    normal.crossVectors(a, b).normalize();
    if (side === 'left') normal.negate();
    // Tâm lòng bàn tay: giữa cổ tay và hàng khớp ngón, nhô ra mặt da.
    hand.palm.addScaledVector(a, 0.33).addScaledVector(b, 0.33).addScaledVector(normal, PALM_SKIN * s);
    const speed = hand.seen && dt > 0 ? hand.palm.distanceTo(hand.previous) / dt / s : Infinity;
    hand.previous.copy(hand.palm);
    hand.seen = true;
    const ready = normal.y > PALM_UP_MIN && speed < PALM_STILL_SPEED && hand.palm.y > centre.y;
    hand.still = ready ? hand.still + dt : 0;
    hand.holding = hand.still >= PALM_STILL_S;
  }

  function spawn(type: FxType, life: number, x: number, y: number, z: number, size: number): Particle | null {
    const p = particles.find((q) => q.type === Fx.Free);
    if (!p) return null;
    p.type = type;
    p.age = 0;
    p.life = life;
    p.x = x;
    p.y = y;
    p.z = z;
    p.vx = p.vy = p.vz = 0;
    p.size = size;
    p.hand = 0;
    return p;
  }

  function splash(x: number, y: number, z: number, count: number, size: number, s: number) {
    for (let i = 0; i < count; i++) {
      serial += 1;
      const p = spawn(Fx.Splash, 0.22 + 0.12 * hash(serial, 1), x, y, z, size);
      if (!p) return;
      const side = count > 1 ? (i / (count - 1)) * 2 - 1 : 0;
      p.vx = (side * 0.22 + (hash(serial, 2) - 0.5) * 0.14) * s;
      p.vy = (0.26 + 0.3 * hash(serial, 3)) * s;
      p.vz = (hash(serial, 4) - 0.3) * 0.2 * s;
      splashes += 1;
    }
  }

  function scheduleCatch(s: number) {
    const snow = kind === 'snow';
    if (gesture !== 'rain_catch' || caught >= (snow ? CATCH_FLAKES : CATCH_DROPS) || time < nextCatch) return;
    const turn = hands[caught % 2].holding ? caught % 2 : 1 - (caught % 2);
    if (!hands[turn].holding) return;
    serial += 1;
    const p = spawn(snow ? Fx.Flake : Fx.Drop, snow ? FLAKE_FALL_S + FLAKE_MELT_S : DROP_FALL_S, 0, 0, 0, snow ? 0.015 : 0.009);
    if (!p) return;
    p.hand = turn;
    // Lệch nhau tối đa cỡ 1 cm quanh tâm lòng bàn tay.
    p.x = (hash(serial, 5) - 0.5) * (snow ? 0.038 : 0.018) * s;
    p.z = (hash(serial, 6) - 0.5) * 0.012 * s;
    caught += 1;
    nextCatch = time + (snow ? FLAKE_GAP_S : DROP_GAP_S);
  }

  function bodySplashes(vrm: VRM, s: number) {
    if (kind === 'snow' || intensity < 0.6 || time < nextBody) return;
    nextBody = time + BODY_SPLASH_GAP_S * (calm ? 3 : 1);
    bodyTurn += 1;
    const jitter = (hash(bodyTurn, 7) - 0.5) * s;
    const which = bodyTurn % 3;
    if (which === 0) splash(head.x + jitter * 0.13, head.y + 0.21 * s, head.z + 0.08 * s, 2, 0.0048, s);
    else if (bone(vrm, which === 1 ? 'leftUpperArm' : 'rightUpperArm', a)) {
      splash(a.x + jitter * 0.06, a.y + 0.04 * s, a.z + 0.07 * s, 2, 0.0048, s);
    }
  }

  function breathe(vrm: VRM, s: number) {
    if (gesture !== 'warm_hands' || puffs >= BREATH_PUFFS || time < nextPuff) return;
    const node = vrm.humanoid?.getRawBoneNode?.('head' as VRMHumanBoneName);
    forward.set(0, 0, vrm.meta?.metaVersion === '0' ? -1 : 1);
    // Xương thô có hướng nghỉ tuỳ model: lấy hướng nhìn từ xương chuẩn hoá, cộng góc quay cả người.
    const look = vrm.humanoid?.getNormalizedBoneNode('head' as VRMHumanBoneName) ?? node;
    if (look?.getWorldQuaternion) forward.applyQuaternion(look.getWorldQuaternion(quaternion));
    mouth.copy(head).addScaledVector(forward, 0.095 * s);
    mouth.y += 0.022 * s;
    const near = hands.some((h) => h.seen && h.palm.distanceTo(mouth) < BREATH_NEAR * s);
    if (!near && gestureTime < BREATH_LATEST_S) return;
    for (let i = 0; i < 4; i++) {
      serial += 1;
      const p = spawn(Fx.Breath, 1.1 + 0.25 * i, mouth.x, mouth.y, mouth.z + 0.02 * s, 0.011 + 0.0035 * i);
      if (!p) break;
      p.vx = (forward.x * (0.1 + 0.035 * i) + (hash(serial, 8) - 0.5) * 0.08) * s;
      p.vy = (-0.042 + 0.008 * i) * s;
      p.vz = forward.z * (0.1 + 0.035 * i) * s;
    }
    puffs += 1;
    breaths += 1;
    nextPuff = time + BREATH_GAP_S;
  }

  /** 0 nếu hạt phía trước đè lên mặt, 1 nếu ở ngoài; mờ dần ở mép. */
  function clearOfFace(x: number, y: number, z: number, halfHeight: number, s: number): number {
    if (z < head.z - 0.04 * s) return 1;
    const dx = Math.abs(x - head.x) / (FACE_X * s);
    const dy = Math.max(0, Math.abs(y - head.y - 0.07 * s) - halfHeight) / (FACE_Y * s);
    return clamp01((Math.hypot(dx, dy) - 1) * 2.5);
  }

  /** Hạt vừa chạm đất: gợn và tia nhỏ (mưa) hay nằm lại rồi mờ (tuyết). Chừa chỗ cho hạt trên tay. */
  function land(x: number, z: number, snow: boolean, size: number, s: number) {
    if (!onGround || Math.hypot(x - centre.x, z - centre.z) > GROUND_R * s) return;
    let free = 0;
    for (const p of particles) if (p.type === Fx.Free) free += 1;
    if (free <= particles.length * 0.4) return;
    const y = floor + 0.012 * s;
    if (snow) spawn(Fx.Rest, SNOW_REST_S + 0.5, x, y, z, size);
    else {
      spawn(Fx.Ripple, 0.4, x, y, z, 0.05);
      splash(x, y, z, 1, 0.0045, s);
    }
  }

  function settled(vrm: VRM, s: number) {
    const grow = clamp01((snowFor - SETTLED_AFTER_S) / 6) * intensity;
    if (grow <= 0 || budget <= WEATHER_BUDGET.weak) return;
    for (let i = 0; i < SETTLED.length; i++) {
      const [name, dx, dy, dz] = SETTLED[i];
      if (!bone(vrm, name, a)) continue;
      const r = (0.008 + 0.004 * hash(i, 21)) * s;
      quad(a.x + dx * s, a.y + dy * s, a.z + dz * s, r, r * 0.7, 0, SNOW, 0.9 * grow, Shape.Snow);
    }
  }

  function falling(dt: number, s: number) {
    const snow = kind === 'snow';
    const share = (calm ? CALM_COUNT : 1) * (fallSlots / (WEATHER_BUDGET.normal - Math.floor(WEATHER_BUDGET.normal * FX_SHARE)));
    const count = Math.min(fallSlots, Math.round(FALLING[kind] * share));
    const height = Math.max(0.1, top - floor);
    const wind = WIND[kind];
    for (let i = 0; i < count; i++) {
      const phase = hash(i, 11);
      const size = hash(i, 13);
      // Trước thân thưa bằng nửa phía sau; hạt trước là lớp gần, phía sau chia giữa và xa.
      const front = i % 3 === 0;
      const layer = RAIN_LAYERS[front ? 0 : i % 3];
      const pace = FALL_SPEED[kind] * (0.82 + 0.36 * hash(i, 12)) * (snow ? 1 : 0.8 + 0.2 * layer.length) * speedScale * s;
      const t = fall[i] + (dt * pace) / height;
      const wrapped = Math.floor(t);
      const u = (fall[i] = t - wrapped);
      const lane = (turn: number) => {
        const tri = hash(i, turn * 4) + hash(i, turn * 4 + 1) - 1;
        const deep = hash(i, turn * 4 + 2);
        return {
          tri,
          x: centre.x + tri * SPREAD_X * s,
          z: centre.z + (front ? 0.12 + deep * (SPREAD_Z - 0.12) : -0.08 - deep * (SPREAD_Z - 0.08)) * s,
        };
      };
      if (wrapped > 0) {
        if (intensity > 0.5) {
          const last = lane(laps[i]);
          land(last.x + wind * 0.5 * height, last.z, snow, (0.011 + 0.008 * size) * s, s);
        }
        laps[i] += wrapped;
      }
      const at = lane(laps[i]);
      let x = at.x + wind * (u - 0.5) * height;
      let z = at.z;
      const y = top - u * height;
      // Mờ ở đỉnh, đáy và mép.
      let fade = clamp01(u / 0.14) * clamp01((1 - u) / 0.05) * clamp01((1 - Math.abs(at.tri)) / 0.4) * intensity;
      if (snow) {
        const sway = time * (0.5 + 0.6 * size) * speedScale + phase * 6.283;
        x += Math.sin(sway) * 0.06 * s;
        z += Math.cos(sway) * 0.03 * s;
        const star = i % 4 === 1;
        const r = (star ? 0.021 + 0.007 * size : 0.0145 + 0.011 * size) * (front ? 1.15 : 1) * s;
        fade *= clearOfFace(x, y, z, r, s);
        // Góc xoay chậm, nằm trong phần lẻ của mã hình (bông sáu cánh lặp sau 60 độ).
        const turn = (((time * (0.12 + 0.16 * size) * (i % 2 ? 1 : -1) + phase) % 1) + 1) % 1;
        quad(x, y, z, r, r, 0, SNOW, (front ? 0.95 : 0.8) * fade, star ? Shape.Star + 0.9 * turn : Shape.Snow);
      } else {
        const half = (0.062 + 0.026 * size) * layer.length * s;
        fade *= clearOfFace(x, y, z, half, s);
        quad(x, y, z, (0.0027 + 0.0007 * size) * s, half, -wind * half, WATER, layer.alpha * fade, Shape.Streak);
      }
    }
  }

  function effects(dt: number, s: number) {
    for (const p of particles) {
      if (p.type === Fx.Free) continue;
      p.age += dt;
      const hand = hands[p.hand];
      if (p.type === Fx.Ripple || p.type === Fx.Rest) {
        if (p.age >= p.life) {
          p.type = Fx.Free;
          continue;
        }
        const u = p.age / p.life;
        if (p.type === Fx.Ripple) {
          const r = p.size * (0.3 + 0.7 * u) * s;
          // Vũng trên tay đi theo tay; gợn trên đất đứng yên.
          const x = p.hand ? hands[p.hand - 1].palm.x + p.x : p.x;
          const y = p.hand ? hands[p.hand - 1].palm.y + p.y : p.y;
          const z = p.hand ? hands[p.hand - 1].palm.z + p.z : p.z;
          quad(x, y, z, r, r * 0.38, 0, WATER, 0.85 * (1 - u), Shape.Ring);
        } else {
          const fade = clamp01((p.life - p.age) / (p.life - SNOW_REST_S));
          quad(p.x, p.y, p.z, p.size, p.size * 0.55, 0, SNOW, 0.9 * fade, Shape.Snow);
        }
        continue;
      }
      if (p.type === Fx.Splash || p.type === Fx.Breath) {
        if (p.age >= p.life) {
          p.type = Fx.Free;
          continue;
        }
        const u = p.age / p.life;
        if (p.type === Fx.Splash) p.vy -= GRAVITY * s * dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.z += p.vz * dt;
        if (p.type === Fx.Splash) quad(p.x, p.y, p.z, p.size * s, p.size * s, 0, WATER, 0.85 * (1 - u * u), Shape.Drop);
        else {
          const r = p.size * (1 + 1.5 * u) * s;
          quad(p.x, p.y, p.z, r, r, 0, BREATH, 0.5 * Math.sin(Math.PI * Math.min(1, u * 1.15)), Shape.Soft);
        }
        continue;
      }
      const fall = p.type === Fx.Flake ? FLAKE_FALL_S : DROP_FALL_S;
      const u = Math.min(1, p.age / fall);
      const x = hand.palm.x + p.x;
      const z = hand.palm.z + p.z + PALM_LIFT * s;
      const rise = Math.max(0, top - hand.palm.y);
      if (p.type === Fx.Drop) {
        if (u >= 1) {
          p.type = Fx.Free;
          hits += 1;
          lastHit.set(x, hand.palm.y, z);
          hand.pool = Math.min(1, hand.pool + 0.24);
          splash(x, hand.palm.y, z, calm ? 2 : 3, 0.0042, s);
          const ring = spawn(Fx.Ripple, 0.45, p.x, 0.001 * s, PALM_LIFT * s + 0.002 * s, 0.038);
          if (ring) ring.hand = p.hand + 1;
          continue;
        }
        const half = 0.06 * s;
        quad(x, hand.palm.y + rise * (1 - u ** 1.5) + half * (1 - u), z, 0.0036 * s, half, 0, WATER, 0.8 * clamp01(u * 5), Shape.Streak);
        continue;
      }
      if (p.age >= p.life) {
        p.type = Fx.Free;
        continue;
      }
      const melt = clamp01((p.age - fall) / FLAKE_MELT_S);
      if (u >= 1 && p.vy === 0) {
        p.vy = 1;
        hits += 1;
        lastHit.set(x, hand.palm.y, z);
      }
      const r = p.size * (1 - 0.55 * melt) * s;
      // Bông đã đậu nằm xoè quanh lòng tay, hơi dẹt như đang tan.
      const landed = u >= 1;
      quad(x, hand.palm.y + rise * (1 - u) + (landed ? r * 0.3 : 0), z, r, landed ? r * 0.75 : r, 0, SNOW, clamp01(u * 4) * (1 - melt * melt), Shape.Star + 0.9 * ((p.size * 997 + p.x * 4099) % 1 + 1) % 1);
    }
  }

  function pools(dt: number, s: number) {
    for (const hand of hands) {
      if (hand.pool <= 0) continue;
      const x = hand.palm.x;
      const z = hand.palm.z + PALM_LIFT * s;
      // Hạ tay hay lật tay (hoặc hết động tác): vũng chảy xuống thành vài giọt.
      if (!hand.holding || gesture !== 'rain_catch') {
        hand.pool = Math.max(0, hand.pool - dt / DRAIN_S);
        hand.drip -= dt;
        if (hand.drip <= 0) {
          hand.drip = DRIP_GAP_S;
          serial += 1;
          spawn(Fx.Splash, 0.4, x + (hash(serial, 9) - 0.5) * 0.05 * s, hand.palm.y, z, 0.0055);
        }
      }
      const w = (0.012 + 0.016 * hand.pool) * s;
      quad(x, hand.palm.y, z, w, w * 0.42, 0, WATER, 0.8 * clamp01(hand.pool * 2), Shape.Pool);
      quad(x - w * 0.3, hand.palm.y + w * 0.12, z, w * 0.2, w * 0.14, 0, SNOW, clamp01(hand.pool * 2), Shape.Soft);
    }
  }

  function reset() {
    for (const p of particles) p.type = Fx.Free;
    for (const hand of hands) {
      hand.seen = false;
      hand.holding = false;
      hand.still = 0;
      hand.pool = 0;
    }
    snowFor = 0;
  }

  function idle() {
    if (!mesh?.visible) return;
    mesh.visible = false;
    geometry.setDrawRange(0, 0);
    written = 0;
  }

  function update(deltaSeconds: number, frame: WeatherFrame) {
    const dt = Number.isFinite(deltaSeconds) ? Math.min(Math.max(deltaSeconds, 0), 0.1) : 0;
    const { vrm, sky } = frame;
    if (vrm !== model) {
      model = vrm;
      reset();
    }
    if (sky.gesture !== gesture) {
      if (gesture === 'rain_catch' && (sky.gesture !== null || gestureTime < CATCH_DONE_S)) quick = true;
      gesture = sky.gesture;
      held = null;
      cut = false;
      gestureTime = 0;
      caught = 0;
      puffs = 0;
      nextCatch = time + 0.1;
      nextPuff = time + 0.5;
    }
    time += dt;
    gestureTime += dt;
    // Bị nhấc lên giữa chừng: hết hứng, kể cả khi cử chỉ còn chạy tiếp sau lúc đáp.
    if (frame.lifted && gesture === 'rain_catch' && !cut) cut = quick = true;
    const catching = gesture === 'rain_catch' && !cut;
    // Đang hứng mà trời đổi thì vẫn rơi loại cũ; hết động tác mới theo trời thật.
    const shown = catching ? (held ??= sky.kind) : sky.real;
    if (shown) kind = shown;
    snowFor = shown === 'snow' ? snowFor + dt : 0;
    const target = catching ? 1 : sky.real ? clamp01(frame.ground) : 0;
    if (catching || sky.real) quick = false;
    intensity =
      target > intensity
        ? Math.min(target, intensity + dt / SKY_FADE_IN_S)
        : Math.max(target, intensity - dt / (quick ? SKY_CUT_S : SKY_FADE_OUT_S));
    // Ngắt: giọt trên tay và tia toé cũng mờ theo rồi bỏ.
    dim = quick ? intensity : 1;
    if (quick && intensity === 0) {
      for (const p of particles) if (p.type !== Fx.Breath) p.type = Fx.Free;
      for (const hand of hands) hand.pool = 0;
      quick = false;
      dim = 1;
    }
    const busy =
      intensity > 0 ||
      gesture === 'warm_hands' ||
      hands.some((h) => h.pool > 0) ||
      particles.some((p) => p.type !== Fx.Free);
    const s = frame.scale;
    if (!vrm || !busy || !readBody(vrm, s)) {
      if (!busy) for (const hand of hands) hand.seen = hand.holding = false;
      idle();
      return;
    }
    if (!mesh) build();
    for (const hand of hands) readHand(vrm, hand, dt, s);
    written = 0;
    if (intensity > 0) {
      scheduleCatch(s);
      bodySplashes(vrm, s);
    }
    onGround = frame.ground > 0.5;
    breathe(vrm, s);
    // Hạt đang rơi đã mờ theo `intensity`; chỉ hạt trên tay và tia toé nhân thêm `dim`.
    const keep = dim;
    dim = 1;
    if (intensity > 0) {
      falling(dt, s);
      settled(vrm, s);
    }
    dim = keep;
    effects(dt, s);
    pools(dt, s);
    dim = 1;
    mesh!.visible = written > 0;
    geometry.setDrawRange(0, written * 6);
    position.needsUpdate = tint.needsUpdate = info.needsUpdate = true;
  }

  return {
    update,
    snapshot: () => ({
      kind,
      particles: mesh?.visible ? written : 0,
      intensity,
      hits,
      lastHit: lastHit.clone(),
      holding: hands.map((h) => h.holding),
      pools: hands.map((h) => h.pool),
      breaths,
      splashes,
    }),
    dispose() {
      if (mesh) {
        scene.remove(mesh);
        geometry.dispose();
        texture.dispose();
        (mesh.material as THREE.Material).dispose();
        mesh = null;
      }
      reset();
      intensity = 0;
      written = 0;
      model = null;
    },
  };
}
