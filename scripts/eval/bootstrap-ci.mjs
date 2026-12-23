#!/usr/bin/env node
// scripts/eval/bootstrap-ci.mjs — Tính trung bình & khoảng tin cậy bootstrap 95% tất định (K272 / R8-16).
//
// Hỗ trợ đồng bộ cả 3 họ kết quả đánh giá của LIVA với 10.000 lần lấy mẫu và hạt giống cố định
// (chạy 2 lần cho ra đầu ra JSON & Markdown trùng khớp từng byte, sai số = 0):
//   1. Bộ 216 tác vụ (#406 / K228): `eval_k228_*.json` (cluster bootstrap cấp việc cho pass@1 & pass^k,
//      theo tổng thể, theo dev/test, theo 9 nhóm, và so sánh ghép cặp A vs B).
//   2. Bộ nhớ K50 / K272 (`data/eval/memory_vi.json`): JSON từng kịch bản cho ablation 3 cấu hình
//      trên `dev` và đánh giá chốt 1 lần trên `test` (Recall@1/3/5, Hit@1/3/5, Abstention clean, Update new>old).
//   3. `wer_bench` / `#346` `pipeline-wer`: tự nhận diện đầu vào mức câu (`clips`/`utterances`) cho
//      cluster bootstrap cấp câu, hoặc tổng hợp mức từ (`wer-fleurs-vi.json`) có gắn nhãn minh bạch.
//
// Cách dùng:
//   node scripts/eval/bootstrap-ci.mjs \
//     --seed 20261215 --iterations 10000 \
//     --tasks gemma4=/path/eval_k228_gemma4_e4b_t5.json \
//     --tasks qwen3=/path/eval_k228_qwen3_vl_2b_t5.json \
//     --compare-tasks gemma4,qwen3 \
//     --memory /path/k272_memory_ablation_raw.json \
//     --wer docs/99-luu-tru/bao-cao-lich-su/wer-fleurs-vi.json \
//     --json-out /tmp/k272_ci.json --md-out /tmp/k272_ci.md

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_BOOTSTRAP_SEED = 20261215
export const DEFAULT_BOOTSTRAP_ITERATIONS = 10_000
export const MAX_BOOTSTRAP_ITERATIONS = 1_000_000
export const MAX_AGGREGATE_REF_WORDS = 1_000_000

function validateBootstrapOptions(seed, iterations) {
  if (!Number.isSafeInteger(seed)) {
    throw new RangeError(`seed không hợp lệ (cần số nguyên an toàn): ${seed}`)
  }
  if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > MAX_BOOTSTRAP_ITERATIONS) {
    throw new RangeError(
      `iterations ngoài miền hợp lệ [1..${MAX_BOOTSTRAP_ITERATIONS}]: ${iterations}`,
    )
  }
}

function scalePercent(v) {
  return v === null || !Number.isFinite(v) ? null : round6(v * 100)
}

/** Bộ sinh số giả ngẫu nhiên tất định Mulberry32 (thuần JS, khớp graders.mjs). */
export function createMulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Tạo seed con tất định theo nhãn khối để thứ tự khối khác nhau không làm lệch số liệu. */
export function deriveSeed(baseSeed, tag) {
  const hex = createHash('sha256').update(`${baseSeed}:${tag}`).digest('hex').slice(0, 8)
  return Number.parseInt(hex, 16) >>> 0
}

export function linearPercentile(sorted, p) {
  if (sorted.length === 0) return null
  if (sorted.length === 1) return sorted[0]
  const pos = (sorted.length - 1) * p
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  if (lo === hi) return sorted[lo]
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}

function round6(v) {
  return v === null || !Number.isFinite(v) ? null : Number(v.toFixed(6))
}

/**
 * Bootstrap 95% CI cho giá trị trung bình của mảng số thực `values`.
 */
export function bootstrapMeanCi95(
  values,
  { seed = DEFAULT_BOOTSTRAP_SEED, iterations = DEFAULT_BOOTSTRAP_ITERATIONS } = {},
) {
  validateBootstrapOptions(seed, iterations)
  const n = Array.isArray(values) ? values.length : 0
  if (n === 0) {
    return { n: 0, mean: null, ci95: null, seed, iterations }
  }
  let sum = 0
  for (let i = 0; i < n; i++) {
    const v = values[i]
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new RangeError(`values[${i}] không phải số hữu hạn: ${v}`)
    }
    sum += v
  }
  const mean = sum / n

  const rng = createMulberry32(seed)
  const samples = new Float64Array(iterations)
  for (let b = 0; b < iterations; b++) {
    let acc = 0
    for (let i = 0; i < n; i++) {
      acc += values[Math.floor(rng() * n)]
    }
    samples[b] = acc / n
  }
  samples.sort()
  return {
    n,
    mean: round6(mean),
    ci95: [round6(linearPercentile(samples, 0.025)), round6(linearPercentile(samples, 0.975))],
    seed,
    iterations,
  }
}

/**
 * Cluster bootstrap 95% CI cho tỉ số `Σnum_i / Σden_i` (dùng cho pass@1 hoặc WER cấp câu).
 */
export function bootstrapRatioCi95(
  items,
  { seed = DEFAULT_BOOTSTRAP_SEED, iterations = DEFAULT_BOOTSTRAP_ITERATIONS } = {},
) {
  validateBootstrapOptions(seed, iterations)
  const n = Array.isArray(items) ? items.length : 0
  if (n === 0) {
    return { n: 0, mean: null, ci95: null, seed, iterations }
  }
  let numSum = 0
  let denSum = 0
  for (let i = 0; i < n; i++) {
    const num = items[i]?.num
    const den = items[i]?.den
    if (
      typeof num !== 'number' ||
      !Number.isFinite(num) ||
      typeof den !== 'number' ||
      !Number.isFinite(den) ||
      den < 0
    ) {
      throw new RangeError(`items[${i}] không hợp lệ (num=${num}, den=${den})`)
    }
    numSum += num
    denSum += den
  }
  if (denSum <= 0) {
    return { n, mean: null, ci95: null, seed, iterations }
  }
  const mean = numSum / denSum

  const rng = createMulberry32(seed)
  const samples = new Float64Array(iterations)
  for (let b = 0; b < iterations; b++) {
    let sn = 0
    let sd = 0
    for (let i = 0; i < n; i++) {
      const pick = items[Math.floor(rng() * n)]
      sn += pick.num
      sd += pick.den
    }
    samples[b] = sd > 0 ? sn / sd : 0
  }
  samples.sort()
  return {
    n,
    mean: round6(mean),
    ci95: [round6(linearPercentile(samples, 0.025)), round6(linearPercentile(samples, 0.975))],
    seed,
    iterations,
  }
}

function summarizeTaskSlice(slice, tag, baseSeed, iterations) {
  const ratioItems = []
  const passPowK = []
  for (const item of slice) {
    const trials = item.trials ?? []
    const total = trials.length
    let passed = 0
    for (const tr of trials) {
      if (tr.dat) passed += 1
    }
    ratioItems.push({ num: passed, den: total })
    passPowK.push(total > 0 && passed === total ? 1 : 0)
  }
  return {
    n_tasks: slice.length,
    pass_at_1: bootstrapRatioCi95(ratioItems, {
      seed: deriveSeed(baseSeed, `${tag}:pass1`),
      iterations,
    }),
    pass_pow_k: bootstrapMeanCi95(passPowK, {
      seed: deriveSeed(baseSeed, `${tag}:passk`),
      iterations,
    }),
  }
}

/** Phân tích bộ 216 tác vụ (#406 / K228). */
export function analyzeTasksEval(
  rawJson,
  { label = 'tasks', seed = DEFAULT_BOOTSTRAP_SEED, iterations = DEFAULT_BOOTSTRAP_ITERATIONS } = {},
) {
  const results = Array.isArray(rawJson?.results) ? rawJson.results : []
  const bySplit = {}
  for (const sp of ['dev', 'test']) {
    const sub = results.filter((r) => r.tach === sp)
    if (sub.length > 0) {
      bySplit[sp] = summarizeTaskSlice(sub, `tasks:${label}:split:${sp}`, seed, iterations)
    }
  }
  const groupNames = [...new Set(results.map((r) => r.nhom))].sort()
  const byGroup = {}
  for (const g of groupNames) {
    byGroup[g] = summarizeTaskSlice(
      results.filter((r) => r.nhom === g),
      `tasks:${label}:group:${g}`,
      seed,
      iterations,
    )
  }
  return {
    label,
    model_path: rawJson?.meta?.model_path ?? null,
    trials_per_task: rawJson?.meta?.trials ?? null,
    overall: summarizeTaskSlice(results, `tasks:${label}:all`, seed, iterations),
    by_split: bySplit,
    by_group: byGroup,
  }
}

/** So sánh ghép cặp (paired cluster bootstrap 95% CI) giữa 2 model trên bộ 216 tác vụ. */
export function compareTasksEval(
  rawJsonA,
  rawJsonB,
  {
    labelA = 'A',
    labelB = 'B',
    seed = DEFAULT_BOOTSTRAP_SEED,
    iterations = DEFAULT_BOOTSTRAP_ITERATIONS,
  } = {},
) {
  const mapA = new Map((rawJsonA?.results ?? []).map((r) => [r.id, r]))
  const mapB = new Map((rawJsonB?.results ?? []).map((r) => [r.id, r]))
  const commonIds = [...mapA.keys()].filter((id) => mapB.has(id)).sort()

  const pairedSlice = (ids, tag) => {
    const n = ids.length
    if (n === 0) return { n_tasks: 0, delta_pass_at_1: null, delta_pass_pow_k: null }
    const rows = ids.map((id) => {
      const ta = mapA.get(id).trials ?? []
      const tb = mapB.get(id).trials ?? []
      const pa = ta.filter((t) => t.dat).length
      const pb = tb.filter((t) => t.dat).length
      return {
        na: ta.length,
        pa,
        ka: ta.length > 0 && pa === ta.length ? 1 : 0,
        nb: tb.length,
        pb,
        kb: tb.length > 0 && pb === tb.length ? 1 : 0,
      }
    })
    let sPa = 0,
      sNa = 0,
      sKa = 0,
      sPb = 0,
      sNb = 0,
      sKb = 0
    for (const r of rows) {
      sPa += r.pa
      sNa += r.na
      sKa += r.ka
      sPb += r.pb
      sNb += r.nb
      sKb += r.kb
    }
    const delta1Mean = (sNa > 0 ? sPa / sNa : 0) - (sNb > 0 ? sPb / sNb : 0)
    const deltaKMean = sKa / n - sKb / n

    const rng = createMulberry32(deriveSeed(seed, `compare:${labelA}:${labelB}:${tag}`))
    const d1 = new Float64Array(iterations)
    const dk = new Float64Array(iterations)
    for (let b = 0; b < iterations; b++) {
      let bPa = 0,
        bNa = 0,
        bKa = 0,
        bPb = 0,
        bNb = 0,
        bKb = 0
      for (let i = 0; i < n; i++) {
        const r = rows[Math.floor(rng() * n)]
        bPa += r.pa
        bNa += r.na
        bKa += r.ka
        bPb += r.pb
        bNb += r.nb
        bKb += r.kb
      }
      d1[b] = (bNa > 0 ? bPa / bNa : 0) - (bNb > 0 ? bPb / bNb : 0)
      dk[b] = bKa / n - bKb / n
    }
    d1.sort()
    dk.sort()
    return {
      n_tasks: n,
      delta_pass_at_1: {
        mean: round6(delta1Mean),
        ci95: [round6(linearPercentile(d1, 0.025)), round6(linearPercentile(d1, 0.975))],
      },
      delta_pass_pow_k: {
        mean: round6(deltaKMean),
        ci95: [round6(linearPercentile(dk, 0.025)), round6(linearPercentile(dk, 0.975))],
      },
    }
  }

  const bySplit = {}
  for (const sp of ['dev', 'test']) {
    const ids = commonIds.filter((id) => mapA.get(id).tach === sp)
    if (ids.length > 0) bySplit[sp] = pairedSlice(ids, `split:${sp}`)
  }

  return {
    label_a: labelA,
    label_b: labelB,
    overall: pairedSlice(commonIds, 'all'),
    by_split: bySplit,
  }
}

/** Phân tích bộ nhớ K50 / K272 (ablation 3 cấu hình trên dev + chốt 1 lần trên test). */
export function analyzeMemoryEval(
  rawJson,
  { seed = DEFAULT_BOOTSTRAP_SEED, iterations = DEFAULT_BOOTSTRAP_ITERATIONS } = {},
) {
  const configs = Array.isArray(rawJson?.configs) ? rawJson.configs : []
  const outConfigs = []

  const summarizeSplit = (scenarios, cfgName, splitLabel) => {
    const ans = scenarios.filter((s) => s.answerable)
    const abst = scenarios.filter((s) => !s.answerable)
    const upd = scenarios.filter((s) => s.group === 'cap_nhat_thong_tin')
    const baseTag = `mem:${cfgName}:${splitLabel}`
    return {
      n_total: scenarios.length,
      n_answerable: ans.length,
      n_abstention: abst.length,
      n_update: upd.length,
      recall_at_1: bootstrapMeanCi95(
        ans.map((s) => s.recall_at_1),
        { seed: deriveSeed(seed, `${baseTag}:r1`), iterations },
      ),
      recall_at_3: bootstrapMeanCi95(
        ans.map((s) => s.recall_at_3),
        { seed: deriveSeed(seed, `${baseTag}:r3`), iterations },
      ),
      recall_at_5: bootstrapMeanCi95(
        ans.map((s) => s.recall_at_5),
        { seed: deriveSeed(seed, `${baseTag}:r5`), iterations },
      ),
      hit_at_1: bootstrapMeanCi95(
        ans.map((s) => (s.hit_at_1 ? 1 : 0)),
        { seed: deriveSeed(seed, `${baseTag}:h1`), iterations },
      ),
      hit_at_3: bootstrapMeanCi95(
        ans.map((s) => (s.hit_at_3 ? 1 : 0)),
        { seed: deriveSeed(seed, `${baseTag}:h3`), iterations },
      ),
      hit_at_5: bootstrapMeanCi95(
        ans.map((s) => (s.hit_at_5 ? 1 : 0)),
        { seed: deriveSeed(seed, `${baseTag}:h5`), iterations },
      ),
      abstention_clean: bootstrapMeanCi95(
        abst.map((s) => (s.abstention_clean ? 1 : 0)),
        { seed: deriveSeed(seed, `${baseTag}:abst`), iterations },
      ),
      update_new_gt_old: bootstrapMeanCi95(
        upd.map((s) => (s.update_new_gt_old ? 1 : 0)),
        { seed: deriveSeed(seed, `${baseTag}:upd`), iterations },
      ),
    }
  }

  for (const cfg of configs) {
    const scenarios = Array.isArray(cfg.scenarios) ? cfg.scenarios : []
    const splits = {}
    for (const sp of ['dev', 'test']) {
      const sub = scenarios.filter((s) => s.split === sp)
      if (sub.length > 0) splits[sp] = summarizeSplit(sub, cfg.name, sp)
    }
    if (scenarios.length > 0) {
      splits.all = summarizeSplit(scenarios, cfg.name, 'all')
    }
    outConfigs.push({
      name: cfg.name,
      description: cfg.description ?? '',
      role: cfg.role ?? null,
      splits,
    })
  }

  return {
    git_commit: rawJson?.git_commit ?? null,
    host: rawJson?.host ?? null,
    embedding_model: rawJson?.embedding_model ?? null,
    selected_dev_winner: rawJson?.selected_dev_winner ?? null,
    configs: outConfigs,
  }
}

/**
 * Phân tích kết quả `wer_bench` hoặc `#346` `pipeline-wer`.
 * - Nếu có mảng chi tiết từng câu (`clips` / `utterances` / `samples_detail`): cluster bootstrap cấp câu.
 * - Nếu chỉ có tổng lỗi toàn tập (`wer-fleurs-vi.json`): gắn nhãn rõ `word_level_aggregate_fallback`
 *   và bootstrap trên vectơ `reference_words` (S+D+I lỗi / N từ).
 */
export function analyzeWerEval(
  rawJson,
  { seed = DEFAULT_BOOTSTRAP_SEED, iterations = DEFAULT_BOOTSTRAP_ITERATIONS } = {},
) {
  const entries = []

  // Dạng 1: tệp pipeline-wer đơn lẻ (từ voice_turn_replay --mode pipeline-wer) có mảng clips/utterances
  const singleClips = rawJson?.clips ?? rawJson?.utterances ?? rawJson?.samples_detail
  if (Array.isArray(singleClips) && singleClips.length > 0) {
    const pairs = singleClips.map((c) => {
      const refW = Number(c.ref_words ?? c.reference_words ?? 0)
      const edits =
        c.edits !== undefined
          ? Number(c.edits)
          : Number(c.substitutions ?? 0) + Number(c.deletions ?? 0) + Number(c.insertions ?? 0)
      return { num: edits, den: refW }
    })
    const stat = bootstrapRatioCi95(pairs, {
      seed: deriveSeed(seed, `wer:${rawJson.engine ?? 'pipeline'}`),
      iterations,
    })
    entries.push({
      engine: rawJson.engine ?? rawJson.active_engine ?? 'pipeline-wer',
      granularity: 'utterance_cluster_bootstrap',
      samples: pairs.length,
      reference_words: pairs.reduce((s, p) => s + p.den, 0),
      wer: stat,
      wer_percent: {
        mean: scalePercent(stat.mean),
        ci95: stat.ci95 ? [scalePercent(stat.ci95[0]), scalePercent(stat.ci95[1])] : null,
      },
    })
    return { dataset: rawJson?.dataset ?? null, entries }
  }

  // Dạng 2: tệp wer-fleurs-vi.json (mảng `results[]`)
  const list = Array.isArray(rawJson?.results) ? rawJson.results : []
  for (const r of list) {
    const label = r.active_engine ?? r.engine ?? 'unknown'
    const subClips = r.clips ?? r.utterances ?? r.samples_detail
    if (Array.isArray(subClips) && subClips.length > 0) {
      const pairs = subClips.map((c) => ({
        num:
          c.edits !== undefined
            ? Number(c.edits)
            : Number(c.substitutions ?? 0) + Number(c.deletions ?? 0) + Number(c.insertions ?? 0),
        den: Number(c.ref_words ?? c.reference_words ?? 0),
      }))
      const stat = bootstrapRatioCi95(pairs, {
        seed: deriveSeed(seed, `wer:${label}:utt`),
        iterations,
      })
      entries.push({
        engine: label,
        granularity: 'utterance_cluster_bootstrap',
        samples: pairs.length,
        reference_words: pairs.reduce((s, p) => s + p.den, 0),
        wer: stat,
        wer_percent: {
          mean: scalePercent(stat.mean),
          ci95: stat.ci95 ? [scalePercent(stat.ci95[0]), scalePercent(stat.ci95[1])] : null,
        },
      })
      continue
    }

    // Aggregate fallback (wer-fleurs-vi.json không lưu per-utterance; dựng đúng tổng S+D+I trên N từ tham chiếu)
    const refWords = Number(r.reference_words ?? 0)
    if (!Number.isSafeInteger(refWords) || refWords < 0 || refWords > MAX_AGGREGATE_REF_WORDS) {
      throw new RangeError(
        `reference_words ngoài miền hợp lệ [0..${MAX_AGGREGATE_REF_WORDS}] cho engine=${label}: ${r.reference_words}`,
      )
    }
    const totalEdits =
      Number(r.substitutions ?? 0) + Number(r.deletions ?? 0) + Number(r.insertions ?? 0)
    if (!Number.isFinite(totalEdits) || totalEdits < 0) {
      throw new RangeError(`tổng lỗi WER không hợp lệ cho engine=${label}: ${totalEdits}`)
    }
    // Phân bổ lỗi trên N từ tham chiếu: mỗi từ có số lỗi nguyên (0, 1, hoặc >=1 nếu totalEdits > refWords)
    const wordErrors = new Float64Array(refWords)
    const baseErr = refWords > 0 ? Math.floor(totalEdits / refWords) : 0
    const remErr = refWords > 0 ? totalEdits % refWords : 0
    for (let i = 0; i < refWords; i++) {
      wordErrors[i] = i < remErr ? baseErr + 1 : baseErr
    }
    const stat = bootstrapMeanCi95(Array.from(wordErrors), {
      seed: deriveSeed(seed, `wer:${label}:word`),
      iterations,
    })
    entries.push({
      engine: label,
      granularity: 'word_level_aggregate_fallback',
      samples: Number(r.samples ?? 0),
      reference_words: refWords,
      total_edits: totalEdits,
      wer: stat,
      wer_percent: {
        mean: scalePercent(stat.mean),
        ci95: stat.ci95 ? [scalePercent(stat.ci95[0]), scalePercent(stat.ci95[1])] : null,
      },
    })
  }

  return { dataset: rawJson?.dataset ?? null, entries }
}

function hasValidCi95(stat) {
  return Boolean(
    stat &&
      typeof stat.mean === 'number' &&
      Number.isFinite(stat.mean) &&
      Array.isArray(stat.ci95) &&
      typeof stat.ci95[0] === 'number' &&
      Number.isFinite(stat.ci95[0]) &&
      typeof stat.ci95[1] === 'number' &&
      Number.isFinite(stat.ci95[1]),
  )
}

function fmtPct(stat) {
  if (!hasValidCi95(stat)) return '—'
  return `${(stat.mean * 100).toFixed(2)}% [${(stat.ci95[0] * 100).toFixed(2)}%, ${(stat.ci95[1] * 100).toFixed(2)}%]`
}

function fmtPp(stat) {
  if (!hasValidCi95(stat)) return '—'
  const sign = stat.mean >= 0 ? '+' : ''
  return `${sign}${(stat.mean * 100).toFixed(2)} pp [${(stat.ci95[0] * 100).toFixed(2)}, ${(stat.ci95[1] * 100).toFixed(2)}]`
}

/** Xuất bảng Markdown tất định (không chứa dấu thời gian biến thiên để 2 lần chạy khớp từng byte). */
export function renderMarkdownSummary(report) {
  const lines = []
  lines.push(`# Tổng hợp khoảng tin cậy bootstrap 95% (seed=${report.seed}, B=${report.iterations})`)
  lines.push('')

  if (report.tasks && report.tasks.length > 0) {
    lines.push('## 1. Bộ 216 tác vụ (#406 / K228)')
    lines.push('')
    lines.push('| Model | Tập | n | pass@1 (95% CI) | pass^k (95% CI) |')
    lines.push('|---|---|---:|---|---|')
    for (const t of report.tasks) {
      lines.push(`| \`${t.label}\` | all | ${t.overall.n_tasks} | ${fmtPct(t.overall.pass_at_1)} | ${fmtPct(t.overall.pass_pow_k)} |`)
      for (const sp of ['dev', 'test']) {
        if (t.by_split[sp]) {
          lines.push(`| \`${t.label}\` | ${sp} | ${t.by_split[sp].n_tasks} | ${fmtPct(t.by_split[sp].pass_at_1)} | ${fmtPct(t.by_split[sp].pass_pow_k)} |`)
        }
      }
    }
    if (report.task_comparisons && report.task_comparisons.length > 0) {
      lines.push('')
      lines.push('| So sánh ghép cặp (A − B) | Tập | n | Δ pass@1 (95% CI) | Δ pass^k (95% CI) |')
      lines.push('|---|---|---:|---|---|')
      for (const c of report.task_comparisons) {
        lines.push(`| \`${c.label_a}\` − \`${c.label_b}\` | all | ${c.overall.n_tasks} | ${fmtPp(c.overall.delta_pass_at_1)} | ${fmtPp(c.overall.delta_pass_pow_k)} |`)
        for (const sp of ['dev', 'test']) {
          if (c.by_split[sp]) {
            lines.push(`| \`${c.label_a}\` − \`${c.label_b}\` | ${sp} | ${c.by_split[sp].n_tasks} | ${fmtPp(c.by_split[sp].delta_pass_at_1)} | ${fmtPp(c.by_split[sp].delta_pass_pow_k)} |`)
          }
        }
      }
    }
    lines.push('')
  }

  if (report.memory) {
    lines.push('## 2. Bộ nhớ K50 / K272 (`data/eval/memory_vi.json`, `dev`/`test`)')
    lines.push('')
    lines.push('| Cấu hình | Tập | n (ans/abst) | Recall@1 (95% CI) | Recall@3 (95% CI) | Hit@3 (95% CI) | Chặn từ chối (95% CI) | Bản mới > cũ (95% CI) |')
    lines.push('|---|---|---:|---|---|---|---|---|')
    for (const cfg of report.memory.configs) {
      for (const sp of ['dev', 'test']) {
        const s = cfg.splits[sp]
        if (!s) continue
        lines.push(
          `| \`${cfg.name}\` | ${sp} | ${s.n_total} (${s.n_answerable}/${s.n_abstention}) | ${fmtPct(s.recall_at_1)} | ${fmtPct(s.recall_at_3)} | ${fmtPct(s.hit_at_3)} | ${fmtPct(s.abstention_clean)} | ${fmtPct(s.update_new_gt_old)} |`,
        )
      }
    }
    lines.push('')
  }

  if (report.wer && report.wer.length > 0) {
    lines.push('## 3. `wer_bench` / `pipeline-wer`')
    lines.push('')
    lines.push('| Bộ / Engine | Cấp lấy mẫu | Câu | Từ tham chiếu | WER (95% CI) |')
    lines.push('|---|---|---:|---:|---|')
    for (const w of report.wer) {
      for (const e of w.entries) {
        const ci = hasValidCi95(e.wer_percent)
          ? `${e.wer_percent.mean.toFixed(2)}% [${e.wer_percent.ci95[0].toFixed(2)}%, ${e.wer_percent.ci95[1].toFixed(2)}%]`
          : '—'
        lines.push(`| \`${e.engine}\` | \`${e.granularity}\` | ${e.samples} | ${e.reference_words} | ${ci} |`)
      }
    }
    lines.push('')
  }

  return `${lines.join('\n')}\n`
}

function parseStrictIntArg(raw, flag) {
  const trimmed = String(raw).trim()
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`Giá trị cho ${flag} phải là số nguyên hợp lệ: ${raw}`)
  }
  const n = Number(trimmed)
  if (!Number.isSafeInteger(n)) {
    throw new Error(`Giá trị cho ${flag} vượt miền số nguyên an toàn: ${raw}`)
  }
  return n
}

export function parseCliArgs(argv) {
  const opts = {
    seed: DEFAULT_BOOTSTRAP_SEED,
    iterations: DEFAULT_BOOTSTRAP_ITERATIONS,
    tasks: [],
    compareTasks: [],
    memory: null,
    wer: [],
    jsonOut: null,
    mdOut: null,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const nextValue = (flag) => {
      if (i + 1 >= argv.length) {
        throw new Error(`Thiếu giá trị sau cờ ${flag}`)
      }
      const val = argv[++i]
      if (typeof val !== 'string' || val.length === 0 || val.startsWith('--')) {
        throw new Error(`Thiếu giá trị hợp lệ sau cờ ${flag} (nhận ${JSON.stringify(val)})`)
      }
      return val
    }
    if (a === '--seed') opts.seed = parseStrictIntArg(nextValue('--seed'), '--seed')
    else if (a === '--iterations') {
      opts.iterations = parseStrictIntArg(nextValue('--iterations'), '--iterations')
    } else if (a === '--tasks') opts.tasks.push(nextValue('--tasks'))
    else if (a === '--compare-tasks') opts.compareTasks.push(nextValue('--compare-tasks'))
    else if (a === '--memory') opts.memory = nextValue('--memory')
    else if (a === '--wer') opts.wer.push(nextValue('--wer'))
    else if (a === '--json-out') opts.jsonOut = nextValue('--json-out')
    else if (a === '--md-out') opts.mdOut = nextValue('--md-out')
    else throw new Error(`Tham số không hợp lệ: ${a}`)
  }
  validateBootstrapOptions(opts.seed, opts.iterations)
  return opts
}

function parseLabeledSpec(spec) {
  const idx = spec.indexOf('=')
  if (idx > 0 && !spec.slice(0, idx).includes('/') && !spec.slice(0, idx).includes('\\')) {
    return { label: spec.slice(0, idx), filePath: spec.slice(idx + 1) }
  }
  return { label: path.basename(spec, path.extname(spec)), filePath: spec }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2))
  const report = {
    schema_version: 1,
    seed: opts.seed,
    iterations: opts.iterations,
    tasks: [],
    task_comparisons: [],
    memory: null,
    wer: [],
  }

  const rawTasksByLabel = new Map()
  for (const spec of opts.tasks) {
    const { label, filePath } = parseLabeledSpec(spec)
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    rawTasksByLabel.set(label, raw)
    report.tasks.push(
      analyzeTasksEval(raw, { label, seed: opts.seed, iterations: opts.iterations }),
    )
  }
  for (const pair of opts.compareTasks) {
    const [la, lb] = pair.split(',')
    if (!rawTasksByLabel.has(la) || !rawTasksByLabel.has(lb)) {
      throw new Error(`Không tìm thấy nhãn --compare-tasks ${pair}`)
    }
    report.task_comparisons.push(
      compareTasksEval(rawTasksByLabel.get(la), rawTasksByLabel.get(lb), {
        labelA: la,
        labelB: lb,
        seed: opts.seed,
        iterations: opts.iterations,
      }),
    )
  }
  if (opts.memory) {
    const rawMem = JSON.parse(fs.readFileSync(opts.memory, 'utf8'))
    report.memory = analyzeMemoryEval(rawMem, { seed: opts.seed, iterations: opts.iterations })
  }
  for (const wPath of opts.wer) {
    const rawWer = JSON.parse(fs.readFileSync(wPath, 'utf8'))
    report.wer.push(analyzeWerEval(rawWer, { seed: opts.seed, iterations: opts.iterations }))
  }

  const jsonText = `${JSON.stringify(report, null, 2)}\n`
  const mdText = renderMarkdownSummary(report)

  if (opts.jsonOut) {
    fs.mkdirSync(path.dirname(path.resolve(opts.jsonOut)), { recursive: true })
    fs.writeFileSync(opts.jsonOut, jsonText, 'utf8')
  }
  if (opts.mdOut) {
    fs.mkdirSync(path.dirname(path.resolve(opts.mdOut)), { recursive: true })
    fs.writeFileSync(opts.mdOut, mdText, 'utf8')
  }
  if (!opts.jsonOut && !opts.mdOut) {
    process.stdout.write(mdText)
  }
}
