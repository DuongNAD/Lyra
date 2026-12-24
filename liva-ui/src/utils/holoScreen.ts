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

// ── Mặt màn cong ──────────────────────────────────────────
/**
 * Tấm chữ nhật uốn như màn hình cong: gần như phẳng ở mép phía nhân vật, càng ra xa càng ngả về phía sau.
 * Góc tính bằng độ so với mặt phẳng nhìn; `depth` là khoảng nhìn, tính theo bề dài tấm.
 */
const BEND = { from: 6, to: 60, depth: 1.5, steps: 96 } as const;
/** Theo bề dài tấm kể từ mép phía nhân vật: chỗ chiếu ngang (0..1) và tỉ lệ cao. */
const BENT = (() => {
  const raw: Array<{ x: number; k: number }> = [];
  let x = 0, z = 0;
  for (let i = 0; i <= BEND.steps; i++) {
    const k = BEND.depth / (BEND.depth + z);
    raw.push({ x: x * k, k });
    const angle = ((BEND.from + (BEND.to - BEND.from) * ((i + 0.5) / BEND.steps)) * Math.PI) / 180;
    x += Math.cos(angle) / BEND.steps;
    z += Math.sin(angle) / BEND.steps;
  }
  const full = raw[raw.length - 1].x;
  return raw.map((p) => ({ x: p.x / full, k: p.k }));
})();

/**
 * Điểm trên mặt màn (0..1) ra chỗ vẽ (0..1), cho màn bên trái nhân vật: `u` = 1 là mép phía nhân vật.
 * Mép đó giữ nguyên chỗ và chiều cao nên tay vẫn chạm đúng.
 */
export function holoPoint(u: number, v: number): { x: number; y: number } {
  const at = Math.max(0, Math.min(1, 1 - u)) * BEND.steps;
  const i = Math.min(BEND.steps - 1, Math.floor(at));
  const a = BENT[i], b = BENT[i + 1], f = at - i;
  return { x: 1 - (a.x + (b.x - a.x) * f), y: 0.5 + (v - 0.5) * (a.k + (b.k - a.k) * f) };
}

export type SurfacePoint = readonly [number, number];
/** Đường gấp khúc trên mặt màn phẳng cỡ w × h, uốn theo mặt cong. */
export function holoPath(points: readonly SurfacePoint[], w: number, h: number, close = false): string {
  return points.map(([x, y], i) => {
    const p = holoPoint(x / w, y / h);
    return `${i ? 'L' : 'M'}${(p.x * w).toFixed(2)} ${(p.y * h).toFixed(2)}`;
  }).join(' ') + (close ? ' Z' : '');
}
/** Đoạn thẳng, chia nhỏ để uốn mượt. */
export function holoSegment(from: SurfacePoint, to: SurfacePoint, parts = 16): SurfacePoint[] {
  return Array.from({ length: parts + 1 }, (_, i) => [
    from[0] + ((to[0] - from[0]) * i) / parts, from[1] + ((to[1] - from[1]) * i) / parts,
  ] as const);
}
/** Cung elip, góc tính bằng độ, theo chiều kim đồng hồ từ phía phải. */
export function holoArc(cx: number, cy: number, rx: number, ry: number, from = 0, to = 360, parts = 48): SurfacePoint[] {
  return Array.from({ length: parts + 1 }, (_, i) => {
    const a = ((from + ((to - from) * i) / parts) * Math.PI) / 180;
    return [cx + rx * Math.cos(a), cy + ry * Math.sin(a)] as const;
  });
}
/** Chữ nhật bo góc. */
export function holoBox(x: number, y: number, w: number, h: number, r: number): SurfacePoint[] {
  const right = x + w, bottom = y + h;
  return [
    ...holoSegment([x + r, y], [right - r, y], 32), ...holoArc(right - r, y + r, r, r, -90, 0, 6),
    ...holoArc(right - r, bottom - r, r, r, 0, 90, 6), ...holoSegment([right - r, bottom], [x + r, bottom], 32),
    ...holoArc(x + r, bottom - r, r, r, 90, 180, 6), ...holoArc(x + r, y + r, r, r, 180, 270, 6),
  ];
}

const mirror = (path: string, w: number) =>
  path.replace(/([ML])(-?[\d.]+) /g, (_, op: string, x: string) => `${op}${(w - Number(x)).toFixed(2)} `);

/** Đường viền của tấm màn. */
export function holoOutline(w: number, h: number, side: HoloSide, radius = 11): string {
  const d = holoPath(holoBox(0, 0, w, h, Math.min(radius, h / 3)), w, h, true);
  return side === 'left' ? d : mirror(d, w);
}

/** Hai góc ngoặc sáng ở phía nhân vật, nằm đúng trên đường viền. */
export function holoCorners(w: number, h: number, side: HoloSide, arm = 22, q = 11): string {
  const top = [...holoSegment([w - arm, 0], [w - q, 0], 4), ...holoArc(w - q, q, q, q, -90, 0, 6), [w, arm] as const];
  const d = `${holoPath(top, w, h)} ${holoPath(top.map(([x, y]) => [x, h - y] as const), w, h)}`;
  return side === 'left' ? d : mirror(d, w);
}

// ── Màu và biểu tượng ─────────────────────────────────────
export interface HoloTheme { accent: string; accent2: string }
const DEFAULT_THEME: HoloTheme = { accent: '94, 231, 216', accent2: '150, 210, 255' };
/** Công cụ hỏng: cả viền lẫn hoa văn đổi sang màu này. */
export const HOLO_ERROR_THEME: HoloTheme = { accent: '255, 164, 104', accent2: '255, 120, 130' };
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
/** Lần phát động tác gần nhất; `seq` đổi mỗi lần để hiệu ứng trên mặt màn chạy lại. */
export interface HoloAct { gesture: HoloGesture | null; seq: number }
/**
 * Lúc đầu ngón tới mặt màn (ms từ khi phát động tác), đo trên clip `lyra_holo_*.vrma`:
 * chạm hai nhịp, vuốt về phía thân, chỉ thì giữ tay.
 */
export const HOLO_TOUCH_AT_MS = [550, 900] as const;
export const HOLO_SWIPE_AT_MS = [600, 900] as const;
export const HOLO_POINT_AT_MS = [450, 2_200] as const;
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
