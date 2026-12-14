/**
 * Bộ phân loại cảm xúc tiếng Việt thuần TS theo ranh giới câu (`KA17` mục (b)).
 *
 * Nguyên tắc thiết kế:
 * - 100% cục bộ, 0 phụ thuộc `three`/Vue/mạng, hoàn toàn tất định.
 * - Chỉ đóng vai trò LỚP DỰ PHÒNG khi LLM không phát thẻ cảm xúc rõ (hoặc chỉ
 *   phát `[neutral]`/`[nod]` cho câu có sắc thái rõ như xin lỗi / chúc mừng).
 *   Không bao giờ đè thẻ cảm xúc tường minh (`happy`/`sad`/`angry`/`surprised`/`relaxed`)
 *   hoặc hành động chào (`wave`) của LLM.
 * - Có bộ lọc phủ định phía trước (`không vui`, `chẳng buồn`, `đừng lo`) và bộ
 *   lọc câu kỹ thuật/sự thật thuần (`TLS`, `HTTP`, `SQLite`, `SHA-256`, `API`…)
 *   để tránh bật cảm xúc giả.
 */

import type { AvatarEmotion } from './avatarControlTags';
import type { EmotionIntensityLevel } from './avatarEmotionLayer';

export type VietnameseSentimentIntentClip =
  | 'laugh'
  | 'sad_comfort'
  | 'surprised_react'
  | 'think_curious';

export interface ClassifiedSentenceEmotion {
  emotion: Exclude<AvatarEmotion, 'neutral'>;
  level: EmotionIntensityLevel;
  intentClip?: VietnameseSentimentIntentClip;
  matchedCue: string;
}

export interface TagIntensityInference {
  level: EmotionIntensityLevel;
  intentClip?: VietnameseSentimentIntentClip;
}

interface CueRule {
  readonly phrase: string;
  readonly emotion: Exclude<AvatarEmotion, 'neutral'>;
  readonly level: EmotionIntensityLevel;
  readonly intentClip?: VietnameseSentimentIntentClip;
  /** Bỏ qua kiểm tra phủ định (dành cho thành ngữ vốn chứa `khong`, vd. `khong sao ca`). */
  readonly selfNegated?: boolean;
  /** Giữ lại ngay cả khi câu có chứa thuật ngữ kỹ thuật (vd. `xin loi`, `chuc mung`). */
  readonly overrideTechnicalGuard?: boolean;
}

const NEGATION_WORDS = new Set([
  'khong',
  'chang',
  'chua',
  'dung',
  'cho',
  'khoi',
  'khong he',
  'khong phai',
]);

const TECHNICAL_TOKENS = [
  'tls',
  'http',
  'https',
  'sqlite',
  'wal',
  'sha-256',
  'sha256',
  'api',
  'webgl',
  'json',
  'rust',
  'typescript',
  'javascript',
  'tcp',
  'udp',
  'dns',
  'cpu',
  'gpu',
  'ram',
  'fps',
  'msaa',
  'docker',
  'kubernetes',
  'git',
  'regex',
  'mutex',
  'async',
  'vrm',
  'ma loi',
  'loi ma',
  'bien dich',
  'tham so',
  'cong mang',
  'cau hinh',
  'bang tinh',
  'ham bam',
];

/**
 * Thứ tự ưu tiên có chủ đích: cụm cụ thể & mạnh đứng trước cụm nhẹ.
 * Mọi cụm đều ở dạng tiếng Việt không dấu, chữ thường, ngăn cách 1 dấu cách.
 */
const SENTIMENT_RULES: readonly CueRule[] = [
  // ── Angry (rất chặt, tránh dương tính giả) ────────────────────────────
  { phrase: 'khong the chap nhan', emotion: 'angry', level: 'strong', selfNegated: true, overrideTechnicalGuard: true },
  { phrase: 'qua dang', emotion: 'angry', level: 'normal' },
  { phrase: 'phan no', emotion: 'angry', level: 'strong' },
  { phrase: 'tuc gian', emotion: 'angry', level: 'normal' },

  // ── Surprised (ưu tiên cao cho bất ngờ, kể cả tin tốt bất ngờ) ────────
  { phrase: 'khong tin noi', emotion: 'surprised', level: 'strong', intentClip: 'surprised_react', selfNegated: true, overrideTechnicalGuard: true },
  { phrase: 'that bat ngo', emotion: 'surprised', level: 'strong', intentClip: 'surprised_react', overrideTechnicalGuard: true },
  { phrase: 'bat ngo qua', emotion: 'surprised', level: 'strong', intentClip: 'surprised_react', overrideTechnicalGuard: true },
  { phrase: 'that kho tin', emotion: 'surprised', level: 'strong', intentClip: 'surprised_react', overrideTechnicalGuard: true },
  { phrase: 'khong ngo', emotion: 'surprised', level: 'normal', intentClip: 'surprised_react', selfNegated: true, overrideTechnicalGuard: true },
  { phrase: 'ngac nhien', emotion: 'surprised', level: 'normal', intentClip: 'surprised_react' },
  { phrase: 'bat ngo', emotion: 'surprised', level: 'normal', intentClip: 'surprised_react', overrideTechnicalGuard: true },
  { phrase: 'dot ngot', emotion: 'surprised', level: 'mild', intentClip: 'surprised_react' },
  { phrase: 'kho tin', emotion: 'surprised', level: 'normal', intentClip: 'surprised_react' },
  { phrase: 'bat chot', emotion: 'surprised', level: 'mild', intentClip: 'surprised_react' },
  { phrase: 'ngo ngang', emotion: 'surprised', level: 'normal', intentClip: 'surprised_react' },
  { phrase: 'troi oi', emotion: 'surprised', level: 'strong', intentClip: 'surprised_react', overrideTechnicalGuard: true },

  // ── Happy (vui, chúc mừng, hài hước -> strong/funny gắn clip `laugh`) ─
  { phrase: 'vui qua troi', emotion: 'happy', level: 'strong', intentClip: 'laugh', overrideTechnicalGuard: true },
  { phrase: 'buon cuoi', emotion: 'happy', level: 'strong', intentClip: 'laugh', overrideTechnicalGuard: true },
  { phrase: 'cuoi xiu', emotion: 'happy', level: 'strong', intentClip: 'laugh', overrideTechnicalGuard: true },
  { phrase: 'ha ha', emotion: 'happy', level: 'strong', intentClip: 'laugh', overrideTechnicalGuard: true },
  { phrase: 'hi hi', emotion: 'happy', level: 'normal', intentClip: 'laugh', overrideTechnicalGuard: true },
  { phrase: 'chuc mung', emotion: 'happy', level: 'strong', intentClip: 'laugh', overrideTechnicalGuard: true },
  { phrase: 'that tuyet voi', emotion: 'happy', level: 'strong', intentClip: 'laugh', overrideTechnicalGuard: true },
  { phrase: 'tuyet voi', emotion: 'happy', level: 'strong', intentClip: 'laugh', overrideTechnicalGuard: true },
  { phrase: 'xuat sac', emotion: 'happy', level: 'strong', overrideTechnicalGuard: true },
  { phrase: 'rat vui', emotion: 'happy', level: 'normal', overrideTechnicalGuard: true },
  { phrase: 'vui qua', emotion: 'happy', level: 'strong', overrideTechnicalGuard: true },
  { phrase: 'hao huc', emotion: 'happy', level: 'normal' },
  { phrase: 'tu hao', emotion: 'happy', level: 'normal', overrideTechnicalGuard: true },
  { phrase: 'hoan hao', emotion: 'happy', level: 'normal' },
  { phrase: 'cuoi len', emotion: 'happy', level: 'normal' },
  { phrase: 'tin vui', emotion: 'happy', level: 'normal', overrideTechnicalGuard: true },
  { phrase: 'mung qua', emotion: 'happy', level: 'strong', overrideTechnicalGuard: true },

  // ── Sad (đồng cảm, chia buồn, xin lỗi chân thành) ─────────────────────
  { phrase: 'thanh that chia buon', emotion: 'sad', level: 'strong', intentClip: 'sad_comfort', overrideTechnicalGuard: true },
  { phrase: 'chia buon', emotion: 'sad', level: 'strong', intentClip: 'sad_comfort', overrideTechnicalGuard: true },
  { phrase: 'toi hieu cam giac', emotion: 'sad', level: 'normal', intentClip: 'sad_comfort', overrideTechnicalGuard: true },
  { phrase: 'nghe that nang ne', emotion: 'sad', level: 'strong', intentClip: 'sad_comfort', overrideTechnicalGuard: true },
  { phrase: 'that dang tiec', emotion: 'sad', level: 'normal', intentClip: 'sad_comfort', overrideTechnicalGuard: true },
  { phrase: 'rat tiec', emotion: 'sad', level: 'normal', intentClip: 'sad_comfort', overrideTechnicalGuard: true },
  { phrase: 'xin loi', emotion: 'sad', level: 'mild', intentClip: 'sad_comfort', overrideTechnicalGuard: true },
  { phrase: 'nham lan', emotion: 'sad', level: 'mild', intentClip: 'sad_comfort', overrideTechnicalGuard: true },
  { phrase: 'nang ne', emotion: 'sad', level: 'normal', intentClip: 'sad_comfort' },
  { phrase: 'kiet suc', emotion: 'sad', level: 'strong', intentClip: 'sad_comfort' },
  { phrase: 'met moi', emotion: 'sad', level: 'normal', intentClip: 'sad_comfort' },
  { phrase: 'that vong', emotion: 'sad', level: 'normal', intentClip: 'sad_comfort' },
  { phrase: 'ay nay', emotion: 'sad', level: 'mild', intentClip: 'sad_comfort' },
  { phrase: 'lo lang', emotion: 'sad', level: 'mild', intentClip: 'sad_comfort' },
  { phrase: 'buon qua', emotion: 'sad', level: 'strong', intentClip: 'sad_comfort', overrideTechnicalGuard: true },

  // ── Relaxed (trấn an, nghỉ ngơi, chúc ngủ ngon) ───────────────────────
  { phrase: 'khong sao ca', emotion: 'relaxed', level: 'normal', selfNegated: true, overrideTechnicalGuard: true },
  { phrase: 'khong sao dau', emotion: 'relaxed', level: 'normal', selfNegated: true, overrideTechnicalGuard: true },
  { phrase: 'hit tho sau', emotion: 'relaxed', level: 'normal', overrideTechnicalGuard: true },
  { phrase: 'nghi mot chut', emotion: 'relaxed', level: 'normal', overrideTechnicalGuard: true },
  { phrase: 'nghi chut', emotion: 'relaxed', level: 'mild', overrideTechnicalGuard: true },
  { phrase: 'chuc ngu ngon', emotion: 'relaxed', level: 'normal', overrideTechnicalGuard: true },
  { phrase: 'ngu ngon', emotion: 'relaxed', level: 'normal', overrideTechnicalGuard: true },
  { phrase: 'thu gian', emotion: 'relaxed', level: 'normal' },
  { phrase: 'binh tinh', emotion: 'relaxed', level: 'mild' },
  { phrase: 'yen tam', emotion: 'relaxed', level: 'mild', overrideTechnicalGuard: true },
  { phrase: 'nhe nhom', emotion: 'relaxed', level: 'mild' },
  { phrase: 'tu tu thoi', emotion: 'relaxed', level: 'mild' },
];

const CURIOSITY_PHRASES = [
  'thu vi day',
  'de toi xem',
  'ban nghi sao',
  'ky la nhi',
  'tai sao nhi',
  'hay nhi',
  'de toi kiem tra',
  'thu xem sao',
];

const STRONG_INTENSITY_BOOSTERS = [
  'rat ',
  'qua ',
  'qua troi',
  'cuc ky',
  'vo cung',
  'that su',
  'that ',
  'chuc mung',
  'tuyet voi',
  'xuat sac',
  'khong tin noi',
  'chia buon',
  'kiet suc',
  'buon cuoi',
  'ha ha',
];

const MILD_INTENSITY_SOFTENERS = [
  'hoi ',
  'mot chut',
  'chut ',
  'nhe ',
  'khong sao',
  'yen tam',
  'binh tinh',
  'xin loi',
  'nham lan',
];

const LAUGH_CUES = ['buon cuoi', 'cuoi xiu', 'ha ha', 'hi hi', 'vui qua troi', 'chuc mung', 'tuyet voi'];

/** Chuẩn hoá chuỗi tiếng Việt về dạng không dấu, chữ thường, ngăn cách bằng 1 dấu cách. */
export function normalizeVietnameseForMatch(text: string): string {
  const nfd = text
    .normalize('NFC')
    .toLowerCase()
    .replace(/đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  return nfd
    .replace(/[^a-z0-9-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function findPhraseIndex(normalized: string, phrase: string): number {
  const padded = ` ${normalized} `;
  const needle = ` ${phrase} `;
  const idx = padded.indexOf(needle);
  return idx === -1 ? -1 : idx;
}

function isPrecededByNegation(normalized: string, matchIndexInPadded: number): boolean {
  if (matchIndexInPadded <= 0) return false;
  const before = normalized.slice(0, matchIndexInPadded).trim();
  if (!before) return false;
  const words = before.split(' ');
  const last1 = words[words.length - 1] ?? '';
  if (NEGATION_WORDS.has(last1)) return true;
  if (words.length >= 2) {
    const last2 = `${words[words.length - 2]} ${last1}`;
    if (NEGATION_WORDS.has(last2)) return true;
  }
  return false;
}

export function isTechnicalFactualSentence(normalized: string): boolean {
  if (!normalized) return false;
  for (const token of TECHNICAL_TOKENS) {
    if (findPhraseIndex(normalized, token) !== -1) {
      return true;
    }
  }
  return false;
}

/**
 * Dự phòng phân loại cảm xúc cho 1 câu tiếng Việt hoàn chỉnh (không có thẻ cảm xúc rõ từ LLM).
 * Trả `null` nếu là câu trung tính / kỹ thuật thuần / bị phủ định.
 */
export function classifyVietnameseSentenceEmotion(
  sentence: string
): ClassifiedSentenceEmotion | null {
  const normalized = normalizeVietnameseForMatch(sentence);
  if (normalized.length < 3) return null;

  const technical = isTechnicalFactualSentence(normalized);

  for (const rule of SENTIMENT_RULES) {
    const idx = findPhraseIndex(normalized, rule.phrase);
    if (idx === -1) continue;
    if (technical && !rule.overrideTechnicalGuard) continue;
    if (!rule.selfNegated && isPrecededByNegation(normalized, idx)) continue;
    return {
      emotion: rule.emotion,
      level: rule.level,
      intentClip: rule.intentClip,
      matchedCue: rule.phrase,
    };
  }

  return null;
}

/** Nhận diện sắc thái tò mò/phân tích để gợi ý clip `think_curious` (K219). */
export function detectCuriosityIntent(sentence: string): boolean {
  const normalized = normalizeVietnameseForMatch(sentence);
  if (normalized.length < 4) return false;
  for (const phrase of CURIOSITY_PHRASES) {
    if (findPhraseIndex(normalized, phrase) !== -1) {
      return true;
    }
  }
  return false;
}

/**
 * Suy luận mức cường độ (`mild`/`normal`/`strong`) và clip K219 phù hợp cho câu
 * đã có thẻ cảm xúc tường minh từ LLM (không bao giờ đổi tên cảm xúc của LLM).
 */
export function inferEmotionIntensityForTag(
  emotion: AvatarEmotion,
  sentence: string
): TagIntensityInference {
  if (emotion === 'neutral') {
    return { level: 'normal' };
  }
  const normalized = normalizeVietnameseForMatch(sentence);
  let level: EmotionIntensityLevel = 'normal';

  if (STRONG_INTENSITY_BOOSTERS.some((cue) => findPhraseIndex(normalized, cue.trim()) !== -1)) {
    level = 'strong';
  } else if (MILD_INTENSITY_SOFTENERS.some((cue) => findPhraseIndex(normalized, cue.trim()) !== -1)) {
    level = 'mild';
  }

  let intentClip: VietnameseSentimentIntentClip | undefined;
  if (emotion === 'happy') {
    if (level === 'strong' || LAUGH_CUES.some((cue) => findPhraseIndex(normalized, cue) !== -1)) {
      level = 'strong';
      intentClip = 'laugh';
    }
  } else if (emotion === 'sad') {
    intentClip = 'sad_comfort';
  } else if (emotion === 'surprised') {
    intentClip = 'surprised_react';
  }

  return { level, intentClip };
}

/**
 * Tách các câu đã hoàn chỉnh ra khỏi bộ đệm stream theo ranh giới `.` `!` `?` `…` `\n`.
 * Bỏ qua dấu chấm nằm giữa hai chữ số (`1.5`, `0.2.3`) để không cắt câu giữa chừng.
 */
export function extractCompletedSentences(buffer: string): {
  sentences: string[];
  remainder: string;
} {
  const sentences: string[] = [];
  let start = 0;

  for (let i = 0; i < buffer.length; i += 1) {
    const ch = buffer[i];
    const isLineBreak = ch === '\n';
    const isPunctuation = ch === '.' || ch === '!' || ch === '?' || ch === '…';
    if (!isLineBreak && !isPunctuation) continue;

    if (ch === '.') {
      const prev = i > 0 ? buffer[i - 1] : '';
      const next = i + 1 < buffer.length ? buffer[i + 1] : '';
      // Số thập phân hoặc số phiên bản (`1.5`, `0.2.3`) không phải ranh giới câu.
      if (/\d/.test(prev) && /\d/.test(next)) continue;
      // Đợi ký tự kế tiếp hoặc dấu kết thúc để chắc chắn không phải `...` đang stream dở.
      if (next === '.') continue;
    }

    const slice = buffer.slice(start, i + 1).trim();
    if (slice.length > 0) {
      sentences.push(slice);
    }
    start = i + 1;
  }

  return {
    sentences,
    remainder: buffer.slice(start),
  };
}
