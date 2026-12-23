/**
 * Màn hình ảo cạnh nhân vật (V-1, docs/04-ke-hoach/35-do-vat-anh-sang.md): hàm thuần, không đụng DOM.
 * Chỗ đặt khai theo mét trong hệ của nhân vật (đứng quay mặt ra ngoài) để động tác tay chạm đúng mặt màn
 * trên mọi thân; phần nhìn chỉ việc chiếu ra pixel.
 */

// ── Hình học ──────────────────────────────────────────────
export const HOLO_SPEC = {
  /** Mép phía nhân vật, cách trục thân (m): tay với tới được. */
  innerX: 0.4,
  width: 1.42,
  /** Ngang trán và ngang hông. */
  top: 1.66,
  bottom: 0.78,
  /** Độ sâu của mép trong, trước thân (m). */
  z: 0.25,
  /** Mép phía nhân vật gần người xem hơn (độ, quanh trục đứng). */
  yawDeg: 14,
} as const;

/** Chữ còn đọc được: màn không co dưới cỡ này dù nhân vật nhỏ. */
export const HOLO_MIN = { width: 196, height: 116 } as const;

export type HoloSide = 'left' | 'right';

export interface HoloAnchor {
  /** Vị trí chân nhân vật so với khung nhìn (0..1), như `locomotionSnapshot`. */
  x: number;
  y: number;
  scale: number;
  viewportWidth: number;
  viewportHeight: number;
}

export interface Rect { x: number; y: number; width: number; height: number }

// Trùng máy quay của khung VRM (`use3DModel.ts`, `avatarWorker.ts`): fov 30, đứng ở (0, 1.05, 5.8), nhìn (0, 1, 0).
const CAMERA_Y = 1.05;
const CAMERA_Z = 5.8;
const TARGET_Y = 1.0;
const TAN_HALF_FOV = Math.tan((15 * Math.PI) / 180);

/** Chiếu một điểm (m, hệ nhân vật) ra pixel. */
export function projectAvatarPoint(
  p: { x: number; y: number; z: number },
  a: HoloAnchor,
): { x: number; y: number } {
  const viewHeight = 2 * Math.hypot(CAMERA_Z, CAMERA_Y - TARGET_Y) * TAN_HALF_FOV;
  const viewWidth = viewHeight * (a.viewportWidth / a.viewportHeight);
  const wx = (a.x - 0.5) * viewWidth + p.x * a.scale;
  const wy = CAMERA_Y + viewHeight / 2 - a.y * viewHeight + p.y * a.scale;
  const wz = p.z * a.scale;
  const pitch = Math.atan2(TARGET_Y - CAMERA_Y, CAMERA_Z);
  const dy = wy - CAMERA_Y;
  const dz = wz - CAMERA_Z;
  const depth = -(dz * Math.cos(pitch)) + dy * Math.sin(pitch);
  const up = dy * Math.cos(pitch) + dz * Math.sin(pitch);
  const half = depth * TAN_HALF_FOV;
  return {
    x: (wx / (half * (a.viewportWidth / a.viewportHeight)) * 0.5 + 0.5) * a.viewportWidth,
    y: (-(up / half) * 0.5 + 0.5) * a.viewportHeight,
  };
}

export function holoRect(a: HoloAnchor, side: HoloSide): Rect {
  const dir = side === 'left' ? -1 : 1;
  const inner = projectAvatarPoint({ x: dir * HOLO_SPEC.innerX, y: HOLO_SPEC.top, z: HOLO_SPEC.z }, a);
  const low = projectAvatarPoint({ x: dir * HOLO_SPEC.innerX, y: HOLO_SPEC.bottom, z: HOLO_SPEC.z }, a);
  const far = projectAvatarPoint({ x: dir * (HOLO_SPEC.innerX + HOLO_SPEC.width), y: HOLO_SPEC.top, z: HOLO_SPEC.z }, a);
  const width = Math.max(HOLO_MIN.width, Math.abs(far.x - inner.x));
  const height = Math.max(HOLO_MIN.height, low.y - inner.y);
  return {
    x: side === 'left' ? inner.x - width : inner.x,
    // Nhân vật nhỏ thì màn nở đều quanh giữa thân trên.
    y: (inner.y + low.y) / 2 - height / 2,
    width,
    height,
  };
}

const EDGE = 12;
/** Phần vẽ lòi ra ngoài khung: tấm sau lệch 12 px ra ngoài và 10 px lên, thêm 6 px đi theo đầu; phối cảnh vài px. */
const PAD = { outer: EDGE + 20, inner: EDGE + 8, top: EDGE + 18, bottom: EDGE + 8 };
const bounds = (side: HoloSide, viewportWidth: number) => {
  const left = side === 'left' ? PAD.outer : PAD.inner;
  const right = viewportWidth - (side === 'left' ? PAD.inner : PAD.outer);
  return { left, right };
};
const overlap = (a: Rect, b: Rect) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

/**
 * Chọn bên và kéo màn vào trong cửa sổ. Ưu tiên bên trái (khung chat và nút nằm bên phải);
 * bên nào tràn mép hoặc đè lên vật cản nhiều hơn thì đổi.
 */
export function placeHolo(a: HoloAnchor, obstacles: readonly Rect[] = [], prefer: HoloSide = 'left'): { side: HoloSide; rect: Rect } {
  const cost = (side: HoloSide) => {
    const r = holoRect(a, side);
    const { left, right } = bounds(side, a.viewportWidth);
    const spill = Math.max(0, left - r.x) + Math.max(0, r.x + r.width - right);
    return spill * r.height + obstacles.reduce((sum, o) => sum + overlap(r, o), 0);
  };
  const other: HoloSide = prefer === 'left' ? 'right' : 'left';
  const side = cost(other) < cost(prefer) ? other : prefer;
  return { side, rect: fitHolo(a, side) };
}

/** Khung ở một bên đã chọn, kéo vào trong cửa sổ. */
export function fitHolo(a: HoloAnchor, side: HoloSide): Rect {
  const r = holoRect(a, side);
  const { left, right } = bounds(side, a.viewportWidth);
  const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), Math.max(min, max));
  return {
    ...r,
    x: clamp(r.x, left, right - r.width),
    y: clamp(r.y, PAD.top, a.viewportHeight - PAD.bottom - r.height),
  };
}

/** Đường viền bo góc, mép trên và dưới võng nhẹ. */
export function holoOutline(w: number, h: number, inset = 0, radius = 14, sag = 3): string {
  const l = inset, r = w - inset, t = inset, b = h - inset, q = Math.min(radius, (b - t) / 3), mid = (l + r) / 2;
  return `M${l + q} ${t} Q${mid} ${t + 2 * sag} ${r - q} ${t} Q${r} ${t} ${r} ${t + q} L${r} ${b - q} ` +
    `Q${r} ${b} ${r - q} ${b} Q${mid} ${b - 2 * sag} ${l + q} ${b} Q${l} ${b} ${l} ${b - q} L${l} ${t + q} Q${l} ${t} ${l + q} ${t} Z`;
}

/** Hai góc ngoặc sáng ở phía nhân vật. */
export function holoCorners(w: number, h: number, side: HoloSide, arm = 22, q = 14): string {
  // Màn bên trái nhân vật thì mép phía nhân vật là mép phải.
  const x = side === 'left' ? w : 0;
  const d = side === 'left' ? -1 : 1;
  return `M${x + d * arm} 0 L${x + d * q} 0 Q${x} 0 ${x} ${q} L${x} ${arm} ` +
    `M${x + d * arm} ${h} L${x + d * q} ${h} Q${x} ${h} ${x} ${h - q} L${x} ${h - arm}`;
}

// ── Màu và biểu tượng ─────────────────────────────────────
export interface HoloTheme { accent: string; accent2: string }
const DEFAULT_THEME: HoloTheme = { accent: '94, 231, 216', accent2: '150, 210, 255' };
const THEMES: ReadonlyArray<readonly [RegExp, HoloTheme]> = [
  [/taygeta/i, { accent: '255, 170, 96', accent2: '186, 146, 255' }],
];
export function holoTheme(model: string | null | undefined): HoloTheme {
  return THEMES.find(([re]) => re.test(model ?? ''))?.[1] ?? DEFAULT_THEME;
}

export type WeatherIcon = 'clear' | 'cloud' | 'fog' | 'rain' | 'snow' | 'storm' | 'unknown';
/** Theo mô tả mà lõi trả (`mo_ta_wmo` trong `integrations/weather.rs`). */
export function weatherIcon(description: string): WeatherIcon {
  const d = description.toLowerCase();
  if (/dông|giông|storm|thunder/.test(d)) return 'storm';
  if (/tuyết|snow/.test(d)) return 'snow';
  if (/mưa|rain|drizzle/.test(d)) return 'rain';
  if (/sương|fog|mist/.test(d)) return 'fog';
  if (/mây|cloud/.test(d)) return 'cloud';
  if (/quang|nắng|clear|sunny/.test(d)) return 'clear';
  return 'unknown';
}

// ── Lỗi ──────────────────────────────────────────────────
/** Lý do lỗi để hiện: loại đã biết thì nói cho dễ hiểu, lạ thì giữ lý do gốc rút gọn. */
export function holoErrorText(tool: string, reason: string, vietnamese: boolean): string {
  // `integrations/weather.rs`: lỗi mạng kèm "Chi tiết:" của reqwest; chỉ lỗi gửi yêu cầu mới là mất mạng.
  if (tool === 'get_weather' && /error sending request|dns error|failed to lookup|network is unreachable/i.test(reason)) {
    return vietnamese ? 'Chưa xem được thời tiết: máy đang không có mạng.' : "Can't get the weather: no network connection.";
  }
  const short = reason.split(/\s+Chi tiết:/)[0].trim();
  return short.length > 120 ? `${short.slice(0, 119).trimEnd()}…` : short;
}

// ── Máy trạng thái ────────────────────────────────────────
export const HOLO_OPEN_MS = 700;
export const HOLO_CLOSE_MS = 300;
export const HOLO_DISSOLVE_MS = 250;
/** Công cụ xong nhanh vẫn giữ màn chừng này để không chớp. */
export const HOLO_MIN_HOLD_MS = 1_800;
/** Chỉ vào kết quả sau khi động tác mở màn đã xong phần vẫy. */
export const HOLO_POINT_AFTER_MS = 1_100;

export type HoloPhase = 'closed' | 'opening' | 'open' | 'closing';
export type HoloGesture = 'holo_open' | 'holo_touch' | 'holo_swipe' | 'holo_point' | 'holo_close';
/** Công cụ còn chạy thì thỉnh thoảng chạm vào màn. */
export const HOLO_TOUCH_AFTER_MS = 2_000;
export const HOLO_TOUCH_EVERY_MS = 3_200;

export interface HoloState {
  phase: HoloPhase;
  /** Lúc vào pha hiện tại. */
  since: number;
  openedAt: number;
  /** Tăng mỗi lần đổi nội dung trên màn đang mở. */
  seq: number;
  closeAt: number | null;
  pointAt: number | null;
  touchAt: number | null;
  /** Tan nhanh (bị ngắt) thay vì gập. */
  dissolve: boolean;
}

export type HoloEvent =
  | { type: 'tool' }
  | { type: 'result'; ok: boolean }
  /** `user`: bấm đóng; `auto`: hết giờ xem; `busy`: nghe hoặc nói dài; `drag`: bị xách. */
  | { type: 'dismiss'; reason: 'user' | 'auto' | 'busy' | 'drag' }
  | { type: 'tick' };

export const HOLO_CLOSED: HoloState = { phase: 'closed', since: 0, openedAt: 0, seq: 0, closeAt: null, pointAt: null, touchAt: null, dissolve: false };

export function holoStep(state: HoloState, event: HoloEvent, now: number): { state: HoloState; gesture: HoloGesture | null } {
  const stay = (s: HoloState, gesture: HoloGesture | null = null) => ({ state: s, gesture });
  const close = (s: HoloState, dissolve: boolean) =>
    stay({ ...s, phase: 'closing', since: now, closeAt: null, pointAt: null, touchAt: null, dissolve }, dissolve ? null : 'holo_close');
  const live = state.phase === 'opening' || state.phase === 'open';

  switch (event.type) {
    case 'tool':
      if (live) {
        return stay({ ...state, seq: state.seq + 1, closeAt: null, pointAt: null, touchAt: now + HOLO_TOUCH_AFTER_MS }, 'holo_swipe');
      }
      return stay({
        ...HOLO_CLOSED, phase: 'opening', since: now, openedAt: now, seq: state.seq + 1, touchAt: now + HOLO_TOUCH_AFTER_MS,
      }, 'holo_open');
    case 'result':
      if (!live) return stay(state);
      return stay({ ...state, touchAt: null, pointAt: event.ok ? Math.max(now, state.openedAt + HOLO_POINT_AFTER_MS) : null });
    case 'dismiss': {
      if (!live) return stay(state);
      if (event.reason === 'drag') return close(state, true);
      if (event.reason === 'user') return close(state, false);
      const at = state.openedAt + HOLO_MIN_HOLD_MS;
      if (now < at) return stay({ ...state, closeAt: at, dissolve: event.reason === 'busy' });
      return close(state, event.reason === 'busy');
    }
    case 'tick': {
      if (state.phase === 'closing') {
        return now - state.since >= (state.dissolve ? HOLO_DISSOLVE_MS : HOLO_CLOSE_MS)
          ? stay({ ...HOLO_CLOSED, seq: state.seq, since: now })
          : stay(state);
      }
      if (!live) return stay(state);
      if (state.closeAt !== null && now >= state.closeAt) return close(state, state.dissolve);
      let next = state.phase === 'opening' && now - state.since >= HOLO_OPEN_MS
        ? { ...state, phase: 'open' as const, since: now }
        : state;
      if (next.pointAt !== null && now >= next.pointAt) {
        next = { ...next, pointAt: null };
        return stay(next, 'holo_point');
      }
      if (next.touchAt !== null && now >= next.touchAt) {
        return stay({ ...next, touchAt: now + HOLO_TOUCH_EVERY_MS }, 'holo_touch');
      }
      return stay(next);
    }
  }
}
