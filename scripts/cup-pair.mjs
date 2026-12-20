#!/usr/bin/env node
/**
 * cup-pair.mjs — Ghép đôi Cốc Lyra (liva-cup-bridge qua đường hầm SSH 127.0.0.1:9444) với LIVA trên LAN (K192)
 * =============================================================================================================
 * Đường dự phòng khi không có bàn phím USB: `cup.html` có form ghép đôi ẩn, chỉ mở bằng bàn phím USB cắm tạm khi Cốc chưa ghép đôi.
 * Script này dùng lại các hàm WebSocket + trích token phiên của `scripts/cup-demo.mjs` để:
 *   1. Đọc `<meta name="liva-cup-token">` từ `http://127.0.0.1:<bridgePort>/cup.html`.
 *   2. Đọc mã PIN 6 chữ số (dạng `123456` hoặc `123-456`) ở chế độ ẩn trên TTY hoặc từ stdin ống dẫn.
 *   3. Nâng cấp WebSocket tới `ws://127.0.0.1:<bridgePort>/ws` (chỉ loopback), gửi `pair_submit`,
 *      chờ `pairing_result` (`ok: true`) và `status` (`connection: "connected", paired: true`).
 *
 * Bảo mật: tuyệt đối không in mã PIN hay `session.token` ra stdout, stderr hoặc thông báo lỗi.
 */

import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildWsUpgradeRequest,
  encodeWsClientFrame,
  extractCupSessionToken,
  tryDecodeWsFrame,
  verifyWsUpgradeResponse,
} from './cup-demo.mjs';

export const LOOPBACK_HOST = '127.0.0.1';
export const DEFAULT_LIVA_PORT = 9443;
export const DEFAULT_BRIDGE_PORT = 9444;
export const DEFAULT_TIMEOUT_MS = 60_000;

const HOST_RE = /^[A-Za-z0-9._:-]+$/;

function parsePort(raw, label) {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`${label} phải là số nguyên cổng hợp lệ (nhận '${text}')`);
  }
  const num = Number(text);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error(`${label} phải nằm trong khoảng 1..65535 (nhận ${text})`);
  }
  return num;
}

function validateTargetHost(raw) {
  const host = String(raw ?? '').trim();
  if (!host) {
    throw new Error('Thiếu địa chỉ IP/hostname máy chạy LIVA (ví dụ: node scripts/cup-pair.mjs <IP_LIVA> 9443)');
  }
  if (
    host.length > 253 ||
    host.includes('://') ||
    host.includes('/') ||
    host.includes('@') ||
    host.includes('?') ||
    host.includes('#') ||
    !HOST_RE.test(host)
  ) {
    throw new Error(`Địa chỉ máy chủ LIVA không hợp lệ: '${host}'`);
  }
  return host;
}

/** Phân tích tham số dòng lệnh của cup-pair.mjs. */
export function parseCupPairArgs(argv) {
  const opts = {
    help: false,
    host: null,
    port: DEFAULT_LIVA_PORT,
    bridgePort: DEFAULT_BRIDGE_PORT,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };

  const positionals = [];
  const readValue = (index, flag) => {
    if (index + 1 >= argv.length) {
      throw new Error(`Thiếu giá trị cho tham số ${flag}`);
    }
    return argv[index + 1];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--host') {
      opts.host = validateTargetHost(readValue(i, arg));
      i += 1;
    } else if (arg.startsWith('--host=')) {
      opts.host = validateTargetHost(arg.slice('--host='.length));
    } else if (arg === '--port') {
      opts.port = parsePort(readValue(i, arg), '--port');
      i += 1;
    } else if (arg.startsWith('--port=')) {
      opts.port = parsePort(arg.slice('--port='.length), '--port');
    } else if (arg === '--bridge-port') {
      opts.bridgePort = parsePort(readValue(i, arg), '--bridge-port');
      i += 1;
    } else if (arg.startsWith('--bridge-port=')) {
      opts.bridgePort = parsePort(arg.slice('--bridge-port='.length), '--bridge-port');
    } else if (arg === '--timeout-ms') {
      const raw = readValue(i, arg);
      const num = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isInteger(num) || num < 1000 || num > 300_000) {
        throw new Error(`--timeout-ms phải nằm trong khoảng 1000..300000 (nhận '${raw}')`);
      }
      opts.timeoutMs = num;
      i += 1;
    } else if (arg.startsWith('--timeout-ms=')) {
      const raw = arg.slice('--timeout-ms='.length);
      const num = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isInteger(num) || num < 1000 || num > 300_000) {
        throw new Error(`--timeout-ms phải nằm trong khoảng 1000..300000 (nhận '${raw}')`);
      }
      opts.timeoutMs = num;
    } else if (arg.startsWith('-')) {
      throw new Error(`Tham số không được hỗ trợ: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  if (opts.help) {
    return opts;
  }

  if (positionals.length > 2) {
    throw new Error(`Quá nhiều tham số vị trí (chỉ nhận <host> [port], nhận ${positionals.length})`);
  }
  if (!opts.host && positionals.length >= 1) {
    opts.host = validateTargetHost(positionals[0]);
  }
  if (positionals.length === 2) {
    opts.port = parsePort(positionals[1], 'port');
  }
  if (!opts.host) {
    throw new Error('Thiếu địa chỉ IP/hostname máy chạy LIVA (ví dụ: node scripts/cup-pair.mjs <IP_LIVA> 9443)');
  }

  return opts;
}

/**
 * Chuẩn hoá và kiểm tra mã PIN ghép đôi 6 chữ số (chấp nhận `123456` hoặc `123-456`).
 * Không bao giờ đưa giá trị PIN người dùng nhập vào thông báo lỗi.
 */
export function normalizePairingPin(raw) {
  const trimmed = String(raw ?? '').trim();
  if (/^[0-9]{6}$/.test(trimmed)) {
    return trimmed;
  }
  const hyphenMatch = /^([0-9]{3})-([0-9]{3})$/.exec(trimmed);
  if (hyphenMatch) {
    return `${hyphenMatch[1]}${hyphenMatch[2]}`;
  }
  throw new Error('Mã PIN phải gồm đúng 6 chữ số (dạng XXXXXX hoặc XXX-XXX). Chưa gửi gì, hãy chạy lại lệnh.');
}

/**
 * Che mọi chuỗi bí mật (mã PIN 6 số, dạng XXX-XXX, token phiên) trước khi ghi ra log hoặc ném lỗi.
 */
export function redactSecrets(message, secrets = []) {
  let out = String(message ?? '');
  const expanded = new Set();
  for (const item of secrets) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length >= 4) {
      expanded.add(trimmed);
    }
    if (/^[0-9]{6}$/.test(trimmed)) {
      expanded.add(`${trimmed.slice(0, 3)}-${trimmed.slice(3)}`);
    }
    const hm = /^([0-9]{3})-([0-9]{3})$/.exec(trimmed);
    if (hm) {
      expanded.add(`${hm[1]}${hm[2]}`);
    }
  }
  for (const secret of expanded) {
    out = out.split(secret).join('[REDACTED]');
  }
  return out;
}

/** Dựng chuỗi JSON khung `pair_submit` sau khi kiểm tra host, port và PIN. */
export function buildPairSubmitPayload({ host, port, code }) {
  const validHost = validateTargetHost(host);
  const validPort = parsePort(port, 'port');
  const normalizedCode = normalizePairingPin(code);
  return JSON.stringify({
    type: 'pair_submit',
    host: validHost,
    port: validPort,
    code: normalizedCode,
  });
}

export function usageText() {
  return [
    'Cách dùng: node scripts/cup-pair.mjs <IP_WINDOWS_LIVA> [port] [tuỳ chọn]',
    '     hoặc: npm run cup:pair -- <IP_WINDOWS_LIVA> [port] [tuỳ chọn]',
    '',
    'Ghép đôi Cốc Lyra (liva-cup-bridge qua đường hầm SSH 127.0.0.1:9444) với LIVA trên LAN.',
    'Không in mã PIN hay token phiên ra màn hình hoặc nhật ký lỗi.',
    '',
    'Tham số:',
    `  <IP_WINDOWS_LIVA>      Địa chỉ IPv4 LAN (hoặc hostname) của máy chạy LIVA`,
    `  [port]                 Cổng TLS Body Link trên máy LIVA (mặc định: ${DEFAULT_LIVA_PORT})`,
    '  --host <host>          Chỉ định địa chỉ máy LIVA theo cờ tường minh',
    `  --port <port>          Cổng TLS Body Link trên máy LIVA (mặc định: ${DEFAULT_LIVA_PORT})`,
    `  --bridge-port <port>   Cổng loopback đường hầm tới liva-cup-bridge (mặc định: ${DEFAULT_BRIDGE_PORT})`,
    `  --timeout-ms <ms>      Giới hạn chờ kết quả ghép đôi (mặc định: ${DEFAULT_TIMEOUT_MS})`,
    '  -h, --help             Hiển thị hướng dẫn này',
    '',
    'Ví dụ:',
    '  # 1) Mở đường hầm SSH tới Pi 5 ở cửa sổ khác:',
    '  ssh -N -L 9444:127.0.0.1:9444 <USER>@lyra-cup.local',
    '  # 2) Chạy lệnh ghép đôi và gõ mã PIN 6 chữ số (ẩn, không hiện trên màn hình):',
    '  node scripts/cup-pair.mjs 192.168.1.25 9443',
  ].join('\n');
}

/** Đọc mã PIN ẩn từ TTY hoặc từ dòng đầu của stdin (ống dẫn). Không bao giờ echo PIN. */
export function readPinFromStream({ input = process.stdin, output = process.stdout, onInterrupt } = {}) {
  return new Promise((resolve, reject) => {
    if (!input.isTTY) {
      let data = '';
      input.setEncoding('utf8');
      const onData = (chunk) => {
        data += chunk;
      };
      const onEnd = () => {
        input.off('data', onData);
        input.off('error', onError);
        resolve(data.split(/\r?\n/)[0].trim());
      };
      const onError = (err) => {
        input.off('data', onData);
        input.off('end', onEnd);
        reject(err);
      };
      input.on('data', onData);
      input.once('end', onEnd);
      input.once('error', onError);
      return;
    }

    output.write('Gõ mã PIN 6 số trên Dashboard LIVA (dạng 123456 hoặc 123-456) rồi Enter: ');
    if (typeof input.setRawMode === 'function') {
      input.setRawMode(true);
    }
    input.resume();
    input.setEncoding('utf8');

    let digits = '';
    const cleanup = () => {
      if (typeof input.setRawMode === 'function') {
        input.setRawMode(false);
      }
      input.pause();
      input.off('data', onData);
      input.off('error', onError);
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onData = (chunk) => {
      for (const ch of String(chunk)) {
        if (ch === '\u0003') {
          cleanup();
          output.write('\n');
          if (typeof onInterrupt === 'function') {
            onInterrupt();
            return reject(new Error('Đã huỷ nhập mã PIN'));
          }
          process.exit(130);
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          output.write('\n');
          return resolve(digits);
        }
        if (ch === '\u007f' || ch === '\b') {
          if (digits.length > 0) {
            digits = digits.slice(0, -1);
            output.write('\b \b');
          }
          continue;
        }
        if (ch === '-') {
          // Chấp nhận người dùng gõ dấu gạch nối của định dạng XXX-XXX mà không tính vào 6 chữ số.
          continue;
        }
        if (/^[0-9]$/.test(ch) && digits.length < 6) {
          digits += ch;
          output.write('*');
        }
      }
    };
    input.on('data', onData);
    input.once('error', onError);
  });
}

/** Đọc token phiên từ `http://127.0.0.1:<bridgePort>/cup.html` (chỉ loopback). */
export function fetchCupHtmlToken({ bridgePort = DEFAULT_BRIDGE_PORT, timeoutMs = 5000 } = {}) {
  const validBridgePort = parsePort(bridgePort, 'bridgePort');
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        host: LOOPBACK_HOST,
        port: validBridgePort,
        path: '/cup.html',
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            reject(new Error(`GET /cup.html trả HTTP ${res.statusCode}`));
            return;
          }
          try {
            resolve(extractCupSessionToken(body));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Quá thời gian GET /cup.html trên ${LOOPBACK_HOST}:${validBridgePort} (đường hầm SSH còn mở không?)`));
    });
    req.on('error', reject);
  });
}

/**
 * Thực hiện phiên ghép đôi qua WebSocket loopback của `liva-cup-bridge`.
 * Mọi chuỗi log và thông báo lỗi đều được che sạch PIN và token phiên.
 */
export async function pairCupOverBridge({
  host,
  port = DEFAULT_LIVA_PORT,
  bridgePort = DEFAULT_BRIDGE_PORT,
  pin,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  log = (line) => console.log(line),
  tokenOverride = null,
}) {
  const validHost = validateTargetHost(host);
  const validPort = parsePort(port, 'port');
  const validBridgePort = parsePort(bridgePort, 'bridgePort');
  const normalizedPin = normalizePairingPin(pin);
  const token = tokenOverride ?? (await fetchCupHtmlToken({ bridgePort: validBridgePort, timeoutMs: Math.min(timeoutMs, 10_000) }));
  const secrets = [String(pin ?? ''), normalizedPin, token];
  const safeLog = (msg) => log(redactSecrets(msg, secrets));
  const safeError = (errOrMsg) => {
    const raw = errOrMsg instanceof Error ? errOrMsg.message : String(errOrMsg ?? 'Lỗi không xác định');
    return new Error(redactSecrets(raw, secrets));
  };

  safeLog(`Ghép đôi cốc với LIVA tại ${validHost}:${validPort} (qua cầu nối ${LOOPBACK_HOST}:${validBridgePort})`);

  const payloadStr = buildPairSubmitPayload({ host: validHost, port: validPort, code: normalizedPin });

  await new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: LOOPBACK_HOST, port: validBridgePort });
    const wsKey = crypto.randomBytes(16).toString('base64');
    let buf = Buffer.alloc(0);
    let upgraded = false;
    let pairedOk = false;
    let done = false;

    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        if (upgraded) socket.write(encodeWsClientFrame(0x8, Buffer.alloc(0)));
      } catch {
        // Bỏ qua lỗi khi đóng socket
      }
      socket.end();
      socket.destroy();
      if (err) {
        reject(safeError(err));
      } else {
        resolve();
      }
    };

    const timer = setTimeout(() => {
      finish(
        pairedOk
          ? `Đã ghép đôi nhưng chưa thấy trạng thái connected sau ${Math.round(timeoutMs / 1000)} giây`
          : `Quá ${Math.round(timeoutMs / 1000)} giây không có kết quả ghép đôi`
      );
    }, timeoutMs);

    socket.on('error', finish);
    socket.on('close', () => {
      finish(
        upgraded
          ? 'Cầu nối đóng kết nối trước khi hoàn tất ghép đôi'
          : 'Cầu nối từ chối kết nối (có thể đã đủ 2 trang cốc đang mở)'
      );
    });
    socket.on('connect', () => {
      try {
        socket.write(buildWsUpgradeRequest({ host: LOOPBACK_HOST, port: validBridgePort, wsKey, token }));
      } catch (err) {
        finish(err);
      }
    });
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        try {
          verifyWsUpgradeResponse(buf.subarray(0, end).toString('utf8'), wsKey);
        } catch (err) {
          finish(err);
          return;
        }
        buf = buf.subarray(end + 4);
        upgraded = true;
        socket.write(encodeWsClientFrame(0x1, Buffer.from(payloadStr, 'utf8')));
        safeLog('Đã gửi yêu cầu ghép đôi, đang chờ...');
      }

      for (;;) {
        let decoded;
        try {
          decoded = tryDecodeWsFrame(buf);
        } catch (err) {
          finish(err);
          return;
        }
        if (!decoded) break;
        buf = decoded.rest;
        const { opcode, payload } = decoded.frame;
        if (opcode === 0x9) {
          socket.write(encodeWsClientFrame(0xa, payload));
          continue;
        }
        if (opcode === 0x8) {
          finish('Cầu nối đóng WebSocket');
          return;
        }
        if (opcode !== 0x1) continue;

        let msg;
        try {
          msg = JSON.parse(payload.toString('utf8'));
        } catch {
          continue;
        }
        if (msg.type === 'pairing_result') {
          if (msg.ok !== true) {
            finish(`Ghép đôi thất bại: ${msg.error_code ?? 'UNKNOWN'} ${msg.message ?? ''}`.trim());
            return;
          }
          pairedOk = true;
          safeLog('Ghép đôi: THÀNH CÔNG. Đang chờ cầu nối nối tới LIVA...');
        } else if (msg.type === 'status') {
          safeLog(`Trạng thái: connection=${msg.connection} paired=${msg.paired}`);
          if (pairedOk && msg.connection === 'connected' && msg.paired === true) {
            safeLog('ĐÃ NỐI LIVA.');
            finish(null);
            return;
          }
        } else if (msg.type === 'error') {
          safeLog(`Lỗi từ cầu nối: ${msg.code ?? ''} ${msg.message ?? ''}`.trim());
          if (msg.fatal) {
            finish('Lỗi nghiêm trọng từ cầu nối');
            return;
          }
        }
      }
    });
  });

  return { paired: true, connected: true };
}

async function runCli(argv) {
  const opts = parseCupPairArgs(argv);
  if (opts.help) {
    console.log(usageText());
    return;
  }
  const token = await fetchCupHtmlToken({ bridgePort: opts.bridgePort, timeoutMs: Math.min(opts.timeoutMs, 10_000) });
  const rawPin = await readPinFromStream();
  await pairCupOverBridge({
    host: opts.host,
    port: opts.port,
    bridgePort: opts.bridgePort,
    pin: rawPin,
    timeoutMs: opts.timeoutMs,
    tokenOverride: token,
  });
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  runCli(process.argv.slice(2)).then(
    () => process.exit(0),
    (err) => {
      console.error(`LỖI: ${err?.message ?? String(err)}`);
      process.exit(1);
    }
  );
}
