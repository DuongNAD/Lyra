/**
 * avatarVrmaChannels.ts — K212: Phát kênh biểu cảm & hướng nhìn (lookAt) của clip VRMA
 * =====================================================================================
 * Trích xuất và lấy mẫu các kênh phụ do `@pixiv/three-vrm-animation` 3.5.2 tạo ra qua
 * `createVRMAnimationClip` (biểu cảm preset/tuỳ biến + `VRMLookAtQuaternionProxy`), sau đó
 * trộn an toàn với lớp cảm xúc hội thoại, khẩu hình lip-sync, chớp mắt tự động, hướng nhìn
 * camera và bước `dt` thật của lò xo (`vrm.update(dt)` không reset khi đổi clip).
 *
 * Thuần TypeScript — không sửa `three-shims.d.ts`, có thể chạy trực tiếp trong Web Worker,
 * trình duyệt và Vitest Node.
 */

export const LIP_SYNC_EXPRESSIONS = ["aa", "ih", "ou", "ee", "oh"] as const;
export type LipSyncExpressionName = (typeof LIP_SYNC_EXPRESSIONS)[number];

export const BLINK_EXPRESSIONS = ["blink", "blinkLeft", "blinkRight"] as const;
export type BlinkExpressionName = (typeof BLINK_EXPRESSIONS)[number];

export const EMOTION_EXPRESSIONS = [
  "happy",
  "relaxed",
  "surprised",
  "sad",
  "angry",
  "neutral",
] as const;
export type EmotionExpressionName = (typeof EMOTION_EXPRESSIONS)[number];

const LIP_SYNC_SET: ReadonlySet<string> = new Set(LIP_SYNC_EXPRESSIONS);
const BLINK_SET: ReadonlySet<string> = new Set(BLINK_EXPRESSIONS);

/** Tên mặc định của proxy lookAt theo `@pixiv/three-vrm-animation`. */
export const DEFAULT_LOOKAT_PROXY_NAME = "VRMLookAtQuaternionProxy";

/** Tiền tố tên track biểu cảm mặc định của `@pixiv/three-vrm-core` (`VRMExpression_<name>.weight`). */
export const DEFAULT_VRM_EXPRESSION_PREFIX = "VRMExpression_";
const WEIGHT_SUFFIX = ".weight";
const QUATERNION_SUFFIX = ".quaternion";

/** Ngưỡng trọng số clip tối thiểu để clip giành quyền kênh blink / lookAt. */
export const CHANNEL_OWNERSHIP_EPS = 1e-3;

/** Trần cộng thêm mặc định của lớp cảm xúc hội thoại khi clip đang mang lớp biểu cảm nền. */
export const DEFAULT_CHAT_EMOTION_ADDITIVE_CAP = 0.45;

/** Giới hạn bước `dt` tối đa khi tab trình duyệt ngủ để tránh nổ lò xo (không reset lò xo). */
export const DEFAULT_SPRING_MAX_DT_S = 0.1;

const RAD2DEG = 180 / Math.PI;

export interface VrmaTrackLike {
  name: string;
  times: ArrayLike<number>;
  values: ArrayLike<number>;
}

export interface VrmaClipLike {
  name?: string;
  duration: number;
  tracks: readonly VrmaTrackLike[];
}

export interface VrmExpressionLike {
  overrideBlink?: "none" | "block" | "blend";
}

export interface VrmExpressionManagerLike {
  getExpressionTrackName?: (name: string) => string | null | undefined;
  setValue?: (name: string, weight: number) => void;
  getExpression?: (name: string) => VrmExpressionLike | null | undefined;
  expressionMap?: Record<string, VrmExpressionLike | unknown>;
}

export interface VrmLookAtLike<TTarget = unknown> {
  target?: TTarget | null;
  yaw?: number;
  pitch?: number;
  autoUpdate?: boolean;
}

export interface VrmChannelsTarget<TTarget = unknown> {
  expressionManager?: VrmExpressionManagerLike | null;
  lookAt?: VrmLookAtLike<TTarget> | null;
  update?: (deltaSeconds: number) => void;
}

export interface VrmaScalarTrack {
  times: number[];
  values: number[];
}

export interface VrmaQuaternionTrack {
  times: number[];
  values: number[];
}

export interface VrmaAuxChannels {
  duration: number;
  expressions: Record<string, VrmaScalarTrack>;
  lookAt: VrmaQuaternionTrack | null;
  hasExpressionChannel: boolean;
  hasBlinkChannel: boolean;
  hasLookAtChannel: boolean;
}

export interface ExtractVrmaChannelsOptions {
  expressionManager?: VrmExpressionManagerLike | null;
  lookAtProxyName?: string;
  extraExpressionNames?: readonly string[];
}

export interface LookAtAnglesDeg {
  yawDeg: number;
  pitchDeg: number;
}

export interface SampledVrmaChannels {
  clipWeight: number;
  expressions: Record<string, number>;
  lookAt: LookAtAnglesDeg | null;
  hasActiveExpressions: boolean;
  clipOwnsBlink: boolean;
  clipOwnsLookAt: boolean;
}

export interface BlendVrmaExpressionsInput {
  clipSample?: SampledVrmaChannels | null;
  chatEmotions?: Readonly<Record<string, number>> | null;
  lipSyncWeights?: Readonly<Partial<Record<LipSyncExpressionName, number>>> | null;
  autoBlinkWeight?: number;
  maxChatAdditive?: number;
  managedExpressions?: readonly string[];
}

export interface BlendedVrmaExpressions {
  weights: Record<string, number>;
  autoBlinkEnabled: boolean;
  activeClipExpressions: string[];
}

export interface ResolveVrmaLookAtInput<TTarget = unknown> {
  clipSample?: SampledVrmaChannels | null;
  cameraTarget?: TTarget | null;
  fallbackGazeDeg?: LookAtAnglesDeg | null;
}

export interface ResolvedVrmaLookAt<TTarget = unknown> {
  mode: "clip" | "camera";
  clearLookAtTarget: boolean;
  target: TTarget | null;
  yawDeg: number;
  pitchDeg: number;
}

export interface SpringBoneStepResult {
  dtS: number;
  shouldResetSpringBones: false;
  clipChangeCount: number;
}

export interface SpringBoneDtStepper {
  /** Tính `dt` thật từ mốc thời gian mili-giây liên tục (không reset khi đổi clip). */
  advanceFromTimestampMs: (nowMs: number) => SpringBoneStepResult;
  /** Chuẩn hoá `dt` thật truyền thẳng bằng giây (không reset khi đổi clip). */
  sanitizeRealDt: (rawDtS: number) => SpringBoneStepResult;
  /** Ghi nhận sự kiện đổi clip — luôn giữ nguyên trạng thái lò xo, không bao giờ reset. */
  notifyClipChanged: () => { shouldResetSpringBones: false; clipChangeCount: number };
  /** Khởi tạo lại đồng hồ chỉ khi tải model VRM mới hoàn toàn. */
  resetClockForNewModel: () => void;
}

function finiteOr(value: number | undefined | null, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value <= min) return min;
  if (value >= max) return max;
  return value;
}

function clamp01(value: number | undefined | null): number {
  return clamp(finiteOr(value, 0), 0, 1);
}

function normalizeTrackTime(timeS: number, durationS: number, loop: boolean): number {
  const safeT = finiteOr(timeS, 0);
  if (!Number.isFinite(durationS) || durationS <= 0) return Math.max(0, safeT);
  if (loop) {
    const wrapped = safeT % durationS;
    return wrapped < 0 ? wrapped + durationS : wrapped;
  }
  return clamp(safeT, 0, durationS);
}

function findSegmentIndex(times: readonly number[], t: number): number {
  let lo = 0;
  let hi = times.length - 2;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid] <= t) {
      if (t <= times[mid + 1]) return mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(0, Math.min(times.length - 2, lo));
}

function parseExpressionNameFromTrack(
  trackName: string,
  trackToExpression: ReadonlyMap<string, string>,
): string | null {
  const mapped = trackToExpression.get(trackName);
  if (mapped) return mapped;
  if (trackName.startsWith(DEFAULT_VRM_EXPRESSION_PREFIX) && trackName.endsWith(WEIGHT_SUFFIX)) {
    const parsed = trackName.slice(DEFAULT_VRM_EXPRESSION_PREFIX.length, -WEIGHT_SUFFIX.length);
    return parsed.length > 0 ? parsed : null;
  }
  return null;
}

/**
 * Trích kênh biểu cảm (preset + custom) và kênh hướng nhìn `VRMLookAtQuaternionProxy`
 * từ một `AnimationClip` do `createVRMAnimationClip` tạo ra.
 */
export function extractVrmaChannels(
  clip: VrmaClipLike,
  options: ExtractVrmaChannelsOptions = {},
): VrmaAuxChannels {
  const proxyName = options.lookAtProxyName?.trim() || DEFAULT_LOOKAT_PROXY_NAME;
  const lookAtTrackName = `${proxyName}${QUATERNION_SUFFIX}`;

  const trackToExpression = new Map<string, string>();
  const mgr = options.expressionManager;
  if (mgr && typeof mgr.getExpressionTrackName === "function") {
    const candidates = new Set<string>([
      ...EMOTION_EXPRESSIONS,
      ...BLINK_EXPRESSIONS,
      ...LIP_SYNC_EXPRESSIONS,
      ...(options.extraExpressionNames ?? []),
      ...(mgr.expressionMap ? Object.keys(mgr.expressionMap) : []),
    ]);
    for (const exprName of candidates) {
      const trackName = mgr.getExpressionTrackName(exprName);
      if (typeof trackName === "string" && trackName.length > 0) {
        trackToExpression.set(trackName, exprName);
      }
    }
  }

  const expressions: Record<string, VrmaScalarTrack> = {};
  let lookAt: VrmaQuaternionTrack | null = null;
  let inferredDuration = finiteOr(clip.duration, 0);

  for (const track of clip.tracks) {
    if (!track || typeof track.name !== "string") continue;

    if (track.name === lookAtTrackName) {
      const count = Math.min(track.times.length, Math.floor(track.values.length / 4));
      if (count > 0) {
        const times: number[] = [];
        const values: number[] = [];
        let valid = true;
        for (let i = 0; i < count; i += 1) {
          const t = track.times[i];
          const qx = track.values[i * 4];
          const qy = track.values[i * 4 + 1];
          const qz = track.values[i * 4 + 2];
          const qw = track.values[i * 4 + 3];
          if (
            !Number.isFinite(t) ||
            !Number.isFinite(qx) ||
            !Number.isFinite(qy) ||
            !Number.isFinite(qz) ||
            !Number.isFinite(qw)
          ) {
            valid = false;
            break;
          }
          times.push(t);
          values.push(qx, qy, qz, qw);
        }
        if (valid && times.length > 0) {
          lookAt = { times, values };
          inferredDuration = Math.max(inferredDuration, times[times.length - 1]);
        }
      }
      continue;
    }

    const exprName = parseExpressionNameFromTrack(track.name, trackToExpression);
    if (!exprName) continue;

    const count = Math.min(track.times.length, track.values.length);
    if (count <= 0) continue;

    const times: number[] = [];
    const values: number[] = [];
    let valid = true;
    for (let i = 0; i < count; i += 1) {
      const t = track.times[i];
      const v = track.values[i];
      if (!Number.isFinite(t) || !Number.isFinite(v)) {
        valid = false;
        break;
      }
      times.push(t);
      values.push(clamp01(v));
    }
    if (valid && times.length > 0) {
      expressions[exprName] = { times, values };
      inferredDuration = Math.max(inferredDuration, times[times.length - 1]);
    }
  }

  const exprKeys = Object.keys(expressions);
  const hasBlinkChannel = BLINK_EXPRESSIONS.some((name) => name in expressions);
  const hasExpressionChannel = exprKeys.some(
    (name) => !BLINK_SET.has(name) && !LIP_SYNC_SET.has(name),
  );

  return {
    duration: Math.max(0, inferredDuration),
    expressions,
    lookAt,
    hasExpressionChannel,
    hasBlinkChannel,
    hasLookAtChannel: lookAt !== null,
  };
}

/** Lấy mẫu một track vô hướng (`[0, 1]`) tại thời điểm `timeS` bằng nội suy tuyến tính. */
export function sampleScalarTrack(
  track: VrmaScalarTrack,
  timeS: number,
  loop = false,
): number {
  const n = track.times.length;
  if (n === 0 || track.values.length === 0) return 0;
  if (n === 1) return clamp01(track.values[0]);

  const duration = track.times[n - 1];
  const t = normalizeTrackTime(timeS, duration, loop);
  if (t <= track.times[0]) return clamp01(track.values[0]);
  if (t >= duration) return clamp01(track.values[n - 1]);

  const idx = findSegmentIndex(track.times, t);
  const t0 = track.times[idx];
  const t1 = track.times[idx + 1];
  const span = t1 - t0;
  const alpha = span > 1e-9 ? clamp((t - t0) / span, 0, 1) : 0;
  return clamp01(track.values[idx] + (track.values[idx + 1] - track.values[idx]) * alpha);
}

/**
 * Chuyển quaternion hướng nhìn sang `(yawDeg, pitchDeg)` khớp chính xác
 * `VRMLookAtQuaternionProxy._applyToLookAt()` (Euler thứ tự `YXZ` trong `@pixiv/three-vrm`).
 */
export function quaternionToLookAtDegrees(
  qx: number,
  qy: number,
  qz: number,
  qw: number,
): LookAtAnglesDeg {
  const sx = finiteOr(qx, 0);
  const sy = finiteOr(qy, 0);
  const sz = finiteOr(qz, 0);
  const sw = finiteOr(qw, 1);
  const len = Math.hypot(sx, sy, sz, sw);
  if (len <= 1e-9) return { yawDeg: 0, pitchDeg: 0 };

  const x = sx / len;
  const y = sy / len;
  const z = sz / len;
  const w = sw / len;

  const m13 = 2 * (x * z + y * w);
  const m23 = 2 * (y * z - x * w);
  const m33 = 1 - 2 * (x * x + y * y);

  const pitchRad = Math.asin(-clamp(m23, -1, 1));
  let yawRad: number;
  if (Math.abs(m23) < 0.9999999) {
    yawRad = Math.atan2(m13, m33);
  } else {
    const m31 = 2 * (x * z - y * w);
    const m11 = 1 - 2 * (y * y + z * z);
    yawRad = Math.atan2(-m31, m11);
  }

  return {
    yawDeg: yawRad * RAD2DEG,
    pitchDeg: pitchRad * RAD2DEG,
  };
}

function slerpQuat(
  ax: number,
  ay: number,
  az: number,
  aw: number,
  bx: number,
  by: number,
  bz: number,
  bw: number,
  t: number,
): [number, number, number, number] {
  let dot = ax * bx + ay * by + az * bz + aw * bw;
  let tx = bx;
  let ty = by;
  let tz = bz;
  let tw = bw;
  if (dot < 0) {
    dot = -dot;
    tx = -tx;
    ty = -ty;
    tz = -tz;
    tw = -tw;
  }

  let s0: number;
  let s1: number;
  if (dot > 0.9995) {
    s0 = 1 - t;
    s1 = t;
  } else {
    const omega = Math.acos(clamp(dot, -1, 1));
    const sinOmega = Math.sin(omega);
    s0 = Math.sin((1 - t) * omega) / sinOmega;
    s1 = Math.sin(t * omega) / sinOmega;
  }

  const rx = s0 * ax + s1 * tx;
  const ry = s0 * ay + s1 * ty;
  const rz = s0 * az + s1 * tz;
  const rw = s0 * aw + s1 * tw;
  const norm = Math.hypot(rx, ry, rz, rw);
  if (norm <= 1e-9) return [0, 0, 0, 1];
  return [rx / norm, ry / norm, rz / norm, rw / norm];
}

/** Lấy mẫu track quaternion lookAt tại thời điểm `timeS` bằng SLERP cung ngắn nhất. */
export function sampleLookAtTrackDegrees(
  track: VrmaQuaternionTrack,
  timeS: number,
  loop = false,
): LookAtAnglesDeg {
  const n = track.times.length;
  if (n === 0 || track.values.length < 4) return { yawDeg: 0, pitchDeg: 0 };
  if (n === 1) {
    return quaternionToLookAtDegrees(
      track.values[0],
      track.values[1],
      track.values[2],
      track.values[3],
    );
  }

  const duration = track.times[n - 1];
  const t = normalizeTrackTime(timeS, duration, loop);
  if (t <= track.times[0]) {
    return quaternionToLookAtDegrees(
      track.values[0],
      track.values[1],
      track.values[2],
      track.values[3],
    );
  }
  if (t >= duration) {
    const last = (n - 1) * 4;
    return quaternionToLookAtDegrees(
      track.values[last],
      track.values[last + 1],
      track.values[last + 2],
      track.values[last + 3],
    );
  }

  const idx = findSegmentIndex(track.times, t);
  const t0 = track.times[idx];
  const t1 = track.times[idx + 1];
  const span = t1 - t0;
  const alpha = span > 1e-9 ? clamp((t - t0) / span, 0, 1) : 0;

  const o0 = idx * 4;
  const o1 = (idx + 1) * 4;
  const [qx, qy, qz, qw] = slerpQuat(
    track.values[o0],
    track.values[o0 + 1],
    track.values[o0 + 2],
    track.values[o0 + 3],
    track.values[o1],
    track.values[o1 + 1],
    track.values[o1 + 2],
    track.values[o1 + 3],
    alpha,
  );
  return quaternionToLookAtDegrees(qx, qy, qz, qw);
}

/** Lấy mẫu đồng thời kênh biểu cảm và kênh hướng nhìn của một clip VRMA ở trọng số `clipWeight`. */
export function sampleVrmaChannels(
  channels: VrmaAuxChannels | null | undefined,
  timeS: number,
  options: { loop?: boolean; clipWeight?: number } = {},
): SampledVrmaChannels {
  const clipWeight = clamp01(options.clipWeight ?? 1);
  const loop = options.loop ?? false;

  if (!channels || clipWeight <= CHANNEL_OWNERSHIP_EPS) {
    return {
      clipWeight: 0,
      expressions: {},
      lookAt: null,
      hasActiveExpressions: false,
      clipOwnsBlink: false,
      clipOwnsLookAt: false,
    };
  }

  const expressions: Record<string, number> = {};
  for (const [name, track] of Object.entries(channels.expressions)) {
    expressions[name] = clamp01(sampleScalarTrack(track, timeS, loop) * clipWeight);
  }

  const lookAt =
    channels.lookAt !== null ? sampleLookAtTrackDegrees(channels.lookAt, timeS, loop) : null;

  return {
    clipWeight,
    expressions,
    lookAt,
    hasActiveExpressions: channels.hasExpressionChannel,
    clipOwnsBlink: channels.hasBlinkChannel,
    clipOwnsLookAt: channels.hasLookAtChannel && lookAt !== null,
  };
}

/**
 * Trộn biểu cảm theo đúng quy tắc ưu tiên K212:
 * 1. Khẩu hình (`aa`, `ih`, `ou`, `ee`, `oh`) luôn do `lipSyncWeights` kiểm soát độc quyền.
 * 2. Biểu cảm trong clip là lớp nền; cảm xúc hội thoại cộng thêm có giới hạn `maxChatAdditive`
 *    (mặc định `0,45` khi clip có kênh biểu cảm; giữ nguyên `[0, 1]` khi clip không có biểu cảm).
 * 3. Khi clip có kênh chớp mắt (`blink`/`blinkLeft`/`blinkRight`), tắt chớp mắt tự động của app.
 */
export function blendVrmaExpressions(input: BlendVrmaExpressionsInput): BlendedVrmaExpressions {
  const clipSample = input.clipSample ?? null;
  const chatEmotions = input.chatEmotions ?? {};
  const lipSync = input.lipSyncWeights ?? {};
  const maxChatAdditive = clamp01(input.maxChatAdditive ?? DEFAULT_CHAT_EMOTION_ADDITIVE_CAP);
  const autoBlinkWeight = clamp01(input.autoBlinkWeight ?? 0);

  const weights: Record<string, number> = {};
  const activeClipExpressions: string[] = [];

  // 1. Khởi tạo các biểu cảm quản lý về 0 để không kẹt trạng thái cũ khi đổi clip
  const allNonMouthKeys = new Set<string>([
    ...EMOTION_EXPRESSIONS,
    ...BLINK_EXPRESSIONS,
    ...(input.managedExpressions ?? []),
    ...Object.keys(chatEmotions),
    ...Object.keys(clipSample?.expressions ?? {}),
  ]);

  const clipHasExprLayer = Boolean(clipSample?.hasActiveExpressions);
  const clipOwnsBlink = Boolean(clipSample?.clipOwnsBlink);

  for (const key of allNonMouthKeys) {
    if (LIP_SYNC_SET.has(key)) continue;

    if (BLINK_SET.has(key)) {
      if (clipOwnsBlink) {
        const clipBlinkVal = clamp01(clipSample?.expressions[key] ?? 0);
        weights[key] = clipBlinkVal;
        if (clipBlinkVal > 0) activeClipExpressions.push(key);
      } else if (key === "blink") {
        weights[key] = autoBlinkWeight;
      } else {
        weights[key] = 0;
      }
      continue;
    }

    const clipBase = clamp01(clipSample?.expressions[key] ?? 0);
    if (clipBase > 0) activeClipExpressions.push(key);

    const rawChat = clamp01(chatEmotions[key] ?? 0);
    const boundedChat = clipHasExprLayer ? Math.min(rawChat, maxChatAdditive) : rawChat;
    weights[key] = clamp01(clipBase + boundedChat);
  }

  // 2. Khẩu hình lip-sync độc quyền — tuyệt đối không bị clip hay cảm xúc hội thoại ghi đè
  for (const viseme of LIP_SYNC_EXPRESSIONS) {
    weights[viseme] = clamp01(lipSync[viseme] ?? 0);
  }

  return {
    weights,
    autoBlinkEnabled: !clipOwnsBlink,
    activeClipExpressions,
  };
}

/**
 * Quyết định quyền điều khiển `vrm.lookAt`:
 * - Clip có kênh `lookAt`: gỡ `lookAt.target` (không để camera ghi đè) và trộn mượt góc nhìn
 *   của clip theo `clipWeight`.
 * - Clip không có kênh `lookAt`: giữ `cameraTarget` làm đích như mặc định.
 */
export function resolveVrmaLookAt<TTarget = unknown>(
  input: ResolveVrmaLookAtInput<TTarget>,
): ResolvedVrmaLookAt<TTarget> {
  const clipSample = input.clipSample ?? null;
  const fallbackYaw = finiteOr(input.fallbackGazeDeg?.yawDeg, 0);
  const fallbackPitch = finiteOr(input.fallbackGazeDeg?.pitchDeg, 0);

  if (clipSample?.clipOwnsLookAt && clipSample.lookAt !== null) {
    const w = clamp01(clipSample.clipWeight);
    return {
      mode: "clip",
      clearLookAtTarget: true,
      target: null,
      yawDeg: fallbackYaw + (clipSample.lookAt.yawDeg - fallbackYaw) * w,
      pitchDeg: fallbackPitch + (clipSample.lookAt.pitchDeg - fallbackPitch) * w,
    };
  }

  return {
    mode: "camera",
    clearLookAtTarget: false,
    target: input.cameraTarget ?? null,
    yawDeg: fallbackYaw,
    pitchDeg: fallbackPitch,
  };
}

/** Áp trực tiếp kết quả trộn biểu cảm và quyết định lookAt lên một đối tượng `VRM`. */
export function applyVrmaChannelsToVrm<TTarget = unknown>(
  vrm: VrmChannelsTarget<TTarget>,
  blended: BlendedVrmaExpressions,
  lookAtDecision: ResolvedVrmaLookAt<TTarget>,
): void {
  const mgr = vrm.expressionManager;
  if (mgr && typeof mgr.setValue === "function") {
    // Tránh lỗi bước nhảy nhị phân `overrideBlink: "block"` giết 100% kênh blink của clip khi
    // biểu cảm nền như `happy` chỉ mang trọng số nhỏ (vd. 0,10–0,33 trong `lyra_speak_explain_v2`):
    // chuyển sang `"blend"` vẫn chặn hoàn toàn ở w=1,0 nhưng cho phép chớp mắt tự nhiên ở 0<w<1.
    const hasClipBlink =
      !blended.autoBlinkEnabled &&
      ((blended.weights.blink ?? 0) > 0 ||
        (blended.weights.blinkLeft ?? 0) > 0 ||
        (blended.weights.blinkRight ?? 0) > 0);
    if (hasClipBlink) {
      for (const exprName of EMOTION_EXPRESSIONS) {
        const expr =
          typeof mgr.getExpression === "function"
            ? mgr.getExpression(exprName)
            : (mgr.expressionMap?.[exprName] as VrmExpressionLike | undefined);
        if (expr && expr.overrideBlink === "block") {
          expr.overrideBlink = "blend";
        }
      }
    }
    for (const [name, weight] of Object.entries(blended.weights)) {
      mgr.setValue(name, clamp01(weight));
    }
  }

  const lookAt = vrm.lookAt;
  if (lookAt) {
    if (lookAtDecision.mode === "clip" || lookAtDecision.clearLookAtTarget) {
      lookAt.target = null;
      lookAt.yaw = lookAtDecision.yawDeg;
      lookAt.pitch = lookAtDecision.pitchDeg;
    } else {
      lookAt.target = lookAtDecision.target;
    }
  }
}

/**
 * Bộ theo dõi bước thời gian `dt` thật cho lò xo (`vrm.update(dt)`):
 * - Luôn tính `dt` dương, hữu hạn, chặn đỉnh treo tab (`<= maxDtS`),
 * - Không bao giờ reset `springBoneManager` khi đổi clip để tóc/váy/ngực nối mượt qua pha chuyển.
 */
export function createSpringBoneDtStepper(
  options: { maxDtS?: number; minDtS?: number } = {},
): SpringBoneDtStepper {
  const maxDtS = clamp(finiteOr(options.maxDtS, DEFAULT_SPRING_MAX_DT_S), 1 / 240, 0.5);
  const minDtS = clamp(finiteOr(options.minDtS, 0), 0, maxDtS);

  let lastTimestampMs: number | null = null;
  let clipChangeCount = 0;

  return {
    advanceFromTimestampMs(nowMs: number): SpringBoneStepResult {
      const safeNow = finiteOr(nowMs, lastTimestampMs ?? 0);
      if (lastTimestampMs === null) {
        lastTimestampMs = safeNow;
        return {
          dtS: minDtS,
          shouldResetSpringBones: false,
          clipChangeCount,
        };
      }
      const rawDtS = (safeNow - lastTimestampMs) / 1000;
      lastTimestampMs = safeNow;
      return {
        dtS: clamp(rawDtS, minDtS, maxDtS),
        shouldResetSpringBones: false,
        clipChangeCount,
      };
    },

    sanitizeRealDt(rawDtS: number): SpringBoneStepResult {
      const safe = finiteOr(rawDtS, 0);
      return {
        dtS: clamp(safe, minDtS, maxDtS),
        shouldResetSpringBones: false,
        clipChangeCount,
      };
    },

    notifyClipChanged() {
      clipChangeCount += 1;
      return {
        shouldResetSpringBones: false as const,
        clipChangeCount,
      };
    },

    resetClockForNewModel() {
      lastTimestampMs = null;
      clipChangeCount = 0;
    },
  };
}
