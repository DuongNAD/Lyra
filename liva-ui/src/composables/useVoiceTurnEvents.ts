/**
 * Ba sự kiện lượt NÓI do lõi phát (`voice:state`, `voice:user_text`, `voice:reply_clause`).
 * Lõi chưa phát thì các tín hiệu có sẵn của giao diện (VAD, đang nghĩ, đang phát tiếng) vẫn dùng.
 * Payload sai kiểu hoặc `turn_epoch` cũ hơn thì bỏ. Không ghi log nội dung.
 */
import { computed, shallowRef, type Ref } from 'vue';

export type VoiceTurnState = 'idle' | 'user_speaking' | 'thinking' | 'speaking';
const STATES: readonly string[] = ['idle', 'user_speaking', 'thinking', 'speaking'];

/** Khâu làm hỏng lượt nói: nghe, nghĩ hay đọc thành tiếng. */
export type VoiceTurnFailure = 'stt' | 'llm' | 'tts';
const FAILURES: readonly unknown[] = ['stt', 'llm', 'tts'];

export interface UseVoiceTurnEventsOptions {
  userVoice: Ref<boolean>;
  thinking: Ref<boolean>;
  speaking: Ref<boolean>;
  onUserText: (text: string) => void;
  onReplyClause: (text: string, emotion?: string, action?: string) => void;
  onStateChange?: (state: VoiceTurnState, reason?: string) => void;
  onFailed?: (stage: VoiceTurnFailure) => void;
}

export function useVoiceTurnEvents(options: UseVoiceTurnEventsOptions) {
  /** `null` = lõi chưa phát sự kiện nào. */
  const core = shallowRef<VoiceTurnState | null>(null);
  let latestEpoch = -1;
  /** Lõi gửi mệnh đề trước khi loa phát tới: giữ lại tới lúc gói `seqId` của nó kêu. */
  let held: { epoch: number; seqId: number; run: () => void }[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();

  /** Lượt bị ngắt: mệnh đề chưa phát thì bỏ hết. */
  function drop() {
    held = [];
    timers.forEach(clearTimeout);
    timers.clear();
  }

  function chunkQueued({ turnEpoch, seqId }: { turnEpoch: number; seqId: number }, delayS: number) {
    const due = held.filter((c) => c.epoch === turnEpoch && c.seqId <= seqId);
    if (!due.length) return;
    held = held.filter((c) => !due.includes(c));
    const timer = setTimeout(() => {
      timers.delete(timer);
      due.forEach((c) => c.run());
    }, delayS * 1000);
    timers.add(timer);
  }

  /** Lượt đã nhận mệnh đề từ lõi: chữ trên luồng chat không được tính thêm lần nữa. */
  const clausesSeen = shallowRef(false);

  /** `true` nếu `event` thuộc ba sự kiện này (kể cả khi bị bỏ). */
  function handle(event: string, payload: unknown): boolean {
    if (event !== 'voice:state' && event !== 'voice:user_text' && event !== 'voice:reply_clause') return false;
    const data = (payload ?? {}) as Record<string, unknown>;
    const epoch = data.turn_epoch;
    if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < latestEpoch) return true;

    if (event === 'voice:state') {
      if (typeof data.state !== 'string' || !STATES.includes(data.state)) return true;
      core.value = data.state as VoiceTurnState;
      options.onStateChange?.(core.value, typeof data.reason === 'string' ? data.reason : undefined);
      // `idle` chỉ là lõi đã gửi xong, loa còn phát: mệnh đề đang giữ vẫn chờ tới lượt.
      if (core.value === 'idle' || core.value === 'user_speaking') clausesSeen.value = false;
      if (core.value === 'user_speaking' || data.reason === 'barge_in') drop();
      if (data.reason === 'error' && FAILURES.includes(data.failed)) {
        options.onFailed?.(data.failed as VoiceTurnFailure);
      }
    } else {
      if (typeof data.text !== 'string' || !data.text.trim()) return true;
      if (event === 'voice:user_text') {
        options.onUserText(data.text);
      } else {
        const { emotion, action, seq_id: seqId } = data;
        if (typeof seqId !== 'number' || (emotion !== undefined && typeof emotion !== 'string')) return true;
        clausesSeen.value = true;
        const text = data.text;
        held.push({
          epoch,
          seqId,
          run: () => options.onReplyClause(text, emotion, typeof action === 'string' ? action : undefined),
        });
      }
    }
    latestEpoch = epoch;
    return true;
  }

  return {
    handle,
    chunkQueued,
    drop,
    hasClauses: () => clausesSeen.value,
    coreState: computed(() => core.value),
    /** Lõi đã phát sự kiện thì VAD của lõi là chuẩn. */
    listening: computed(() => (core.value === null ? options.userVoice.value : core.value === 'user_speaking')),
    thinking: computed(() => options.thinking.value || core.value === 'thinking'),
    // "Đang nói" theo loa: lõi báo `idle` khi mới gửi xong, còn `speaking` thì có trước tiếng.
    speaking: computed(() => options.speaking.value),
  };
}
