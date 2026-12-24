/**
 * LivaWakeWorker.ts — cổng sơ tuyển cho wake word "Hey Liva"
 * =================================================================================
 *
 * Worker này **không** quyết định có đánh thức hay không. Nó chỉ trả lời một câu
 * rẻ tiền: *"vừa có ai nói một cụm ngắn không?"* — rồi cắt đúng cụm đó gửi ra để
 * core xác minh bằng STT thật (`OP_WAKE_PROBE` → `wake.rs::matches_phrase`).
 *
 * ## Vì sao phải đổi (đọc trước khi định "tối ưu" lại)
 *
 * Bản trước chạy một MLP 16→32→16→1 trên **16 giá trị RMS energy** của 380 ms
 * audio, trọng số sinh từ `scripts/generate_hey_liva_model.py`. Hai vấn đề, cái
 * nào cũng đủ chí mạng:
 *
 * 1. **16 con số RMS là đường cong to/nhỏ.** Không tần số, không formant, không
 *    âm vị. Về mặt thông tin thì "hey Liva" và "xin chào" là cùng một vector.
 *    Không ngưỡng nào tách được chúng, vì không có gì để tách.
 * 2. **Dữ liệu huấn luyện là `np.random.uniform`.** Lớp positive được định nghĩa
 *    là "năng lượng lên rồi giữ" — tức hình dạng của gần như mọi câu nói.
 *
 * Hệ quả: nó nhảy với mọi tiếng nói. Đó là hành vi đúng của thứ nó thực sự là —
 * một bộ dò *có người đang nói*, không phải bộ dò *người đó nói gì*.
 *
 * Nên bản này bỏ hẳn suy diễn giả và làm đúng việc mà năng lượng làm được: cắt
 * câu. Việc nhận dạng nội dung giao cho thứ có khả năng làm việc đó.
 *
 * ## Máy trạng thái
 *
 *   SILENCE ──rms ≥ floor, ≥2 khung──▶ SPEECH ──rms < floor, ≥8 khung──▶ SILENCE
 *                                        │                └─▶ phát `candidate`
 *                                        └─ nói mãi không dứt: cứ `windowStepMs` phát đoạn mới nhất
 *
 * TV hay người khác nói liên tục thì câu không bao giờ dứt, tên gọi nằm giữa đoạn đó. Chờ hết câu mới
 * hỏi thì mất lần gọi (đo 24/12/2026: nhận 1–2 trên 9), nên phải hỏi ngay trong lúc còn tiếng.
 *
 * Câu ứng viên gửi ra gồm pre-roll (~256 ms trước khi bắt đầu nói, để không cụt
 * phụ âm đầu "h" trong "hey") + đoạn nói + đuôi.
 */

/**
 * `tsconfig.app.json` không nạp lib `webworker`, nên TS kiểu hoá `self` thành
 * `Window` — mà `Window.postMessage` bắt buộc có `targetOrigin`, không nhận
 * transfer list. Bọc lại đúng chữ ký của `DedicatedWorkerGlobalScope`.
 */
const scope = self as unknown as {
  postMessage(message: unknown, transfer?: Transferable[]): void;
};

function post(message: unknown, transfer?: Transferable[]) {
  // Truyền `undefined` tường minh vẫn là một đối số thứ hai — với `postMessage`
  // thật thì vô hại, nhưng nó rò vào mọi assertion `toHaveBeenCalledWith`.
  if (transfer) scope.postMessage(message, transfer);
  else scope.postMessage(message);
}

function log(level: 'info' | 'warn' | 'error', ...args: unknown[]) {
  post({ type: '__log', level, args });
}

// ============================================================================
// Configuration
// ============================================================================

interface WakeWordConfig {
  /**
   * Sàn RMS để coi một khung là "đang nói". Tiếng nói ở khoảng cách thường là
   * 0.03–0.2; tiếng ồn nền phòng là 0.001–0.005. Đây là **núm duy nhất** người
   * dùng cần chỉnh, và nó là RMS thật — không phải "confidence" của model nào.
   */
  speechFloor: number;
  /**
   * Phòng ồn thì sàn tự nâng lên bằng chừng này lần mức ồn nền (`noiseFloor`). Sàn cố định nằm dưới
   * tiếng ồn thì không khung nào được coi là im, câu không bao giờ dứt và không lần gọi nào được gửi đi.
   */
  noiseRatio: number;
  /** Số khung liên tiếp ≥ sàn thì mới vào trạng thái SPEECH (chống click/gõ phím). */
  onsetFrames: number;
  /** Số khung liên tiếp < sàn thì mới coi là dứt câu. */
  hangoverFrames: number;
  /** Số khung đệm trước điểm bắt đầu nói, gửi kèm câu ứng viên. */
  prerollFrames: number;
  /** Câu ngắn hơn mức này là tiếng động, không phải cụm đánh thức. */
  minUtteranceMs: number;
  /**
   * Chỉ gửi tối đa chừng này mở đầu của câu. Core so cụm đánh thức trong 8 từ
   * đầu, nên phần đuôi không giúp gì mà chỉ tốn một lượt STT dài hơn.
   */
  maxUtteranceMs: number;
  /** Khoảng nghỉ tối thiểu giữa hai lần hỏi core. */
  cooldownMs: number;
  /**
   * Độ dài TỐI THIỂU của clip gửi đi, nới ngược về quá khứ trong vòng đệm cho
   * đủ. Đây không phải con số tuỳ ý — cả hai tầng xác minh của core đều có sàn:
   *
   * - Classifier (`wake_model.rs`) cần 196 mel frame ≈ **1,96 s**, dưới mức đó
   *   `predict_raw` trả rỗng, tức tầng 1 im lặng hoàn toàn.
   * - Nemotron RNN-T cần ≳ **1,3 s** mới ra chữ; đo 2026-07-27: cùng nội dung
   *   ở 0,8 s và 1,0 s ra rỗng, 1,3 s trở lên mới có transcript.
   *
   * Nới bằng audio thật (tiếng ồn nền phòng) chứ không đệm số 0 — ASR cần ngữ
   * cảnh âm thanh, khoảng lặng số hoá không phải là ngữ cảnh.
   */
  minProbeMs: number;
  /** Đoạn nói dài tới mức này mà chưa dứt thì hỏi luôn, không chờ. */
  windowAfterMs: number;
  /** Hỏi lại sau mỗi chừng này. */
  windowStepMs: number;
  /**
   * Mỗi lần hỏi gồm phần mới và chừng này của lần trước. Tên gọi dài gần 1 s có thể
   * bị cắt đôi ở mép, nên phần gối phải dài hơn mức đó.
   */
  windowOverlapMs: number;
  sampleRate: number;
}

const DEFAULT_CONFIG: WakeWordConfig = {
  speechFloor: 0.015,
  noiseRatio: 2,
  onsetFrames: 2,
  hangoverFrames: 8,
  prerollFrames: 8,
  // Chủ dự án gọi "hây lai ra" nhanh chỉ còn khoảng 550 ms, và trong phòng có tiếng khác thì sàn cao
  // lên làm phần vượt sàn ngắn hơn nữa: để 500 ms thì mất 5 trên 9 lần gọi (24/12/2026).
  minUtteranceMs: 300,
  // Gọi tên rồi hỏi liền một hơi ("Hey Laira, hôm nay ở Đà Nẵng bao nhiêu độ") dài 4 đến 6 giây; quá
  // giới hạn thì mất phần đầu có tên gọi. Core chỉ nghe 4 giây đầu để tìm tên nên câu dài không tốn
  // thêm. Cộng pre-roll vẫn phải dưới 160 000 mẫu (`MAX_VOICE_WAKE_PROBE_SAMPLES` ở lớp vỏ).
  maxUtteranceMs: 9_000,
  cooldownMs: 1200,
  minProbeMs: 2300,
  windowAfterMs: 2_500,
  windowStepMs: 1_500,
  windowOverlapMs: 1_500,
  sampleRate: 16000,
};

// ============================================================================
// State
// ============================================================================

let config: WakeWordConfig = { ...DEFAULT_CONFIG };
let lastCandidateTime = 0;
let isReady = false;
let isPaused = false;

/**
 * Core đang xác minh một clip. Mỗi lúc một clip: hai cửa sổ gối nhau cùng chứa một tiếng gọi thì không
 * được đánh thức hai lần. Quá hạn mà không thấy trả lời thì coi như bị từ chối.
 */
let awaitingSince: number | null = null;
const PROBE_TIMEOUT_MS = 5_000;
/** Câu dứt trong lúc core còn bận: giữ lại, hỏi ngay khi core rảnh. */
let pending: { from: number; to: number; ongoing: boolean; speechMs: number } | null = null;
/** Mốc mẫu cuối của clip gần nhất đã gửi trong đoạn nói này. */
let probedTo = 0;

/**
 * Vòng đệm 12 s (768 KB). Phải chứa được pre-roll + câu dài nhất + khoảng lặng dứt câu, nếu không
 * phần đầu câu (chính là tên gọi) bị ghi đè và cả câu bị bỏ.
 */
const RING_SAMPLES = 12 * 16_000;
const ring = new Float32Array(RING_SAMPLES);
/** Tổng số mẫu đã ghi từ trước tới giờ — dùng làm mốc thời gian tuyệt đối. */
let ringWritten = 0;

/** Đang trong một đoạn nói? */
let inSpeech = false;
/** Mốc mẫu tuyệt đối nơi đoạn nói hiện tại bắt đầu. */
let speechStartedAt = 0;
/** Số khung liên tiếp ≥ / < sàn, tuỳ trạng thái. */
let onsetRun = 0;
let silenceRun = 0;

let peakRmsInSecond = 0;
let lastDebugLogTime = 0;

/**
 * Mức ồn nền: RMS làm mượt thấp nhất trong 3 s gần đây. Lời nói luôn có khe hở giữa các tiếng nên mức
 * thấp nhất vẫn là tiếng phòng, còn quạt hay điều hoà thì đều đều nên lộ ra ngay.
 */
const NOISE_BLOCKS = 6;
const NOISE_BLOCK_SAMPLES = 8_000;
const MAX_FLOOR = 0.08;
let noiseBlocks: number[] = [];
let blockMin = Infinity;
let blockSamples = 0;
let smoothRms = 0;

function resetNoise() {
  noiseBlocks = [];
  blockMin = Infinity;
  blockSamples = 0;
  smoothRms = 0;
}

function trackNoise(rms: number, samples: number) {
  smoothRms = smoothRms === 0 ? rms : smoothRms + (rms - smoothRms) * Math.min(1, samples / 1024);
  blockMin = Math.min(blockMin, smoothRms);
  blockSamples += samples;
  if (blockSamples < NOISE_BLOCK_SAMPLES) return;
  noiseBlocks.push(blockMin);
  if (noiseBlocks.length > NOISE_BLOCKS) noiseBlocks.shift();
  blockMin = Infinity;
  blockSamples = 0;
}

/** Sàn đang dùng. Giữa câu thì chỉ tin mức ồn khi đã nghe đủ 3 s, kẻo lấy nhầm lời nói làm tiếng ồn. */
function currentFloor(): number {
  if (noiseBlocks.length === 0 || (inSpeech && noiseBlocks.length < NOISE_BLOCKS)) {
    return config.speechFloor;
  }
  const noise = Math.min(...noiseBlocks);
  return Math.max(config.speechFloor, Math.min(MAX_FLOOR, noise * config.noiseRatio));
}

function resetSegmentation() {
  inSpeech = false;
  speechStartedAt = 0;
  onsetRun = 0;
  silenceRun = 0;
}

function writeToRing(audio: Float32Array) {
  const offset = ringWritten % RING_SAMPLES;
  const firstChunk = Math.min(audio.length, RING_SAMPLES - offset);
  ring.set(audio.subarray(0, firstChunk), offset);
  if (firstChunk < audio.length) {
    ring.set(audio.subarray(firstChunk), 0);
  }
  ringWritten += audio.length;
}

/**
 * Đọc lại `[from, to)` theo mốc mẫu tuyệt đối. Trả `null` nếu đoạn đó đã bị
 * vòng đệm ghi đè — thà không hỏi còn hơn hỏi bằng audio rác.
 */
function readRing(from: number, to: number): Float32Array | null {
  if (to > ringWritten || from < 0 || from >= to) return null;
  if (ringWritten - from > RING_SAMPLES) return null;

  const out = new Float32Array(to - from);
  const start = from % RING_SAMPLES;
  const firstChunk = Math.min(out.length, RING_SAMPLES - start);
  out.set(ring.subarray(start, start + firstChunk), 0);
  if (firstChunk < out.length) {
    out.set(ring.subarray(0, out.length - firstChunk), firstChunk);
  }
  return out;
}

function rmsOf(audio: Float32Array): number {
  let sumSquares = 0;
  for (let i = 0; i < audio.length; i++) {
    sumSquares += audio[i] * audio[i];
  }
  return audio.length > 0 ? Math.sqrt(sumSquares / audio.length) : 0;
}

// ============================================================================
// Detection Logic
// ============================================================================

interface WakeCandidate {
  audio: Float32Array;
  /** Người ta còn đang nói (clip cắt giữa chừng), hay câu đã dứt. */
  ongoing: boolean;
  /** Độ dài đoạn nói thật (không tính pre-roll) — để log/chẩn đoán. */
  speechMs: number;
  peakRms: number;
}

function processAudioFrame(audioData: Float32Array): WakeCandidate | null {
  if (!isReady || isPaused) return null;

  writeToRing(audioData);

  const rms = rmsOf(audioData);
  if (rms > peakRmsInSecond) peakRmsInSecond = rms;

  const now = Date.now();
  if (now - lastDebugLogTime > 1000) {
    log(
      'info',
      `[WakeWorker] RMS đỉnh 1 s qua: ${peakRmsInSecond.toFixed(4)} (sàn ${config.speechFloor})`
    );
    peakRmsInSecond = 0;
    lastDebugLogTime = now;
  }

  trackNoise(rms, audioData.length);
  const speaking = rms >= currentFloor();

  if (!inSpeech) {
    onsetRun = speaking ? onsetRun + 1 : 0;
    if (onsetRun >= config.onsetFrames) {
      inSpeech = true;
      silenceRun = 0;
      // Lùi lại đúng số khung đã dùng để xác nhận onset, nếu không thì phụ âm
      // đầu ("h" trong "hey") nằm ngoài đoạn cắt.
      speechStartedAt = ringWritten - audioData.length * config.onsetFrames;
    }
    return null;
  }

  silenceRun = speaking ? 0 : silenceRun + 1;
  const ms = (samples: number) => (samples / config.sampleRate) * 1000;
  const samplesOf = (duration: number) => Math.floor((duration / 1000) * config.sampleRate);

  if (silenceRun < config.hangoverFrames) {
    const spokenMs = ms(ringWritten - speechStartedAt);
    if (spokenMs < config.windowAfterMs) return null;
    if (ms(ringWritten - Math.max(probedTo, speechStartedAt)) < config.windowStepMs) return null;
    if (isCoreBusy(now)) return null;
    const start = speechStartedAt - audioData.length * config.prerollFrames;
    const from = Math.max(
      start,
      probedTo - samplesOf(config.windowOverlapMs),
      ringWritten - samplesOf(config.maxUtteranceMs)
    );
    probedTo = ringWritten;
    return cut(from, ringWritten, true, spokenMs, now);
  }

  // ── Dứt câu ── (chốt mốc TRƯỚC khi reset, reset xoá `speechStartedAt`)
  const segmentStart = speechStartedAt;
  const segmentEnd = ringWritten - audioData.length * config.hangoverFrames;
  const speechMs = ms(segmentEnd - segmentStart);
  const probedInside = probedTo > segmentStart;
  resetSegmentation();

  if (speechMs < config.minUtteranceMs) return null;

  const preroll = audioData.length * config.prerollFrames;
  let from = Math.max(0, segmentStart - preroll);
  let to = Math.min(segmentEnd + preroll, from + preroll + samplesOf(config.maxUtteranceMs));
  if (probedInside) {
    // Phần đầu đã hỏi rồi; chỉ còn đoạn cuối chưa nghe trọn.
    to = segmentEnd + preroll;
    from = Math.max(
      from,
      probedTo - samplesOf(config.windowOverlapMs),
      to - samplesOf(config.maxUtteranceMs)
    );
  }

  // Nới ngược cho đủ minProbeMs. Giới hạn dưới là mẫu cũ nhất còn nguyên vẹn
  // trong vòng đệm; chừa 1 khung an toàn vì `ringWritten` vừa nhích lên.
  if (to - from < samplesOf(config.minProbeMs)) {
    const oldestAvailable = Math.max(0, ringWritten - RING_SAMPLES + audioData.length);
    from = Math.max(oldestAvailable, to - samplesOf(config.minProbeMs));
  }

  if (isCoreBusy(now)) {
    pending = { from, to, ongoing: false, speechMs };
    return null;
  }
  return cut(from, to, false, speechMs, now);
}

function isCoreBusy(now: number): boolean {
  if (awaitingSince !== null && now - awaitingSince < PROBE_TIMEOUT_MS) return true;
  return now - lastCandidateTime < config.cooldownMs;
}

function cut(
  from: number,
  to: number,
  ongoing: boolean,
  speechMs: number,
  now: number
): WakeCandidate | null {
  const audio = readRing(Math.max(0, from), to);
  if (!audio) {
    log('warn', '[WakeWorker] Câu ứng viên đã bị vòng đệm ghi đè, bỏ qua.');
    return null;
  }
  lastCandidateTime = now;
  awaitingSince = now;
  // Câu cũ còn giữ (core quá hạn không trả lời) đã lỡ: không hỏi lại sau clip mới này.
  pending = null;
  return { audio, ongoing, speechMs, peakRms: rmsOf(audio) };
}

function sendCandidate(candidate: WakeCandidate) {
  log('info', `[WakeWorker] Cụm ứng viên ${candidate.speechMs.toFixed(0)} ms → gửi core xác minh`);
  // Chuyển quyền sở hữu buffer thay vì sao chép: câu ứng viên tới 9 s là
  // 576 KB, cấu trúc sao chép mặc định của postMessage sẽ nhân đôi nó.
  post(
    {
      type: 'candidate',
      audio: candidate.audio.buffer,
      ongoing: candidate.ongoing,
      speechMs: candidate.speechMs,
      peakRms: candidate.peakRms,
    },
    [candidate.audio.buffer]
  );
}

// ============================================================================
// Message Handler
// ============================================================================

self.onmessage = async (event: MessageEvent) => {
  const { type, data } = event.data;

  switch (type) {
    case 'init': {
      if (data?.config) {
        config = { ...DEFAULT_CONFIG, ...data.config };
      }
      resetSegmentation();
      isReady = true;
      log(
        'info',
        `[WakeWorker] Sẵn sàng — sàn RMS ${config.speechFloor}, cắt câu ${config.minUtteranceMs}–${config.maxUtteranceMs} ms`
      );
      post({ type: 'ready', success: true });
      break;
    }

    case 'audio': {
      // PCM f32 16 kHz mono từ AudioWorklet.
      const audioData = new Float32Array(data.audio);
      const candidate = processAudioFrame(audioData);

      if (candidate) sendCandidate(candidate);
      break;
    }

    case 'pause': {
      isPaused = true;
      resetSegmentation();
      log('info', '[WakeWorker] Paused');
      post({ type: 'paused' });
      break;
    }

    case 'resume': {
      isPaused = false;
      resetSegmentation();
      log('info', '[WakeWorker] Resumed');
      post({ type: 'resumed' });
      break;
    }

    case 'reset': {
      lastCandidateTime = 0;
      awaitingSince = null;
      pending = null;
      probedTo = 0;
      // Bỏ luôn audio đang tồn trong vòng đệm. Sau một quãng bị chặn (loa LIVA
      // đang phát), phần còn lại là audio cũ; ghép nó với audio mới tạo ra một
      // bậc năng lượng mà bộ cắt câu đọc thành một cụm giả.
      ringWritten = 0;
      ring.fill(0);
      resetNoise();
      resetSegmentation();
      peakRmsInSecond = 0;
      log('info', '[WakeWorker] Reset');
      post({ type: 'reset' });
      break;
    }

    case 'setThreshold': {
      // Giữ tên thông điệp cũ (UI/localStorage đã dùng), nhưng giá trị giờ là
      // **sàn RMS**, không còn là confidence của model.
      const newFloor = data?.threshold;
      if (typeof newFloor === 'number' && newFloor > 0 && newFloor <= 1) {
        config.speechFloor = newFloor;
        log('info', `[WakeWorker] Sàn RMS đặt thành: ${newFloor}`);
        post({ type: 'thresholdChanged', threshold: newFloor });
      }
      break;
    }

    case 'probeResult': {
      // Cooldown chỉ chống gửi dồn khi core còn đang xác minh. Một probe đã bị
      // từ chối không được tiếp tục khóa câu “Hey Liva” thật nói ngay sau tiếng
      // TV/người khác. Khi accepted, pipeline sẽ chuyển ACTIVE nên giữ cooldown
      // cũ để tránh một frame trễ tạo probe thứ hai.
      awaitingSince = null;
      const waiting = pending;
      pending = null;
      if (data?.accepted === false) {
        lastCandidateTime = 0;
        const next =
          waiting && cut(waiting.from, waiting.to, waiting.ongoing, waiting.speechMs, Date.now());
        if (next) sendCandidate(next);
      }
      break;
    }

    case 'terminate': {
      isReady = false;
      log('info', '[WakeWorker] Terminated');
      post({ type: 'terminated' });
      self.close();
      break;
    }
  }
};

// Signal that worker is loaded
post({ type: 'loaded' });

export {};
