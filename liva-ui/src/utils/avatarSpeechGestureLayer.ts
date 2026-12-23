/**
 * avatarSpeechGestureLayer.ts — Lớp cử chỉ tay & vai theo nhịp lời nói (KA18)
 * ============================================================================
 * Xây dựng cộng thêm trên lớp sống KA6 (`avatarIdleLifeLayer.ts`) và K210
 * (`avatarMotionSoftener.ts`), tạo cử chỉ tay/vai/ngực tự nhiên khi Lyra nói:
 *
 * 1. **Bám mốc câu & mệnh đề từ luồng TTS KA13 (`OP_VISME`) + phân tích văn bản:**
 *    - Đầu câu / đầu mệnh đề (từ mốc bắt đầu timeline `OP_VISME`, khoảng nghỉ `nil >= 140 ms`
 *      tương ứng dấu phẩy/chấm phẩy của `viseme.rs`, hoặc ranh giới mệnh đề trong phụ đề).
 *    - Chỗ nhấn (`emphasis`): số liệu/phần trăm/đơn vị, dấu chấm than (`!`), và từ nhấn
 *      tiếng Việt/Anh ("rất", "quan trọng", "đặc biệt", "chú ý", "tuyệt đối"...).
 *    - Hạ tay cuối câu (`sentence_end`): hạ mềm hai tay & thả vai về tư thế nghỉ bằng
 *      đường cong C² `smootherstep`.
 *    - Không sửa `viseme.rs` — đọc trực tiếp `VisemeCue[]` sẵn có của KA13.
 *
 * 2. **Biên độ hiệu chuẩn từ `lyra_speak_explain_v2.vrma` & `lyra_talk_idle.vrma`:**
 *    - Quy ước xương chuẩn hoá VRM 1.0 (`avatarArmRest.ts`): cánh tay trái mở ra ngoài khi
 *      `leftUpperArm.z > 0`, cánh tay phải mở ra ngoài khi `rightUpperArm.z < 0`, đưa ra
 *      trước khi `upperArm.x < 0`, gập khuỷu ra trước khi `leftLowerArm.y < 0` và
 *      `rightLowerArm.y > 0`.
 *    - Mọi preset đều mở cánh tay ra ngoài & ra trước thân, KHÔNG ép vào trong và KHÔNG gập
 *      ngược khuỷu → bảo đảm 0 xuyên thân / 0 vi phạm giới hạn khớp AAOS (KA22).
 *
 * 3. **Chống lặp & Nhường quyền an toàn:**
 *    - Chọn cử chỉ từ 6 preset tay/vai qua cửa sổ cấm lặp `recentWindow = 3` (như KA6):
 *      không bao giờ lặp liền nhau hay lặp trong 3 lượt gần nhất.
 *    - Tự tắt (nhường mượt về 0) khi chạy clip toàn thân (`layer === 'full_body' | 'movement'`),
 *      đang di chuyển (`walk`/`run`/`jump`/`come_closer`/`step_back`), đang nhấc/thả (`dangle`),
 *      đang soi vật thể (`inspecting`), hoặc trên các xương bị K210 khoá tiếp xúc (`maskedBones`).
 *    - Hồ sơ Pi (`profile === 'pi'`) TẮT mặc định cho tới khi đo K232 (có thể bật thử bằng
 *      `?speechgestures=1` hoặc `<meta name="liva-cup-speech-gestures" content="1">`).
 *
 * Thuần toán học TypeScript, không phụ thuộc DOM — chạy đồng nhất trong `avatarWorker.ts`
 * (OffscreenCanvas) và `use3DModel.ts` (main-thread fallback).
 */

import { getAvatarAnimationByKey } from './avatarAnimationRegistry';
import { smootherstep, type SoftenerEuler3 } from './avatarMotionSoftener';
import type { VisemeCue } from './speakerFrame';

// ═══════════════════════════════════════════════════════════════════════
//  1. Hằng số & Cờ hồ sơ Pi (`KA18`)
// ═══════════════════════════════════════════════════════════════════════

export type SpeechGestureBoneName =
  | 'chest'
  | 'upperChest'
  | 'leftShoulder'
  | 'rightShoulder'
  | 'leftUpperArm'
  | 'rightUpperArm'
  | 'leftLowerArm'
  | 'rightLowerArm'
  | 'leftHand'
  | 'rightHand';

export const SPEECH_GESTURE_BONES: readonly SpeechGestureBoneName[] = Object.freeze([
  'chest',
  'upperChest',
  'leftShoulder',
  'rightShoulder',
  'leftUpperArm',
  'rightUpperArm',
  'leftLowerArm',
  'rightLowerArm',
  'leftHand',
  'rightHand',
]);

/** Cửa sổ cấm lặp cử chỉ (trùng chuẩn KA6 = 3). */
export const SPEECH_GESTURE_RECENT_WINDOW = 3;

/** Khoảng nghỉ `nil` tối thiểu (ms) trong timeline KA13 `OP_VISME` để nhận diện ranh giới mệnh đề. */
export const SPEECH_GESTURE_CLAUSE_PAUSE_MS = 140;

/** Khoảng cách tối thiểu giữa hai mốc kích cử chỉ (ms) để tránh giật liên tục. */
export const SPEECH_GESTURE_MIN_EVENT_GAP_MS = 450;

/** Hệ số co dịu biên độ cộng thêm khi clip `lyra_talk_idle` đang chạy nền. */
export const SPEECH_GESTURE_TALK_CLIP_SCALE = 0.72;

/** Thời gian nhường/hồi mượt khi gặp clip toàn thân hoặc dừng nói (giây). */
export const SPEECH_GESTURE_YIELD_S = 0.18;

/** Thời lượng hạ tay cuối câu mặc định (giây). */
export const SPEECH_GESTURE_LOWER_DURATION_S = 0.55;

/** Khoảng nghỉ tối thiểu giữa hai nhịp nhấn phụ theo năng lượng RMS khi thiếu phụ đề (giây). */
export const SPEECH_GESTURE_RMS_BEAT_COOLDOWN_S = 1.65;

/** Ngưỡng năng lượng RMS (0..1) để kích nhịp nhấn dự phòng khi nói không có text. */
export const SPEECH_GESTURE_RMS_BEAT_THRESHOLD = 0.42;

/** Tên thẻ `<meta>` cho phép ghi đè cờ cử chỉ khi nói trên trang Cốc. */
export const CUP_SPEECH_GESTURES_META_NAME = 'liva-cup-speech-gestures';

export type SpeechGestureEventKind = 'clause_start' | 'emphasis' | 'sentence_end';

export interface SpeechGestureCueEvent {
  readonly timeMs: number;
  readonly kind: SpeechGestureEventKind;
  readonly reason: string;
  readonly intensity: number;
}

export type SpeechGesturePresetId =
  | 'open_right_clause'
  | 'open_left_clause'
  | 'palm_out_explain'
  | 'beat_right_emphasis'
  | 'beat_left_emphasis'
  | 'both_open_present';

export type SpeechGestureRole = 'clause' | 'emphasis';

export interface SpeechGesturePreset {
  readonly id: SpeechGesturePresetId;
  readonly role: SpeechGestureRole;
  /** Thời lượng tổng của cử chỉ (giây — lấy theo nhịp `lyra_speak_explain_v2` / `lyra_talk_idle`). */
  readonly durationS: number;
  /** Tỉ lệ pha vươn lên (`0..1`), phần giữa giữ ngắn, phần cuối hạ mềm bằng `smootherstep`. */
  readonly attackRatio: number;
  readonly holdRatio: number;
  /** Độ lệch Euler cộng thêm (rad) tại đỉnh cử chỉ — mọi góc đều mở ra ngoài & ra trước thân. */
  readonly peakBones: Readonly<Partial<Record<SpeechGestureBoneName, SoftenerEuler3>>>;
}

/**
 * 6 preset cử chỉ tay & vai khi nói — hiệu chuẩn từ dải góc `lyra_speak_explain_v2.vrma`
 * (8 s) và `lyra_talk_idle.vrma` (6 s), bảo toàn khoảng hở ngoài thân ở mọi khung:
 * - `leftUpperArm.z > 0`, `rightUpperArm.z < 0`: nâng/mở cánh tay ra ngoài sườn (0 xuyên thân).
 * - `upperArm.x < 0`: đưa cánh tay ra phía trước `+Z`.
 * - `leftLowerArm.y < 0`, `rightLowerArm.y > 0`: gập khuỷu ra trước (0 gập ngược khớp).
 */
export const KA18_SPEECH_GESTURE_POOL: readonly SpeechGesturePreset[] = Object.freeze([
  Object.freeze({
    id: 'open_right_clause',
    role: 'clause',
    durationS: 1.05,
    attackRatio: 0.28,
    holdRatio: 0.24,
    peakBones: Object.freeze({
      chest: [-0.012, -0.028, -0.014] as const,
      upperChest: [-0.008, -0.016, -0.008] as const,
      rightShoulder: [0, 0, -0.042] as const,
      leftShoulder: [0, 0, 0.014] as const,
      rightUpperArm: [-0.18, -0.06, -0.24] as const,
      rightLowerArm: [0, 0.34, -0.08] as const,
      rightHand: [0.06, 0.14, -0.08] as const,
      leftUpperArm: [-0.04, 0.02, 0.06] as const,
      leftLowerArm: [0, -0.1, 0.02] as const,
    }),
  }),
  Object.freeze({
    id: 'open_left_clause',
    role: 'clause',
    durationS: 1.05,
    attackRatio: 0.28,
    holdRatio: 0.24,
    peakBones: Object.freeze({
      chest: [-0.012, 0.028, 0.014] as const,
      upperChest: [-0.008, 0.016, 0.008] as const,
      leftShoulder: [0, 0, 0.042] as const,
      rightShoulder: [0, 0, -0.014] as const,
      leftUpperArm: [-0.18, 0.06, 0.24] as const,
      leftLowerArm: [0, -0.34, 0.08] as const,
      leftHand: [0.06, -0.14, 0.08] as const,
      rightUpperArm: [-0.04, -0.02, -0.06] as const,
      rightLowerArm: [0, 0.1, -0.02] as const,
    }),
  }),
  Object.freeze({
    id: 'palm_out_explain',
    role: 'clause',
    durationS: 1.2,
    attackRatio: 0.3,
    holdRatio: 0.26,
    peakBones: Object.freeze({
      chest: [-0.018, -0.012, 0.008] as const,
      upperChest: [-0.01, -0.008, 0.006] as const,
      leftShoulder: [0, 0, 0.032] as const,
      rightShoulder: [0, 0, -0.045] as const,
      leftUpperArm: [-0.14, 0.08, 0.2] as const,
      leftLowerArm: [0, -0.28, 0.1] as const,
      leftHand: [0.1, -0.12, 0.06] as const,
      rightUpperArm: [-0.2, -0.08, -0.26] as const,
      rightLowerArm: [0, 0.36, -0.1] as const,
      rightHand: [0.12, 0.15, -0.06] as const,
    }),
  }),
  Object.freeze({
    id: 'beat_right_emphasis',
    role: 'emphasis',
    durationS: 0.85,
    attackRatio: 0.22,
    holdRatio: 0.2,
    peakBones: Object.freeze({
      chest: [-0.024, -0.032, -0.018] as const,
      upperChest: [-0.014, -0.018, -0.01] as const,
      rightShoulder: [0, 0, -0.056] as const,
      leftShoulder: [0, 0, 0.018] as const,
      rightUpperArm: [-0.24, -0.08, -0.3] as const,
      rightLowerArm: [0, 0.42, -0.1] as const,
      rightHand: [0.14, 0.18, -0.1] as const,
      leftUpperArm: [-0.06, 0.02, 0.08] as const,
      leftLowerArm: [0, -0.12, 0.03] as const,
    }),
  }),
  Object.freeze({
    id: 'beat_left_emphasis',
    role: 'emphasis',
    durationS: 0.85,
    attackRatio: 0.22,
    holdRatio: 0.2,
    peakBones: Object.freeze({
      chest: [-0.024, 0.032, 0.018] as const,
      upperChest: [-0.014, 0.018, 0.01] as const,
      leftShoulder: [0, 0, 0.056] as const,
      rightShoulder: [0, 0, -0.018] as const,
      leftUpperArm: [-0.24, 0.08, 0.3] as const,
      leftLowerArm: [0, -0.42, 0.1] as const,
      leftHand: [0.14, -0.18, 0.1] as const,
      rightUpperArm: [-0.06, -0.02, -0.08] as const,
      rightLowerArm: [0, 0.12, -0.03] as const,
    }),
  }),
  Object.freeze({
    id: 'both_open_present',
    role: 'emphasis',
    durationS: 1.15,
    attackRatio: 0.26,
    holdRatio: 0.24,
    peakBones: Object.freeze({
      chest: [-0.026, 0, 0] as const,
      upperChest: [-0.016, 0, 0] as const,
      leftShoulder: [0, 0, 0.05] as const,
      rightShoulder: [0, 0, -0.05] as const,
      leftUpperArm: [-0.22, 0.1, 0.32] as const,
      leftLowerArm: [0, -0.38, 0.12] as const,
      leftHand: [0.12, -0.16, 0.08] as const,
      rightUpperArm: [-0.22, -0.1, -0.32] as const,
      rightLowerArm: [0, 0.38, -0.12] as const,
      rightHand: [0.12, 0.16, -0.08] as const,
    }),
  }),
]);

const PRESET_BY_ID: ReadonlyMap<SpeechGesturePresetId, SpeechGesturePreset> = new Map(
  KA18_SPEECH_GESTURE_POOL.map((preset) => [preset.id, preset] as const)
);

/** Độ lệch hạ vai nhẹ khi kết câu (`sentence_end`) trước khi về hẳn 0. */
const LOWER_SETTLE_BONES: Readonly<Partial<Record<SpeechGestureBoneName, SoftenerEuler3>>> =
  Object.freeze({
    chest: [0.01, 0, 0] as const,
    leftShoulder: [0, 0, -0.014] as const,
    rightShoulder: [0, 0, 0.014] as const,
  });

/**
 * Danh sách từ/cụm từ nhấn tiếng Việt & tiếng Anh (KA18: "rất", "quan trọng"...).
 * Mọi mục đều so khớp không phân biệt hoa thường trên ranh giới từ Unicode.
 */
export const SPEECH_GESTURE_EMPHASIS_WORDS: readonly string[] = Object.freeze([
  'quan trọng',
  'đặc biệt',
  'tuyệt đối',
  'chính xác',
  'hoàn toàn',
  'không được',
  'cực kỳ',
  'rõ ràng',
  'vượt trội',
  'lưu ý',
  'chú ý',
  'nổi bật',
  'rất',
  'nhất',
  'ngay',
  'khẩn',
  'phải',
  'đừng',
  'important',
  'critical',
  'really',
  'very',
  'must',
]);

// ═══════════════════════════════════════════════════════════════════════
//  2. Cờ bật/tắt theo hồ sơ (Pi mặc định TẮT tới K232)
// ═══════════════════════════════════════════════════════════════════════

export interface ResolveSpeechGesturesEnabledOptions {
  /** Tên hồ sơ hiển thị (`'pi'` hoặc `'default'`). */
  profile?: string | null;
  /** Cờ truyền tường minh qua prop (nếu có sẽ ưu tiên sau query). */
  explicit?: boolean;
  /** Query URL tuỳ chọn (`?speechgestures=1|0`). */
  search?: string | null;
  /** Nội dung thẻ `<meta name="liva-cup-speech-gestures">` tuỳ chọn. */
  metaContent?: string | null;
  /** Tài liệu DOM để đọc thẻ meta. */
  doc?: Document | null;
}

function parseOptionalBool(raw: string | null | undefined): boolean | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'on' || normalized === 'yes') {
    return true;
  }
  if (normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'no') {
    return false;
  }
  return null;
}

function readSpeechGestureMeta(
  explicitMeta: string | null | undefined,
  docOption: Document | null | undefined
): string {
  if (explicitMeta !== undefined) {
    return explicitMeta?.trim() ?? '';
  }
  const doc = docOption ?? (typeof document !== 'undefined' ? document : null);
  if (!doc) return '';
  const el = doc.querySelector(`meta[name="${CUP_SPEECH_GESTURES_META_NAME}"]`);
  return el?.getAttribute('content')?.trim() ?? '';
}

/**
 * Quyết định bật/tắt lớp cử chỉ khi nói (KA18):
 * 1. Query `?speechgestures=1|0` (nếu hợp lệ);
 * 2. Prop tường minh `explicit` (nếu truyền boolean);
 * 3. Thẻ `<meta name="liva-cup-speech-gestures" content="1|0">`;
 * 4. Mặc định theo hồ sơ: **`profile === 'pi'` → `false` (tắt tới K232)**, ngược lại **`true`**.
 */
export function resolveSpeechGesturesEnabled(
  options: ResolveSpeechGesturesEnabledOptions = {}
): boolean {
  const rawSearch =
    options.search !== undefined
      ? options.search
      : typeof window !== 'undefined'
        ? (window.location?.search ?? '')
        : '';
  if (rawSearch) {
    const params = new URLSearchParams(rawSearch);
    const fromQuery = parseOptionalBool(params.get('speechgestures'));
    if (fromQuery !== null) return fromQuery;
  }

  if (typeof options.explicit === 'boolean') {
    return options.explicit;
  }

  const fromMeta = parseOptionalBool(readSpeechGestureMeta(options.metaContent, options.doc));
  if (fromMeta !== null) return fromMeta;

  const normalizedProfile = typeof options.profile === 'string' ? options.profile.trim().toLowerCase() : '';
  return normalizedProfile !== 'pi';
}

// ═══════════════════════════════════════════════════════════════════════
//  3. Trích mốc câu, mệnh đề & chỗ nhấn từ KA13 `OP_VISME` + văn bản
// ═══════════════════════════════════════════════════════════════════════

/** Gỡ các thẻ điều khiển avatar dạng `[happy]`, `[anim:nod]` trước khi phân tích câu nói. */
export function stripAvatarControlTagsForSpeech(raw: string): string {
  return raw
    .replace(/\[[a-zA-Z0-9_:-]{1,40}\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Trích các mốc nhịp từ timeline `OP_VISME` của KA13 (không sửa `viseme.rs`):
 * - Mốc đầu tiên có khẩu hình mở (`v !== 'nil'`): `clause_start`.
 * - Mọi khoảng nghỉ `nil` nội bộ dài `>= clausePauseMs` (140 ms — khớp trọng số dấu phẩy/chấm phẩy
 *   của KA13) nối tiếp bằng âm tiết mới: `clause_start`.
 * - Cuối chuỗi khẩu hình: `sentence_end` để hạ tay tự nhiên.
 */
export function extractVisemeRhythmEvents(
  cues: readonly VisemeCue[],
  options: { clausePauseMs?: number; minGapMs?: number } = {}
): SpeechGestureCueEvent[] {
  if (!Array.isArray(cues) || cues.length === 0) return [];
  const clausePauseMs = options.clausePauseMs ?? SPEECH_GESTURE_CLAUSE_PAUSE_MS;
  const minGapMs = options.minGapMs ?? SPEECH_GESTURE_MIN_EVENT_GAP_MS;

  const events: SpeechGestureCueEvent[] = [];
  let firstSpeechIdx = -1;
  let lastSpeechIdx = -1;

  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    if (!cue || !Number.isFinite(cue.tMs)) continue;
    if (cue.v !== 'nil') {
      if (firstSpeechIdx === -1) firstSpeechIdx = i;
      lastSpeechIdx = i;
    }
  }
  if (firstSpeechIdx === -1) return [];

  events.push({
    timeMs: Math.max(0, cues[firstSpeechIdx].tMs),
    kind: 'clause_start',
    reason: 'viseme_utterance_start',
    intensity: 0.85,
  });

  for (let i = firstSpeechIdx + 1; i <= lastSpeechIdx; i++) {
    const prev = cues[i - 1];
    const cur = cues[i];
    if (!prev || !cur) continue;
    if (prev.v === 'nil' && cur.v !== 'nil') {
      const gapMs = cur.tMs - prev.tMs;
      if (gapMs >= clausePauseMs) {
        const prevEvent = events[events.length - 1];
        if (!prevEvent || cur.tMs - prevEvent.timeMs >= minGapMs) {
          events.push({
            timeMs: Math.max(0, cur.tMs),
            kind: 'clause_start',
            reason: `viseme_clause_pause_${Math.round(gapMs)}ms`,
            intensity: 0.9,
          });
        }
      }
    }
  }

  const lastCue = cues[cues.length - 1];
  const endMs =
    lastCue && lastCue.v === 'nil' && lastCue.tMs > cues[lastSpeechIdx].tMs
      ? lastCue.tMs
      : cues[lastSpeechIdx].tMs + 160;
  events.push({
    timeMs: Math.max(0, endMs),
    kind: 'sentence_end',
    reason: 'viseme_utterance_end',
    intensity: 1,
  });

  return events;
}

function estimateSpeechDurationMs(cleanText: string): number {
  const words = cleanText.split(/\s+/).filter(Boolean).length;
  // Tốc độ nói tiếng Việt tự nhiên ~2,8–3,2 từ/giây (~340 ms/từ), kẹp tối thiểu 900 ms.
  return Math.max(900, Math.round(words * 340));
}

function isWordBoundaryChar(ch: string | undefined): boolean {
  if (!ch) return true;
  return !/[\p{L}\p{N}_]/u.test(ch);
}

function findEmphasisMatchesInText(
  cleanText: string
): Array<{ charIndex: number; reason: string; intensity: number }> {
  const hits: Array<{ charIndex: number; reason: string; intensity: number }> = [];

  // 1. Số liệu, tỉ lệ phần trăm, đơn vị đo
  const numberRegex =
    /\d+(?:[.,]\d+)?(?:\s*(?:%|ms|fps|db|gb|mb|kb|kg|km|cm|mm|°c|độ|giây|phút|giờ|ngày|năm|triệu|tỷ|nghìn|lần))?/gi;
  let m: RegExpExecArray | null;
  while ((m = numberRegex.exec(cleanText)) !== null) {
    hits.push({ charIndex: m.index, reason: `number:${m[0].trim()}`, intensity: 1.0 });
  }

  // 2. Dấu chấm than (`!`) — nhấn vào phần cuối mệnh đề trước dấu `!`
  for (let i = 0; i < cleanText.length; i++) {
    if (cleanText[i] === '!') {
      hits.push({ charIndex: Math.max(0, i - 1), reason: 'exclamation', intensity: 1.0 });
    }
  }

  // 3. Từ / cụm từ nhấn tiếng Việt & Anh
  const lower = cleanText.toLowerCase();
  for (const phrase of SPEECH_GESTURE_EMPHASIS_WORDS) {
    let from = 0;
    while (from < lower.length) {
      const idx = lower.indexOf(phrase, from);
      if (idx === -1) break;
      const before = idx > 0 ? lower[idx - 1] : undefined;
      const after = idx + phrase.length < lower.length ? lower[idx + phrase.length] : undefined;
      if (isWordBoundaryChar(before) && isWordBoundaryChar(after)) {
        hits.push({ charIndex: idx, reason: `word:${phrase}`, intensity: 0.95 });
      }
      from = idx + phrase.length;
    }
  }

  hits.sort((a, b) => a.charIndex - b.charIndex);
  return hits;
}

/**
 * Phân tích câu nói (tiếng Việt/Anh) thành chuỗi sự kiện cử chỉ:
 * - `clause_start`: đầu câu & đầu mệnh đề sau dấu `,`, `;`, `:` (tự căn khớp lên mốc nghỉ
 *   `nil` của `visemeCues` KA13 nếu được truyền vào).
 * - `emphasis`: số liệu, dấu `!`, từ nhấn ("rất", "quan trọng"...).
 * - `sentence_end`: cuối từng câu (`.`, `!`, `?`, `…`) và cuối lượt nói để hạ tay.
 */
export function analyzeSpeechTextCues(
  rawText: string,
  options: {
    durationMs?: number;
    visemeCues?: readonly VisemeCue[];
    minGapMs?: number;
  } = {}
): SpeechGestureCueEvent[] {
  const cleanText = stripAvatarControlTagsForSpeech(rawText);
  if (!cleanText) {
    return options.visemeCues ? extractVisemeRhythmEvents(options.visemeCues, options) : [];
  }

  const visemeEvents = options.visemeCues
    ? extractVisemeRhythmEvents(options.visemeCues, options)
    : [];
  const visemeEndMs =
    visemeEvents.length > 0 ? visemeEvents[visemeEvents.length - 1].timeMs : 0;
  const totalDurationMs =
    options.durationMs && Number.isFinite(options.durationMs) && options.durationMs > 0
      ? options.durationMs
      : visemeEndMs > 0
        ? visemeEndMs
        : estimateSpeechDurationMs(cleanText);
  const minGapMs = options.minGapMs ?? SPEECH_GESTURE_MIN_EVENT_GAP_MS;
  const textLen = Math.max(1, cleanText.length);

  const visemeClauseTimes = visemeEvents
    .filter((e) => e.kind === 'clause_start')
    .map((e) => e.timeMs);

  const rawEvents: SpeechGestureCueEvent[] = [];

  // 1. Mốc đầu câu & đầu mệnh đề + cuối câu
  const clauseStarts: number[] = [0];
  const sentenceEnds: number[] = [];
  for (let i = 0; i < cleanText.length; i++) {
    const ch = cleanText[i];
    if (ch === '.' || ch === '!' || ch === '?' || ch === '…') {
      // Bỏ qua dấu chấm thập phân giữa hai chữ số (vd. "23.5" hoặc "0.85")
      if (ch === '.' && i > 0 && i + 1 < cleanText.length && /\d/.test(cleanText[i - 1]) && /\d/.test(cleanText[i + 1])) {
        continue;
      }
      sentenceEnds.push(i);
      let nextIdx = i + 1;
      while (nextIdx < cleanText.length && /[\s"”’')\].,!?…]/.test(cleanText[nextIdx])) {
        nextIdx++;
      }
      if (nextIdx < cleanText.length) {
        clauseStarts.push(nextIdx);
      }
    } else if (ch === ',' || ch === ';' || ch === ':') {
      // Bỏ qua dấu phẩy thập phân giữa hai chữ số (vd. "24,5 FPS")
      if (ch === ',' && i > 0 && i + 1 < cleanText.length && /\d/.test(cleanText[i - 1]) && /\d/.test(cleanText[i + 1])) {
        continue;
      }
      let nextIdx = i + 1;
      while (nextIdx < cleanText.length && /\s/.test(cleanText[nextIdx])) {
        nextIdx++;
      }
      if (nextIdx < cleanText.length) {
        clauseStarts.push(nextIdx);
      }
    }
  }

  for (let idx = 0; idx < clauseStarts.length; idx++) {
    const charPos = clauseStarts[idx];
    const proportionalMs = Math.round((charPos / textLen) * totalDurationMs);
    const snappedMs =
      idx < visemeClauseTimes.length
        ? visemeClauseTimes[idx]
        : proportionalMs;
    rawEvents.push({
      timeMs: Math.max(0, snappedMs),
      kind: 'clause_start',
      reason: idx === 0 ? 'sentence_start' : 'clause_onset',
      intensity: idx === 0 ? 0.9 : 0.85,
    });
  }

  // 2. Chỗ nhấn (số liệu, `!`, từ nhấn)
  const emphasisHits = findEmphasisMatchesInText(cleanText);
  for (const hit of emphasisHits) {
    const timeMs = Math.round((hit.charIndex / textLen) * totalDurationMs);
    rawEvents.push({
      timeMs: Math.max(0, Math.min(totalDurationMs - 80, timeMs)),
      kind: 'emphasis',
      reason: hit.reason,
      intensity: hit.intensity,
    });
  }

  // 3. Hạ tay cuối câu
  if (sentenceEnds.length === 0) {
    rawEvents.push({
      timeMs: Math.max(0, totalDurationMs - 100),
      kind: 'sentence_end',
      reason: 'utterance_end',
      intensity: 1,
    });
  } else {
    for (const endPos of sentenceEnds) {
      const timeMs = Math.round(((endPos + 1) / textLen) * totalDurationMs);
      rawEvents.push({
        timeMs: Math.max(0, Math.min(totalDurationMs, timeMs)),
        kind: 'sentence_end',
        reason: 'sentence_punctuation_end',
        intensity: 1,
      });
    }
  }

  rawEvents.sort((a, b) => {
    if (a.timeMs !== b.timeMs) return a.timeMs - b.timeMs;
    const rank = (k: SpeechGestureEventKind) => (k === 'emphasis' ? 0 : k === 'clause_start' ? 1 : 2);
    return rank(a.kind) - rank(b.kind);
  });

  // Lọc chống quá dày trong cửa sổ `minGapMs` (luôn ưu tiên giữ `emphasis` và `sentence_end`)
  const merged: SpeechGestureCueEvent[] = [];
  for (const ev of rawEvents) {
    const prev = merged[merged.length - 1];
    if (!prev) {
      merged.push(ev);
      continue;
    }
    if (ev.kind === 'sentence_end') {
      if (prev.kind === 'sentence_end' && ev.timeMs - prev.timeMs < minGapMs) {
        merged[merged.length - 1] = ev;
      } else {
        merged.push(ev);
      }
      continue;
    }
    if (ev.timeMs - prev.timeMs < minGapMs) {
      if (prev.kind === 'clause_start' && ev.kind === 'emphasis') {
        merged[merged.length - 1] = ev;
      }
      continue;
    }
    merged.push(ev);
  }

  return merged;
}

// ═══════════════════════════════════════════════════════════════════════
//  4. Bộ chọn không lặp trong cửa sổ 3 & Nhường quyền an toàn
// ═══════════════════════════════════════════════════════════════════════

/**
 * Chọn preset cử chỉ tiếp theo, tuyệt đối KHÔNG lặp lại bất kỳ cử chỉ nào trong
 * `recentWindow` lượt gần nhất (mặc định `3`, trùng chuẩn KA6).
 */
export function pickNextSpeechGesture(
  role: SpeechGestureRole,
  recentHistory: readonly SpeechGesturePresetId[],
  rng: () => number,
  recentWindow: number = SPEECH_GESTURE_RECENT_WINDOW
): SpeechGesturePreset {
  const effectiveWindow = Math.max(1, Math.min(recentWindow, KA18_SPEECH_GESTURE_POOL.length - 1));
  const blocked = new Set(recentHistory.slice(-effectiveWindow));

  let candidates = KA18_SPEECH_GESTURE_POOL.filter(
    (preset) => preset.role === role && !blocked.has(preset.id)
  );
  if (candidates.length === 0) {
    candidates = KA18_SPEECH_GESTURE_POOL.filter((preset) => !blocked.has(preset.id));
  }
  if (candidates.length === 0) {
    const lastId = recentHistory[recentHistory.length - 1];
    candidates = KA18_SPEECH_GESTURE_POOL.filter((preset) => preset.id !== lastId);
  }

  const raw = rng();
  const clamped = Number.isFinite(raw) ? Math.max(0, Math.min(0.999999, raw)) : 0;
  const chosenIndex = Math.floor(clamped * candidates.length);
  return candidates[chosenIndex] ?? KA18_SPEECH_GESTURE_POOL[0];
}

export interface SpeechGestureSuppressionInput {
  /** Cờ bật tổng của lớp KA18 (`false` mặc định trên hồ sơ Pi). */
  readonly enabled: boolean;
  /** `true` khi nhân vật đang bị nhấc/thả (`dangle`). */
  readonly isDangling: boolean;
  /** `true` khi đang đi, chạy, nhảy hoặc chuyển vị trí. */
  readonly isLocomotion: boolean;
  /** Khoá cử chỉ/clip đang chạy (nếu thuộc `full_body` hoặc `movement` thì phải tắt KA18). */
  readonly activeGestureKey?: string | null;
  /** `true` khi đang ở chế độ soi vật thể (`inspecting`). */
  readonly isInspecting?: boolean;
}

/**
 * Kiểm tra xem lớp cử chỉ khi nói KA18 có phải tắt/nhường hay không:
 * tắt khi `!enabled`, nhấc/thả (`dangle`), di chuyển, clip toàn thân (`full_body`/`movement`),
 * hoặc đang soi vật thể.
 */
export function shouldSuppressSpeechGestures(input: SpeechGestureSuppressionInput): boolean {
  if (!input.enabled || input.isDangling || input.isLocomotion || input.isInspecting) {
    return true;
  }
  if (input.activeGestureKey) {
    const def = getAvatarAnimationByKey(input.activeGestureKey);
    if (def && (def.layer === 'full_body' || def.layer === 'movement')) {
      return true;
    }
  }
  return false;
}

/** Đường bao C² 3 pha (vươn lên → giữ ngắn → hạ mềm) trong `[0, 1]`. */
export function evaluateSpeechGestureEnvelope(
  progress01: number,
  attackRatio: number,
  holdRatio: number
): number {
  if (!Number.isFinite(progress01) || progress01 <= 0 || progress01 >= 1) return 0;
  const attack = Math.max(0.05, Math.min(0.45, attackRatio));
  const holdEnd = Math.max(attack, Math.min(0.85, attack + Math.max(0, holdRatio)));
  if (progress01 < attack) {
    return smootherstep(progress01 / attack);
  }
  if (progress01 <= holdEnd) {
    return 1;
  }
  return 1 - smootherstep((progress01 - holdEnd) / Math.max(0.05, 1 - holdEnd));
}

// ═══════════════════════════════════════════════════════════════════════
//  5. Bộ điều khiển trạng thái đầy đủ (`createAvatarSpeechGestureLayer`)
// ═══════════════════════════════════════════════════════════════════════

export interface AvatarSpeechGestureLayerOptions {
  /** Bật/tắt lớp KA18 (mặc định `true`; truyền `false` cho hồ sơ Pi tới K232). */
  enabled?: boolean;
  /** Hàm sinh số ngẫu nhiên `[0, 1)` tất định cho test hoặc mặc định `Math.random`. */
  rng?: () => number;
  /** Cửa sổ cấm lặp cử chỉ (mặc định `3`). */
  recentWindow?: number;
  /** Hệ số biên độ khi clip `lyra_talk_idle` đang chạy nền (mặc định `0.72`). */
  talkClipScale?: number;
}

export interface AvatarSpeechGestureUpdateInput {
  /** `true` khi nhân vật đang nói (`speakingWeight > 0.01`, `isAudioActive`, hoặc `proceduralLipSyncActive`). */
  readonly isSpeaking: boolean;
  /** `true` khi clip `lyra_talk_idle` đang chạy nền để co biên độ vừa vặn. */
  readonly isTalkClipActive?: boolean;
  /** `true` khi đang nhấc/thả (`dangle`). */
  readonly isDangling: boolean;
  /** `true` khi đang di chuyển (`walk`/`run`/`jump`/`come_closer`/`step_back`). */
  readonly isLocomotion: boolean;
  /** Khoá clip/cử chỉ đang phát (tắt nếu là `full_body` hoặc `movement`). */
  readonly activeGestureKey?: string | null;
  /** `true` khi đang soi vật thể. */
  readonly isInspecting?: boolean;
  /** Tập xương tiếp xúc bị K210 khoá (`chin`/`hips`) để không làm trượt tay. */
  readonly maskedBones?: ReadonlySet<string>;
}

export interface AvatarSpeechGestureSample {
  /** Độ lệch Euler cộng thêm (rad) trên từng xương thân trên/tay/vai (đã lọc `maskedBones`). */
  readonly boneOffsets: Partial<Record<SpeechGestureBoneName, SoftenerEuler3>>;
  /** ID cử chỉ đang phát, `'lower_settle'` khi hạ tay cuối câu, hoặc `null`. */
  readonly activeGestureId: SpeechGesturePresetId | 'lower_settle' | null;
  /** Loại sự kiện đang chạy (`clause_start` | `emphasis` | `sentence_end` | `null`). */
  readonly activeKind: SpeechGestureEventKind | null;
  /** Giá trị đường bao hiệu dụng `[0, 1]` sau khi nhân hệ số nhường quyền. */
  readonly envelope01: number;
  /** `true` khi bị tắt bởi cờ Pi, clip toàn thân, di chuyển hoặc nhấc/thả. */
  readonly suppressed: boolean;
  /** Lịch sử cử chỉ gần nhất (dùng để kiểm chứng không lặp trong cửa sổ 3). */
  readonly recentHistory: readonly SpeechGesturePresetId[];
}

export interface AvatarSpeechGestureTelemetry {
  readonly enabled: boolean;
  readonly activeGestureId: SpeechGesturePresetId | 'lower_settle' | null;
  readonly activeKind: SpeechGestureEventKind | null;
  readonly suppressed: boolean;
  readonly triggeredCount: number;
  readonly lowerSettleCount: number;
  readonly history: readonly SpeechGesturePresetId[];
}

export interface AvatarSpeechGestureLayer {
  setEnabled: (enabled: boolean) => void;
  isEnabled: () => boolean;
  notifyVisemeTimeline: (cues: readonly VisemeCue[], durationMs?: number) => void;
  /** `clause`: chữ là một mệnh đề do lõi báo; từ đó ranh giới câu lấy theo chữ, không theo từng đoạn khẩu hình. */
  notifySpeechText: (text: string, durationMs?: number, clause?: boolean) => void;
  notifySpeakingState: (active: boolean) => void;
  notifyAudioEnergy: (rms01: number) => void;
  update: (deltaSeconds: number, input: AvatarSpeechGestureUpdateInput) => AvatarSpeechGestureSample;
  getRecentHistory: () => readonly SpeechGesturePresetId[];
  getTelemetry: () => AvatarSpeechGestureTelemetry;
  flush: () => void;
  reset: () => void;
}

interface ActiveGestureState {
  readonly kind: SpeechGestureEventKind;
  readonly presetId: SpeechGesturePresetId | 'lower_settle';
  readonly durationS: number;
  readonly attackRatio: number;
  readonly holdRatio: number;
  readonly intensity: number;
  readonly peakBones: Readonly<Partial<Record<SpeechGestureBoneName, SoftenerEuler3>>>;
  elapsedS: number;
}

export function createAvatarSpeechGestureLayer(
  options: AvatarSpeechGestureLayerOptions = {}
): AvatarSpeechGestureLayer {
  const rng = options.rng ?? (() => Math.random()); // NOSONAR
  const recentWindow = options.recentWindow ?? SPEECH_GESTURE_RECENT_WINDOW;
  const talkClipScale = Math.max(0.2, Math.min(1, options.talkClipScale ?? SPEECH_GESTURE_TALK_CLIP_SCALE));

  let enabled = options.enabled ?? true;
  let speakingFlag = false;
  /** Lõi đang báo từng mệnh đề: khẩu hình tới theo đoạn nhỏ, hết một đoạn chưa phải hết câu. */
  let clauseMode = false;
  let utteranceClockMs = 0;
  let queuedEvents: SpeechGestureCueEvent[] = [];
  let nextEventIdx = 0;
  let latestVisemeCues: readonly VisemeCue[] | null = null;
  let activeGesture: ActiveGestureState | null = null;
  let blendWeight = 1; // 1 = hoạt động, 0 = đã nhường sạch
  let lastSuppressed = false;
  let rmsCooldownS = 0;
  let triggeredCount = 0;
  let lowerSettleCount = 0;
  const recentHistory: SpeechGesturePresetId[] = [];
  const fullHistory: SpeechGesturePresetId[] = [];

  function startGestureFromEvent(ev: SpeechGestureCueEvent): void {
    if (ev.kind === 'sentence_end') {
      lowerSettleCount += 1;
      activeGesture = {
        kind: 'sentence_end',
        presetId: 'lower_settle',
        durationS: SPEECH_GESTURE_LOWER_DURATION_S,
        attackRatio: 0.25,
        holdRatio: 0.15,
        intensity: Math.max(0.4, Math.min(1, ev.intensity)),
        peakBones: LOWER_SETTLE_BONES,
        elapsedS: 0,
      };
      return;
    }

    const role: SpeechGestureRole = ev.kind === 'emphasis' ? 'emphasis' : 'clause';
    const preset = pickNextSpeechGesture(role, recentHistory, rng, recentWindow);
    recentHistory.push(preset.id);
    if (recentHistory.length > Math.max(recentWindow, 6)) {
      recentHistory.shift();
    }
    fullHistory.push(preset.id);
    if (fullHistory.length > 64) {
      fullHistory.shift();
    }
    triggeredCount += 1;

    activeGesture = {
      kind: ev.kind,
      presetId: preset.id,
      durationS: preset.durationS,
      attackRatio: preset.attackRatio,
      holdRatio: preset.holdRatio,
      intensity: Math.max(0.5, Math.min(1.1, ev.intensity)),
      peakBones: preset.peakBones,
      elapsedS: 0,
    };
  }

  function scheduleEvents(events: SpeechGestureCueEvent[]): void {
    queuedEvents = events;
    nextEventIdx = 0;
    utteranceClockMs = 0;
  }

  function notifyVisemeTimeline(cues: readonly VisemeCue[], durationMs?: number): void {
    latestVisemeCues = cues;
    if (!enabled || clauseMode || cues.length === 0) return;
    const events = extractVisemeRhythmEvents(cues);
    if (events.length === 0) return;
    if (durationMs && Number.isFinite(durationMs) && durationMs > 0) {
      const last = events[events.length - 1];
      if (last.kind === 'sentence_end' && last.timeMs < durationMs) {
        events[events.length - 1] = { ...last, timeMs: durationMs };
      }
    }
    scheduleEvents(events);
  }

  function notifySpeechText(text: string, durationMs?: number, clause = false): void {
    if (!enabled) return;
    clauseMode ||= clause;
    let events = analyzeSpeechTextCues(text, {
      durationMs,
      visemeCues: clauseMode ? undefined : (latestVisemeCues ?? undefined),
    });
    // Mệnh đề dừng ở dấu phẩy thì câu còn tiếp: tay không hạ.
    if (clauseMode && !/[.!?…]["')\]]*\s*$/.test(text)) events = events.filter((e) => e.kind !== 'sentence_end');
    if (events.length > 0) {
      scheduleEvents(events);
    }
  }

  function notifySpeakingState(active: boolean): void {
    const wasSpeaking = speakingFlag;
    speakingFlag = active;
    if (!enabled) return;

    if (active && !wasSpeaking) {
      if (nextEventIdx >= queuedEvents.length) {
        // Không có text/viseme kèm theo: khởi tạo ngay 1 cử chỉ mở đầu mệnh đề
        startGestureFromEvent({
          timeMs: 0,
          kind: 'clause_start',
          reason: 'speaking_start_fallback',
          intensity: 0.85,
        });
      }
    } else if (!active && wasSpeaking) {
      // Kết thúc lượt nói: hạ tay cuối câu mượt mà
      clauseMode = false;
      queuedEvents = [];
      nextEventIdx = 0;
      latestVisemeCues = null;
      startGestureFromEvent({
        timeMs: utteranceClockMs,
        kind: 'sentence_end',
        reason: 'speaking_stop_lower',
        intensity: 1,
      });
    }
  }

  function notifyAudioEnergy(rms01: number): void {
    if (!enabled || !speakingFlag) return;
    if (!Number.isFinite(rms01) || rms01 < SPEECH_GESTURE_RMS_BEAT_THRESHOLD) return;
    if (rmsCooldownS > 0) return;
    // Chỉ dùng năng lượng RMS làm nhịp phụ khi không có lịch sự kiện văn bản/viseme sắp tới
    if (nextEventIdx < queuedEvents.length) return;
    if (activeGesture && activeGesture.elapsedS < activeGesture.durationS * 0.7) return;

    rmsCooldownS = SPEECH_GESTURE_RMS_BEAT_COOLDOWN_S;
    startGestureFromEvent({
      timeMs: utteranceClockMs,
      kind: 'emphasis',
      reason: 'rms_energy_peak',
      intensity: Math.min(1, 0.75 + rms01 * 0.35),
    });
  }

  function flush(): void {
    speakingFlag = false;
    clauseMode = false;
    queuedEvents = [];
    nextEventIdx = 0;
    utteranceClockMs = 0;
    latestVisemeCues = null;
    activeGesture = null;
    rmsCooldownS = 0;
  }

  function reset(): void {
    flush();
    blendWeight = enabled ? 1 : 0;
    lastSuppressed = !enabled;
    triggeredCount = 0;
    lowerSettleCount = 0;
    recentHistory.length = 0;
    fullHistory.length = 0;
  }

  function setEnabled(nextEnabled: boolean): void {
    enabled = Boolean(nextEnabled);
    if (!enabled) {
      flush();
      blendWeight = 0;
      lastSuppressed = true;
    }
  }

  function update(
    deltaSeconds: number,
    input: AvatarSpeechGestureUpdateInput
  ): AvatarSpeechGestureSample {
    const dt = Number.isFinite(deltaSeconds) && deltaSeconds > 0 ? Math.min(deltaSeconds, 0.1) : 0;
    if (rmsCooldownS > 0) {
      rmsCooldownS = Math.max(0, rmsCooldownS - dt);
    }

    const suppressed = shouldSuppressSpeechGestures({
      enabled,
      isDangling: input.isDangling,
      isLocomotion: input.isLocomotion,
      activeGestureKey: input.activeGestureKey,
      isInspecting: input.isInspecting,
    });
    lastSuppressed = suppressed;

    if (suppressed) {
      if (input.isDangling || !enabled) {
        blendWeight = 0;
        activeGesture = null;
      } else {
        blendWeight = Math.max(0, blendWeight - dt / SPEECH_GESTURE_YIELD_S);
      }
    } else {
      blendWeight = Math.min(1, blendWeight + dt / SPEECH_GESTURE_YIELD_S);
    }

    const effectiveSpeaking = speakingFlag || input.isSpeaking;

    if (!suppressed && effectiveSpeaking) {
      utteranceClockMs += dt * 1000;
      while (nextEventIdx < queuedEvents.length && queuedEvents[nextEventIdx].timeMs <= utteranceClockMs) {
        const nextEv = queuedEvents[nextEventIdx];
        nextEventIdx += 1;
        startGestureFromEvent(nextEv);
      }
      // Nếu đang nói liên tục mà hết hàng đợi & cử chỉ hiện tại đã xong lâu -> nhịp mệnh đề dự phòng
      if (nextEventIdx >= queuedEvents.length && !activeGesture && rmsCooldownS <= 0) {
        rmsCooldownS = SPEECH_GESTURE_RMS_BEAT_COOLDOWN_S;
        startGestureFromEvent({
          timeMs: utteranceClockMs,
          kind: 'clause_start',
          reason: 'speaking_cadence_clause',
          intensity: 0.78,
        });
      }
    }

    const boneOffsets: Partial<Record<SpeechGestureBoneName, SoftenerEuler3>> = {};
    let envelope01 = 0;
    let activeGestureId: SpeechGesturePresetId | 'lower_settle' | null = null;
    let activeKind: SpeechGestureEventKind | null = null;

    if (activeGesture) {
      activeGesture.elapsedS += dt;
      const progress = activeGesture.elapsedS / Math.max(0.05, activeGesture.durationS);
      if (progress >= 1) {
        activeGesture = null;
      } else {
        const rawEnv = evaluateSpeechGestureEnvelope(
          progress,
          activeGesture.attackRatio,
          activeGesture.holdRatio
        );
        const talkScale = input.isTalkClipActive ? talkClipScale : 1;
        const effectiveWeight =
          rawEnv * smootherstep(blendWeight) * activeGesture.intensity * talkScale;

        envelope01 = Math.max(0, Math.min(1, effectiveWeight));
        activeGestureId = activeGesture.presetId;
        activeKind = activeGesture.kind;

        if (effectiveWeight > 1e-6) {
          for (const bone of SPEECH_GESTURE_BONES) {
            if (input.maskedBones?.has(bone)) continue;
            const peak = activeGesture.peakBones[bone];
            if (!peak) continue;
            boneOffsets[bone] = [
              peak[0] * effectiveWeight,
              peak[1] * effectiveWeight,
              peak[2] * effectiveWeight,
            ];
          }
        }
      }
    }

    return {
      boneOffsets,
      activeGestureId,
      activeKind,
      envelope01,
      suppressed,
      recentHistory: [...recentHistory],
    };
  }

  return {
    setEnabled,
    isEnabled: () => enabled,
    notifyVisemeTimeline,
    notifySpeechText,
    notifySpeakingState,
    notifyAudioEnergy,
    update,
    getRecentHistory: () => [...recentHistory],
    getTelemetry: () => ({
      enabled,
      activeGestureId: activeGesture?.presetId ?? null,
      activeKind: activeGesture?.kind ?? null,
      suppressed: lastSuppressed,
      triggeredCount,
      lowerSettleCount,
      history: [...fullHistory],
    }),
    flush,
    reset,
  };
}

/** Tra cứu thông số 1 preset cử chỉ theo ID (phục vụ test & hiệu chuẩn). */
export function getSpeechGesturePreset(id: SpeechGesturePresetId): SpeechGesturePreset | undefined {
  return PRESET_BY_ID.get(id);
}
