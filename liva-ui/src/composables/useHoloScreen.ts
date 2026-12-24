import { computed, onScopeDispose, ref, shallowRef, watch, type Ref } from 'vue';
import type { AvatarEngineApi } from './useWidgetAvatarControl';
import type { GestureName } from './useAvatarAnimation';
import type { ToolPanelView } from '../types/ui';
import { prefersReducedMotion } from '../utils/avatarSky';
import {
  HOLO_CLOSED, fitHolo, holoStep, placeHolo,
  type HoloAct, type HoloAnchor, type HoloEvent, type HoloSide, type Rect,
} from '../utils/holoScreen';

export const HOLO_STORAGE_KEY = 'liva_ui_holo_screen';
/** Nói liền quá chừng này thì màn tan, để không che và không chạm trống. */
export const HOLO_LONG_SPEECH_MS = 6_000;
const TICK_MS = 50;
/** Tấm sau dịch theo đầu nhân vật tối đa chừng này (px). */
const HEAD_SHIFT_PX = 6;

export function readHoloEnabled(): boolean {
  try {
    return localStorage.getItem(HOLO_STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

export function writeHoloEnabled(on: boolean): void {
  try {
    localStorage.setItem(HOLO_STORAGE_KEY, on ? '1' : '0');
  } catch {
    // Bộ nhớ đầy hoặc bị chặn: giữ lựa chọn trong phiên.
  }
}

export interface UseHoloScreenOptions {
  toolPanel: Ref<ToolPanelView | null>;
  engineRef: Ref<AvatarEngineApi | null>;
  avatarScale: () => number;
  listening: Ref<boolean>;
  speaking: Ref<boolean>;
  /** Khung chat và nút: chọn bên để không đè lên. */
  obstacles: () => Rect[];
}

/** Trình bày bảng công cụ bằng màn ảo. Đóng thì không còn hẹn giờ nào chạy. */
export function useHoloScreen(options: UseHoloScreenOptions) {
  const enabled = ref(readHoloEnabled());
  const state = shallowRef(HOLO_CLOSED);
  /** Nội dung đang hiện; giữ lại trong lúc màn đang gập. */
  const view = shallowRef<ToolPanelView | null>(null);
  const side = ref<HoloSide>('left');
  const rect = shallowRef<Rect>({ x: 0, y: 0, width: 0, height: 0 });
  const lean = shallowRef({ x: 0, y: 0 });
  const reducedMotion = ref(false);
  /** Động tác tay vừa phát, để mặt màn phản ứng theo. */
  const act = shallowRef<HoloAct>({ gesture: null, seq: 0 });
  const open = computed(() => enabled.value && state.value.phase !== 'closed' && view.value !== null);
  let timer: ReturnType<typeof setInterval> | null = null;
  let speakingSince: number | null = null;
  let headHome: { x: number; y: number } | null = null;
  let headTick = 0;

  const anchor = (): HoloAnchor => {
    const at = options.engineRef.value?.locomotionSnapshot?.() ?? { x: 0.85, y: 0.96 };
    return { x: at.x, y: at.y, scale: options.avatarScale(), viewportWidth: window.innerWidth, viewportHeight: window.innerHeight };
  };

  /** Đầu so với thân (đỉnh và giữa hộp bao): lệch bao nhiêu so với lúc mở thì tấm sau dịch theo. */
  const followHead = () => {
    // Đo hộp bao ở luồng chính không rẻ: 5 lần mỗi giây là đủ, CSS làm mượt phần giữa.
    if ((headTick = (headTick + 1) % 4) !== 0) return;
    const box = options.engineRef.value?.getScreenBounds?.();
    const at = options.engineRef.value?.locomotionSnapshot?.();
    if (!box || !at || reducedMotion.value) return;
    const head = { x: box.x + box.width / 2 - at.x * window.innerWidth, y: box.y - at.y * window.innerHeight };
    headHome ??= head;
    const clamp = (v: number) => Math.round(Math.max(-HEAD_SHIFT_PX, Math.min(HEAD_SHIFT_PX, v)) * 2) / 2;
    const next = { x: clamp((head.x - headHome.x) * 0.6), y: clamp((head.y - headHome.y) * 0.8) };
    if (next.x !== lean.value.x || next.y !== lean.value.y) lean.value = next;
  };

  const stop = () => {
    if (timer) clearInterval(timer);
    timer = null;
    speakingSince = null;
    headHome = null;
    lean.value = { x: 0, y: 0 };
  };

  const send = (event: HoloEvent) => {
    const now = performance.now();
    const before = state.value.phase;
    const { state: next, gesture } = holoStep(state.value, event, now);
    state.value = next;
    if (gesture) {
      act.value = { gesture, seq: act.value.seq + 1 };
      const name = (side.value === 'right' ? `${gesture}_r` : gesture) as GestureName;
      options.engineRef.value?.playGesture?.(name);
    }
    if (before !== 'closed' && next.phase === 'closed') {
      stop();
      view.value = null;
      // Màn tan vì bị ngắt thì bỏ luôn nội dung đã xong; công cụ còn chạy thì kết quả sẽ mở lại.
      if (options.toolPanel.value && options.toolPanel.value.state !== 'loading') options.toolPanel.value = null;
    }
  };

  const tick = () => {
    if (options.engineRef.value?.isDragging === true) send({ type: 'dismiss', reason: 'drag' });
    else if (options.listening.value) send({ type: 'dismiss', reason: 'busy' });
    else if (options.speaking.value) {
      speakingSince ??= performance.now();
      if (performance.now() - speakingSince >= HOLO_LONG_SPEECH_MS) send({ type: 'dismiss', reason: 'busy' });
    } else speakingSince = null;
    send({ type: 'tick' });
    if (state.value.phase === 'closed') return;
    const next = fitHolo(anchor(), side.value);
    const old = rect.value;
    if (Math.abs(next.x - old.x) + Math.abs(next.y - old.y) + Math.abs(next.width - old.width) > 1) rect.value = next;
    followHead();
  };

  const present = (panel: ToolPanelView) => {
    view.value = panel;
    if (state.value.phase === 'closed' || state.value.phase === 'closing') {
      reducedMotion.value = prefersReducedMotion();
      headHome = null;
      const placed = placeHolo(anchor(), options.obstacles());
      side.value = placed.side;
      rect.value = placed.rect;
      options.engineRef.value?.stopMoving?.();
    }
    send({ type: 'tool' });
    timer ??= setInterval(tick, TICK_MS);
  };

  // Động cơ nhân vật biết màn đang mở để thôi động tác rảnh; động cơ nạp lại thì báo lại.
  watch([open, options.engineRef], ([isOpen]) => options.engineRef.value?.setScreenOpen?.(isOpen), { flush: 'sync' });

  watch(options.toolPanel, (panel, previous) => {
    if (!enabled.value) return;
    if (!panel) {
      send({ type: 'dismiss', reason: 'user' });
      return;
    }
    const live = state.value.phase === 'opening' || state.value.phase === 'open';
    if (panel.state === 'loading') {
      if (panel !== previous) present(panel);
      return;
    }
    if (!live) present(panel);
    view.value = panel;
    send({ type: 'result', ok: panel.state === 'done' });
  }, { flush: 'sync' });

  // Tắt giữa chừng: quên hẳn màn đang mở, bật lại không hiện nội dung cũ.
  watch(enabled, (on) => {
    if (on) return;
    stop();
    state.value = HOLO_CLOSED;
    view.value = null;
  }, { flush: 'sync' });

  const onStorage = (e: StorageEvent) => {
    if (e.key === HOLO_STORAGE_KEY) enabled.value = readHoloEnabled();
  };
  window.addEventListener('storage', onStorage);
  onScopeDispose(() => {
    stop();
    window.removeEventListener('storage', onStorage);
  });

  return { enabled, open, state, view, side, rect, lean, reducedMotion, act };
}
