import { describe, expect, it } from 'vitest';
import {
  BodyLinkCodecError,
  FrameType,
  HEADER_BYTES,
  MAX_PAYLOAD_BYTES,
  decodeEnvelope,
  decodeEnvelopeFromBuffer,
  encodeEnvelope,
  type BodyLinkMessage,
  type FlushReason,
} from '../../src/cup/bodyLinkCodec';

const HEX64_A = 'a'.repeat(64);
const HEX64_B = 'b'.repeat(64);
const HEX64_C = 'c'.repeat(64);

function buildRawFrame(opcode: number, payload: Uint8Array, seqId = 1): Uint8Array {
  const out = new Uint8Array(HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer);
  out[0] = 1;
  out[1] = opcode;
  view.setUint16(2, 0, true);
  view.setUint32(4, seqId >>> 0, true);
  view.setUint32(8, payload.byteLength >>> 0, true);
  out.set(payload, HEADER_BYTES);
  return out;
}

function expectCodecError(fn: () => unknown, code: BodyLinkCodecError['code']) {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(BodyLinkCodecError);
  expect((caught as BodyLinkCodecError).code).toBe(code);
}

describe('K137 bodyLinkCodec — các nhánh biên mã hoá và giải mã', () => {
  it('từ chối giá trị u64 ngoài miền (bigint âm, vượt MAX_U64, số thực, NaN, âm)', () => {
    const badTimestamps: Array<number | bigint> = [
      -1n,
      0x1_0000_0000_0000_0000n,
      -5,
      12.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ];
    for (const ts of badTimestamps) {
      expectCodecError(
        () =>
          encodeEnvelope(1, {
            type: 'mic_in',
            data: { timestamp_ms: ts, samples: [100] },
          }),
        'invalid_payload'
      );
    }
  });

  it('từ chối speaker_out rỗng mẫu và flush với reason không hợp lệ', () => {
    expectCodecError(
      () =>
        encodeEnvelope(2, {
          type: 'speaker_out',
          data: { turn_epoch: 1, chunk_seq: 0, sample_rate: 24000, samples: [] },
        }),
      'invalid_payload_length'
    );

    expectCodecError(
      () =>
        encodeEnvelope(3, {
          type: 'flush',
          data: { min_turn_epoch: 1, reason: 'invalid_reason' as FlushReason },
        }),
      'invalid_payload'
    );
  });

  it('kiểm tra chặt hello và hello_ack (version, chuỗi rỗng, thông số <= 0, capabilities mặc định)', () => {
    expectCodecError(
      () =>
        encodeEnvelope(4, {
          type: 'hello',
          data: {
            protocol_major: 2,
            protocol_minor: 0,
            device_id: 'cup-1',
            device_name: 'Cup',
            auth_token: 'tok',
            capabilities: [],
          },
        }),
      'unsupported_version'
    );

    expectCodecError(
      () =>
        encodeEnvelope(5, {
          type: 'hello',
          data: {
            protocol_major: 1,
            protocol_minor: 0,
            device_id: '   ',
            device_name: 'Cup',
            auth_token: 'tok',
            capabilities: [],
          },
        }),
      'invalid_payload'
    );

    const helloNoCaps = encodeEnvelope(6, {
      type: 'hello',
      data: {
        protocol_major: 1,
        protocol_minor: 0,
        device_id: 'cup-1',
        device_name: 'Cup',
        auth_token: 'tok',
        capabilities: undefined as unknown as string[],
      },
    });
    const decodedHello = decodeEnvelope(helloNoCaps);
    expect(decodedHello.message.type).toBe('hello');
    if (decodedHello.message.type === 'hello') {
      expect(decodedHello.message.data.capabilities).toEqual([]);
    }

    expectCodecError(
      () =>
        encodeEnvelope(7, {
          type: 'hello_ack',
          data: {
            protocol_major: 9,
            protocol_minor: 0,
            server_id: 'srv-1',
            heartbeat_interval_ms: 5000,
            max_payload_bytes: 65536,
            capabilities: [],
          },
        }),
      'unsupported_version'
    );

    expectCodecError(
      () =>
        encodeEnvelope(8, {
          type: 'hello_ack',
          data: {
            protocol_major: 1,
            protocol_minor: 0,
            server_id: 'srv-1',
            heartbeat_interval_ms: 0,
            max_payload_bytes: 65536,
            capabilities: [],
          },
        }),
      'invalid_payload'
    );

    expectCodecError(
      () =>
        encodeEnvelope(9, {
          type: 'hello_ack',
          data: {
            protocol_major: 1,
            protocol_minor: 0,
            server_id: 'srv-1',
            heartbeat_interval_ms: 5000,
            max_payload_bytes: -1,
            capabilities: [],
          },
        }),
      'invalid_payload'
    );

    const ackNoCaps = encodeEnvelope(10, {
      type: 'hello_ack',
      data: {
        protocol_major: 1,
        protocol_minor: 0,
        server_id: 'srv-1',
        heartbeat_interval_ms: 5000,
        max_payload_bytes: 65536,
        capabilities: undefined as unknown as string[],
      },
    });
    const decodedAck = decodeEnvelope(ackNoCaps);
    expect(decodedAck.message.type).toBe('hello_ack');
    if (decodedAck.message.type === 'hello_ack') {
      expect(decodedAck.message.data.capabilities).toEqual([]);
    }
  });

  it('kiểm tra chặt pair_start, pair_challenge, pair_confirm và pair_result', () => {
    expectCodecError(
      () =>
        encodeEnvelope(11, {
          type: 'pair_start',
          data: { protocol_major: 2, device_id: 'cup-1', device_name: 'Cup', spake_msg_a: 'aabb' },
        }),
      'unsupported_version'
    );

    for (const badHex of ['', 'abc', 'zz11']) {
      expectCodecError(
        () =>
          encodeEnvelope(12, {
            type: 'pair_start',
            data: { protocol_major: 1, device_id: 'cup-1', device_name: 'Cup', spake_msg_a: badHex },
          }),
        'invalid_payload'
      );
    }

    expectCodecError(
      () =>
        encodeEnvelope(13, {
          type: 'pair_challenge',
          data: { spake_msg_b: '123' },
        }),
      'invalid_payload'
    );

    expectCodecError(
      () =>
        encodeEnvelope(14, {
          type: 'pair_confirm',
          data: { client_confirm: 'aabb' },
        }),
      'invalid_payload'
    );

    expectCodecError(
      () =>
        encodeEnvelope(15, {
          type: 'pair_result',
          data: {
            accepted: true,
            device_id: 'cup-1',
            device_token: HEX64_C,
            pinned_cert_sha256: 'short',
            server_confirm: HEX64_B,
          },
        }),
      'invalid_payload'
    );

    expectCodecError(
      () =>
        encodeEnvelope(16, {
          type: 'pair_result',
          data: {
            accepted: true,
            device_id: 'cup-1',
            device_token: HEX64_C,
            pinned_cert_sha256: HEX64_A,
            server_confirm: 'short',
          },
        }),
      'invalid_payload'
    );

    expectCodecError(
      () =>
        encodeEnvelope(17, {
          type: 'pair_result',
          data: {
            accepted: true,
            device_id: 'cup-1',
            device_token: 'not-64-hex',
            pinned_cert_sha256: HEX64_A,
            server_confirm: HEX64_B,
          },
        }),
      'invalid_payload'
    );

    const rejectedPair = encodeEnvelope(18, {
      type: 'pair_result',
      data: {
        accepted: false,
        device_id: '',
        device_token: '',
        pinned_cert_sha256: HEX64_A,
        server_confirm: HEX64_B,
      },
    });
    const decodedRejected = decodeEnvelope(rejectedPair);
    expect(decodedRejected.message).toEqual({
      type: 'pair_result',
      data: {
        accepted: false,
        device_id: '',
        device_token: '',
        pinned_cert_sha256: HEX64_A,
        server_confirm: HEX64_B,
      },
    });
  });

  it('kiểm tra viseme rỗng, mic_status sai kiểu/seq < 1, payload JSON vượt trần và mcp_message', () => {
    expectCodecError(
      () =>
        encodeEnvelope(19, {
          type: 'viseme',
          data: { turn_epoch: 1, base_seq_id: 1, visemes: [] },
        }),
      'invalid_payload'
    );

    expectCodecError(
      () =>
        encodeEnvelope(20, {
          type: 'mic_status',
          data: { mic_muted: 'yes' as unknown as boolean, seq: 1 },
        }),
      'invalid_payload'
    );

    expectCodecError(
      () =>
        encodeEnvelope(21, {
          type: 'mic_status',
          data: { mic_muted: true, seq: 0 },
        }),
      'invalid_payload'
    );

    expectCodecError(
      () =>
        encodeEnvelope(22, {
          type: 'state',
          data: { state: 'thinking', turn_epoch: 1, detail: 'x'.repeat(MAX_PAYLOAD_BYTES + 16) },
        }),
      'payload_too_large'
    );

    for (const invalidMcp of [null, [], 'raw'] as unknown[]) {
      expectCodecError(
        () =>
          encodeEnvelope(23, {
            type: 'mcp_message',
            data: { payload: invalidMcp as Record<string, unknown> },
          }),
        'invalid_payload'
      );
    }

    const mcpWire = encodeEnvelope(24, {
      type: 'mcp_message',
      data: {
        payload: {
          z: 1,
          jsonrpc: '2.0',
          ignored: undefined,
          params: [{ b: 2, a: 1, skip: undefined }, 'keep'],
        },
      },
    });
    const jsonText = new TextDecoder().decode(mcpWire.subarray(HEADER_BYTES));
    expect(jsonText).toBe('{"jsonrpc":"2.0","params":[{"a":1,"b":2},"keep"],"z":1}');
  });

  it('giải mã gói đơn ném lỗi khi có byte dư, và decodeEnvelopeFromBuffer bọc lỗi ngoài dự kiến từ JSON null', () => {
    const valid = encodeEnvelope(25, {
      type: 'ack_playing',
      data: { turn_epoch: 3, played_seq_id: 9 },
    });
    const withTrailing = new Uint8Array(valid.byteLength + 1);
    withTrailing.set(valid, 0);
    withTrailing[valid.byteLength] = 0x7f;
    expectCodecError(() => decodeEnvelope(withTrailing), 'invalid_payload_length');

    const nullJson = new TextEncoder().encode('null');
    const badHello = buildRawFrame(FrameType.HELLO, nullJson, 26);
    const res = decodeEnvelopeFromBuffer(badHello);
    expect(res.status).toBe('error');
    if (res.status === 'error') {
      expect(res.error).toBeInstanceOf(BodyLinkCodecError);
      expect(res.error.code).toBe('invalid_payload');
      expect(res.error.frameType).toBe(FrameType.HELLO);
    }
  });

  it('giải mã raw JSON kiểm tra nhánh thiếu capabilities, thiếu visemes, và mic_status không hợp lệ', () => {
    const enc = new TextEncoder();

    const rawHello = buildRawFrame(
      FrameType.HELLO,
      enc.encode(
        JSON.stringify({
          protocol_major: 1,
          protocol_minor: 0,
          device_id: 'cup-9',
          device_name: 'Cup 9',
          auth_token: 'abc',
        })
      ),
      27
    );
    const decHello = decodeEnvelope(rawHello);
    expect(decHello.message).toMatchObject({
      type: 'hello',
      data: { device_id: 'cup-9', capabilities: [] },
    });

    const rawAck = buildRawFrame(
      FrameType.HELLO_ACK,
      enc.encode(
        JSON.stringify({
          protocol_major: 1,
          protocol_minor: 0,
          server_id: 'srv-9',
          heartbeat_interval_ms: 5000,
          max_payload_bytes: 65536,
        })
      ),
      28
    );
    const decAck = decodeEnvelope(rawAck);
    expect(decAck.message).toMatchObject({
      type: 'hello_ack',
      data: { server_id: 'srv-9', capabilities: [] },
    });

    const rawVisemeNoArr = buildRawFrame(
      FrameType.VISEME,
      enc.encode(JSON.stringify({ turn_epoch: 1, base_seq_id: 0 })),
      29
    );
    expectCodecError(() => decodeEnvelope(rawVisemeNoArr), 'invalid_payload');

    const rawMicBadBool = buildRawFrame(
      FrameType.MIC_STATUS,
      enc.encode(JSON.stringify({ mic_muted: 'true', seq: 1 })),
      30
    );
    expectCodecError(() => decodeEnvelope(rawMicBadBool), 'invalid_payload');

    const rawMicZeroSeq = buildRawFrame(
      FrameType.MIC_STATUS,
      enc.encode(JSON.stringify({ mic_muted: true, seq: 0 })),
      31
    );
    expectCodecError(() => decodeEnvelope(rawMicZeroSeq), 'invalid_payload');

    // Khẳng định cặp encode/decode đầy đủ cho mic_status hợp lệ không bị hồi quy
    const okMsg: BodyLinkMessage = {
      type: 'mic_status',
      data: { mic_muted: false, seq: 4 },
    };
    expect(decodeEnvelope(encodeEnvelope(32, okMsg)).message).toEqual(okMsg);
  });
});
