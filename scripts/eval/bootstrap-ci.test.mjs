import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_BOOTSTRAP_ITERATIONS,
  DEFAULT_BOOTSTRAP_SEED,
  analyzeMemoryEval,
  analyzeTasksEval,
  analyzeWerEval,
  bootstrapMeanCi95,
  bootstrapRatioCi95,
  compareTasksEval,
  parseCliArgs,
  renderMarkdownSummary,
} from './bootstrap-ci.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '../..')
const SCRIPT_PATH = path.join(HERE, 'bootstrap-ci.mjs')

describe('K272 (R8-16) — scripts/eval/bootstrap-ci.mjs tất định 10.000 mẫu', () => {
  it('bootstrapMeanCi95 và bootstrapRatioCi95 có 10.000 mẫu mặc định, biên hợp lý và lặp lại từng chữ số', () => {
    const vals = [1, 1, 1, 1, 1, 1, 1, 1, 0, 0] // mean = 0.8
    const r1 = bootstrapMeanCi95(vals)
    const r2 = bootstrapMeanCi95(vals)
    assert.equal(r1.iterations, DEFAULT_BOOTSTRAP_ITERATIONS)
    assert.equal(r1.seed, DEFAULT_BOOTSTRAP_SEED)
    assert.equal(r1.mean, 0.8)
    assert.ok(r1.ci95[0] > 0.4 && r1.ci95[0] <= 0.8)
    assert.ok(r1.ci95[1] >= 0.8 && r1.ci95[1] <= 1.0)
    assert.deepEqual(r1, r2)

    // Đổi seed làm thay đổi biên nhỏ (hoặc đối chứng dữ liệu hằng số cho biên bằng nhau)
    const constRes = bootstrapMeanCi95([0.75, 0.75, 0.75, 0.75])
    assert.equal(constRes.mean, 0.75)
    assert.deepEqual(constRes.ci95, [0.75, 0.75])

    const ratio1 = bootstrapRatioCi95([
      { num: 1, den: 10 },
      { num: 2, den: 10 },
      { num: 0, den: 10 },
      { num: 1, den: 10 },
    ])
    const ratio2 = bootstrapRatioCi95([
      { num: 1, den: 10 },
      { num: 2, den: 10 },
      { num: 0, den: 10 },
      { num: 1, den: 10 },
    ])
    assert.equal(ratio1.mean, 0.1)
    assert.deepEqual(ratio1, ratio2)
  })

  it('phân tích được cả 3 họ eval (216 việc, K50 bộ nhớ, wer_bench) và chạy CLI 2 lần trùng khớp từng byte', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-k272-ci-'))
    try {
      const tasksA = {
        meta: { model_path: 'model-a.gguf', trials: 2 },
        results: [
          { id: 't1', nhom: 'g1', tach: 'dev', trials: [{ dat: true }, { dat: true }] },
          { id: 't2', nhom: 'g1', tach: 'dev', trials: [{ dat: true }, { dat: false }] },
          { id: 't3', nhom: 'g2', tach: 'test', trials: [{ dat: true }, { dat: true }] },
          { id: 't4', nhom: 'g2', tach: 'test', trials: [{ dat: false }, { dat: false }] },
        ],
      }
      const tasksB = {
        meta: { model_path: 'model-b.gguf', trials: 2 },
        results: [
          { id: 't1', nhom: 'g1', tach: 'dev', trials: [{ dat: true }, { dat: false }] },
          { id: 't2', nhom: 'g1', tach: 'dev', trials: [{ dat: false }, { dat: false }] },
          { id: 't3', nhom: 'g2', tach: 'test', trials: [{ dat: true }, { dat: false }] },
          { id: 't4', nhom: 'g2', tach: 'test', trials: [{ dat: false }, { dat: false }] },
        ],
      }
      const memRaw = {
        git_commit: 'deadbeef',
        host: 'mac-test',
        embedding_model: 'e5-small',
        selected_dev_winner: 'hybrid_gate_bitemporal',
        configs: [
          {
            name: 'hybrid_gate_bitemporal',
            scenarios: [
              {
                id: 'IE-01',
                group: 'trich_thong_tin',
                split: 'dev',
                answerable: true,
                recall_at_1: 1,
                recall_at_3: 1,
                recall_at_5: 1,
                hit_at_1: true,
                hit_at_3: true,
                hit_at_5: true,
                abstention_clean: false,
                update_new_gt_old: false,
              },
              {
                id: 'AB-01',
                group: 'tu_choi_khong_biet',
                split: 'dev',
                answerable: false,
                recall_at_1: 0,
                recall_at_3: 0,
                recall_at_5: 0,
                hit_at_1: false,
                hit_at_3: false,
                hit_at_5: false,
                abstention_clean: true,
                update_new_gt_old: false,
              },
              {
                id: 'UP-01',
                group: 'cap_nhat_thong_tin',
                split: 'test',
                answerable: true,
                recall_at_1: 1,
                recall_at_3: 1,
                recall_at_5: 1,
                hit_at_1: true,
                hit_at_3: true,
                hit_at_5: true,
                abstention_clean: false,
                update_new_gt_old: true,
              },
            ],
          },
        ],
      }
      const werUtterance = {
        dataset: 'pipeline-wer-test',
        engine: 'Parakeet-vi-M2',
        clips: [
          { ref_words: 10, substitutions: 1, deletions: 0, insertions: 0 },
          { ref_words: 20, substitutions: 2, deletions: 1, insertions: 0 },
          { ref_words: 10, substitutions: 0, deletions: 0, insertions: 1 },
        ],
      }

      // Kiểm trực tiếp các hàm phân tích
      const aRes = analyzeTasksEval(tasksA, { label: 'A', iterations: 1000 })
      assert.equal(aRes.overall.pass_at_1.mean, 0.625)
      assert.equal(aRes.overall.pass_pow_k.mean, 0.5)

      const cmp = compareTasksEval(tasksA, tasksB, { labelA: 'A', labelB: 'B', iterations: 1000 })
      assert.ok(cmp.overall.delta_pass_at_1.mean > 0)

      const memRes = analyzeMemoryEval(memRaw, { iterations: 1000 })
      assert.equal(memRes.configs[0].splits.dev.abstention_clean.mean, 1)
      assert.equal(memRes.configs[0].splits.test.update_new_gt_old.mean, 1)

      const werUttRes = analyzeWerEval(werUtterance, { iterations: 1000 })
      assert.equal(werUttRes.entries[0].granularity, 'utterance_cluster_bootstrap')
      assert.equal(werUttRes.entries[0].wer_percent.mean, 12.5)

      // Kiểm tệp wer-fleurs-vi.json thật trong repo
      const realWerPath = path.join(REPO_ROOT, 'docs/99-luu-tru/bao-cao-lich-su/wer-fleurs-vi.json')
      const realWerRes = analyzeWerEval(JSON.parse(fs.readFileSync(realWerPath, 'utf8')), {
        iterations: 1000,
      })
      assert.equal(realWerRes.entries.length, 2)
      assert.equal(realWerRes.entries[0].granularity, 'word_level_aggregate_fallback')
      assert.ok(Math.abs(realWerRes.entries[1].wer_percent.mean - 12.003968) < 1e-4)

      // Kiểm CLI chạy 2 lần liên tiếp ra đúng từng byte (JSON & Markdown)
      const pA = path.join(tmpDir, 'a.json')
      const pB = path.join(tmpDir, 'b.json')
      const pMem = path.join(tmpDir, 'mem.json')
      fs.writeFileSync(pA, JSON.stringify(tasksA))
      fs.writeFileSync(pB, JSON.stringify(tasksB))
      fs.writeFileSync(pMem, JSON.stringify(memRaw))

      const j1 = path.join(tmpDir, 'run1.json')
      const m1 = path.join(tmpDir, 'run1.md')
      const j2 = path.join(tmpDir, 'run2.json')
      const m2 = path.join(tmpDir, 'run2.md')

      const baseArgs = [
        SCRIPT_PATH,
        '--seed',
        '20261215',
        '--iterations',
        '2000',
        '--tasks',
        `A=${pA}`,
        '--tasks',
        `B=${pB}`,
        '--compare-tasks',
        'A,B',
        '--memory',
        pMem,
        '--wer',
        realWerPath,
      ]
      execFileSync(process.execPath, [...baseArgs, '--json-out', j1, '--md-out', m1])
      execFileSync(process.execPath, [...baseArgs, '--json-out', j2, '--md-out', m2])

      assert.equal(fs.readFileSync(j1, 'utf8'), fs.readFileSync(j2, 'utf8'))
      assert.equal(fs.readFileSync(m1, 'utf8'), fs.readFileSync(m2, 'utf8'))

      const md = renderMarkdownSummary(JSON.parse(fs.readFileSync(j1, 'utf8')))
      assert.ok(md.includes('Bộ 216 tác vụ'))
      assert.ok(md.includes('Bộ nhớ K50 / K272'))
      assert.ok(md.includes('wer_bench'))
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('LD35-01: parseCliArgs từ chối cờ cụt, giá trị là cờ khác, NaN và ngoài miền iterations/seed', () => {
    assert.throws(() => parseCliArgs(['--seed']), /--seed|thiếu|hợp lệ/i)
    assert.throws(() => parseCliArgs(['--iterations']), /--iterations|thiếu|hợp lệ/i)
    assert.throws(() => parseCliArgs(['--wer']), /--wer|thiếu|hợp lệ/i)
    assert.throws(() => parseCliArgs(['--wer', '--json-out', 'out.json']), /--wer|thiếu|hợp lệ/i)
    assert.throws(() => parseCliArgs(['--iterations', 'abc']), /iterations|nguyên|hợp lệ/i)
    assert.throws(() => parseCliArgs(['--iterations', '10abc']), /iterations|nguyên|hợp lệ/i)
    assert.throws(() => parseCliArgs(['--iterations', '0']), /iterations|miền|>= 1|hợp lệ/i)
    assert.throws(() => parseCliArgs(['--iterations', '-5']), /iterations|miền|hợp lệ/i)
    assert.throws(() => parseCliArgs(['--iterations', '999999999']), /iterations|trần|miền|hợp lệ/i)
    assert.throws(() => parseCliArgs(['--seed', 'abc']), /seed|nguyên|hợp lệ/i)
    assert.throws(() => parseCliArgs(['--seed', '12.5']), /seed|nguyên|hợp lệ/i)
  })

  it('LD35-01: kiểm miền iterations, seed, refWords và giá trị không hữu hạn trong bootstrap/analyzeWerEval', () => {
    assert.throws(() => bootstrapMeanCi95([1, 2], { iterations: 0 }), /iterations/i)
    assert.throws(() => bootstrapMeanCi95([1, 2], { iterations: Number.NaN }), /iterations/i)
    assert.throws(() => bootstrapMeanCi95([1, 2], { seed: Number.NaN }), /seed/i)
    assert.throws(() => bootstrapMeanCi95([1, undefined]), /hữu hạn|số|values/i)
    assert.throws(() => bootstrapRatioCi95([{ num: 1, den: 2 }], { iterations: 0 }), /iterations/i)
    assert.throws(
      () =>
        analyzeWerEval({
          results: [{ engine: 'bad-neg', reference_words: -5, substitutions: 0, deletions: 0, insertions: 0 }],
        }),
      /reference_words|refWords/i,
    )
    assert.throws(
      () =>
        analyzeWerEval({
          results: [{ engine: 'bad-huge', reference_words: 50_000_000, substitutions: 1, deletions: 0, insertions: 0 }],
        }),
      /reference_words|refWords/i,
    )
  })

  it('LD35-02: tập 0 từ tham chiếu phải ra WER = null (không ra 0.00%) và renderMarkdownSummary không ném TypeError', () => {
    const aggZero = analyzeWerEval(
      {
        results: [
          {
            engine: 'empty-agg',
            samples: 0,
            reference_words: 0,
            substitutions: 0,
            deletions: 0,
            insertions: 0,
          },
        ],
      },
      { iterations: 200 },
    )
    assert.equal(aggZero.entries[0].wer.mean, null)
    assert.equal(aggZero.entries[0].wer.ci95, null)
    assert.equal(aggZero.entries[0].wer_percent.mean, null)
    assert.equal(aggZero.entries[0].wer_percent.ci95, null)

    const uttZero = analyzeWerEval(
      {
        engine: 'empty-utt',
        clips: [{ ref_words: 0, substitutions: 0, deletions: 0, insertions: 0 }],
      },
      { iterations: 200 },
    )
    assert.equal(uttZero.entries[0].wer.mean, null)
    assert.equal(uttZero.entries[0].wer_percent.mean, null)
    assert.equal(uttZero.entries[0].wer_percent.ci95, null)

    const md = renderMarkdownSummary({
      seed: DEFAULT_BOOTSTRAP_SEED,
      iterations: 200,
      tasks: [],
      task_comparisons: [],
      memory: null,
      wer: [aggZero, uttZero],
    })
    assert.ok(md.includes('| `empty-agg` |'))
    assert.ok(md.includes('| — |'))
    assert.ok(!md.includes('0.00%'))
  })
})
