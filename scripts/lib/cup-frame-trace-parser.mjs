/**
 * cup-frame-trace-parser.mjs — Phân tích Chrome DevTools Trace cho K128 (DO-KHUNG-HINH)
 * ====================================================================================
 * Module thuần JavaScript (không phụ thuộc Playwright/DOM/mạng) tách toàn bộ số liệu
 * nhịp từng khung hình thật sự hiện lên màn hình và thời gian bận gần đúng của tiến
 * trình GPU từ tệp Chrome Trace Event Format (`[...]` hoặc `{ traceEvents: [...] }`).
 */

/**
 * Thứ tự ưu tiên sự kiện đánh dấu "khung thật sự hiện lên màn hình":
 * 1. `Display::FrameDisplayed` (ph='I'): phát khi `viz::Display` nhận presentation
 *    feedback từ OS (CoreAnimation/Wayland/D3D), phản ánh đúng thời điểm khung hiện lên
 *    màn hình kể cả khi vẽ bằng WebGL2 trên `OffscreenCanvas` trong Web Worker.
 * 2. `Graphics.Pipeline.DrawAndSwap` (ph='e'): mốc kết thúc pha `WaitForPresentation`,
 *    khớp 1-1 với `Display::FrameDisplayed` trên Chromium hiện đại (dự phòng khi tắt
 *    category `disabled-by-default-display.framedisplayed`).
 * 3. `Display::DrawAndSwap` (ph='X'): mốc compositor hoàn tất ghép và đẩy swap
 *    (dự phòng cho bản Chromium cũ hoặc môi trường không phát presentation feedback).
 */
export const FRAME_EVENT_CANDIDATES = Object.freeze([
  Object.freeze({
    name: 'Display::FrameDisplayed',
    ph: 'I',
    reason: 'Mốc presentation feedback của viz::Display — đánh dấu khung thật sự hiện lên màn hình (độc lập OS và hỗ trợ OffscreenCanvas Worker).',
  }),
  Object.freeze({
    name: 'Graphics.Pipeline.DrawAndSwap',
    ph: 'e',
    reason: 'Mốc kết thúc pha WaitForPresentation trong Graphics.Pipeline.DrawAndSwap (dự phòng khi thiếu Display::FrameDisplayed).',
  }),
  Object.freeze({
    name: 'Display::DrawAndSwap',
    ph: 'X',
    reason: 'Mốc compositor hoàn tất DrawAndSwap (dự phòng khi không có presentation feedback).',
  }),
]);

/**
 * Các sự kiện công việc GPU được tính khi trace không có metadata `process_name` / `thread_name`.
 * Loại bỏ các callback VSync (`CVDisplayLinkCallback`, `OnVSyncPresentation`) vì đó là tín hiệu
 * nhịp quét màn hình chứ không phải thời gian GPU bận vẽ.
 */
const GPU_WORK_EVENT_NAMES = new Set([
  'GPUTask',
  'Scheduler::RunTask',
  'GpuChannel::ExecuteDeferredRequest',
  'CommandBuffer::Flush',
  'CommandBufferStub::OnAsyncFlush',
  'CommandBufferService:PutChanged',
  'WebGL',
  'SkiaOutputSurfaceImplOnGpu::SwapBuffers',
  'ImageTransportSurfaceOverlayMac::Present',
  'CommitPresentedFrameToCA',
  'DirectRenderer::DrawFrame',
  'Display::DrawAndSwap',
  'DisplayScheduler::DrawAndSwap',
  'GLES2DecoderImpl',
]);

const GPU_EXCLUDED_EVENT_NAMES = new Set([
  'CVDisplayLinkCallback',
  'OnVSyncPresentation',
  'ExternalBeginFrameSourceMac::OnDisplayLinkCallback',
  'ExternalBeginFrameSource::OnBeginFrame',
  'DisplayScheduler::BeginFrame',
  'DisplayScheduler::ScheduleBeginFrameDeadline',
  'DisplayScheduler::OnBeginFrameDeadline',
]);

export const DEFAULT_DISPLAY_HZ = 50;
export const DEFAULT_MISS_MULTIPLIER = 1.5;
export const DEFAULT_SEVERE_FRAME_MS = 60;

export function round2(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

/** Chuẩn hoá dữ liệu Chrome Trace (mảng sự kiện hoặc `{ traceEvents: [...] }`). */
export function normalizeTraceEvents(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object' && Array.isArray(raw.traceEvents)) {
    return raw.traceEvents;
  }
  throw new Error('Dữ liệu trace không hợp lệ: cần mảng sự kiện hoặc đối tượng có traceEvents[]');
}

/**
 * Tính bách phân vị nearest-rank (0..100) trên mảng số hữu hạn >= 0.
 * Làm tròn 2 chữ số thập phân; mảng rỗng trả 0.
 */
export function computePercentile(values, percentile) {
  const clean = values.filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  if (clean.length === 0) return 0;
  clean.sort((a, b) => a - b);
  const clamped = Math.min(100, Math.max(0, percentile));
  if (clamped === 0) return round2(clean[0]);
  const idx = Math.min(clean.length - 1, Math.max(0, Math.ceil((clamped / 100) * clean.length) - 1));
  return round2(clean[idx]);
}

/**
 * Hợp nhất các khoảng `[start, end]` chồng lấn và trả tổng độ dài.
 * Giúp tránh cộng đúp khi trace chứa nhiều slice lồng nhau (ví dụ `Scheduler::RunTask`
 * bao ngoài `GpuChannel::ExecuteDeferredRequest` bao ngoài `WebGL`).
 */
export function mergeIntervalsDuration(intervals) {
  const valid = intervals
    .filter(
      (it) =>
        Array.isArray(it) &&
        it.length >= 2 &&
        typeof it[0] === 'number' &&
        typeof it[1] === 'number' &&
        Number.isFinite(it[0]) &&
        Number.isFinite(it[1]) &&
        it[1] > it[0],
    )
    .sort((a, b) => a[0] - b[0]);

  if (valid.length === 0) return 0;
  let total = 0;
  let curStart = valid[0][0];
  let curEnd = valid[0][1];
  for (let i = 1; i < valid.length; i += 1) {
    const [s, e] = valid[i];
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  total += curEnd - curStart;
  return total;
}

/**
 * Lọc lấy chuỗi mốc thời gian (microsecond) của các khung thật sự hiện lên màn hình.
 * @param {Array<object>} events
 * @param {{ frameEvent?: string, windowStartUs?: number, windowEndUs?: number }} [options]
 */
export function extractPresentedFrameTimestampsUs(events, options = {}) {
  const requested = options.frameEvent && options.frameEvent !== 'auto' ? options.frameEvent : null;
  const candidates = requested
    ? FRAME_EVENT_CANDIDATES.filter((c) => c.name === requested)
    : FRAME_EVENT_CANDIDATES;

  const activeCandidates =
    candidates.length > 0
      ? candidates
      : [{ name: requested, ph: null, reason: `Sự kiện được chỉ định trực tiếp qua --frame-event=${requested}.` }];

  const withinWindow = (ts) => {
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < 0) return false;
    if (typeof options.windowStartUs === 'number' && ts < options.windowStartUs) return false;
    if (typeof options.windowEndUs === 'number' && ts > options.windowEndUs) return false;
    return true;
  };

  for (const cand of activeCandidates) {
    const matched = [];
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      if (ev.name !== cand.name) continue;
      if (cand.ph && ev.ph !== cand.ph) continue;
      if (!withinWindow(ev.ts)) continue;
      matched.push(ev.ts);
    }
    if (matched.length > 0) {
      matched.sort((a, b) => a - b);
      // Loại bỏ bản ghi trùng tuyệt đối cùng microsecond (nếu có hai trace listener)
      const deduped = [];
      for (const ts of matched) {
        if (deduped.length === 0 || ts > deduped[deduped.length - 1]) {
          deduped.push(ts);
        }
      }
      return {
        eventName: cand.name,
        eventPh: cand.ph ?? 'any',
        selectionReason: cand.reason,
        timestampsUs: deduped,
      };
    }
  }

  return {
    eventName: requested ?? FRAME_EVENT_CANDIDATES[0].name,
    eventPh: requested ? 'any' : FRAME_EVENT_CANDIDATES[0].ph,
    selectionReason: 'Không tìm thấy sự kiện khung hiển thị nào khớp trong trace.',
    timestampsUs: [],
  };
}

/**
 * Tính các chỉ số khoảng cách khung hình và tỉ lệ khung lỡ từ chuỗi mốc microsecond.
 *
 * Quy ước ngưỡng:
 * - Chu kỳ đích `periodMs = 1000 / hz` (ví dụ 20 ms ở `--hz 50`, 40 ms ở `--hz 25`).
 * - Ngưỡng khung lỡ mặc định `missThresholdMs = 1.5 * periodMs` (30 ms ở 50 Hz, 60 ms ở 25 Hz).
 * - Khi một khoảng `dt > missThresholdMs`, số nhịp bị lỡ ước lượng trong khoảng đó là
 *   `Math.max(1, Math.round(dt / periodMs) - 1)`.
 * - `droppedFrameRatePct = (estimatedDroppedFrames / (frameCount + estimatedDroppedFrames)) * 100`.
 *   Ví dụ: vẽ đều 25 FPS (40 ms) và bỏ 1/10 khung (90 khung hiện + 10 khoảng 80 ms) với `--hz 25`
 *   cho `estimatedDroppedFrames = 10`, `expectedFrames = 100` → `droppedFrameRatePct = 10.00%`.
 */
export function computeFrameIntervalStats(timestampsUs, options = {}) {
  const hz =
    typeof options.hz === 'number' && Number.isFinite(options.hz) && options.hz > 0
      ? options.hz
      : DEFAULT_DISPLAY_HZ;
  const periodMs = 1000 / hz;
  const missThresholdMs =
    typeof options.missThresholdMs === 'number' && Number.isFinite(options.missThresholdMs) && options.missThresholdMs > 0
      ? options.missThresholdMs
      : round2(periodMs * DEFAULT_MISS_MULTIPLIER);
  const severeThresholdMs =
    typeof options.severeThresholdMs === 'number' && Number.isFinite(options.severeThresholdMs) && options.severeThresholdMs > 0
      ? options.severeThresholdMs
      : DEFAULT_SEVERE_FRAME_MS;

  const frameCount = timestampsUs.length;
  if (frameCount < 2) {
    return {
      hz,
      periodMs: round2(periodMs),
      missThresholdMs,
      severeThresholdMs,
      frameCount,
      intervalCount: 0,
      durationSec: 0,
      avgFps: 0,
      intervalMs: { min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 },
      intervalsOverMissThreshold: 0,
      intervalsOverMissThresholdPct: 0,
      estimatedDroppedFrames: 0,
      expectedFrames: frameCount,
      droppedFrameRatePct: 0,
      framesOver60ms: 0,
      framesOver60msPct: 0,
    };
  }

  const intervalsMs = [];
  let sumMs = 0;
  let intervalsOverMissThreshold = 0;
  let estimatedDroppedFrames = 0;
  let framesOver60ms = 0;

  for (let i = 1; i < frameCount; i += 1) {
    const dtMs = (timestampsUs[i] - timestampsUs[i - 1]) / 1000;
    if (!Number.isFinite(dtMs) || dtMs <= 0) continue;
    intervalsMs.push(dtMs);
    sumMs += dtMs;
    if (dtMs > missThresholdMs) {
      intervalsOverMissThreshold += 1;
      estimatedDroppedFrames += Math.max(1, Math.round(dtMs / periodMs) - 1);
    }
    if (dtMs > severeThresholdMs) {
      framesOver60ms += 1;
    }
  }

  const durationSec = (timestampsUs[frameCount - 1] - timestampsUs[0]) / 1e6;
  const intervalCount = intervalsMs.length;
  const sorted = [...intervalsMs].sort((a, b) => a - b);
  const expectedFrames = frameCount + estimatedDroppedFrames;

  return {
    hz,
    periodMs: round2(periodMs),
    missThresholdMs,
    severeThresholdMs,
    frameCount,
    intervalCount,
    durationSec: round2(durationSec),
    avgFps: durationSec > 0 ? round2(intervalCount / durationSec) : 0,
    intervalMs: {
      min: sorted.length > 0 ? round2(sorted[0]) : 0,
      p50: computePercentile(sorted, 50),
      p95: computePercentile(sorted, 95),
      p99: computePercentile(sorted, 99),
      max: sorted.length > 0 ? round2(sorted[sorted.length - 1]) : 0,
      mean: intervalCount > 0 ? round2(sumMs / intervalCount) : 0,
    },
    intervalsOverMissThreshold,
    intervalsOverMissThresholdPct: intervalCount > 0 ? round2((intervalsOverMissThreshold / intervalCount) * 100) : 0,
    estimatedDroppedFrames,
    expectedFrames,
    droppedFrameRatePct: expectedFrames > 0 ? round2((estimatedDroppedFrames / expectedFrames) * 100) : 0,
    framesOver60ms,
    framesOver60msPct: intervalCount > 0 ? round2((framesOver60ms / intervalCount) * 100) : 0,
  };
}

/**
 * Ước lượng thời gian bận của GPU mỗi khung từ các sự kiện tiến trình GPU trong trace.
 *
 * Phương pháp:
 * - Xác định PID của `GPU Process` và TID của `CrGpuMain` qua metadata `ph='M'`.
 * - Gom các slice hoàn tất (`ph='X'`, `dur > 0`) trên `CrGpuMain` (loại trừ callback VSync)
 *   và hợp nhất các khoảng chồng lấn để không đếm trùng slice cha/con.
 * - Dự phòng khi trace rút gọn thiếu metadata `process_name`/`thread_name`: dùng tập sự kiện
 *   `GPU_WORK_EVENT_NAMES` (như `GPUTask`, `Scheduler::RunTask`, `WebGL`, `Display::DrawAndSwap`)
 *   và hợp khoảng theo `(pid, tid)`.
 */
export function extractGpuBusyStats(events, frameCount, durationSec, options = {}) {
  const gpuPids = new Set();
  const gpuMainThreads = new Set();
  const threadNames = new Map();

  for (const ev of events) {
    if (!ev || ev.ph !== 'M') continue;
    if (ev.name === 'process_name' && typeof ev.args?.name === 'string') {
      if (/gpu\s*process/i.test(ev.args.name)) {
        gpuPids.add(ev.pid);
      }
    } else if (ev.name === 'thread_name' && typeof ev.args?.name === 'string') {
      const key = `${ev.pid}:${ev.tid}`;
      threadNames.set(key, ev.args.name);
      if (/CrGpuMain/i.test(ev.args.name)) {
        gpuMainThreads.add(key);
      }
    }
  }

  const hasWindow =
    typeof options.windowStartUs === 'number' &&
    typeof options.windowEndUs === 'number' &&
    options.windowEndUs > options.windowStartUs;

  const clipInterval = (startUs, endUs) => {
    if (!hasWindow) return [startUs, endUs];
    const s = Math.max(startUs, options.windowStartUs);
    const e = Math.min(endUs, options.windowEndUs);
    return e > s ? [s, e] : null;
  };

  const hasGpuMainMeta = gpuPids.size > 0 && gpuMainThreads.size > 0;
  const hasGpuPidMeta = gpuPids.size > 0;

  const intervalsByThread = new Map();
  let matchedEvents = 0;

  for (const ev of events) {
    if (!ev || ev.ph !== 'X') continue;
    if (typeof ev.ts !== 'number' || typeof ev.dur !== 'number' || !Number.isFinite(ev.ts) || !Number.isFinite(ev.dur) || ev.dur <= 0) {
      continue;
    }
    if (GPU_EXCLUDED_EVENT_NAMES.has(ev.name)) continue;

    const threadKey = `${ev.pid ?? 0}:${ev.tid ?? 0}`;
    const cat = typeof ev.cat === 'string' ? ev.cat : '';
    const isGpuOrVizCat = /(^|,)(gpu|viz|devtools\.timeline)(,|$)/.test(cat);

    let include = false;
    if (hasGpuMainMeta) {
      include = gpuMainThreads.has(threadKey) && isGpuOrVizCat;
    } else if (hasGpuPidMeta) {
      include = gpuPids.has(ev.pid) && isGpuOrVizCat;
    } else {
      include = GPU_WORK_EVENT_NAMES.has(ev.name) && (cat === '' || isGpuOrVizCat);
    }

    if (!include) continue;
    const clipped = clipInterval(ev.ts, ev.ts + ev.dur);
    if (!clipped) continue;

    let arr = intervalsByThread.get(threadKey);
    if (!arr) {
      arr = [];
      intervalsByThread.set(threadKey, arr);
    }
    arr.push(clipped);
    matchedEvents += 1;
  }

  let totalBusyUs = 0;
  const threadBreakdown = [];
  for (const [key, list] of intervalsByThread.entries()) {
    const mergedUs = mergeIntervalsDuration(list);
    totalBusyUs += mergedUs;
    threadBreakdown.push({
      thread: threadNames.get(key) ?? key,
      busyMs: round2(mergedUs / 1000),
      slices: list.length,
    });
  }

  const totalBusyMs = totalBusyUs / 1000;
  const busyPerFrameMs = frameCount > 0 ? totalBusyMs / frameCount : 0;
  const busyRatioPct = durationSec > 0 ? (totalBusyMs / (durationSec * 1000)) * 100 : 0;

  const source = hasGpuMainMeta
    ? 'GPU Process / CrGpuMain (hợp khoảng chống đếm trùng)'
    : hasGpuPidMeta
      ? 'GPU Process (tất cả luồng gpu/viz, hợp khoảng chống đếm trùng)'
      : 'Tập sự kiện GPU_WORK_EVENT_NAMES (dự phòng thiếu metadata tiến trình, hợp khoảng)';

  return {
    approximate: true,
    source,
    matchedEvents,
    totalBusyMs: round2(totalBusyMs),
    busyPerFrameMs: round2(busyPerFrameMs),
    busyRatioPct: round2(busyRatioPct),
    threads: threadBreakdown,
    note: 'Gần đúng: đo thời gian bận phía CPU trên tiến trình GPU (Chrome trace, đã hợp khoảng để không cộng trùng slice lồng nhau), không phải bộ đếm hardware shader trên silicon GPU.',
  };
}

/** Đối chiếu FPS trung bình từ Chrome trace với cửa sổ `?fps=1&fpswin=` của `cup.html`. */
export function compareWithCupFpsWindow(traceAvgFps, cupFpsWindow) {
  if (!cupFpsWindow || typeof cupFpsWindow !== 'object') {
    return null;
  }
  const cupAvgFps =
    typeof cupFpsWindow.avgFps === 'number' && Number.isFinite(cupFpsWindow.avgFps)
      ? round2(cupFpsWindow.avgFps)
      : typeof cupFpsWindow.stats?.fpsP50 === 'number' && Number.isFinite(cupFpsWindow.stats.fpsP50)
        ? round2(cupFpsWindow.stats.fpsP50)
        : null;
  if (cupAvgFps === null) return null;

  const diffFps = round2(Math.abs(traceAvgFps - cupAvgFps));
  return {
    traceAvgFps: round2(traceAvgFps),
    cupWindowAvgFps: cupAvgFps,
    cupWindowFpsP50: typeof cupFpsWindow.stats?.fpsP50 === 'number' ? round2(cupFpsWindow.stats.fpsP50) : null,
    cupWindowFpsMin: typeof cupFpsWindow.stats?.fpsMin === 'number' ? round2(cupFpsWindow.stats.fpsMin) : null,
    cupWindowSampleCount: cupFpsWindow.stats?.sampleCount ?? null,
    cupWindowStatus: cupFpsWindow.status ?? null,
    diffFps,
    within1Fps: diffFps <= 1.0,
  };
}

/** Hàm tổng hợp phân tích toàn bộ trace Chrome cho một lần đo. */
export function analyzeChromeTrace(rawTrace, options = {}) {
  const events = normalizeTraceEvents(rawTrace);
  const extracted = extractPresentedFrameTimestampsUs(events, options);
  const frameStats = computeFrameIntervalStats(extracted.timestampsUs, options);

  const windowStartUs =
    extracted.timestampsUs.length >= 2 ? extracted.timestampsUs[0] : options.windowStartUs;
  const windowEndUs =
    extracted.timestampsUs.length >= 2
      ? extracted.timestampsUs[extracted.timestampsUs.length - 1]
      : options.windowEndUs;

  const gpuBusy = extractGpuBusyStats(events, frameStats.frameCount, frameStats.durationSec, {
    windowStartUs,
    windowEndUs,
  });

  const cupFpsComparison = compareWithCupFpsWindow(frameStats.avgFps, options.cupFpsWindow ?? null);

  return {
    schemaVersion: 1,
    config: options.config ?? null,
    traceEventCount: events.length,
    frameEvent: {
      name: extracted.eventName,
      ph: extracted.eventPh,
      reason: extracted.selectionReason,
    },
    frames: frameStats,
    gpuBusy,
    cupFpsComparison,
  };
}

/** Định dạng báo cáo Markdown từ đối tượng kết quả `analyzeChromeTrace`. */
export function formatTraceReportMarkdown(report) {
  const cfg = report.config ?? {};
  const f = report.frames;
  const g = report.gpuBusy;
  const cmp = report.cupFpsComparison;

  const configLine = [
    `url=${cfg.url ?? 'n/a'}`,
    `profile=${cfg.profile ?? 'n/a'}`,
    `chrome=${cfg.chromeVersion ?? 'n/a'}`,
    `host=${cfg.host ?? 'n/a'}`,
    `mode=${cfg.mode ?? 'n/a'}`,
    `hz=${f.hz}`,
  ].join(' | ');

  const lines = [
    '# Báo cáo đo khung hình `cup.html` qua Chrome DevTools Trace',
    '',
    `**Cấu hình:** \`${configLine}\``,
    '',
    `- **Sự kiện khung chọn:** \`${report.frameEvent.name}\` (\`ph=${report.frameEvent.ph}\`) — ${report.frameEvent.reason}`,
    `- **Tổng sự kiện trace:** ${report.traceEventCount}`,
    '',
    '## 1. Nhịp từng khung hình',
    '',
    '| Chỉ số | Giá trị |',
    '|---|---:|',
    `| Số khung hiện lên | ${f.frameCount} |`,
    `| Thời lượng thực đo | ${f.durationSec.toFixed(2)} s |`,
    `| FPS trung bình (trace) | ${f.avgFps.toFixed(2)} FPS |`,
    `| Khoảng cách khung p50 | ${f.intervalMs.p50.toFixed(2)} ms |`,
    `| Khoảng cách khung p95 | ${f.intervalMs.p95.toFixed(2)} ms |`,
    `| Khoảng cách khung p99 | ${f.intervalMs.p99.toFixed(2)} ms |`,
    `| Khoảng cách khung lớn nhất | ${f.intervalMs.max.toFixed(2)} ms |`,
    `| Ngưỡng khung lỡ (\`--hz ${f.hz}\`, 1,5 × ${f.periodMs.toFixed(2)} ms) | > ${f.missThresholdMs.toFixed(2)} ms |`,
    `| Khoảng vượt ngưỡng lỡ | ${f.intervalsOverMissThreshold} / ${f.intervalCount} (${f.intervalsOverMissThresholdPct.toFixed(2)}%) |`,
    `| Tỉ lệ khung lỡ ước lượng (\`dropped / expected\`) | ${f.estimatedDroppedFrames} / ${f.expectedFrames} (${f.droppedFrameRatePct.toFixed(2)}%) |`,
    `| Số khung quá ${f.severeThresholdMs} ms | ${f.framesOver60ms} (${f.framesOver60msPct.toFixed(2)}%) |`,
    '',
    '## 2. Thời gian bận của GPU mỗi khung (gần đúng)',
    '',
    `- **Nguồn sự kiện:** ${g.source}`,
    `- **Tổng thời gian bận GPU Process:** ${g.totalBusyMs.toFixed(2)} ms (${g.matchedEvents} slice)`,
    `- **Thời gian bận GPU mỗi khung (gần đúng):** **${g.busyPerFrameMs.toFixed(2)} ms/khung** (${g.busyRatioPct.toFixed(2)}% thời lượng đo)`,
    `- **Ghi chú:** ${g.note}`,
  ];

  if (cmp) {
    lines.push(
      '',
      '## 3. Đối chiếu với `?fps=1&fpswin=`',
      '',
      `| Nguồn | Giá trị |`,
      `|---|---:|`,
      `| FPS trung bình từ Chrome trace | ${cmp.traceAvgFps.toFixed(2)} FPS |`,
      `| FPS trung bình từ \`?fps=1&fpswin=\` | ${cmp.cupWindowAvgFps.toFixed(2)} FPS |`,
      `| FPS p50 / min từ \`?fps=1&fpswin=\` | ${cmp.cupWindowFpsP50 ?? 'n/a'} / ${cmp.cupWindowFpsMin ?? 'n/a'} FPS (${cmp.cupWindowSampleCount ?? 0} mẫu, trạng thái \`${cmp.cupWindowStatus ?? 'n/a'}\`) |`,
      `| Độ lệch tuyệt đối | ${cmp.diffFps.toFixed(2)} FPS (${cmp.within1Fps ? 'ĐẠT ≤ 1 FPS' : 'LỆCH > 1 FPS — cần giải thích'}) |`,
    );
  }

  return `${lines.join('\n')}\n`;
}
