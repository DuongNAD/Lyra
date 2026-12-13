import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import net from 'node:net';
import test from 'node:test';

import { extractCupSessionToken, tryDecodeWsFrame } from './cup-demo.mjs';
import {
  buildPairSubmitPayload,
  normalizePairingPin,
  pairCupOverBridge,
  parseCupPairArgs,
  readPinFromStream,
  redactSecrets,
} from './cup-pair.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function makeTestToken(label) {
  return `mock-cup-session-${label}-000000000000`.slice(0, 36);
}

function encodeServerTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const hdr = Buffer.alloc(4);
  hdr[0] = 0x81;
  hdr[1] = 126;
  hdr.writeUInt16BE(payload.length, 2);
  return Buffer.concat([hdr, payload]);
}

function startMockBridgeServer({ token, onPairSubmit, echoTokenInProtocol = false }) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      let buf = Buffer.alloc(0);
      let upgraded = false;

      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (!upgraded) {
          const end = buf.indexOf('\r\n\r\n');
          if (end < 0) return;
          const rawReq = buf.subarray(0, end).toString('utf8');
          buf = buf.subarray(end + 4);
          const firstLine = rawReq.split('\r\n')[0] ?? '';

          if (firstLine.startsWith('GET /cup.html ')) {
            const html = `<!doctype html><html><head><meta name="liva-cup-token" content="${token}" /></head><body></body></html>`;
            const res = [
              'HTTP/1.1 200 OK',
              'Content-Type: text/html; charset=utf-8',
              `Content-Length: ${Buffer.byteLength(html)}`,
              'Connection: close',
              '',
              html,
            ].join('\r\n');
            socket.end(res);
            return;
          }

          if (firstLine.startsWith('GET /ws ')) {
            const keyMatch = /\r\nSec-WebSocket-Key:\s*([^\r\n]+)/i.exec(rawReq);
            const wsKey = keyMatch?.[1]?.trim() ?? '';
            const accept = crypto.createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');
            const proto = echoTokenInProtocol ? `liva-token.${token}` : 'liva-cup-v1';
            const res = [
              'HTTP/1.1 101 Switching Protocols',
              'Upgrade: websocket',
              'Connection: Upgrade',
              `Sec-WebSocket-Accept: ${accept}`,
              `Sec-WebSocket-Protocol: ${proto}`,
              '',
              '',
            ].join('\r\n');
            socket.write(res);
            upgraded = true;
          }
        }

        if (upgraded) {
          for (;;) {
            const decoded = tryDecodeWsFrame(buf);
            if (!decoded) break;
            buf = decoded.rest;
            if (decoded.frame.opcode === 0x8) {
              socket.end();
              return;
            }
            if (decoded.frame.opcode !== 0x1) continue;
            const msg = JSON.parse(decoded.frame.payload.toString('utf8'));
            if (msg.type === 'pair_submit') {
              onPairSubmit(msg, (outObj) => socket.write(encodeServerTextFrame(JSON.stringify(outObj))));
            }
          }
        }
      });
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

test('parseCupPairArgs: nhận host/port hợp lệ, cờ tường minh và từ chối thiếu host hoặc tham số sai', () => {
  const pos = parseCupPairArgs(['192.168.1.25', '9443']);
  assert.equal(pos.host, '192.168.1.25');
  assert.equal(pos.port, 9443);
  assert.equal(pos.bridgePort, 9444);

  const defPort = parseCupPairArgs(['lyra-host.local']);
  assert.equal(defPort.host, 'lyra-host.local');
  assert.equal(defPort.port, 9443);

  const flags = parseCupPairArgs(['--host', '10.0.0.5', '--port=9555', '--bridge-port', '9445', '--timeout-ms=5000']);
  assert.equal(flags.host, '10.0.0.5');
  assert.equal(flags.port, 9555);
  assert.equal(flags.bridgePort, 9445);
  assert.equal(flags.timeoutMs, 5000);

  assert.equal(parseCupPairArgs(['--help']).help, true);

  assert.throws(() => parseCupPairArgs([]), /Thiếu địa chỉ/);
  assert.throws(() => parseCupPairArgs(['http://192.168.1.25']), /không hợp lệ/);
  assert.throws(() => parseCupPairArgs(['192.168.1.25', '0']), /1\.\.65535/);
  assert.throws(() => parseCupPairArgs(['192.168.1.25', 'abc']), /cổng hợp lệ/);
  assert.throws(() => parseCupPairArgs(['--bad-flag']), /không được hỗ trợ/);
});

test('extractCupSessionToken (dùng lại từ cup-demo.mjs): đọc đúng token từ HTML và từ chối HTML lỗi', () => {
  const token = makeTestToken('extract');
  assert.equal(
    extractCupSessionToken(`<html><head><meta name="liva-cup-token" content="${token}" /></head></html>`),
    token
  );
  assert.throws(() => extractCupSessionToken('<html><head></head></html>'), /Không tìm thấy/);
});

test('normalizePairingPin & buildPairSubmitPayload: nhận 6 chữ số hoặc XXX-XXX và không lộ PIN khi báo lỗi', () => {
  assert.equal(normalizePairingPin('482915'), '482915');
  assert.equal(normalizePairingPin(' 482-915 \n'), '482915');

  const payload = JSON.parse(buildPairSubmitPayload({ host: '192.168.1.25', port: 9443, code: '482-915' }));
  assert.deepEqual(payload, {
    type: 'pair_submit',
    host: '192.168.1.25',
    port: 9443,
    code: '482915',
  });

  for (const bad of ['', '12345', '1234567', '12-3456', '12345a', '987654321']) {
    assert.throws(
      () => normalizePairingPin(bad),
      (err) => {
        assert.match(err.message, /6 chữ số/);
        if (bad.length >= 4) {
          assert.equal(err.message.includes(bad), false, 'Thông báo lỗi tuyệt đối không được chứa PIN người dùng nhập');
        }
        return true;
      }
    );
  }
});

test('redactSecrets: che sạch cả PIN 6 số, dạng XXX-XXX lẫn session.token', () => {
  const pin = '731904';
  const token = makeTestToken('redact');
  const raw = `Lỗi kết nối với pin=${pin} (hoặc 731-904) và token=${token}`;
  const clean = redactSecrets(raw, [pin, token]);
  assert.equal(clean.includes(pin), false);
  assert.equal(clean.includes('731-904'), false);
  assert.equal(clean.includes(token), false);
  assert.match(clean, /\[REDACTED\]/);
});

test('readPinFromStream: không echo mã PIN ở cả chế độ ống dẫn lẫn chế độ TTY ẩn', async () => {
  // 1) Chế độ non-TTY (ống dẫn)
  const pipeIn = new EventEmitter();
  pipeIn.isTTY = false;
  pipeIn.setEncoding = () => {};
  let pipeOutText = '';
  const pipeOut = { write: (s) => { pipeOutText += s; } };

  const pipePromise = readPinFromStream({ input: pipeIn, output: pipeOut });
  pipeIn.emit('data', '654-321\r\n');
  pipeIn.emit('end');
  assert.equal(await pipePromise, '654-321');
  assert.equal(pipeOutText, '');

  // 2) Chế độ TTY ẩn
  const ttyIn = new EventEmitter();
  ttyIn.isTTY = true;
  ttyIn.rawModeCalls = [];
  ttyIn.setRawMode = (v) => ttyIn.rawModeCalls.push(v);
  ttyIn.resume = () => {};
  ttyIn.pause = () => {};
  ttyIn.setEncoding = () => {};
  let ttyOutText = '';
  const ttyOut = { write: (s) => { ttyOutText += s; } };

  const ttyPromise = readPinFromStream({ input: ttyIn, output: ttyOut });
  ttyIn.emit('data', '654-329');
  ttyIn.emit('data', '\u007f');
  ttyIn.emit('data', '1\r');
  assert.equal(await ttyPromise, '654321');
  assert.deepEqual(ttyIn.rawModeCalls, [true, false]);
  assert.equal(ttyOutText.includes('654321'), false);
  assert.equal(ttyOutText.includes('654'), false);
  assert.match(ttyOutText, /\*{6}/);
});

test('pairCupOverBridge: ghép đôi thành công trên loopback mock và không rò PIN/token ra log', async () => {
  const token = makeTestToken('pair-ok');
  const pin = '482-915';
  let receivedMsg = null;

  const mock = await startMockBridgeServer({
    token,
    onPairSubmit: (msg, send) => {
      receivedMsg = msg;
      send({ type: 'pairing_result', ok: true });
      send({ type: 'status', connection: 'connected', paired: true });
    },
  });

  try {
    const logs = [];
    const res = await pairCupOverBridge({
      host: '192.168.1.25',
      port: 9443,
      bridgePort: mock.port,
      pin,
      timeoutMs: 5000,
      log: (line) => logs.push(line),
    });

    assert.deepEqual(res, { paired: true, connected: true });
    assert.deepEqual(receivedMsg, {
      type: 'pair_submit',
      host: '192.168.1.25',
      port: 9443,
      code: '482915',
    });

    const combined = logs.join('\n');
    assert.match(combined, /Ghép đôi: THÀNH CÔNG/);
    assert.match(combined, /ĐÃ NỐI LIVA\./);
    assert.equal(combined.includes('482915'), false);
    assert.equal(combined.includes('482-915'), false);
    assert.equal(combined.includes(token), false);
  } finally {
    await mock.close();
  }
});

test('pairCupOverBridge: che sạch PIN và token ngay cả khi cầu nối cố tình echo trong thông báo lỗi', async () => {
  const token = makeTestToken('pair-err');
  const pin = '319-824';

  const mock = await startMockBridgeServer({
    token,
    onPairSubmit: (_msg, send) => {
      send({
        type: 'pairing_result',
        ok: false,
        error_code: 'ErrPairLocked',
        message: `Sai mã 319824 / ${pin} với token ${token}`,
      });
    },
  });

  try {
    const logs = [];
    await assert.rejects(
      () =>
        pairCupOverBridge({
          host: '192.168.1.25',
          port: 9443,
          bridgePort: mock.port,
          pin,
          timeoutMs: 5000,
          log: (line) => logs.push(line),
        }),
      (err) => {
        assert.match(err.message, /ErrPairLocked/);
        assert.equal(err.message.includes('319824'), false);
        assert.equal(err.message.includes('319-824'), false);
        assert.equal(err.message.includes(token), false);
        return true;
      }
    );
    const combined = logs.join('\n');
    assert.equal(combined.includes('319824'), false);
    assert.equal(combined.includes(token), false);
  } finally {
    await mock.close();
  }
});

test('pairCupOverBridge: từ chối nâng cấp WS nếu cầu nối echo token trong Sec-WebSocket-Protocol', async () => {
  const token = makeTestToken('ws-echo');
  let submitCalled = false;

  const mock = await startMockBridgeServer({
    token,
    echoTokenInProtocol: true,
    onPairSubmit: () => {
      submitCalled = true;
    },
  });

  try {
    await assert.rejects(
      () =>
        pairCupOverBridge({
          host: '192.168.1.25',
          port: 9443,
          bridgePort: mock.port,
          pin: '111222',
          timeoutMs: 5000,
          log: () => {},
        }),
      /chứa token phiên/
    );
    assert.equal(submitCalled, false);
  } finally {
    await mock.close();
  }
});
