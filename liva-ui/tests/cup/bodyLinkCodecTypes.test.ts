import { describe, expect, it } from 'vitest';
import { BodyLinkCodecError, decodeEnvelope, encodeEnvelope, FrameType } from '../../src/cup/bodyLinkCodec';

/** Dựng khung Body Link v1 với payload JSON thô (không qua encoder) để thử đầu vào hỏng. */
function jsonFrame(op: number, body: unknown): Uint8Array {
  const payload = new TextEncoder().encode(JSON.stringify(body));
  const out = new Uint8Array(12 + payload.byteLength);
  const dv = new DataView(out.buffer);
  out[0] = 1;
  out[1] = op;
  dv.setUint16(2, 0, true);
  dv.setUint32(4, 1, true);
  dv.setUint32(8, payload.byteLength, true);
  out.set(payload, 12);
  return out;
}

const HEX64 = 'ab'.repeat(32);

interface Case {
  name: string;
  op: number;
  ok: Record<string, unknown>;
  /** Trường bắt buộc: bỏ đi thì khung phải bị từ chối. */
  required: string[];
  /** Trường -> giá trị sai kiểu. */
  wrongType: Record<string, unknown>;
}

const CASES: Case[] = [
  {
    name: 'viseme',
    op: FrameType.VISEME,
    ok: { turn_epoch: 1, base_seq_id: 0, visemes: [{ v: 'aa', t_ms: 0 }, { v: 'ee', t_ms: 10 }] },
    required: ['turn_epoch', 'base_seq_id', 'visemes'],
    wrongType: { turn_epoch: '1', base_seq_id: null, visemes: 'aa' },
  },
  {
    name: 'hello',
    op: FrameType.HELLO,
    ok: { protocol_major: 1, protocol_minor: 0, device_id: 'cup-1', device_name: 'Cup', auth_token: 'tok', capabilities: [] },
    required: ['protocol_major', 'protocol_minor', 'device_id', 'device_name', 'auth_token'],
    wrongType: { protocol_minor: '0', device_name: 5, auth_token: null, capabilities: 'x' },
  },
  {
    name: 'hello_ack',
    op: FrameType.HELLO_ACK,
    ok: { protocol_major: 1, protocol_minor: 0, server_id: 's', heartbeat_interval_ms: 5000, max_payload_bytes: 262144, capabilities: [] },
    required: ['protocol_major', 'protocol_minor', 'server_id', 'heartbeat_interval_ms', 'max_payload_bytes'],
    wrongType: { protocol_minor: '0', server_id: 7, heartbeat_interval_ms: '5000', max_payload_bytes: '9', capabilities: [1] },
  },
  {
    name: 'error',
    op: FrameType.ERROR,
    ok: { code: 'ERR_INTERNAL', message: 'x', fatal: false },
    required: ['code', 'message', 'fatal'],
    wrongType: { code: 'ERR_LẠ', message: 1, fatal: 'false', ref_seq_id: 'a' },
  },
  {
    name: 'pair_start',
    op: FrameType.PAIR_START,
    ok: { protocol_major: 1, device_id: 'cup-1', device_name: 'Cup', spake_msg_a: 'abcd' },
    required: ['protocol_major', 'device_id', 'device_name', 'spake_msg_a'],
    wrongType: { device_name: 3, spake_msg_a: 12 },
  },
  {
    name: 'pair_challenge',
    op: FrameType.PAIR_CHALLENGE,
    ok: { spake_msg_b: 'abcd' },
    required: ['spake_msg_b'],
    wrongType: { spake_msg_b: 12 },
  },
  {
    name: 'pair_confirm',
    op: FrameType.PAIR_CONFIRM,
    ok: { client_confirm: HEX64 },
    required: ['client_confirm'],
    wrongType: { client_confirm: 12 },
  },
  {
    name: 'pair_result',
    op: FrameType.PAIR_RESULT,
    ok: { accepted: true, device_id: 'cup-1', device_token: HEX64, pinned_cert_sha256: HEX64, server_confirm: HEX64 },
    required: ['accepted', 'device_id', 'device_token', 'pinned_cert_sha256', 'server_confirm'],
    wrongType: { accepted: 'true', device_id: 4, device_token: 4, pinned_cert_sha256: 4, server_confirm: 4 },
  },
  {
    name: 'state',
    op: FrameType.STATE,
    ok: { state: 'speaking', turn_epoch: 2 },
    required: ['state', 'turn_epoch'],
    wrongType: { state: 'dancing', turn_epoch: '2', detail: 5 },
  },
  {
    name: 'presence',
    op: FrameType.PRESENCE,
    ok: { state: 'present', source: 'pir', timestamp_ms: 10 },
    required: ['state', 'source', 'timestamp_ms'],
    wrongType: { state: 'gone', source: 'radar', timestamp_ms: '10', confidence: '0.5' },
  },
  {
    name: 'mic_status',
    op: FrameType.MIC_STATUS,
    ok: { mic_muted: true, seq: 1 },
    required: ['mic_muted', 'seq'],
    wrongType: { mic_muted: 'true', seq: '1' },
  },
];

describe('bodyLinkCodec.ts — kiểm kiểu trường JSON như serde bên Rust', () => {
  for (const c of CASES) {
    describe(c.name, () => {
      it('khung hợp lệ vẫn qua', () => {
        expect(() => decodeEnvelope(jsonFrame(c.op, c.ok))).not.toThrow();
      });

      it.each(c.required)('thiếu trường bắt buộc %s bị từ chối', (field) => {
        const body = { ...c.ok };
        delete body[field];
        expect(() => decodeEnvelope(jsonFrame(c.op, body))).toThrow(BodyLinkCodecError);
      });

      it.each(Object.keys(c.wrongType))('trường %s sai kiểu bị từ chối', (field) => {
        const body = { ...c.ok, [field]: c.wrongType[field] };
        expect(() => decodeEnvelope(jsonFrame(c.op, body))).toThrow(BodyLinkCodecError);
      });

      it('payload không phải object bị từ chối', () => {
        expect(() => decodeEnvelope(jsonFrame(c.op, [c.ok]))).toThrow(BodyLinkCodecError);
        expect(() => decodeEnvelope(jsonFrame(c.op, null))).toThrow(BodyLinkCodecError);
      });
    });
  }

  it('viseme: cue thiếu t_ms hoặc t_ms kiểu chuỗi không lọt vào timeline (ca ứng viên)', () => {
    const base = { turn_epoch: 1, base_seq_id: 0 };
    expect(() =>
      decodeEnvelope(jsonFrame(FrameType.VISEME, { ...base, visemes: [{ v: 'aa', t_ms: 0 }, { v: 'ee' }] }))
    ).toThrow(BodyLinkCodecError);
    expect(() =>
      decodeEnvelope(jsonFrame(FrameType.VISEME, { ...base, visemes: [{ v: 'aa', t_ms: 0 }, { v: 'ee', t_ms: '5' }] }))
    ).toThrow(BodyLinkCodecError);
    expect(() =>
      decodeEnvelope(jsonFrame(FrameType.VISEME, { ...base, visemes: [{ v: 'aa', t_ms: 0 }, { v: 7, t_ms: 5 }] }))
    ).toThrow(BodyLinkCodecError);
    expect(() =>
      decodeEnvelope(jsonFrame(FrameType.VISEME, { ...base, visemes: [{ v: 'aa', t_ms: 0 }, { v: 'ee', t_ms: -5 }] }))
    ).toThrow(BodyLinkCodecError);
  });

  it('trường Option / serde(default) được phép thiếu', () => {
    const hello = { protocol_major: 1, protocol_minor: 0, device_id: 'c', device_name: 'n', auth_token: 't' };
    const env = decodeEnvelope(jsonFrame(FrameType.HELLO, hello));
    expect(env.message).toMatchObject({ type: 'hello', data: { capabilities: [] } });
    expect(() => decodeEnvelope(jsonFrame(FrameType.ERROR, { code: 'ERR_INTERNAL', message: 'x', fatal: true }))).not.toThrow();
    expect(() => decodeEnvelope(jsonFrame(FrameType.STATE, { state: 'idle', turn_epoch: 0 }))).not.toThrow();
    expect(() =>
      decodeEnvelope(jsonFrame(FrameType.PRESENCE, { state: 'away', source: 'manual', timestamp_ms: 1 }))
    ).not.toThrow();
  });

  it('device_id vượt 64 byte hoặc có ký tự điều khiển bị từ chối như Rust', () => {
    const hello = { protocol_major: 1, protocol_minor: 0, device_name: 'n', auth_token: 't' };
    expect(() => decodeEnvelope(jsonFrame(FrameType.HELLO, { ...hello, device_id: 'c'.repeat(64) }))).not.toThrow();
    expect(() => decodeEnvelope(jsonFrame(FrameType.HELLO, { ...hello, device_id: 'c'.repeat(65) }))).toThrow(
      BodyLinkCodecError
    );
    expect(() => decodeEnvelope(jsonFrame(FrameType.HELLO, { ...hello, device_id: 'a\nb' }))).toThrow(
      BodyLinkCodecError
    );
  });

  it('PAIR_RESULT accepted=true phải kiểm assertDeviceId ở cả giải mã lẫn mã hoá (LC08)', () => {
    const base = {
      accepted: true,
      device_token: HEX64,
      pinned_cert_sha256: HEX64,
      server_confirm: HEX64,
    };
    expect(() => decodeEnvelope(jsonFrame(FrameType.PAIR_RESULT, { ...base, device_id: 'c'.repeat(64) }))).not.toThrow();
    for (const badId of ['c'.repeat(65), 'cup\x00evil', 'cup\nid', 'cup\x7fid', '']) {
      expect(() => decodeEnvelope(jsonFrame(FrameType.PAIR_RESULT, { ...base, device_id: badId }))).toThrow(
        BodyLinkCodecError
      );
      expect(() =>
        encodeEnvelope(1, { type: 'pair_result', data: { ...base, device_id: badId } })
      ).toThrow(BodyLinkCodecError);
    }
    // accepted=false vẫn cho phép device_id rỗng
    expect(() =>
      decodeEnvelope(
        jsonFrame(FrameType.PAIR_RESULT, {
          accepted: false,
          device_id: '',
          device_token: '',
          pinned_cert_sha256: HEX64,
          server_confirm: HEX64,
        })
      )
    ).not.toThrow();
  });

  it('PAIR_RESULT accepted=false vẫn phải từ chối device_id / device_token khác rỗng không hợp lệ (LG04-507-1)', () => {
    const base = {
      accepted: false,
      pinned_cert_sha256: HEX64,
      server_confirm: HEX64,
    };

    // Giá trị rỗng hoặc hợp lệ vẫn qua cả decode lẫn encode
    for (const okCase of [
      { ...base, device_id: '', device_token: '' },
      { ...base, device_id: 'cup-1', device_token: '' },
    ]) {
      expect(() => decodeEnvelope(jsonFrame(FrameType.PAIR_RESULT, okCase))).not.toThrow();
      expect(() => encodeEnvelope(1, { type: 'pair_result', data: okCase })).not.toThrow();
    }

    // device_id khác rỗng chứa ký tự điều khiển / quá 64 byte / toàn khoảng trắng bị từ chối cả decode lẫn encode
    for (const badId of ['evil\u0000\ninject', 'cup\nid', 'cup\x7fid', 'c'.repeat(65), '   ']) {
      expect(() =>
        decodeEnvelope(jsonFrame(FrameType.PAIR_RESULT, { ...base, device_id: badId, device_token: '' }))
      ).toThrow(BodyLinkCodecError);
      expect(() =>
        encodeEnvelope(1, { type: 'pair_result', data: { ...base, device_id: badId, device_token: '' } })
      ).toThrow(BodyLinkCodecError);
    }

    // device_token khác rỗng không phải 64 ký tự hex (kể cả chứa NUL/newline) bị từ chối cả decode lẫn encode
    for (const badTok of ['bad\u0000tok', 'not-64-hex', 'aa\nbb']) {
      expect(() =>
        decodeEnvelope(jsonFrame(FrameType.PAIR_RESULT, { ...base, device_id: '', device_token: badTok }))
      ).toThrow(BodyLinkCodecError);
      expect(() =>
        encodeEnvelope(1, { type: 'pair_result', data: { ...base, device_id: '', device_token: badTok } })
      ).toThrow(BodyLinkCodecError);
    }
  });

  it('MIC_STATUS.seq và toBigUint64 từ chối số vượt miền an toàn / tràn u64 (1e30, 2**64, 2**53) (LC08)', () => {
    for (const badSeq of [1e30, 2 ** 64, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() =>
        decodeEnvelope(jsonFrame(FrameType.MIC_STATUS, { mic_muted: true, seq: badSeq }))
      ).toThrow(BodyLinkCodecError);
      expect(() =>
        encodeEnvelope(1, { type: 'mic_status', data: { mic_muted: true, seq: badSeq } })
      ).toThrow(BodyLinkCodecError);
      expect(() =>
        encodeEnvelope(1, { type: 'mic_in', data: { timestamp_ms: badSeq, samples: [0] } })
      ).toThrow(BodyLinkCodecError);
    }
    // Giá trị hợp lệ trong miền safe integer (cả number và bigint) vẫn qua
    expect(() =>
      decodeEnvelope(jsonFrame(FrameType.MIC_STATUS, { mic_muted: false, seq: Number.MAX_SAFE_INTEGER }))
    ).not.toThrow();
    expect(() =>
      encodeEnvelope(1, { type: 'mic_status', data: { mic_muted: false, seq: BigInt(Number.MAX_SAFE_INTEGER) } })
    ).not.toThrow();
    // BigInt lớn hơn MAX_SAFE_INTEGER trong khung nhị phân MIC_IN vẫn hợp lệ miễn <= MAX_U64, còn JSON MIC_STATUS phải từ chối để tránh mất độ chính xác
    expect(() =>
      encodeEnvelope(1, { type: 'mic_in', data: { timestamp_ms: 0xffff_ffff_ffff_ffffn, samples: [1] } })
    ).not.toThrow();
    expect(() =>
      encodeEnvelope(1, { type: 'mic_status', data: { mic_muted: true, seq: 0xffff_ffff_ffff_ffffn } })
    ).toThrow(BodyLinkCodecError);
  });
});
