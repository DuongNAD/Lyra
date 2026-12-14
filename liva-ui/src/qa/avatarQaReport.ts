/**
 * avatarQaReport.ts — Bộ xuất báo cáo JSON & trang HTML offline đỏ/vàng/xanh cho KA22
 * ====================================================================================
 * Tạo 2 đầu ra độc lập 100% ngoại tuyến (0 CDN, 0 font mạng, 0 gọi mạng):
 *   1. `serializeAvatarQaReportJson(report)` — JSON máy đọc chuẩn `ka22-v1` (có khe `visualChecks`
 *      cho KA23 và `piTelemetry` cho KA20).
 *   2. `renderAvatarQaReportHtml(report)` — trang HTML tự chứa hiển thị ma trận `Clip × 8 mục kiểm`
 *      theo màu Đỏ / Vàng / Xanh, lọc theo trạng thái, xem chi tiết thời điểm/xương/số đo/nguồn
 *      ngưỡng, và phần hiệu chuẩn đối chứng `#274` + 8 phép gây lỗi có chủ đích.
 *
 * Thuần TypeScript — không gọi `fs`, không gọi `console`.
 */

import {
  QA_CHECK_DEFINITIONS,
  QA_CHECK_IDS,
  type AvatarQaReport,
  type QaModelReport,
  type QaStatus,
} from './avatarQaThresholds';

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function statusBadgeLabel(status: QaStatus): string {
  switch (status) {
    case 'pass':
      return 'XANH';
    case 'warn':
      return 'VÀNG';
    case 'fail':
      return 'ĐỎ';
    case 'skip':
      return 'BỎ QUA';
  }
}

export function serializeAvatarQaReportJson(report: AvatarQaReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

function renderModelSection(model: QaModelReport): string {
  const headerCells = QA_CHECK_IDS.map((id) => {
    const def = QA_CHECK_DEFINITIONS[id];
    return `<th title="${escapeHtml(def.label + ' — ' + def.source)}">${escapeHtml(def.shortLabel)}</th>`;
  }).join('');

  const rows = model.clips
    .map((clip) => {
      const cells = QA_CHECK_IDS.map((id) => {
        const res = clip.checks[id];
        const issueDetails =
          res.issues.length > 0
            ? res.issues
                .map(
                  (iss) =>
                    `<div class="iss iss-${iss.severity}"><strong>[${iss.severity.toUpperCase()}] t=${iss.timeS}s · ${escapeHtml(iss.bone)}</strong>: ${escapeHtml(iss.message)} <span class="meta">(${iss.value}${escapeHtml(iss.unit)} vs ${iss.threshold}${escapeHtml(iss.unit)})</span></div>`,
                )
                .join('')
            : '<div class="iss iss-pass">Không phát hiện bất thường.</div>';
        const metricTxt = `${res.peakMetric}${res.peakUnit ? ' ' + res.peakUnit : ''}`;
        return `<td class="cell cell-${res.status}" data-status="${res.status}">
          <details>
            <summary><span class="dot dot-${res.status}"></span><span class="val">${escapeHtml(metricTxt)}</span></summary>
            <div class="pop">${issueDetails}</div>
          </details>
        </td>`;
      }).join('');

      return `<tr class="clip-row" data-status="${clip.status}" data-clip="${escapeHtml(clip.clipKey)}">
        <td class="clip-name"><code>${escapeHtml(clip.clipKey)}</code><div class="sub">${clip.durationS}s${clip.loop ? ' · lặp' : ''} · ${clip.framesEvaluated}f</div></td>
        <td class="badge-cell"><span class="badge badge-${clip.status}">${statusBadgeLabel(clip.status)}</span></td>
        ${cells}
      </tr>`;
    })
    .join('\n');

  return `<section class="card model-card" data-model="${escapeHtml(model.modelId)}">
    <div class="model-head">
      <div>
        <h2>${escapeHtml(model.modelLabel)} <span class="badge badge-${model.status}">${statusBadgeLabel(model.status)}</span></h2>
        <div class="meta">VRM ${escapeHtml(model.vrmVersion)} · ${model.boneCount} xương · ${model.springCount} lò xo · ${model.colliderCount} collider · ${model.expressionCount} biểu cảm · cao ${model.restHeightM} m</div>
      </div>
      <div class="counters">
        <span class="pill pill-pass">Xanh: ${model.summary.passClips}</span>
        <span class="pill pill-warn">Vàng: ${model.summary.warnClips}</span>
        <span class="pill pill-fail">Đỏ: ${model.summary.failClips}</span>
      </div>
    </div>
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Clip (${model.summary.totalClips})</th>
            <th>Tổng</th>
            ${headerCells}
          </tr>
        </thead>
        <tbody>
          ${rows}
        </tbody>
      </table>
    </div>
  </section>`;
}

function renderCalibrationSection(report: AvatarQaReport): string {
  const cal = report.calibration;
  if (!cal) return '';

  const pr = cal.pr274Contrast;
  const faultRows = cal.faultInjections
    .map(
      (f) => `<tr>
        <td><code>${escapeHtml(f.id)}</code></td>
        <td>${escapeHtml(f.label)}</td>
        <td>${escapeHtml(QA_CHECK_DEFINITIONS[f.targetCheck].shortLabel)}</td>
        <td><span class="badge badge-${f.passed ? 'pass' : 'fail'}">${f.passed ? 'BẮT ĐƯỢC' : 'BỎ SÓT'}</span></td>
        <td>${escapeHtml(f.detail)}</td>
      </tr>`,
    )
    .join('\n');

  const notesHtml = cal.mainFindingsNotes
    .map((n) => `<li>${escapeHtml(n)}</li>`)
    .join('\n');

  return `<section class="card">
    <h2>Hiệu chuẩn bắt buộc (KA22)</h2>
    <div class="cal-box cal-${pr.passed ? 'pass' : 'fail'}">
      <strong>(a) Đối chứng PR #274 (rung đầu <code>simplex2D</code>):</strong>
      <span class="badge badge-${pr.passed ? 'pass' : 'fail'}">${pr.passed ? 'ĐẠT' : 'TRƯỢT'}</span>
      <span class="badge badge-${pr.liveMainStatus}">Nhánh hiện tại: ${statusBadgeLabel(pr.liveMainStatus)}</span>
      <p>${escapeHtml(pr.summary)}</p>
    </div>
    <h3>(b) Gây lỗi có chủ đích (${cal.faultInjections.filter((x) => x.passed).length}/${cal.faultInjections.length} bắt trúng)</h3>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Mã</th><th>Lỗi tiêm giả</th><th>Mục đích</th><th>Kết quả</th><th>Chi tiết đo</th></tr></thead>
        <tbody>${faultRows}</tbody>
      </table>
    </div>
    <h3>(c) Giải thích cảnh báo quan sát trên <code>main</code> hiện tại</h3>
    <ul class="notes">${notesHtml}</ul>
  </section>`;
}

export function renderAvatarQaReportHtml(report: AvatarQaReport): string {
  const modelsHtml = report.models.map(renderModelSection).join('\n');
  const calibrationHtml = renderCalibrationSection(report);
  const sourcesHtml = QA_CHECK_IDS.map((id) => {
    const def = QA_CHECK_DEFINITIONS[id];
    return `<li><strong>${escapeHtml(def.label)}:</strong> ${escapeHtml(def.source)}</li>`;
  }).join('\n');

  const visualSlotHtml = report.visualChecks
    ? `<section class="card"><h2>Kiểm bằng ảnh (KA23)</h2><pre class="json-slot">${escapeHtml(JSON.stringify(report.visualChecks, null, 2))}</pre></section>`
    : '';

  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Báo cáo tự kiểm Avatar 3D — KA22 (${escapeHtml(report.overallStatus.toUpperCase())})</title>
<style>
  :root {
    --bg: #0f172a; --card: #1e293b; --line: #334155; --fg: #e2e8f0; --muted: #94a3b8;
    --pass: #22c55e; --warn: #eab308; --fail: #ef4444; --skip: #64748b;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: var(--bg); color: var(--fg); line-height: 1.45; padding: 20px; }
  header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 18px; border-bottom: 1px solid var(--line); padding-bottom: 12px; }
  h1 { margin: 0; font-size: 1.35rem; }
  h2 { margin: 0 0 8px 0; font-size: 1.1rem; }
  h3 { margin: 14px 0 8px 0; font-size: 0.98rem; color: #cbd5e1; }
  .meta { font-size: 0.82rem; color: var(--muted); }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 16px; margin-bottom: 18px; }
  .model-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 10px; margin-bottom: 12px; }
  .filters { display: flex; gap: 8px; flex-wrap: wrap; }
  .btn { background: #334155; color: var(--fg); border: 1px solid #475569; border-radius: 6px; padding: 5px 10px; cursor: pointer; font-size: 0.84rem; }
  .btn.active { background: #38bdf8; color: #0f172a; font-weight: 600; border-color: #38bdf8; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 0.74rem; font-weight: 700; vertical-align: middle; }
  .badge-pass { background: rgba(34,197,94,.2); color: #86efac; border: 1px solid rgba(34,197,94,.5); }
  .badge-warn { background: rgba(234,179,8,.2); color: #fde047; border: 1px solid rgba(234,179,8,.5); }
  .badge-fail { background: rgba(239,68,68,.2); color: #fca5a5; border: 1px solid rgba(239,68,68,.5); }
  .badge-skip { background: rgba(100,116,139,.2); color: #cbd5e1; border: 1px solid rgba(100,116,139,.5); }
  .counters { display: flex; gap: 8px; }
  .pill { font-size: 0.8rem; padding: 3px 9px; border-radius: 6px; font-weight: 600; }
  .pill-pass { background: rgba(34,197,94,.16); color: #86efac; }
  .pill-warn { background: rgba(234,179,8,.16); color: #fde047; }
  .pill-fail { background: rgba(239,68,68,.16); color: #fca5a5; }
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 0.84rem; }
  th, td { border: 1px solid var(--line); padding: 6px 8px; text-align: left; vertical-align: top; }
  th { background: #0f172a; position: sticky; top: 0; font-weight: 600; white-space: nowrap; }
  .clip-name code { font-weight: 600; color: #f8fafc; }
  .sub { font-size: 0.74rem; color: var(--muted); }
  .cell-pass { background: rgba(34,197,94,.07); }
  .cell-warn { background: rgba(234,179,8,.12); }
  .cell-fail { background: rgba(239,68,68,.15); }
  details summary { cursor: pointer; list-style: none; display: flex; align-items: center; gap: 6px; white-space: nowrap; }
  details summary::-webkit-details-marker { display: none; }
  .dot { width: 9px; height: 9px; border-radius: 50%; display: inline-block; flex-shrink: 0; }
  .dot-pass { background: var(--pass); }
  .dot-warn { background: var(--warn); }
  .dot-fail { background: var(--fail); }
  .dot-skip { background: var(--skip); }
  .pop { margin-top: 6px; padding: 6px 8px; background: #0f172a; border-radius: 6px; border: 1px solid #475569; min-width: 240px; max-width: 380px; font-size: 0.78rem; }
  .iss { margin-bottom: 4px; }
  .iss-fail { color: #fca5a5; }
  .iss-warn { color: #fde047; }
  .iss-pass { color: #86efac; }
  .cal-box { padding: 10px 12px; border-radius: 8px; border: 1px solid var(--line); margin-bottom: 10px; }
  .cal-pass { background: rgba(34,197,94,.1); border-color: rgba(34,197,94,.4); }
  .cal-fail { background: rgba(239,68,68,.12); border-color: rgba(239,68,68,.45); }
  .notes { margin: 6px 0 0 18px; padding: 0; font-size: 0.85rem; }
  .notes li { margin-bottom: 4px; }
  .json-slot { background: #0f172a; padding: 10px; border-radius: 6px; overflow-x: auto; font-size: 0.78rem; }
  .hidden { display: none !important; }
</style>
</head>
<body>
<header>
  <div>
    <h1>Lớp Tự Kiểm Avatar 3D Bằng Số (KA22) <span class="badge badge-${report.overallStatus}">${statusBadgeLabel(report.overallStatus)}</span></h1>
    <div class="meta">Lúc: ${escapeHtml(report.generatedAtIso)} · Commit: <code>${escapeHtml(report.gitCommit ?? 'unknown')}</code> · Tần số bước: ${report.sampleRateHz} Hz · Thời gian chạy: ${(report.durationMs / 1000).toFixed(2)} s · 100% offline</div>
  </div>
  <div class="filters" role="group" aria-label="Lọc trạng thái clip">
    <button type="button" class="btn active" data-filter="all">Tất cả</button>
    <button type="button" class="btn" data-filter="fail">Chỉ Đỏ</button>
    <button type="button" class="btn" data-filter="warn">Vàng & Đỏ</button>
    <button type="button" class="btn" data-filter="pass">Chỉ Xanh</button>
  </div>
</header>
${calibrationHtml}
${modelsHtml}
${visualSlotHtml}
<section class="card">
  <h2>Nguồn ngưỡng giải phẫu & kỹ thuật</h2>
  <ul class="notes">${sourcesHtml}</ul>
</section>
<script>
(function(){
  var buttons = document.querySelectorAll('.filters .btn');
  buttons.forEach(function(btn){
    btn.addEventListener('click', function(){
      buttons.forEach(function(b){ b.classList.remove('active'); });
      btn.classList.add('active');
      var f = btn.getAttribute('data-filter');
      document.querySelectorAll('tr.clip-row').forEach(function(row){
        var st = row.getAttribute('data-status');
        var show = f === 'all' || (f === 'warn' ? (st === 'warn' || st === 'fail') : st === f);
        row.classList.toggle('hidden', !show);
      });
    });
  });
})();
</script>
</body>
</html>
`;
}
