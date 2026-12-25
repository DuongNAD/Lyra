/** Sự kiện lượt nói của lõi: có và không có đều chạy; sai kiểu hoặc lượt cũ thì bỏ. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { useVoiceTurnEvents } from '../../src/composables/useVoiceTurnEvents';

function setup() {
  const userVoice = ref(false);
  const thinking = ref(false);
  const speaking = ref(false);
  const onUserText = vi.fn();
  const onReplyClause = vi.fn();
  const onFailed = vi.fn();
  const turn = useVoiceTurnEvents({ userVoice, thinking, speaking, onUserText, onReplyClause, onFailed });
  return { turn, userVoice, thinking, speaking, onUserText, onReplyClause, onFailed };
}

describe('useVoiceTurnEvents', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('lượt hỏng: báo đúng khâu; lượt xong bình thường, lượt cũ hay khâu lạ thì không báo', () => {
    const { turn, onFailed } = setup();
    turn.handle('voice:state', { turn_epoch: 5, state: 'idle', reason: 'done' });
    turn.handle('voice:state', { turn_epoch: 5, state: 'idle', reason: 'error' });
    turn.handle('voice:state', { turn_epoch: 5, state: 'idle', reason: 'error', failed: 'gpu' });
    turn.handle('voice:state', { turn_epoch: 4, state: 'idle', reason: 'error', failed: 'stt' });
    expect(onFailed).not.toHaveBeenCalled();
    turn.handle('voice:state', { turn_epoch: 6, state: 'idle', reason: 'error', failed: 'tts' });
    expect(onFailed.mock.calls).toEqual([['tts']]);
  });

  it('lõi chưa có sự kiện: dùng tín hiệu có sẵn', () => {
    const { turn, userVoice, thinking, speaking } = setup();
    expect([turn.listening.value, turn.thinking.value, turn.speaking.value]).toEqual([false, false, false]);
    userVoice.value = true;
    thinking.value = true;
    speaking.value = true;
    expect([turn.listening.value, turn.thinking.value, turn.speaking.value]).toEqual([true, true, true]);
    expect(turn.handle('ai_stream_chunk', { turn_epoch: 1 })).toBe(false);
    expect(turn.hasClauses()).toBe(false);
  });

  it('ba mệnh đề gửi dồn một lúc: mỗi câu ra đúng lúc tiếng của nó phát; lõi báo idle vẫn còn đang nói', () => {
    const { turn, speaking, onReplyClause } = setup();
    speaking.value = true; // loa đang phát
    turn.handle('voice:state', { turn_epoch: 7, state: 'speaking' });
    ['một.', 'hai.', 'ba.'].forEach((text, i) => turn.handle('voice:reply_clause', { turn_epoch: 7, seq_id: i * 10, text }));
    turn.handle('voice:state', { turn_epoch: 7, state: 'idle', reason: 'done' });
    expect(turn.speaking.value).toBe(true);
    expect(onReplyClause).not.toHaveBeenCalled();
    // Loa xếp lịch dần: gói 0 kêu ngay, gói 10 sau 2 s, gói 20 sau 5 s.
    turn.chunkQueued({ turnEpoch: 7, seqId: 0 }, 0);
    turn.chunkQueued({ turnEpoch: 7, seqId: 10 }, 2);
    turn.chunkQueued({ turnEpoch: 7, seqId: 20 }, 5);
    const said = () => onReplyClause.mock.calls.map((c) => c[0]);
    vi.advanceTimersByTime(1);
    expect(said()).toEqual(['một.']);
    vi.advanceTimersByTime(2000);
    expect(said()).toEqual(['một.', 'hai.']);
    vi.advanceTimersByTime(3000);
    expect(said()).toEqual(['một.', 'hai.', 'ba.']);
    speaking.value = false; // loa phát hết
    expect(turn.speaking.value).toBe(false);
  });

  it.each(['barge_in', 'flush'])('chen ngang (%s): hai câu sau không ra cử chỉ', (cach) => {
    const { turn, onReplyClause } = setup();
    ['một.', 'hai.', 'ba.'].forEach((text, i) => turn.handle('voice:reply_clause', { turn_epoch: 7, seq_id: i * 10, text }));
    turn.chunkQueued({ turnEpoch: 7, seqId: 0 }, 0);
    vi.advanceTimersByTime(1);
    turn.chunkQueued({ turnEpoch: 7, seqId: 10 }, 2); // đã xếp lịch nhưng chưa kêu
    if (cach === 'flush') turn.drop();
    else turn.handle('voice:state', { turn_epoch: 8, state: 'user_speaking', reason: 'barge_in' });
    turn.chunkQueued({ turnEpoch: 7, seqId: 20 }, 0);
    vi.advanceTimersByTime(10_000);
    expect(onReplyClause.mock.calls.map((c) => c[0])).toEqual(['một.']);
  });

  it('có sự kiện: trạng thái, chữ người dùng và mệnh đề đi đúng chỗ', () => {
    const { turn, userVoice, onUserText, onReplyClause } = setup();
    turn.handle('voice:state', { turn_epoch: 3, state: 'user_speaking' });
    expect(turn.listening.value).toBe(true);
    turn.handle('voice:user_text', { turn_epoch: 3, text: 'mình buồn quá' });
    expect(onUserText).toHaveBeenCalledWith('mình buồn quá');
    turn.handle('voice:state', { turn_epoch: 3, state: 'thinking' });
    expect([turn.listening.value, turn.thinking.value]).toEqual([false, true]);
    // VAD cục bộ không còn được tính khi lõi đã phát sự kiện.
    userVoice.value = true;
    expect(turn.listening.value).toBe(false);
    turn.handle('voice:state', { turn_epoch: 3, state: 'speaking' });
    turn.handle('voice:reply_clause', { turn_epoch: 3, seq_id: 0, text: 'mình ở đây.', emotion: 'relaxed' });
    turn.handle('voice:reply_clause', { turn_epoch: 3, seq_id: 1, text: 'nghe bạn đây.' });
    turn.chunkQueued({ turnEpoch: 3, seqId: 1 }, 0);
    vi.advanceTimersByTime(1);
    expect(onReplyClause.mock.calls).toEqual([['mình ở đây.', 'relaxed', undefined], ['nghe bạn đây.', undefined, undefined]]);
    turn.handle('voice:reply_clause', { turn_epoch: 3, seq_id: 2, text: 'chào bạn.', action: 'wave' });
    turn.handle('voice:reply_clause', { turn_epoch: 3, seq_id: 3, text: 'nhé.', action: 7 });
    turn.chunkQueued({ turnEpoch: 3, seqId: 3 }, 0);
    vi.advanceTimersByTime(1);
    expect(onReplyClause.mock.calls.slice(2)).toEqual([['chào bạn.', undefined, 'wave'], ['nhé.', undefined, undefined]]);
    expect(turn.hasClauses()).toBe(true);
    turn.handle('voice:state', { turn_epoch: 4, state: 'user_speaking', reason: 'barge_in' });
    expect([turn.listening.value, turn.speaking.value, turn.hasClauses()]).toEqual([true, false, false]);
    turn.handle('voice:state', { turn_epoch: 4, state: 'idle', reason: 'done' });
    expect([turn.listening.value, turn.thinking.value, turn.speaking.value]).toEqual([false, false, false]);
  });

  it('payload sai kiểu hoặc lượt cũ thì bỏ qua', () => {
    const { turn, onUserText, onReplyClause } = setup();
    turn.handle('voice:state', { turn_epoch: 5, state: 'thinking' });
    for (const payload of [null, {}, { turn_epoch: '6', state: 'idle' }, { turn_epoch: 5, state: 'bay' }, { turn_epoch: 4, state: 'idle' }, { turn_epoch: 5, state: 7 }]) {
      expect(turn.handle('voice:state', payload)).toBe(true);
    }
    turn.handle('voice:user_text', { turn_epoch: 5, text: 12 });
    turn.handle('voice:user_text', { turn_epoch: 5, text: '  ' });
    turn.handle('voice:user_text', { turn_epoch: 1, text: 'lượt cũ' });
    turn.handle('voice:reply_clause', { turn_epoch: 5, text: 'thiếu số thứ tự' });
    turn.handle('voice:reply_clause', { turn_epoch: 5, seq_id: 1, text: 'x', emotion: 3 });
    expect(turn.thinking.value).toBe(true);
    expect(onUserText).not.toHaveBeenCalled();
    expect(onReplyClause).not.toHaveBeenCalled();
  });
});
