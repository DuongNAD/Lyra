/**
 * Lyra đi qua lại giữa nhiều màn hình.
 *
 * Cửa sổ widget chỉ phủ một màn, nên "đi sang màn bên cạnh" là: tới mép, mờ đi, vỏ Tauri dời cửa sổ,
 * rồi hiện lại ở mép đối diện và đi tiếp. Vỏ không có lệnh `widget_monitors` (bản cũ, bản web) hoặc
 * chỉ có một màn thì lớp này đứng yên và hành vi giữ nguyên như trước.
 */
import { onUnmounted, ref, type Ref } from 'vue';
import { logger } from '../utils/logger';

export type MonitorDirection = 'left' | 'right' | 'up' | 'down';
type Neighbours = Record<MonitorDirection, string | null>;

export interface MonitorTravelEngine {
  moveTo?: (x: number, y: number, options?: { run?: boolean }) => void;
  teleport?: (x: number, y: number) => void;
  setWander?: (enabled: boolean) => void;
  locomotionSnapshot?: () => { x: number; y: number };
}

export interface MonitorTravelOptions {
  engineRef: Ref<MonitorTravelEngine | null>;
  invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  /** Đang nghĩ, dùng công cụ, bị kéo…: không tự ý bỏ đi sang màn khác. */
  isBusy: () => boolean;
  restoreWander: () => void;
  /** Người dùng đã bật tự đi lại; tắt thì không tự sang màn khác (kéo thả vẫn sang được). */
  isWanderEnabled: () => boolean;
  random?: () => number;
}

export const MONITOR_FADE_MS = 180;
/** Tự đi sang màn khác thưa thôi: người dùng cần biết tìm Lyra ở đâu. */
export const MONITOR_STROLL_MIN_MS = 120_000;
export const MONITOR_STROLL_MAX_MS = 420_000;
const ARRIVE_POLL_MS = 120;
const ARRIVE_TIMEOUT_MS = 20_000;
const EDGE_LEFT = 0.06;
const EDGE_RIGHT = 0.94;

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

function parseNeighbours(raw: unknown): Neighbours | null {
  const source = (raw as { neighbours?: Partial<Record<MonitorDirection, unknown>> } | null)?.neighbours;
  if (!source || typeof source !== 'object') return null;
  const id = (value: unknown) => (typeof value === 'string' && value ? value : null);
  return { left: id(source.left), right: id(source.right), up: id(source.up), down: id(source.down) };
}

export function useMonitorTravel(options: MonitorTravelOptions) {
  const random = options.random ?? Math.random;
  const neighbours = ref<Neighbours | null>(null);
  /** Đang mờ đi để dời cửa sổ. */
  const isCrossing = ref(false);
  let travelling = false;
  /** Một lần dời cửa sổ tại một thời điểm, dù đi bộ hay đang kéo. */
  let moveInFlight = false;
  let disposed = false;
  let strollTimer: ReturnType<typeof setTimeout> | null = null;

  async function refresh(): Promise<void> {
    try {
      neighbours.value = parseNeighbours(await options.invoke('widget_monitors'));
    } catch {
      neighbours.value = null;
    }
  }

  async function requestMove(direction: MonitorDirection, atCursor = false): Promise<boolean> {
    try {
      const args = atCursor ? { direction, atCursor } : { direction };
      const reply = (await options.invoke('widget_move_to_monitor', args)) as { moved?: unknown } | null;
      const moved = reply?.moved === true;
      if (moved) await refresh();
      return moved;
    } catch (error) {
      logger.warn('[MonitorTravel]', 'Move to monitor failed', { direction, error });
      return false;
    }
  }

  /** Mờ đi, dời cửa sổ, hiện lại ở mép đối diện. `false` = vẫn ở màn cũ. */
  async function cross(direction: MonitorDirection): Promise<boolean> {
    if (moveInFlight || disposed || !neighbours.value?.[direction]) return false;
    moveInFlight = true;
    isCrossing.value = true;
    try {
      await sleep(MONITOR_FADE_MS);
      const from = options.engineRef.value?.locomotionSnapshot?.() ?? { x: 0.5, y: 1 };
      const moved = await requestMove(direction);
      if (moved && !disposed) {
        const x = direction === 'left' ? EDGE_RIGHT : direction === 'right' ? EDGE_LEFT : from.x;
        options.engineRef.value?.teleport?.(x, 1);
      }
      return moved;
    } finally {
      isCrossing.value = false;
      moveInFlight = false;
    }
  }

  async function walkTo(edge: number): Promise<boolean> {
    options.engineRef.value?.moveTo?.(edge, 1);
    for (let waited = 0; waited < ARRIVE_TIMEOUT_MS; waited += ARRIVE_POLL_MS) {
      await sleep(ARRIVE_POLL_MS);
      if (disposed || options.isBusy()) return false;
      const snap = options.engineRef.value?.locomotionSnapshot?.();
      if (!snap) return false;
      if (Math.abs(snap.x - edge) < 0.02) return true;
    }
    return false;
  }

  /** Đi bộ tới mép rồi sang màn bên cạnh, đi tiếp vào trong cho khỏi đứng kẹt ở mép. */
  async function stroll(direction: 'left' | 'right'): Promise<boolean> {
    if (travelling || disposed || !neighbours.value?.[direction] || options.isBusy()) return false;
    travelling = true;
    options.engineRef.value?.setWander?.(false);
    try {
      if (!(await walkTo(direction === 'left' ? EDGE_LEFT : EDGE_RIGHT))) return false;
      const moved = await cross(direction);
      const inward = 0.2 + random() * 0.4;
      if (!disposed) options.engineRef.value?.moveTo?.(direction === 'left' ? 1 - inward : inward, 1);
      return moved;
    } finally {
      travelling = false;
      if (!disposed) options.restoreWander();
    }
  }

  /**
   * Đang kéo mà con trỏ đã sang màn bên cạnh: dời cửa sổ theo ngay, không mờ và không đặt lại chỗ
   * (lần rê chuột kế tiếp đã đặt nhân vật đúng dưới con trỏ). Vỏ chỉ dời khi con trỏ thật sự ở màn
   * khác: ra khỏi cửa sổ có thể mới chỉ là vào thanh menu hoặc Dock.
   */
  async function followDrag(direction: MonitorDirection): Promise<boolean> {
    if (moveInFlight || disposed || !neighbours.value?.[direction]) return false;
    moveInFlight = true;
    try {
      return await requestMove(direction, true);
    } finally {
      moveInFlight = false;
    }
  }

  function scheduleStroll() {
    if (disposed) return;
    const wait = MONITOR_STROLL_MIN_MS + random() * (MONITOR_STROLL_MAX_MS - MONITOR_STROLL_MIN_MS);
    strollTimer = setTimeout(() => {
      const sides = (['left', 'right'] as const).filter((side) => neighbours.value?.[side]);
      const side = options.isWanderEnabled() ? sides[Math.floor(random() * sides.length)] : undefined;
      void (side ? stroll(side) : Promise.resolve(false)).finally(scheduleStroll);
    }, wait);
  }

  async function start(): Promise<void> {
    await refresh();
    if (strollTimer === null) scheduleStroll();
  }

  function stop() {
    disposed = true;
    if (strollTimer) clearTimeout(strollTimer);
    strollTimer = null;
  }

  onUnmounted(stop);

  return { neighbours, isCrossing, start, stop, refresh, cross, stroll, followDrag };
}
