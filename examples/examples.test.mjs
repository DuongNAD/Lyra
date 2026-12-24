import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  doiModel,
  extractSseData,
  inspectWav,
  parseOpenAiPort,
  resolveOpenAiToken,
} from './openai-api-check.mjs'
import { resolveBinary } from './gateway-quickstart.mjs'

const EXAMPLES_DIR = path.dirname(fileURLToPath(import.meta.url))
const OPENAI_CHECK_SCRIPT = path.join(EXAMPLES_DIR, 'openai-api-check.mjs')
const QUICKSTART_SCRIPT = path.join(EXAMPLES_DIR, 'gateway-quickstart.mjs')

/** Build a valid PCM WAV buffer with an extra `fact` chunk before `data`. */
function buildWavWithFactChunk(pcmBytes = 320) {
  const sampleRate = 16000
  const channels = 1
  const bitsPerSample = 16
  const byteRate = sampleRate * channels * (bitsPerSample / 8)
  const blockAlign = channels * (bitsPerSample / 8)

  const fmtChunk = Buffer.alloc(24)
  fmtChunk.write('fmt ', 0, 4, 'ascii')
  fmtChunk.writeUInt32LE(16, 4)
  fmtChunk.writeUInt16LE(1, 8) // PCM
  fmtChunk.writeUInt16LE(channels, 10)
  fmtChunk.writeUInt32LE(sampleRate, 12)
  fmtChunk.writeUInt32LE(byteRate, 16)
  fmtChunk.writeUInt16LE(blockAlign, 20)
  fmtChunk.writeUInt16LE(bitsPerSample, 22)

  // Extra 12-byte `fact` chunk shifts `data` chunk header past offset 36/40.
  const factChunk = Buffer.alloc(12)
  factChunk.write('fact', 0, 4, 'ascii')
  factChunk.writeUInt32LE(4, 4)
  factChunk.writeUInt32LE(pcmBytes / blockAlign, 8)

  const dataHeader = Buffer.alloc(8)
  dataHeader.write('data', 0, 4, 'ascii')
  dataHeader.writeUInt32LE(pcmBytes, 4)
  const pcm = Buffer.alloc(pcmBytes, 0x11)

  const body = Buffer.concat([Buffer.from('WAVE', 'ascii'), fmtChunk, factChunk, dataHeader, pcm])
  const riffHeader = Buffer.alloc(8)
  riffHeader.write('RIFF', 0, 4, 'ascii')
  riffHeader.writeUInt32LE(body.length, 4)
  return Buffer.concat([riffHeader, body])
}

function runNode(scriptPath, args = [], { env = {}, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false

    child.stdout.on('data', (d) => { stdout += d.toString('utf8') })
    child.stderr.on('data', (d) => { stderr += d.toString('utf8') })

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)

    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr, timedOut })
    })
  })
}

async function getUnusedPort() {
  const srv = net.createServer()
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const { port } = srv.address()
  await new Promise((resolve) => srv.close(resolve))
  return port
}

test('LD33-01, LD33-02b, LD33-03b: openai-api-check sends Bearer token, parses CRLF/no-space/trailing SSE, and inspects RIFF WAV with extra chunks', async (t) => {
  // Dynamically constructed synthetic bearer token (32+ chars, non-secret fixture).
  const expectedToken = ['liva', 'test', 'token', '0'.repeat(24)].join('-')
  const seenAuthHeaders = []
  const wavWithFact = buildWavWithFactChunk(320)

  const server = http.createServer((req, res) => {
    seenAuthHeaders.push({ url: req.url, auth: req.headers.authorization ?? null })
    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Unauthorized' } }))
      return
    }

    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const body = rawBody ? JSON.parse(rawBody) : null

      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'liva-local' }] }))
        return
      }

      if (req.method === 'POST' && req.url === '/v1/chat/completions' && body?.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        // CRLF delimiters, no space after `data:`, and NO trailing blank line after [DONE].
        const chunk1 = JSON.stringify({ choices: [{ delta: { content: '1, 2, 3' }, finish_reason: null }] })
        const chunk2 = JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })
        res.write(`data:${chunk1}\r\n\r\n`)
        res.write(`data: ${chunk2}\r\n\r\n`)
        res.end('data:[DONE]')
        return
      }

      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          object: 'chat.completion',
          choices: [{ message: { content: 'Ha Noi' }, finish_reason: 'stop' }],
          usage: { total_tokens: 12 },
        }))
        return
      }

      if (req.method === 'POST' && req.url === '/v1/audio/speech') {
        res.writeHead(200, { 'Content-Type': 'audio/wav' })
        res.end(wavWithFact)
        return
      }

      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Not found' } }))
    })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const { port } = server.address()

  const res = await runNode(OPENAI_CHECK_SCRIPT, [], {
    env: {
      OPENAI_PORT: String(port),
      LIVA_OPENAI_TOKEN: expectedToken,
    },
    timeoutMs: 10_000,
  })

  assert.equal(res.timedOut, false, `script timed out:\n${res.stdout}\n${res.stderr}`)
  assert.equal(res.code, 0, `expected exit 0, got ${res.code}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`)
  assert.ok(seenAuthHeaders.length >= 6, `expected >= 6 authenticated requests, saw ${seenAuthHeaders.length}`)
  for (const entry of seenAuthHeaders) {
    assert.equal(entry.auth, `Bearer ${expectedToken}`, `missing Bearer token on ${entry.url}`)
  }
  assert.match(res.stdout, /✅ header WAV khớp cỡ file thật/)
  assert.match(res.stdout, /✅ luồng kết đúng cách/)
})

test('LD33-02a: doiModel fails fast on ECONNREFUSED instead of sleeping 7 minutes', async () => {
  const closedPort = await getUnusedPort()
  const startedAt = Date.now()
  const res = await runNode(OPENAI_CHECK_SCRIPT, [], {
    env: {
      OPENAI_PORT: String(closedPort),
      LIVA_OPENAI_TOKEN: ['liva', 'refused', '0'.repeat(24)].join('-'),
    },
    timeoutMs: 3_000,
  })
  const elapsedMs = Date.now() - startedAt

  assert.equal(
    res.timedOut,
    false,
    `doiModel hung waiting on ECONNREFUSED for ${elapsedMs}ms instead of failing fast:\n${res.stdout}\n${res.stderr}`,
  )
  assert.notEqual(res.code, 0)
  assert.match(`${res.stdout}\n${res.stderr}`, /ECONNREFUSED|không kết nối|chưa chạy/i)
})

test('LD33-03a: openai-api-check rejects invalid OPENAI_PORT values immediately', async () => {
  for (const badPort of ['abc', '0', '-5', '65536', '8003.5']) {
    const res = await runNode(OPENAI_CHECK_SCRIPT, [], {
      env: {
        OPENAI_PORT: badPort,
        LIVA_OPENAI_TOKEN: ['liva', 'portcheck', '0'.repeat(24)].join('-'),
      },
      timeoutMs: 3_000,
    })
    assert.equal(res.timedOut, false, `timed out for OPENAI_PORT=${badPort}`)
    assert.notEqual(res.code, 0, `expected non-zero exit for OPENAI_PORT=${badPort}`)
    assert.match(
      `${res.stdout}\n${res.stderr}`,
      /OPENAI_PORT.*(1\.\.65535|không hợp lệ|invalid)/i,
      `expected clear OPENAI_PORT validation error for ${badPort}, got:\n${res.stdout}\n${res.stderr}`,
    )
  }
})

test('LD33-04: gateway-quickstart rejects --bin when missing a path or followed by another flag', async () => {
  for (const args of [['--bin', '--release'], ['--bin'], ['--bin', ''], ['--bin=--release'], ['--bin=']]) {
    const res = await runNode(QUICKSTART_SCRIPT, args, { timeoutMs: 5_000 })
    assert.equal(res.timedOut, false, `timed out for args=${JSON.stringify(args)}`)
    assert.notEqual(res.code, 0, `expected non-zero exit for args=${JSON.stringify(args)}`)
    assert.match(
      `${res.stdout}\n${res.stderr}`,
      /--bin.*(thiếu|cần|giá trị|đường dẫn|flag|cờ)/i,
      `expected explicit --bin argument error for ${JSON.stringify(args)}, got:\n${res.stdout}\n${res.stderr}`,
    )
  }

  assert.equal(
    resolveBinary(['--bin', './custom/liva-native-core'], {}),
    path.resolve('./custom/liva-native-core'),
  )
  assert.equal(
    resolveBinary(['--bin=./custom/liva-native-core'], {}),
    path.resolve('./custom/liva-native-core'),
  )
})

test('LD33 unit checks: inspectWav RIFF odd-padding & truncation, extractSseData, parseOpenAiPort, resolveOpenAiToken, doiModel retry', async (t) => {
  // Odd-length LIST chunk (5 bytes payload + 1 pad byte) before data chunk.
  const oddList = Buffer.concat([
    Buffer.from('LIST', 'ascii'),
    Buffer.from([5, 0, 0, 0]),
    Buffer.from('INFO!', 'ascii'),
    Buffer.from([0]), // word-alignment pad byte
  ])
  const baseWav = buildWavWithFactChunk(64)
  // Insert oddList right after 'WAVE' (offset 12) and adjust RIFF size.
  const bodyWithOdd = Buffer.concat([baseWav.subarray(8, 12), oddList, baseWav.subarray(12)])
  const wavWithOdd = Buffer.alloc(8 + bodyWithOdd.length)
  wavWithOdd.write('RIFF', 0, 4, 'ascii')
  wavWithOdd.writeUInt32LE(bodyWithOdd.length, 4)
  bodyWithOdd.copy(wavWithOdd, 8)
  const parsedOdd = inspectWav(wavWithOdd)
  assert.equal(parsedOdd.isWav, true)
  assert.equal(parsedOdd.valid, true)
  assert.equal(parsedOdd.dataSize, 64)

  // Truncated WAV (drop last 10 PCM bytes without updating headers) must fail.
  const truncated = inspectWav(baseWav.subarray(0, baseWav.length - 10))
  assert.equal(truncated.isWav, true)
  assert.equal(truncated.valid, false)

  // SSE multi-line data + no-space data:
  assert.equal(extractSseData('event: message\ndata: line1\ndata:line2'), 'line1\nline2')
  assert.equal(extractSseData(': keep-alive'), null)

  // Port & token helpers
  assert.equal(parseOpenAiPort(undefined), 8003)
  assert.equal(parseOpenAiPort(' 8080 '), 8080)
  assert.throws(() => parseOpenAiPort('8003abc'), RangeError)
  assert.equal(resolveOpenAiToken({ LIVA_OPENAI_TOKEN: '  tok-a  ', OPENAI_API_KEY: 'tok-b' }), 'tok-a')
  assert.equal(resolveOpenAiToken({ OPENAI_API_KEY: 'tok-b' }), 'tok-b')

  // doiModel retries on "No model loaded" then succeeds on 200.
  let attempts = 0
  const srv = http.createServer((req, res) => {
    attempts += 1
    if (attempts === 1) {
      res.writeHead(503, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'No model loaded' } }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ object: 'chat.completion', choices: [{ message: { content: 'ok' } }] }))
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => srv.close(resolve)))
  const ready = await doiModel({ port: srv.address().port, retryDelayMs: 10, hanGio: 5_000 })
  assert.equal(ready, true)
  assert.equal(attempts, 2)
})
