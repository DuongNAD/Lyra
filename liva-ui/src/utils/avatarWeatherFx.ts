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
/** Phần trần hạt để dành cho giọt trên tay, toé và hơi thở. */
const FX_SHARE = 0.27;
/** Số hạt rơi ở máy thường; bão dày hơn, tuyết thưa hơn cho đỡ rối. */
const FALLING: Record<SkyKind, number> = { rain: 62, storm: 88, snow: 54 };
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
export const CATCH_FLAKES = 6;
const DROP_GAP_S = 0.22;
const DROP_FALL_S = 0.34;
const FLAKE_GAP_S = 0.34;
const FLAKE_FALL_S = 0.9;
export const FLAKE_MELT_S = 1;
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
/** Hai luồng hơi: khi tay tới gần miệng, hoặc muộn nhất sau chừng này giây. */
const BREATH_PUFFS = 2;
const BREATH_GAP_S = 1.2;
const BREATH_LATEST_S = 1.6;
const BREATH_NEAR = 0.3;

/** Hình hạt trong shader: vệt mưa, chấm tròn, đốm mềm. */
const Shape = { Streak: 0, Dot: 1, Soft: 2 } as const;
const Fx = { Free: 0, Splash: 1, Drop: 2, Flake: 3, Breath: 4 } as const;
type FxType = (typeof Fx)[keyof typeof Fx];

type Rgb = readonly [number, number, number];
const WATER: Rgb = [0.84, 0.93, 1];
const SNOW: Rgb = [0.98, 0.99, 1];
const BREATH: Rgb = [0.74, 0.81, 0.91];

const VERTEX = /* glsl */ `
attribute vec4 tint;
attribute vec3 info;
varying vec4 vTint;
varying vec3 vInfo;
void main() {
  vTint = tint;
  vInfo = info;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

// Ruột sáng, viền xanh đậm: thấy được cả trên nền trắng lẫn nền đen của màn hình phía sau.
const FRAGMENT = /* glsl */ `
varying vec4 vTint;
varying vec3 vInfo;
void main() {
  vec2 p = vInfo.xy;
  float body;
  float core;
  if (vInfo.z < 0.5) {
    float d = abs(p.x) / mix(1.0, 0.35, smoothstep(-0.6, 1.0, p.y));
    body = (1.0 - smoothstep(0.65, 1.0, d)) * (1.0 - 0.82 * smoothstep(-0.3, 1.0, p.y)) * (1.0 - smoothstep(0.75, 1.0, -p.y));
    core = 1.0 - smoothstep(0.1, 0.6, d);
  } else if (vInfo.z < 1.5) {
    float r = length(p);
    body = 1.0 - smoothstep(0.7, 1.0, r);
    core = 1.0 - smoothstep(0.5, 0.95, r);
  } else {
    float r = length(p);
    body = exp(-3.0 * r * r) * (1.0 - smoothstep(0.8, 1.0, r));
    core = 1.0;
  }
  float alpha = vTint.a * body;
  if (alpha < 0.01) discard;
  // Chấm tròn (tuyết, giọt) viền nhạt hơn vệt mưa, không thì bông tuyết trông như bong bóng.
  vec3 rim = vInfo.z < 0.5 ? vec3(0.3, 0.5, 0.78) : vec3(0.43, 0.6, 0.86);
  gl_FragColor = vec4(mix(rim, vTint.rgb, core), alpha);
}`;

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
  let position!: THREE.BufferAttribute;
  let tint!: THREE.BufferAttribute;
  let info!: THREE.BufferAttribute;
  let written = 0;

  let model: VRM | null = null;
  let time = 0;
  let intensity = 0;
  let kind: SkyKind = 'rain';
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
    info = new THREE.BufferAttribute(new Float32Array(budget * 18), 3);
    geometry.setAttribute('position', position);
    geometry.setAttribute('tint', tint);
    geometry.setAttribute('info', info);
    mesh = new THREE.Mesh(
      geometry,
      new THREE.ShaderMaterial({
        vertexShader: VERTEX,
        fragmentShader: FRAGMENT,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
      })
    );
    mesh.name = 'avatarWeatherFx';
    mesh.renderOrder = 5;
    mesh.frustumCulled = false;
    scene.add(mesh);
  }

  const CORNERS = [-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1];
  /** Một hạt = hai tam giác quay mặt về camera; `shear` là độ lệch ngang giữa đầu và đuôi. */
  function quad(x: number, y: number, z: number, w: number, h: number, shear: number, rgb: Rgb, alpha: number, shape: number) {
    if (written >= budget || alpha <= 0.01) return;
    const base = written * 6;
    for (let i = 0; i < 6; i++) {
      const u = CORNERS[i * 2];
      const v = CORNERS[i * 2 + 1];
      position.setXYZ(base + i, x + u * w + v * shear, y + v * h, z);
      tint.setXYZW(base + i, rgb[0], rgb[1], rgb[2], alpha);
      info.setXYZ(base + i, u, v, shape);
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
    const p = spawn(snow ? Fx.Flake : Fx.Drop, snow ? FLAKE_FALL_S + FLAKE_MELT_S : DROP_FALL_S, 0, 0, 0, snow ? 0.0145 : 0.009);
    if (!p) return;
    p.hand = turn;
    // Lệch nhau tối đa cỡ 1 cm quanh tâm lòng bàn tay.
    p.x = (hash(serial, 5) - 0.5) * 0.018 * s;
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
    if (which === 0) splash(head.x + jitter * 0.13, head.y + 0.21 * s, head.z + 0.08 * s, 2, 0.007, s);
    else if (bone(vrm, which === 1 ? 'leftUpperArm' : 'rightUpperArm', a)) {
      splash(a.x + jitter * 0.06, a.y + 0.04 * s, a.z + 0.07 * s, 2, 0.007, s);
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

  function falling(s: number) {
    const snow = kind === 'snow';
    const share = (calm ? CALM_COUNT : 1) * (fallSlots / (WEATHER_BUDGET.normal - Math.floor(WEATHER_BUDGET.normal * FX_SHARE)));
    const count = Math.min(fallSlots, Math.round(FALLING[kind] * share));
    const height = Math.max(0.1, top - floor);
    const wind = WIND[kind];
    for (let i = 0; i < count; i++) {
      const phase = hash(i, 11);
      const pace = FALL_SPEED[kind] * (0.82 + 0.36 * hash(i, 12)) * speedScale * s;
      const t = (time * pace) / height + phase;
      const cycle = Math.floor(t);
      const u = t - cycle;
      const tri = hash(i, cycle * 4) + hash(i, cycle * 4 + 1) - 1;
      const depth = hash(i, cycle * 4 + 2) + hash(i, cycle * 4 + 3) - 1;
      let x = centre.x + tri * SPREAD_X * s + wind * (u - 0.5) * height;
      let z = centre.z + depth * SPREAD_Z * s;
      const y = top - u * height;
      // Mờ ở đỉnh, đáy và mép; hạt phía sau nhạt hơn một chút để có chiều sâu.
      const fade =
        clamp01(u / 0.14) * clamp01((1 - u) / 0.16) * clamp01((1 - Math.abs(tri)) / 0.4) * (depth < 0 ? 0.72 : 1) * intensity;
      const size = hash(i, 13);
      if (snow) {
        const sway = time * (0.5 + 0.6 * size) * speedScale + phase * 6.283;
        x += Math.sin(sway) * 0.06 * s;
        z += Math.cos(sway) * 0.04 * s;
        // Phần lớn nhỏ, vài bông to.
        const r = (0.0105 + 0.019 * size * size) * s;
        quad(x, y, z, r, r, 0, SNOW, 0.95 * fade, size > 0.82 ? Shape.Soft : Shape.Dot);
      } else {
        const half = (0.038 + 0.026 * size) * s;
        quad(x, y, z, (0.0062 + 0.0022 * size) * s, half, -wind * half, WATER, 0.88 * fade, Shape.Streak);
      }
    }
  }

  function effects(dt: number, s: number) {
    for (const p of particles) {
      if (p.type === Fx.Free) continue;
      p.age += dt;
      const hand = hands[p.hand];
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
        if (p.type === Fx.Splash) quad(p.x, p.y, p.z, p.size * s, p.size * s, 0, WATER, 0.95 * (1 - u * u), Shape.Dot);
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
          splash(x, hand.palm.y, z, calm ? 3 : 4, 0.0075, s);
          continue;
        }
        const half = 0.045 * s;
        quad(x, hand.palm.y + rise * (1 - u ** 1.5), z, p.size * s, half, 0, WATER, clamp01(u * 5), Shape.Streak);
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
      const r = p.size * (1 - 0.6 * melt) * s;
      quad(x, hand.palm.y + rise * (1 - u) + (u >= 1 ? r * 0.4 : 0), z, r, r, 0, SNOW, clamp01(u * 4) * (1 - melt * melt), Shape.Dot);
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
          spawn(Fx.Splash, 0.4, x + (hash(serial, 9) - 0.5) * 0.05 * s, hand.palm.y, z, 0.008);
        }
      }
      const w = (0.012 + 0.019 * hand.pool) * s;
      quad(x, hand.palm.y, z, w, w * 0.45, 0, WATER, 0.85 * clamp01(hand.pool * 2), Shape.Dot);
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
      gesture = sky.gesture;
      gestureTime = 0;
      caught = 0;
      puffs = 0;
      nextCatch = time + 0.1;
      nextPuff = time + 0.5;
    }
    time += dt;
    gestureTime += dt;
    if (sky.kind) kind = sky.kind;
    const target = !sky.kind ? 0 : sky.forced ? 1 : clamp01(frame.ground);
    intensity =
      target > intensity
        ? Math.min(target, intensity + dt / SKY_FADE_IN_S)
        : Math.max(target, intensity - dt / SKY_FADE_OUT_S);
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
    breathe(vrm, s);
    if (intensity > 0) falling(s);
    effects(dt, s);
    pools(dt, s);
    mesh!.visible = written > 0;
    geometry.setDrawRange(0, written * 6);
    position.needsUpdate = tint.needsUpdate = info.needsUpdate = true;
  }

  return {
    update,
    snapshot: () => ({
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
