import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  MEMORY_DATASET_PATH,
  MEMORY_SPLIT_SEED,
  MEMORY_TEST_RATIO,
  applyMemorySplit,
  computeMemorySplit,
  normalizeLf,
  normalizeQuery,
  validateMemorySplitInvariants,
} from './tach-memory-dev-test.mjs'

describe('K272 (R8-16) — tách dev/test cho data/eval/memory_vi.json và bất biến 0 rò rỉ', () => {
  it('data/eval/memory_vi.json tách tất định 40 dev / 20 test đều trên cả 5 nhóm, 0 trùng ID và 0 trùng câu hỏi', () => {
    const raw = fs.readFileSync(MEMORY_DATASET_PATH, 'utf8')
    const dataset = JSON.parse(raw)

    assert.equal(dataset.split_config?.seed, MEMORY_SPLIT_SEED)
    assert.equal(dataset.split_config?.test_ratio, MEMORY_TEST_RATIO)

    const validation = validateMemorySplitInvariants(dataset)
    assert.equal(validation.ok, true, validation.errors.join('\n'))
    assert.equal(validation.summary.total, 60)
    assert.equal(validation.summary.dev, 40)
    assert.equal(validation.summary.test, 20)

    for (const [group, counts] of Object.entries(validation.summary.groups)) {
      assert.equal(counts.dev, 8, `Nhóm ${group} phải có 8 kịch bản dev`)
      assert.equal(counts.test, 4, `Nhóm ${group} phải có 4 kịch bản test`)
    }

    // Kiểm tra trùng khớp tuyệt đối với hàm tách tất định (idempotent)
    const regenerated = `${JSON.stringify(applyMemorySplit(dataset), null, 2)}\n`
    assert.equal(normalizeLf(raw), normalizeLf(regenerated))

    // Chạy computeMemorySplit hai lần ra đúng cùng ánh xạ
    const m1 = computeMemorySplit(dataset.scenarios, dataset.split_config)
    const m2 = computeMemorySplit(dataset.scenarios, dataset.split_config)
    assert.deepEqual([...m1.entries()], [...m2.entries()])
  })

  it('kiểm trực tiếp tập giao dev ∩ test rỗng trên cả ID lẫn câu hỏi đã chuẩn hoá', () => {
    const dataset = JSON.parse(fs.readFileSync(MEMORY_DATASET_PATH, 'utf8'))
    const dev = dataset.scenarios.filter((s) => s.split === 'dev')
    const test = dataset.scenarios.filter((s) => s.split === 'test')

    const devIds = new Set(dev.map((s) => s.id))
    const testIds = new Set(test.map((s) => s.id))
    const idOverlap = [...devIds].filter((id) => testIds.has(id))
    assert.deepEqual(idOverlap, [], 'Không được trùng ID giữa dev và test')

    const devQueries = new Set(dev.map((s) => normalizeQuery(s.query)))
    const testQueries = new Set(test.map((s) => normalizeQuery(s.query)))
    const queryOverlap = [...devQueries].filter((q) => testQueries.has(q))
    assert.deepEqual(queryOverlap, [], 'Không được trùng câu hỏi giữa dev và test')
  })

  it('đối chứng âm (NC): phát hiện ngay trùng ID hoặc trùng câu hỏi khác dấu câu/chữ hoa giữa dev và test', () => {
    const base = JSON.parse(fs.readFileSync(MEMORY_DATASET_PATH, 'utf8'))

    // 1. Tiêm trùng ID giữa dev và test
    const dupId = structuredClone(base)
    const firstDev = dupId.scenarios.find((s) => s.split === 'dev')
    const firstTest = dupId.scenarios.find((s) => s.split === 'test')
    firstTest.id = firstDev.id
    const resId = validateMemorySplitInvariants(dupId)
    assert.equal(resId.ok, false)
    assert.ok(resId.errors.some((e) => e.includes('Trùng ID')))

    // 2. Tiêm trùng câu hỏi khác chữ hoa và dấu hỏi giữa dev và test
    const dupQuery = structuredClone(base)
    const d1 = dupQuery.scenarios.find((s) => s.split === 'dev')
    const t1 = dupQuery.scenarios.find((s) => s.split === 'test')
    t1.query = `  ${d1.query.toUpperCase().replace(/\?/g, '!!!')}  `
    const resQ = validateMemorySplitInvariants(dupQuery)
    assert.equal(resQ.ok, false)
    assert.ok(resQ.errors.some((e) => e.includes('Trùng câu hỏi')))
  })
})
