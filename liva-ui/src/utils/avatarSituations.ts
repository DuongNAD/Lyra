/**
 * Chọn cử chỉ theo tình huống thật của app: người dùng nói gì, Lyra đang nói câu nào, trời ra sao.
 *
 * Hàm thuần, so chữ tiếng Việt CÓ dấu ("dở" khác "đó"). Không khớp rõ thì trả `null`: thà đứng yên
 * còn hơn múa lạc nghĩa. Lớp tâm trạng (`avatarMood`) vẫn chặn cử chỉ trái cảm xúc ở engine.
 */
import type { LyraClipKey } from './avatarAnimationRegistry';
import type { GroundWeather } from './groundWeather';

/** Im lâu hơn mức này thì lần tương tác kế tiếp được đón như người vừa quay lại. */
export const WELCOME_BACK_AFTER_MS = 20 * 60_000;
export const COLD_BELOW_C = 19;
export const HOT_ABOVE_C = 32;

/** Bọc khoảng trắng hai đầu để khớp trọn từ (`\b` không hiểu chữ có dấu). */
function words(text: string): string {
  return ` ${text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
}

/** "buồn cười", "buồn ngủ", "không buồn"… chứa từ cảm xúc nhưng không mang nghĩa đó: bỏ trước khi so. */
const NOT_SAD = / (?:buồn (?=ngủ|nôn|tè|đi )|(?:không|chẳng|chả|hết|đỡ|bớt)(?: còn| hề| thấy| bị)? (?:buồn(?! ngủ)|mệt|chán)(?: cười)?|(?:vui|cười|sướng|hạnh phúc)(?: đến| phát)? (?:muốn )?khóc)/g;
const NOT_PRAISE = / (?:không|chẳng|chả|chưa)(?: hề| được| có)? (?:buồn cười|giỏi|hay|dễ thương|đáng yêu|xinh)/g;

/** "không sai", "chẳng tệ": lời khen nhẹ, không phải lời chê. */
const NOT_SCOLD = / (?:không|chẳng|chả)(?: hề| có| bị)? (?:sai rồi|dở quá|tệ quá|ngu quá|vô dụng|thất vọng)/g;
/** "chưa hết buồn", "chưa đỡ mệt" là vẫn còn buồn. */
const STILL_LOW = / (?:chưa|không) (?:hề )?(?:hết|đỡ|bớt) (?:buồn(?! ngủ| cười)|mệt|chán) /;
/** "hết buồn rồi", "đỡ mệt rồi" là tin vui. */
const BETTER = / (?:hết|đỡ|bớt)(?: còn)? (?:buồn(?! ngủ| cười)|mệt|chán|lo) /;

/** "mình buồn cười" là đang vui: tách chủ ngữ ra để "mình buồn" không khớp, "buồn cười" vẫn khớp. */
const FUNNY = / (mình|tôi|em|anh) (?=buồn cười )/g;

const has = (hay: string, phrases: readonly string[]) => phrases.some((p) => hay.includes(` ${p} `));

type Rule = readonly [LyraClipKey, readonly string[]];

/** Thứ tự là độ ưu tiên: chuyện buồn và lời chê đi trước lời khen. */
const USER_RULES: readonly Rule[] = [
  ['console', ['mình buồn', 'tôi buồn', 'em buồn', 'anh buồn', 'buồn quá', 'mệt quá', 'chán quá', 'thất vọng', 'muốn khóc', 'áp lực quá', 'căng thẳng quá']],
  ['apologize', ['sai rồi', 'dở quá', 'tệ quá', 'ngu quá', 'không đúng rồi', 'bực quá', 'vô dụng']],
  ['relief', ['may quá', 'thở phào', 'xong rồi', 'chạy được rồi', 'được rồi nè']],
  ['startle', ['bất ngờ chưa', 'không ngờ luôn', 'thật á', 'thật hả', 'wow', 'đoán xem']],
  ['chuckle', ['giỏi quá', 'giỏi lắm', 'dễ thương', 'đáng yêu', 'xinh quá', 'hay quá', 'tuyệt vời', 'đỉnh quá', 'buồn cười', 'haha', 'hihi']],
];

const SPEECH_RULES: readonly Rule[] = [
  ['talk_count', ['thứ nhất', 'đầu tiên', 'gồm có', 'hai cách', 'ba cách', 'hai bước', 'ba bước', 'hai điều', 'ba điều', 'hai ý', 'ba ý', 'hai lý do', 'ba lý do', 'hai phương án', 'ba phương án']],
  ['talk_sincere', ['mình hiểu', 'thật lòng', 'thật sự', 'cảm ơn bạn', 'mình rất tiếc', 'mình ở đây', 'mình mừng', 'mình xin lỗi']],
  ['relief', ['may quá', 'ổn rồi', 'thở phào']],
  ['talk_open', ['nghĩa là', 'tức là', 'bởi vì', 'ví dụ', 'nói cách khác', 'đơn giản là', 'lý do là', 'chẳng hạn']],
];

function match(rules: readonly Rule[], text: string): LyraClipKey | null {
  const hay = words(text);
  return rules.find(([, phrases]) => has(hay, phrases))?.[0] ?? null;
}

/** Cử chỉ đáp lại câu người dùng vừa nói hoặc gõ. */
export function gestureForUserMessage(text: string): LyraClipKey | null {
  const hay = words(text);
  if (STILL_LOW.test(hay)) return 'console';
  const cleaned = hay.replace(NOT_SAD, ' 0').replace(NOT_PRAISE, ' 0').replace(NOT_SCOLD, ' 0').replace(FUNNY, ' $1 0 ');
  return match(USER_RULES, cleaned);
}

/** "Hết buồn rồi", "đỡ mệt rồi": không cần cử chỉ, nhưng Lyra được vui lại sớm. */
export function isRecovery(text: string): boolean {
  const hay = words(text);
  return BETTER.test(hay) && !STILL_LOW.test(hay);
}

/** Cử chỉ đi cùng một câu Lyra đang nói. */
export function gestureForSpokenSentence(sentence: string): LyraClipKey | null {
  return match(SPEECH_RULES, sentence);
}

/** Cử chỉ theo giờ và thời tiết, dùng thưa lúc rảnh. */
export function ambientGestures(weather: GroundWeather | null, hour: number): LyraClipKey[] {
  const out: LyraClipKey[] = [];
  if (hour >= 23 || hour < 5) out.push('yawn');
  const kind = weather?.kind;
  if (kind === 'rain' || kind === 'storm' || kind === 'snow') out.push('rain_catch');
  const temp = weather?.temperatureC;
  if (weather?.kind === 'snow' || (temp !== undefined && temp < COLD_BELOW_C)) out.push('warm_hands');
  if (temp !== undefined && temp > HOT_ABOVE_C) out.push('fan_hot');
  return out;
}

/** Cử chỉ chào lúc mở app: khuya thì ngáp, còn lại thì đón. */
export function startupGesture(hour: number): LyraClipKey {
  return hour >= 23 || hour < 5 ? 'yawn' : 'welcome_back';
}
