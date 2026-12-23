/**
 * Ba sự kiện lượt NÓI do lõi phát (`voice:state`, `voice:user_text`, `voice:reply_clause`).
 * Lõi chưa phát thì các tín hiệu có sẵn của giao diện (VAD, đang nghĩ, đang phát tiếng) vẫn dùng.
 * Payload sai kiểu hoặc `turn_epoch` cũ hơn thì bỏ. Không ghi log nội dung.
 */
import { computed, shallowRef, type Ref } from 'vue';

export type VoiceTurnState = 'idle' | 'user_speaking' | 'thinking' | 'speaking';
const STATES: readonly string[] = ['idle', 'user_speaking', 'thinking', 'speaking'];

export interface UseVoiceTurnEventsOptions {
  userVoice: Ref<boolean>;
  thinking: Ref<boolean>;
  speaking: Ref<boolean>;
  onUserText: (text: string) => void;
  onReplyClause: (text: string, emotion?: string, action?: string) => void;
}

export function useVoiceTurnEvents(options: UseVoiceTurnEventsOptions) {
  /** `null` = lõi chưa phát sự kiện nào. */
  const core = shallowRef<VoiceTurnState | null>(null);
  let latestEpoch = -1;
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
      if (core.value === 'idle' || core.value === 'user_speaking') clausesSeen.value = false;
    } else {
      if (typeof data.text !== 'string' || !data.text.trim()) return true;
      if (event === 'voice:user_text') {
        options.onUserText(data.text);
      } else {
        const { emotion, action, seq_id: seqId } = data;
        if (typeof seqId !== 'number' || (emotion !== undefined && typeof emotion !== 'string')) return true;
        clausesSeen.value = true;
        options.onReplyClause(data.text, emotion, typeof action === 'string' ? action : undefined);
      }
    }
    latestEpoch = epoch;
    return true;
  }

  return {
    handle,
    hasClauses: () => clausesSeen.value,
    /** Lõi đã phát sự kiện thì VAD của lõi là chuẩn. */
    listening: computed(() => (core.value === null ? options.userVoice.value : core.value === 'user_speaking')),
    thinking: computed(() => options.thinking.value || core.value === 'thinking'),
    speaking: computed(() => options.speaking.value || core.value === 'speaking'),
  };
}
