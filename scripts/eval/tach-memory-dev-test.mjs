#!/usr/bin/env node
// Tách tất định bộ đo bộ nhớ `data/eval/memory_vi.json` thành hai tập `dev` và `test` (K272 / R8-16).
//
// Cách tách (phân tầng theo 5 nhóm LongMemEval):
// - Với mỗi nhóm, tính khoá `sha256("<seed>:<id>")` cho từng kịch bản rồi xếp tăng dần theo khoá.
// - `round(so_kich_ban_nhom * test_ratio)` kịch bản đầu tiên thuộc `test`, phần còn lại thuộc `dev`.
// - Với 5 nhóm × 12 kịch bản và `test_ratio = 0.3333`, mỗi nhóm có đúng 8 `dev` + 4 `test`
//   (tổng 40 `dev` / 20 `test`, 0 trùng ID, 0 trùng câu hỏi giữa hai tập).
//
// Cách dùng:
//   node scripts/eval/tach-memory-dev-test.mjs           # ghi split_config và trường "split" vào data/eval/memory_vi.json
//   node scripts/eval/tach-memory-dev-test.mjs --check   # kiểm tính nhất quán & 0 rò rỉ (thoát 1 nếu lệch)

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const MEMORY_SPLIT_SEED = 20261215
export const MEMORY_TEST_RATIO = 0.3333
export const MEMORY_SPLIT_METHOD =
  'phân tầng theo nhóm: xếp kịch bản trong nhóm theo sha256("<seed>:<id>") tăng dần, round(n × test_ratio) kịch bản đầu là test, còn lại là dev'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const MEMORY_DATASET_PATH = path.resolve(HERE, '../../data/eval/memory_vi.json')

function splitKey(seed, id) {
  return createHash('sha256').update(`${seed}:${id}`).digest('hex')
}

/** Chuẩn hoá câu hỏi (NFC, chữ thường, bỏ dấu câu, gộp khoảng trắng) để bắt trùng câu hỏi. */
export function normalizeQuery(query) {
  return String(query ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/**
 * Tính ánh xạ `id -> 'dev' | 'test'` phân tầng theo nhóm một cách tất định.
 * @param {Array<{id: string, group: string}>} scenarios
 * @param {{seed?: number, test_ratio?: number}} config
 * @returns {Map<string, 'dev' | 'test'>}
 */
export function computeMemorySplit(
  scenarios,
  { seed = MEMORY_SPLIT_SEED, test_ratio: testRatio = MEMORY_TEST_RATIO } = {},
) {
  const byGroup = new Map()
  for (const sc of scenarios) {
    if (!byGroup.has(sc.group)) byGroup.set(sc.group, [])
    byGroup.get(sc.group).push(sc.id)
  }
  const result = new Map()
  for (const ids of byGroup.values()) {
    const sorted = [...ids].sort((a, b) => {
      const ka = splitKey(seed, a)
      const kb = splitKey(seed, b)
      return ka < kb ? -1 : ka > kb ? 1 : a < b ? -1 : 1
    })
    const testCount = Math.round(sorted.length * testRatio)
    sorted.forEach((id, i) => result.set(id, i < testCount ? 'test' : 'dev'))
  }
  return result
}

/**
 * Gắn `split_config` và trường `split` vào từng kịch bản của `memory_vi.json` (không sửa bản gốc).
 * @param {object} dataset
 * @returns {object}
 */
export function applyMemorySplit(dataset) {
  const splitConfig = dataset.split_config ?? {
    seed: MEMORY_SPLIT_SEED,
    test_ratio: MEMORY_TEST_RATIO,
    method: MEMORY_SPLIT_METHOD,
  }
  const assignment = computeMemorySplit(dataset.scenarios, splitConfig)
  const out = {}
  for (const [k, v] of Object.entries(dataset)) {
    if (k === 'scenarios') continue
    out[k] = v
    if (k === 'owner_id' && !('split_config' in dataset)) {
      out.split_config = splitConfig
    }
  }
  out.scenarios = dataset.scenarios.map((sc) => {
    const next = {}
    for (const [k, v] of Object.entries(sc)) {
      if (k === 'split') continue
      next[k] = v
      if (k === 'group') {
        next.split = assignment.get(sc.id)
      }
    }
    if (!('split' in next)) next.split = assignment.get(sc.id)
    return next
  })
  return out
}

/**
 * Kiểm bất biến không rò rỉ giữa `dev` và `test`:
 * - 0 trùng ID toàn bộ & giữa hai tập;
 * - 0 trùng câu hỏi đã chuẩn hoá toàn bộ & giữa hai tập;
 * - mọi kịch bản đều có `split` thuộc `{'dev', 'test'}` và mọi nhóm xuất hiện ở cả hai tập.
 */
export function validateMemorySplitInvariants(dataset) {
  const errors = []
  if (!Array.isArray(dataset?.scenarios) || dataset.scenarios.length === 0) {
    return { ok: false, errors: ['Thiếu mảng scenarios hợp lệ.'], summary: null }
  }

  const allIds = new Set()
  const devIds = new Set()
  const testIds = new Set()
  const allQueries = new Map()
  const devQueries = new Map()
  const testQueries = new Map()
  const groupCounts = {}

  for (const sc of dataset.scenarios) {
    const id = String(sc.id ?? '').trim()
    const split = sc.split
    const group = String(sc.group ?? '').trim()
    const normQ = normalizeQuery(sc.query)

    if (!id) {
      errors.push('Có kịch bản rỗng trường id.')
      continue
    }
    if (split !== 'dev' && split !== 'test') {
      errors.push(`Kịch bản ${id} có trường split không hợp lệ: ${JSON.stringify(split)}`)
      continue
    }
    if (!normQ) {
      errors.push(`Kịch bản ${id} có câu hỏi rỗng.`)
      continue
    }

    if (allIds.has(id)) {
      errors.push(`Trùng ID kịch bản: ${id}`)
    }
    allIds.add(id)

    if (split === 'dev') {
      if (testIds.has(id)) errors.push(`ID ${id} xuất hiện ở cả dev và test`)
      devIds.add(id)
    } else {
      if (devIds.has(id)) errors.push(`ID ${id} xuất hiện ở cả dev và test`)
      testIds.add(id)
    }

    if (allQueries.has(normQ)) {
      const prev = allQueries.get(normQ)
      errors.push(
        `Trùng câu hỏi sau chuẩn hoá giữa ${prev.id} (${prev.split}) và ${id} (${split}): "${sc.query}"`,
      )
    } else {
      allQueries.set(normQ, { id, split })
    }

    if (split === 'dev') {
      if (testQueries.has(normQ)) {
        errors.push(`Câu hỏi của ${id} (dev) trùng với ${testQueries.get(normQ)} (test)`)
      }
      devQueries.set(normQ, id)
    } else {
      if (devQueries.has(normQ)) {
        errors.push(`Câu hỏi của ${id} (test) trùng với ${devQueries.get(normQ)} (dev)`)
      }
      testQueries.set(normQ, id)
    }

    groupCounts[group] ??= { dev: 0, test: 0 }
    groupCounts[group][split] += 1
  }

  for (const [group, counts] of Object.entries(groupCounts)) {
    if (counts.dev === 0 || counts.test === 0) {
      errors.push(`Nhóm "${group}" thiếu mẫu ở dev (${counts.dev}) hoặc test (${counts.test})`)
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: {
      total: dataset.scenarios.length,
      dev: devIds.size,
      test: testIds.size,
      groups: groupCounts,
    },
  }
}

export function normalizeLf(text) {
  return text.replace(/\r\n/g, '\n')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const checkOnly = process.argv.includes('--check')
  const raw = fs.readFileSync(MEMORY_DATASET_PATH, 'utf8')
  const parsed = JSON.parse(raw)
  const updated = applyMemorySplit(parsed)
  const serialized = `${JSON.stringify(updated, null, 2)}\n`

  const validation = validateMemorySplitInvariants(updated)
  if (!validation.ok) {
    for (const err of validation.errors) console.error(`LỖI: ${err}`)
    process.exit(1)
  }

  for (const [g, c] of Object.entries(validation.summary.groups)) {
    console.log(`${g}: dev=${c.dev} test=${c.test}`)
  }
  console.log(`Tổng: total=${validation.summary.total} dev=${validation.summary.dev} test=${validation.summary.test}`)

  if (checkOnly) {
    if (normalizeLf(raw) !== normalizeLf(serialized)) {
      console.error('LỆCH: data/eval/memory_vi.json không khớp kết quả tách tất định — chạy lại không có --check.')
      process.exit(1)
    }
    const existingCheck = validateMemorySplitInvariants(parsed)
    if (!existingCheck.ok) {
      for (const err of existingCheck.errors) console.error(`LỖI: ${err}`)
      process.exit(1)
    }
    console.log('KHỚP: data/eval/memory_vi.json đạt chuẩn tách dev/test tất định, 0 trùng ID, 0 trùng câu hỏi.')
  } else if (normalizeLf(raw) === normalizeLf(serialized)) {
    console.log('Không đổi gì.')
  } else {
    const out = raw.includes('\r\n') ? serialized.replace(/\n/g, '\r\n') : serialized
    fs.writeFileSync(MEMORY_DATASET_PATH, out, 'utf8')
    console.log('Đã ghi split_config và trường "split" vào data/eval/memory_vi.json.')
  }
}
