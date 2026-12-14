#!/usr/bin/env node
/**
 * LIVA Intelligent Assistant — Genuine End-to-End WebSocket Gateway Test Runner
 *
 * Runs a REAL end-to-end test suite against a live spawned LIVA native core binary
 * over actual TCP WebSocket connections.
 *
 * Scope:
 * - Section 1: Protocol Framing & Correlation (event vs IPC, req_id, malformed JSON, oversized frames, unknown commands)
 * - Section 2: Authorization Boundary & Origin Checking (Origin allowlist, query principal spoofing, command allowlists)
 * - Section 3: Reachable Core Commands Contract (ping, status, llm:health_check real field shapes & types)
 * - Section 4: chat:completion Protocol & Streaming (payload validation, model absent handling, IPC streaming)
 * - Section 5: Voice Pipeline Lifecycle (voice:stt_*, voice:tts_* lifecycle & absent model handling)
 * - Section 6: Concurrency & Connection Isolation (5 parallel client connections, interleaved commands, selective close)
 * - Section 7: Architectural Boundary Audit & Feature Mapping (Explicit F1-F15 allowlist mapping and Rust test pointers)
 *
 * ⚠️ VÌ SAO KHÔNG CÓ SECTION 8 Ở ĐÂY — gỡ ra 17/08/2026, đừng thêm lại.
 *
 * `scripts/e2e/08-real-world-scenarios.mjs` từng được nối vào đây và đóng góp 5
 * assertion, nâng tổng lên 41. Nhưng nó KHÔNG mở socket, KHÔNG spawn binary,
 * KHÔNG mở database — nó dựng object literal trong JavaScript rồi assert lại
 * chính thứ vừa gõ. Ví dụ nguyên văn (`08-real-world-scenarios.mjs:104-106`):
 *
 *     const auditRecord = { …, committed_to_wal: true };
 *     trace.assert('Audit Ledger WAL Persistence', auditRecord.committed_to_wal, …);
 *
 * Nhãn ghi "Audit Ledger WAL Persistence" nhưng không chạm SQLite nào. Tương tự
 * `votingPanel` 3 phần tử toàn 'APPROVE' rồi assert tỷ lệ APPROVE = 100 %.
 *
 * Toàn bộ giá trị của FILE NÀY nằm ở một câu: mọi assertion trong đây đều chạy
 * qua socket thật tới binary thật, nên xoá thân một hàm Rust là nó ĐỎ. Trộn vào
 * đó dù chỉ 5 assertion không thể đỏ là làm hỏng đúng thuộc tính đó — và tệ hơn,
 * nó nâng con số tổng lên trông như bao phủ rộng hơn. Đây chính là lỗi đã khiến
 * bộ "177/177" tiền nhiệm bị thu hồi.
 *
 * Nếu muốn chạy các kịch bản mô phỏng đó thì chúng vẫn có CLI riêng:
 *   node scripts/e2e-real-world-scenarios.mjs
 * Chỉ đừng đếm chúng chung với số của bộ này.
 *
 * Usage:
 *   node scripts/e2e-test-suite.mjs                       # Spawn debug binary on port 8099 and run suite
 *   node scripts/e2e-test-suite.mjs --release             # Use release binary
 *   node scripts/e2e-test-suite.mjs --port 8099           # Custom port
 *   node scripts/e2e-test-suite.mjs --no-spawn            # Connect to already running gateway
 *   node scripts/e2e-test-suite.mjs --json                # Output machine-readable JSON
 *   node scripts/e2e-test-suite.mjs --section 1           # Run specific section only
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { E2EReporter, spawnGatewayServer, DEFAULT_PORT, ROOT_DIR } from './e2e/helpers.mjs'
import { runProtocolFramingTests } from './e2e/01-protocol-framing.mjs'
import { runAuthorizationOriginTests } from './e2e/02-authorization-origin.mjs'
import { runReachableCommandsTests } from './e2e/03-reachable-commands.mjs'
import { runChatCompletionTests } from './e2e/04-chat-completion.mjs'
import { runVoiceLifecycleTests } from './e2e/05-voice-lifecycle.mjs'
import { runConcurrencyTests } from './e2e/06-concurrency.mjs'
import { runBoundaryAuditReport } from './e2e/07-boundary-audit.mjs'
// KHÔNG import `08-real-world-scenarios.mjs` vào đây — cố ý, xem ghi chú ở đầu file.

export const DEPRECATED_WEBSOCKET_EXIT_CODE = 2
export const REPLACEMENT_E2E_COMMAND = 'npm run e2e:gateway'
export const REPLACEMENT_E2E_SCRIPT = 'scripts/e2e-gateway-ci.mjs'

/**
 * Thông điệp chặn fail-closed cho bộ E2E WebSocket cũ (K248).
 *
 * Gateway WebSocket đã bị xoá ở commit `f041c08` khi LIVA chuyển sang giao thức
 * JSON-RPC qua stdin (`liva-native-core`). Script này cố ý thoát ngay với mã khác 0
 * thay vì treo chờ cổng hoặc báo lỗi kết nối khó hiểu.
 */
export function buildDeprecatedSuiteMessage({ json = false } = {}) {
  if (json) {
    return JSON.stringify(
      {
        ok: false,
        deprecated: true,
        exitCode: DEPRECATED_WEBSOCKET_EXIT_CODE,
        removedInCommit: 'f041c08',
        reason: 'Gateway WebSocket đã bị xoá ở commit f041c08; scripts/e2e-test-suite.mjs không còn dùng được.',
        replacement: {
          npmScript: REPLACEMENT_E2E_COMMAND,
          script: REPLACEMENT_E2E_SCRIPT,
          releaseNpmScript: 'npm run e2e:gateway:release',
          liveModelsNpmScript: 'npm run e2e:live-models',
        },
      },
      null,
      2,
    )
  }

  return [
    '❌ `scripts/e2e-test-suite.mjs` (`npm run test:e2e`) đã ngừng hoạt động.',
    '   Lý do: gateway WebSocket đã bị xoá ở commit `f041c08`; LIVA hiện giao tiếp qua stdin JSON-RPC.',
    '   Hãy chuyển sang bộ kiểm thử đầu-cuối còn sống:',
    `     • Debug   : ${REPLACEMENT_E2E_COMMAND}  (chạy node ${REPLACEMENT_E2E_SCRIPT})`,
    '     • Release : npm run e2e:gateway:release',
    '     • Model thật (TTS & vision): npm run e2e:live-models',
  ].join('\n')
}

const argv = process.argv.slice(2)
const getArg = (name) => {
  const i = argv.indexOf(name)
  return i > -1 ? argv[i + 1] : null
}

const isJson = argv.includes('--json')
const releaseBinPath = path.resolve(ROOT_DIR, 'target', 'release', process.platform === 'win32' ? 'liva-native-core.exe' : 'liva-native-core')
const isRelease = argv.includes('--release') || (!argv.includes('--debug') && fs.existsSync(releaseBinPath))
const noSpawn = argv.includes('--no-spawn')
const customPort = getArg('--port') || process.env.PORT
const port = Number(customPort || DEFAULT_PORT)
const customBin = getArg('--bin')
const targetSection = getArg('--section') || getArg('--tier')
const sectionNum = targetSection ? parseInt(targetSection, 10) : null

async function main() {
  // Chặn ngay trước khi spawn binary hay mở socket WebSocket (K248).
  const msg = buildDeprecatedSuiteMessage({ json: isJson })
  if (isJson) {
    console.log(msg)
  } else {
    console.error(msg)
  }
  process.exit(DEPRECATED_WEBSOCKET_EXIT_CODE)

  // Phần thân WebSocket cũ bên dưới được giữ nguyên làm tư liệu lịch sử (không bao giờ thực thi).
  const reporter = new E2EReporter({ json: isJson })
  reporter.startSuite()

  let serverHandle = null

  if (!noSpawn) {
    try {
      if (!isJson) {
        console.log(`[Spawn] Đang khởi chạy LIVA Gateway (${isRelease ? 'release' : 'debug'}) trên cổng ${port}...`)
      }
      serverHandle = await spawnGatewayServer({
        port,
        binPath: customBin,
        release: isRelease,
      })
      if (!isJson) {
        console.log(`[Spawn] Gateway sẵn sàng tại ws://127.0.0.1:${port}/ws (PID: ${serverHandle.process.pid})\n`)
      }
    } catch (err) {
      console.error(`\n❌ Không thể khởi động LIVA Gateway: ${err.message}`)
      process.exit(1)
    }
  } else {
    if (!isJson) {
      console.log(`[Attach] Kết nối tới Gateway đang chạy tại ws://127.0.0.1:${port}/ws (--no-spawn)\n`)
    }
  }

  // Ensure clean shutdown on exit / interrupt
  const cleanup = () => {
    if (serverHandle) {
      serverHandle.stop()
      serverHandle = null
    }
  }
  process.on('exit', cleanup)
  process.on('SIGINT', () => { cleanup(); process.exit(130) })
  process.on('SIGTERM', () => { cleanup(); process.exit(143) })

  try {
    if (!sectionNum || sectionNum === 1) await runProtocolFramingTests(reporter, port)
    if (!sectionNum || sectionNum === 2) await runAuthorizationOriginTests(reporter, port)
    if (!sectionNum || sectionNum === 3) await runReachableCommandsTests(reporter, port)
    if (!sectionNum || sectionNum === 4) await runChatCompletionTests(reporter, port)
    if (!sectionNum || sectionNum === 5) await runVoiceLifecycleTests(reporter, port)
    if (!sectionNum || sectionNum === 6) await runConcurrencyTests(reporter, port)
    if (!sectionNum || sectionNum === 7) await runBoundaryAuditReport(reporter, port)
    // Section 8 cố ý KHÔNG chạy ở đây — xem ghi chú đầu file. Chạy riêng bằng
    // `node scripts/e2e-real-world-scenarios.mjs` nếu cần.
  } catch (err) {
    console.error('\n❌ Lỗi bất thường khi chạy suite:', err)
  } finally {
    cleanup()
  }

  const success = reporter.endSuite()
  process.exit(success ? 0 : 1)
}

function normalizeModulePath(filePath) {
  const resolved = path.resolve(filePath)
  let canonical = resolved
  try {
    canonical = fs.realpathSync(resolved)
  } catch {
    canonical = resolved
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical
}

export function isExecutedAsMain(argv1 = process.argv[1], moduleUrl = import.meta.url) {
  if (!argv1) return false
  return normalizeModulePath(argv1) === normalizeModulePath(fileURLToPath(moduleUrl))
}

if (isExecutedAsMain()) {
  main().catch((err) => {
    console.error('Lỗi nghiêm trọng:', err)
    process.exit(1)
  })
}
