import { describe, expect, it } from 'vitest';
import {
  FrameType,
  decodeEnvelope,
  encodeEnvelope,
  type BodyLinkMessage,
} from '../../src/cup/bodyLinkCodec';
import { extractCupSubtitleFromStateDetail } from '../../src/cup/cupTextLayer';

/** Khung STATE thô với payload JSON tuỳ ý, như lõi gửi trên dây. */
function stateFrame(payload: Record<string, unknown>): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(payload));
  const bytes = new Uint8Array(12 + body.length);
  const view = new DataView(bytes.buffer);
  view.setUint8(0, 1);
  view.setUint8(1, FrameType.STATE);
  view.setUint32(4, 1, true);
  view.setUint32(8, body.length, true);
  bytes.set(body, 12);
  return bytes;
}

const decode = (payload: Record<string, unknown>) => decodeEnvelope(stateFrame(payload)).message;
const base = { state: 'speaking', turn_epoch: 2 };

describe('nhãn cảm xúc trên STATE của cốc', () => {
  it('giữ nhãn thuộc tập đóng qua mã hoá và giải mã', () => {
    const message: BodyLinkMessage = {
      type: 'state',
      data: { state: 'speaking', turn_epoch: 2, emotion: 'sad' },
    };
    expect(decodeEnvelope(encodeEnvelope(1, message)).message).toEqual(message);
  });

  it('nhãn lạ hoặc sai kiểu: khung vẫn là khung cảm xúc (rỗng), không thành trạng thái thật', () => {
    for (const emotion of ['bored', 7]) {
      expect(decode({ ...base, emotion })).toEqual({ type: 'state', data: { ...base, emotion: null } });
    }
  });

  it('lõi cũ không gửi trường này', () => {
    expect(decode(base)).toEqual({ type: 'state', data: base });
  });

  it('chuỗi máy cup_announce không thành phụ đề', () => {
    expect(extractCupSubtitleFromStateDetail('speaking', 'cup_announce')).toBeNull();
    expect(extractCupSubtitleFromStateDetail('speaking', 'Đã tới giờ')).toBe('Đã tới giờ');
  });
});
