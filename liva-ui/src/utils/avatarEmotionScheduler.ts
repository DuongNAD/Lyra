/**
 * Bộ điều phối cảm xúc & clip cơ thể K219 chống nháy (`KA17` mục (c)).
 *
 * Bảo đảm các bất biến:
 * 1. Khoảng cách tối thiểu giữa 2 lần đổi sang cảm xúc KHÁC nhau luôn
 *    `>= MIN_EMOTION_SWITCH_INTERVAL_MS` (`1 500 ms`): nếu nhiều thẻ đến sát nhau,
 *    bộ điều phối gộp (coalesce) và giữ lại cảm xúc mới nhất rồi phát đúng mốc `1,5 s`.
 * 2. Không bao giờ đè thẻ cảm xúc rõ từ LLM bằng lớp dự phòng tiếng Việt; chỉ kích
 *    dự phòng ở ranh giới câu khi câu không mang thẻ cảm xúc rõ (hoặc chỉ có `[neutral]`).
 * 3. Nối trực tiếp tới các clip K219 (`laugh`, `sad_comfort`, `surprised_react`,
 *    `think_curious`), tôn trọng trạng thái bận/cooldown ở tầng gọi.
 * 4. `reset()` dọn sạch timer & bộ đệm khi sang lượt mới hoặc barge-in (0 rò timer).
 */

import type { AvatarControl, AvatarEmotion } from './avatarControlTags';
import {
  resolveLyraClipForEmotion,
  type LyraClipKey,
} from './avatarAnimationRegistry';
import type { EmotionIntensityLevel } from './avatarEmotionLayer';
import {
  classifyVietnameseSentenceEmotion,
  detectCuriosityIntent,
  extractCompletedSentences,
  inferEmotionIntensityForTag,
} from './avatarVietnameseSentiment';

/** Khoảng cách tối thiểu (ms) giữa hai lần đổi biểu cảm khác nhau để chống nháy mặt (`KA17`). */
export const MIN_EMOTION_SWITCH_INTERVAL_MS = 1_500;

export interface EmotionDispatchEvent {
  emotion: AvatarEmotion;
  level: EmotionIntensityLevel;
  explicit: boolean;
  /** `true` khi chỉ cập nhật mức cường độ của cùng biểu cảm đang hiện (không đổi cảm xúc). */
  intensityRefinementOnly: boolean;
  clipKey: LyraClipKey | null;
  holdMs?: number;
}

export interface EmotionSchedulerOptions {
  onApplyEmotion: (event: EmotionDispatchEvent) => void;
  onIntentClip?: (clipKey: LyraClipKey) => void;
  minSwitchIntervalMs?: number;
  nowMs?: () => number;
  setTimer?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  enableVietnameseFallback?: boolean;
}

interface PendingSwitch {
  emotion: AvatarEmotion;
  level: EmotionIntensityLevel;
  explicit: boolean;
  clipKey: LyraClipKey | null;
  holdMs?: number;
}

const LEVEL_RANK: Readonly<Record<EmotionIntensityLevel, number>> = {
  mild: 1,
  normal: 2,
  strong: 3,
};

/** Chọn clip K219 tương ứng với cảm xúc & mức cường độ (`KA17` mục (c)). */
export function resolveEmotionClipKey(
  emotion: AvatarEmotion,
  level: EmotionIntensityLevel,
  intentClip?: LyraClipKey
): LyraClipKey | null {
  if (intentClip) return intentClip;
  if (emotion === 'happy' && level === 'strong') return 'laugh';
  return resolveLyraClipForEmotion(emotion);
}

export class AvatarEmotionScheduler {
  private readonly onApplyEmotion: (event: EmotionDispatchEvent) => void;
  private readonly onIntentClip?: (clipKey: LyraClipKey) => void;
  private readonly minSwitchIntervalMs: number;
  private readonly nowMs: () => number;
  private readonly setTimer: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;
  private readonly enableVietnameseFallback: boolean;

  private currentEmotion: AvatarEmotion | null = null;
  private currentLevel: EmotionIntensityLevel = 'normal';
  private lastSwitchAtMs: number | null = null;
  private pendingSwitch: PendingSwitch | null = null;
  private pendingTimer: ReturnType<typeof setTimeout> | null = null;

  private sentenceBuffer = '';
  private explicitEmotionInSentence = false;
  private activeTagEmotionInSentence: Exclude<AvatarEmotion, 'neutral'> | null = null;
  private laughPlayedForCurrentEmotion = false;

  constructor(options: EmotionSchedulerOptions) {
    this.onApplyEmotion = options.onApplyEmotion;
    this.onIntentClip = options.onIntentClip;
    this.minSwitchIntervalMs = Math.max(
      0,
      options.minSwitchIntervalMs ?? MIN_EMOTION_SWITCH_INTERVAL_MS
    );
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((id) => clearTimeout(id));
    this.enableVietnameseFallback = options.enableVietnameseFallback ?? true;
  }

  /** Xử lý thẻ điều khiển từ `AvatarControlTagStream` theo đúng thứ tự stream. */
  onControlTag(control: AvatarControl): void {
    if (control.type === 'emotion') {
      if (control.value !== 'neutral') {
        this.explicitEmotionInSentence = true;
        this.activeTagEmotionInSentence = control.value;
      }
      this.scheduleEmotion({
        emotion: control.value,
        level: 'normal',
        explicit: true,
      });
      return;
    }

    if (control.type === 'action' && control.value === 'wave') {
      // Lời chào/tạm biệt đã có hành động [wave] rõ — không ép cảm xúc phụ đè lên.
      this.explicitEmotionInSentence = true;
    }
  }

  /** Đẩy phần chữ đã lọc sạch thẻ vào bộ tích luỹ câu để chạy dự phòng/tinh chỉnh ở ranh giới câu. */
  onVisibleText(cleanChunk: string): void {
    if (!cleanChunk) return;
    this.sentenceBuffer += cleanChunk;
    const { sentences, remainder } = extractCompletedSentences(this.sentenceBuffer);
    this.sentenceBuffer = remainder;
    for (const sentence of sentences) {
      this.processCompletedSentence(sentence);
    }
  }

  /** Xả câu cuối còn dở trong bộ đệm khi kết thúc lượt trả lời. */
  flush(): void {
    const tail = this.sentenceBuffer.trim();
    this.sentenceBuffer = '';
    if (tail.length > 0) {
      this.processCompletedSentence(tail);
    }
  }

  /** Lập lịch áp biểu cảm (chống nháy `< minSwitchIntervalMs`, gộp về cảm xúc mới nhất). */
  scheduleEmotion(input: {
    emotion: AvatarEmotion;
    level?: EmotionIntensityLevel;
    explicit?: boolean;
    intentClip?: LyraClipKey;
    holdMs?: number;
  }): void {
    const level: EmotionIntensityLevel = input.level ?? 'normal';
    const explicit = input.explicit ?? true;
    const clipKey = resolveEmotionClipKey(input.emotion, level, input.intentClip);
    const now = this.nowMs();

    // Nếu trùng biểu cảm hiện hành và không có lịch chờ khác: chỉ nâng cường độ hoặc hạ rõ sang `mild`,
    // không đổi cảm xúc (`intensityRefinementOnly: true`), không hạ `strong -> normal` khi LLM lặp lại cùng thẻ,
    // và không bắn lặp clip `laugh` nhiều lần trong cùng một pha vui.
    if (this.currentEmotion === input.emotion && this.pendingSwitch === null) {
      if (input.emotion === 'neutral') return;
      const upgrading = LEVEL_RANK[level] > LEVEL_RANK[this.currentLevel];
      const explicitMildSoften = level === 'mild' && this.currentLevel === 'normal';
      if (upgrading || explicitMildSoften || input.holdMs !== undefined) {
        this.currentLevel = level;
        let upgradedClip: LyraClipKey | null = null;
        if (upgrading && input.emotion === 'happy' && level === 'strong' && !this.laughPlayedForCurrentEmotion) {
          upgradedClip = 'laugh';
          this.laughPlayedForCurrentEmotion = true;
        }
        this.onApplyEmotion({
          emotion: input.emotion,
          level,
          explicit,
          intensityRefinementOnly: true,
          clipKey: upgradedClip,
          holdMs: input.holdMs,
        });
      }
      return;
    }

    const elapsed = this.lastSwitchAtMs === null ? Infinity : now - this.lastSwitchAtMs;
    if (elapsed >= this.minSwitchIntervalMs) {
      this.cancelPendingTimer();
      this.pendingSwitch = null;
      this.commitSwitch({
        emotion: input.emotion,
        level,
        explicit,
        clipKey,
        holdMs: input.holdMs,
      });
      return;
    }

    // Chưa đủ khoảng cách tối thiểu -> gộp (coalesce) về cảm xúc mới nhất và hẹn đúng mốc còn lại.
    this.pendingSwitch = {
      emotion: input.emotion,
      level,
      explicit,
      clipKey,
      holdMs: input.holdMs,
    };
    if (this.pendingTimer === null) {
      const remainingMs = Math.max(1, this.minSwitchIntervalMs - elapsed);
      this.pendingTimer = this.setTimer(() => {
        this.pendingTimer = null;
        const next = this.pendingSwitch;
        this.pendingSwitch = null;
        if (next) {
          this.commitSwitch(next);
        }
      }, remainingMs);
    }
  }

  /** Trạng thái hiện hành (phục vụ kiểm thử & telemetry). */
  getCurrentEmotion(): AvatarEmotion | null {
    return this.currentEmotion;
  }

  /** Có đang giữ 1 lần đổi cảm xúc chờ đủ cửa sổ chống nháy hay không. */
  hasPendingSwitch(): boolean {
    return this.pendingSwitch !== null;
  }

  /** Huỷ sạch bộ đệm & hẹn giờ khi sang lượt mới, barge-in hoặc unmount. */
  reset(): void {
    this.cancelPendingTimer();
    this.pendingSwitch = null;
    this.currentEmotion = null;
    this.currentLevel = 'normal';
    this.lastSwitchAtMs = null;
    this.sentenceBuffer = '';
    this.explicitEmotionInSentence = false;
    this.activeTagEmotionInSentence = null;
    this.laughPlayedForCurrentEmotion = false;
  }

  private processCompletedSentence(sentence: string): void {
    const explicitInSentence = this.explicitEmotionInSentence;
    const tagEmotion = this.activeTagEmotionInSentence;
    // Đặt lại cờ cho câu kế tiếp trước khi thực thi callback.
    this.explicitEmotionInSentence = false;
    this.activeTagEmotionInSentence = null;

    if (explicitInSentence) {
      // LLM đã chọn thẻ cảm xúc rõ: không bao giờ đè cảm xúc, chỉ tinh chỉnh mức cường độ/clip K219
      // khi chưa có lần chuyển cảm xúc kế tiếp đang nằm trong hàng chờ.
      if (tagEmotion && this.currentEmotion === tagEmotion && this.pendingSwitch === null) {
        const refined = inferEmotionIntensityForTag(tagEmotion, sentence);
        if (refined.level !== 'normal') {
          this.scheduleEmotion({
            emotion: tagEmotion,
            level: refined.level,
            explicit: true,
            intentClip: refined.intentClip,
          });
        }
      }
      return;
    }

    if (!this.enableVietnameseFallback) return;

    const classified = classifyVietnameseSentenceEmotion(sentence);
    if (classified) {
      this.scheduleEmotion({
        emotion: classified.emotion,
        level: classified.level,
        explicit: false,
        intentClip: classified.intentClip,
      });
      return;
    }

    if (detectCuriosityIntent(sentence)) {
      this.onIntentClip?.('think_curious');
    }
  }

  private commitSwitch(next: PendingSwitch): void {
    this.currentEmotion = next.emotion;
    this.currentLevel = next.level;
    this.lastSwitchAtMs = this.nowMs();
    this.laughPlayedForCurrentEmotion = next.clipKey === 'laugh';
    this.onApplyEmotion({
      emotion: next.emotion,
      level: next.level,
      explicit: next.explicit,
      intensityRefinementOnly: false,
      clipKey: next.clipKey,
      holdMs: next.holdMs,
    });
  }

  private cancelPendingTimer(): void {
    if (this.pendingTimer !== null) {
      this.clearTimer(this.pendingTimer);
      this.pendingTimer = null;
    }
  }
}
