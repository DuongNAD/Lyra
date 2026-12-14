/**
 * phonemeLipSync.ts — registry timeline viseme của lượt đang nói (VC-8).
 * ====================================================================
 * Core gửi `OP_VISME` ngay TRƯỚC các frame loa của cùng mẩu trên cùng kênh
 * FIFO, nên thứ tự xử lý phía client bảo đảm: timeline tới trước audio. Khi
 * chunk PCM tương ứng được xếp lịch phát (`noteChunkScheduled`), timeline được
 * "neo" vào đồng hồ AudioContext; `currentViseme()` trả mã viseme tại thời điểm
 * hiện tại để vòng render bẻ khẩu hình.
 *
 * Không có timeline / chưa neo / đã quá cuối mẩu ⇒ `null` — caller giữ nguyên
 * đường lip-sync RMS cũ. Đây chính là cơ chế dự phòng khi backend fallback
 * (Kokoro) không phát timeline.
 */
import type { VisemeCue } from "./speakerFrame";

/**
 * K222: Khoảng đón trước khẩu hình mặc định (coarticulation anticipation, ms)
 * theo JALI/TalkingHead và chuẩn ITU-R BT.1359-1 (người xem nhạy với tiếng đi trước
 * hình ở +45 ms nhưng tự nhiên khi hình đi trước tiếng ~60 ms).
 */
export const DEFAULT_VISEME_ANTICIPATION_MS = 60;

/**
 * KA13: Ngưỡng năng lượng dải tần tối thiểu để cộng sàn mở miệng `+0.25`.
 * Khi mọi dải tần <= ngưỡng này (khung im lặng / nghỉ dấu phẩy), sàn = `0` để
 * tuyệt đối không há miệng giả trong khoảng lặng.
 */
export const PHONEME_ENERGY_GATE_MIN = 0.05;
/** Ngưỡng năng lượng đạt đủ 100% sàn `+0.25` (nội suy tuyến tính mượt từ MIN → FULL). */
export const PHONEME_ENERGY_GATE_FULL = 0.15;
/** Sàn cộng thêm cho kênh nguyên âm khớp khi có năng lượng thoại thật. */
export const PHONEME_PRIMARY_FLOOR = 0.25;
/** Hệ số giữ dịu cho các kênh nguyên âm phụ khác kênh khớp. */
export const PHONEME_SECONDARY_SCALE = 0.35;
/**
 * KA13: Trần tổng trọng số 5 kênh khẩu hình (`aa + oh + ee + ih + ou`).
 * Trên `bellatrix-0.2.3-mieng-to15.vrm`, cả 5 blendshape đều kéo hàm xuống;
 * giữ tổng ≤ `1.05` (và kênh chủ đạo ≤ `0.88`) bảo đảm khoang miệng không bao giờ
 * cộng dồn tràn qua đường cằm ở cả hai chế độ `phoneme` lẫn `rms`, trong khi vẫn
 * giữ rõ biên độ nguyên âm chủ đạo.
 */
export const MAX_TOTAL_MOUTH_WEIGHT = 1.05;
/** Trần tối đa cho một kênh nguyên âm chủ đạo đơn lẻ trên `bellatrix-0.2.3-mieng-to15.vrm`. */
export const MAX_DOMINANT_MOUTH_WEIGHT = 0.88;

/**
 * Chuẩn hoá 5 kênh khẩu hình theo cơ chế bảo toàn kênh chủ đạo (KA13):
 * - Nếu tổng <= `maxTotal`: giữ nguyên từng kênh (sau khi kẹp an toàn `[0, 1]`).
 * - Nếu tổng > `maxTotal`: giữ nguyên kênh chủ đạo (kẹp trần `min(maxTotal, MAX_DOMINANT_MOUTH_WEIGHT)`)
 *   và nén tỷ lệ các kênh phụ vào phần ngân sách còn lại `maxTotal - domVal`,
 *   bảo đảm tổng cuối cùng <= `maxTotal` và hình nguyên âm luôn sắc nét.
 */
export function capMouthExpressionSum(
  values: number[],
  maxTotal: number = MAX_TOTAL_MOUTH_WEIGHT,
  preferredIndex: number = -1,
): void {
  const safeCap = Number.isFinite(maxTotal) && maxTotal > 0 ? maxTotal : MAX_TOTAL_MOUTH_WEIGHT;
  let total = 0;
  let domIdx = -1;
  let domRaw = -1;
  for (let i = 0; i < values.length; i++) {
    const raw = values[i];
    const clamped = Number.isFinite(raw) ? Math.max(0, Math.min(raw, 1.0)) : 0;
    values[i] = clamped;
    total += clamped;
    if (clamped > domRaw) {
      domRaw = clamped;
      domIdx = i;
    }
  }
  if (total <= safeCap || total <= 0) return;

  if (preferredIndex >= 0 && preferredIndex < values.length && values[preferredIndex] > 0) {
    domIdx = preferredIndex;
  }
  if (domIdx < 0) return;

  const domCap = Math.min(safeCap, MAX_DOMINANT_MOUTH_WEIGHT);
  const domVal = Math.min(values[domIdx], domCap);
  const othersRaw = total - values[domIdx];
  const remainingBudget = Math.max(0, safeCap - domVal);

  values[domIdx] = domVal;
  if (othersRaw > 0) {
    const scale = Math.min(1, remainingBudget / othersRaw);
    for (let i = 0; i < values.length; i++) {
      if (i !== domIdx) {
        values[i] *= scale;
      }
    }
  }
}

/**
 * K222 + KA13: Trộn biên độ RMS 5 dải tần với viseme hiện hành từ đường `LIVA_LIPSYNC=phoneme`:
 * - Khi `viseme === null` (đường RMS thuần): giữ hình RMS nhưng vẫn kẹp tổng ≤ `MAX_TOTAL_MOUTH_WEIGHT`
 *   để không tràn lòng miệng qua cằm trên `to15`.
 * - Khi `viseme === 'nil'` (âm môi `/m, b, p/`, âm cuối môi hoá `-ong/-ung`, hoặc nghỉ dấu phẩy):
 *   ép cứng toàn bộ 5 kênh khẩu hình về `0.0`.
 * - Khi là nguyên âm (`aa`, `oh`, `ee`, `ih`, `ou`): tăng kênh khớp và chỉ cộng sàn `+0.25`
 *   theo cổng năng lượng thực (`PHONEME_ENERGY_GATE_MIN..FULL`), hạ dịu kênh khác, rồi kẹp tổng ≤ `1.0`.
 */
export function applyPhonemeVisemeToBands(
  values: number[],
  bandExpressions: readonly string[],
  viseme: string | null,
): void {
  if (viseme === null) {
    capMouthExpressionSum(values);
    return;
  }
  if (viseme === "nil") {
    for (let band = 0; band < values.length; band++) {
      values[band] = 0;
    }
    return;
  }

  let maxEnergy = 0;
  for (let band = 0; band < values.length; band++) {
    const v = values[band];
    if (Number.isFinite(v) && v > maxEnergy) {
      maxEnergy = v;
    }
  }
  const energyGate =
    maxEnergy <= PHONEME_ENERGY_GATE_MIN
      ? 0
      : Math.min(
          1,
          (maxEnergy - PHONEME_ENERGY_GATE_MIN) /
            (PHONEME_ENERGY_GATE_FULL - PHONEME_ENERGY_GATE_MIN),
        );
  const floorBoost = PHONEME_PRIMARY_FLOOR * energyGate;

  const matchedBand = bandExpressions.indexOf(viseme);
  for (let band = 0; band < values.length; band++) {
    const base = Number.isFinite(values[band]) ? Math.max(0, values[band]) : 0;
    if (band === matchedBand) {
      values[band] = Math.min(base * 1.35 + floorBoost, 1.0);
    } else {
      values[band] = base * PHONEME_SECONDARY_SCALE;
    }
  }
  capMouthExpressionSum(values, MAX_TOTAL_MOUTH_WEIGHT, matchedBand);
}

export interface AnchoredTimeline {
  cues: VisemeCue[];
  /** ctx.currentTime lúc mẫu PCM đầu tiên của chunk bắt đầu phát. */
  anchorSec: number;
  /** Thời điểm kết thúc chunk (anchor + độ dài audio) — quá mốc là hết hiệu lực. */
  endSec: number;
}

/**
 * TimelineQueue — hàng đợi FIFO quản lý timeline viseme cho streaming TTS (F5).
 *
 * Khắc phục khiếm khuyết biến đơn `anchored`:
 * 1. Tích lũy thời lượng (multi-chunk duration accumulation): Audio streaming
 *    được phân mảnh thành các frame 100ms (`SPEAKER_FRAME_DURATION_MS = 100`),
 *    trong khi `OP_VISME` mang toàn bộ timeline của cả mệnh đề (ví dụ 1500ms).
 *    Các frame âm thanh kế tiếp của cùng mệnh đề sẽ tích lũy `endSec` thay vì
 *    bị bỏ qua hay làm miệng đóng sớm sau 100ms đầu tiên.
 * 2. Ngăn ngừa clobbering do frame kế đến sớm: Chunks của mệnh đề kế tiếp được
 *    xếp lịch trước trong AudioContext sẽ được đẩy vào FIFO queue thay vì ghi
 *    đè ngay lập tức lên timeline đang phát, bảo đảm khẩu hình của câu hiện tại
 *    vẫn hoạt động trọn vẹn.
 */
export class TimelineQueue {
  private queue: AnchoredTimeline[] = [];
  private pendingCues: VisemeCue[] | null = null;

  /** Đặt timeline mới cho chunk sắp tới (thay thế pending cũ nếu còn). */
  setPending(cues: VisemeCue[]): void {
    this.pendingCues = cues;
  }

  /** Đọc-thôi: timeline đang chờ neo. */
  getPending(): readonly VisemeCue[] {
    return this.pendingCues ?? [];
  }

  /**
   * Neo pending timeline vào thời điểm bắt đầu phát của chunk kế tiếp hoặc
   * tích lũy thời lượng cho chunk liên tiếp của cùng mệnh đề.
   */
  noteChunkScheduled(
    startCtxSec: number,
    durationSec: number,
    expectedSeqId?: number,
  ): void {
    void expectedSeqId;
    const safeDuration = Math.max(0, durationSec);
    const chunkEndSec = startCtxSec + safeDuration;

    if (this.pendingCues && this.pendingCues.length > 0) {
      // Neo pending timeline mới vào queue (FIFO)
      this.queue.push({
        cues: this.pendingCues,
        anchorSec: startCtxSec,
        endSec: chunkEndSec,
      });
      this.pendingCues = null;
    } else if (this.queue.length > 0) {
      // Chunk liên tiếp của cùng mệnh đề đang phát: tích lũy thời lượng
      const current = this.queue[this.queue.length - 1];
      // Nếu chunk liên tiếp hoặc nằm trong ngưỡng jitter (200ms)
      if (startCtxSec <= current.endSec + 0.2) {
        current.endSec = Math.max(current.endSec, chunkEndSec);
      }
    }
  }

  /**
   * Viseme đang hiệu lực tại `ctxTimeSec`, hoặc `null` khi không có timeline /
   * chưa neo / audio của mẩu đã phát hết (⇒ caller rơi về RMS).
   *
   * K222: tham số `anticipationMs` (mặc định `0` cho tra cứu thô; vòng render
   * truyền `DEFAULT_VISEME_ANTICIPATION_MS = 60` ms) dịch sớm thời điểm tra cứu
   * sang `lookaheadSec = ctxTimeSec + anticipationMs / 1000` để:
   * - Đón trước âm môi mở đầu (`tMs = 0`, ví dụ `/m/` trong "mẹ") sớm `60 ms` trước
   *   khi audio chạm loa (`lookaheadSec >= anchorSec`) mà không nuốt mất nhịp khép đầu câu;
   * - Đón trước mọi mốc chuyển âm vị kế tiếp sớm `60 ms`, giữ nguyên tới `endSec`.
   */
  currentViseme(ctxTimeSec: number, anticipationMs: number = 0): string | null {
    // Dọn dẹp các timeline đã kết thúc hoàn toàn trong quá khứ (>1.0s)
    while (this.queue.length > 1 && this.queue[0].endSec + 1.0 < ctxTimeSec) {
      this.queue.shift();
    }

    const safeAnticipationSec =
      Number.isFinite(anticipationMs) && anticipationMs > 0
        ? anticipationMs / 1000
        : 0;
    const lookaheadSec = ctxTimeSec + safeAnticipationSec;

    // Tìm timeline đang hiệu lực trong queue (ưu tiên timeline sau nếu có crossfade/đón trước)
    let activeTimeline: AnchoredTimeline | null = null;
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const item = this.queue[i];
      if (lookaheadSec >= item.anchorSec && ctxTimeSec <= item.endSec) {
        activeTimeline = item;
        break;
      }
    }

    if (!activeTimeline) return null;

    const elapsedMs = Math.max(
      0,
      Math.round((lookaheadSec - activeTimeline.anchorSec) * 1000),
    );

    // Tìm cue cuối có tMs <= elapsedMs (cues tăng ngặt theo bất biến từ parser).
    let lo = 0;
    let hi = activeTimeline.cues.length - 1;
    let found: VisemeCue | null = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (activeTimeline.cues[mid].tMs <= elapsedMs) {
        found = activeTimeline.cues[mid];
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return found ? found.v : null;
  }

  /** Barge-in / lượt mới: xoá sạch trạng thái viseme. */
  reset(): void {
    this.pendingCues = null;
    this.queue = [];
  }

  /** Đọc-thôi: danh sách các timeline đã neo đang trong queue. */
  getQueue(): readonly AnchoredTimeline[] {
    return this.queue;
  }
}

const defaultTimelineQueue = new TimelineQueue();

/** Đặt timeline mới cho chunk sắp tới (thay thế pending cũ nếu còn). */
export function setVisemeTimeline(cues: VisemeCue[]): void {
  defaultTimelineQueue.setPending(cues);
}

/**
 * Neo pending timeline vào thời điểm bắt đầu phát của chunk kế tiếp hoặc tích
 * lũy thời lượng cho các chunk 100ms nối tiếp nhau.
 */
export function noteChunkScheduled(
  startCtxSec: number,
  durationSec: number,
  expectedSeqId?: number,
): void {
  defaultTimelineQueue.noteChunkScheduled(startCtxSec, durationSec, expectedSeqId);
}

/**
 * Viseme đang hiệu lực tại `ctxTimeSec`, hoặc `null` khi không có timeline /
 * chưa neo / audio của mẩu đã phát hết (⇒ caller rơi về RMS).
 */
export function currentViseme(
  ctxTimeSec: number,
  anticipationMs: number = 0,
): string | null {
  return defaultTimelineQueue.currentViseme(ctxTimeSec, anticipationMs);
}

/** Barge-in / lượt mới: xoá sạch trạng thái viseme. */
export function resetVisemes(): void {
  defaultTimelineQueue.reset();
}

/** Đọc-thôi: timeline đang chờ neo (dùng để kiểm thử nối dây UI — VC-8). */
export function pendingVisemeCues(): readonly VisemeCue[] {
  return defaultTimelineQueue.getPending();
}

/** Đọc-thôi: danh sách các timeline đã neo đang trong queue (dành cho kiểm thử F5). */
export function activeTimelineQueue(): readonly AnchoredTimeline[] {
  return defaultTimelineQueue.getQueue();
}

// ── Đồng hồ ─────────────────────────────────────────────────────
// Registry không tự biết AudioContext; nơi sở hữu useSpeakerPlayback cắm một
// clock provider MỘT lần (trả giây theo cùng đồng hồ ctx.currentTime).

let clockFn: (() => number | null) | null = null;

export function setVisemeClock(fn: (() => number | null) | null): void {
  clockFn = fn;
}

/** Tiện ích cho vòng render: viseme hiện tại theo clock đã cắm, hoặc `null`. */
export function currentVisemeFromClock(
  anticipationMs: number = 0,
): string | null {
  const t = clockFn?.() ?? null;
  return t === null ? null : currentViseme(t, anticipationMs);
}
