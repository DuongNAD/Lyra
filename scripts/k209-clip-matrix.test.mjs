import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  classifyMatrixCell,
  discoverCanonicalVrmaClips,
  evaluateArmTorsoClipping,
  evaluateHairFaceClipping,
  selectClipKeyframes,
} from './k209-clip-matrix-lib.mjs';

test('discoverCanonicalVrmaClips ưu tiên song-dong > tu-nhien > case > mac > lead và hỗ trợ --all', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'k209-test-'));
  try {
    const mk = (rel) => {
      const full = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, 'vrma');
    };
    mk('lead/lyra_happy_v2.vrma');
    mk('tu-nhien/clips/lyra_happy_v2.vrma');
    mk('song-dong/clips/lyra_happy_v2.vrma');
    mk('mac/lyra_thinking.vrma');
    mk('tu-nhien/clips/lyra_thinking.vrma');
    mk('case/lyra_walk.vrma');

    const dedup = discoverCanonicalVrmaClips(tmp, { includeAll: false });
    assert.equal(dedup.length, 3);
    const byId = Object.fromEntries(dedup.map((c) => [c.clipId, c]));
    assert.equal(byId.lyra_happy_v2.group, 'song-dong');
    assert.equal(byId.lyra_thinking.group, 'tu-nhien');
    assert.equal(byId.lyra_walk.group, 'case');

    const all = discoverCanonicalVrmaClips(tmp, { includeAll: true });
    assert.equal(all.length, 6);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('selectClipKeyframes chọn đúng mốc đầu, giữa và đỉnh biên độ động tác', () => {
  const samples = [
    { t: 0.0, score: 0.1 },
    { t: 0.3, score: 0.4 },
    { t: 0.8, score: 1.95 },
    { t: 1.0, score: 1.1 },
    { t: 1.6, score: 0.6 },
  ];
  const kf = selectClipKeyframes(2.0, samples);
  assert.equal(kf.startS, 0.1);
  assert.equal(kf.midS, 1.0);
  assert.equal(kf.peakS, 0.8);
  assert.equal(kf.peakScore, 1.95);

  // Fallback khi không có mẫu vận động
  const fallback = selectClipKeyframes(4.0, []);
  assert.equal(fallback.startS, 0.2);
  assert.equal(fallback.midS, 2.0);
  assert.equal(fallback.peakS, 2.88);
});

test('evaluateArmTorsoClipping bỏ qua tay ở ngoài/chạm nông và gắn cờ tay đi sâu vào hộp bao thân', () => {
  const torso = {
    yMin: -0.05,
    yMax: 0.42,
    cx: 0,
    cz: 0,
    rxLower: 0.11,
    rzLower: 0.08,
    rxUpper: 0.12,
    rzUpper: 0.09,
  };

  // Tay ở ngoài hộp bao thân -> an toàn
  const clear = evaluateArmTorsoClipping(
    [
      { bone: 'leftHand', x: 0.18, y: 0.12, z: 0.04 },
      { bone: 'rightLowerArm', x: -0.17, y: 0.22, z: 0.05 },
    ],
    torso,
    0.016,
  );
  assert.equal(clear.flagged, false);
  assert.equal(clear.maxPenetrationMm, 0);

  // Tay chạm bề mặt nông (ngoài hộp bao 10 mm => với bán kính cẳng tay 22 mm chỉ chạm ~12 mm < 16 mm) -> không báo giả
  const shallow = evaluateArmTorsoClipping(
    [{ bone: 'rightHand', x: 0.125, y: 0.15, z: 0.0 }],
    torso,
    0.016,
  );
  assert.equal(shallow.flagged, false);

  // Bàn tay/cẳng tay đâm sâu 52 mm vào trong thân -> gắn cờ nghi xuyên!
  const deep = evaluateArmTorsoClipping(
    [
      { bone: 'leftLowerArm', x: 0.16, y: 0.2, z: 0.02 },
      { bone: 'leftHand', x: 0.05, y: 0.2, z: 0.01 },
    ],
    torso,
    0.016,
  );
  assert.equal(deep.flagged, true);
  assert.equal(deep.worstBone, 'leftHand');
  assert.ok(deep.maxPenetrationMm > 50, `kỳ vọng xuyên > 50 mm, nhận ${deep.maxPenetrationMm}`);
});

test('evaluateHairFaceClipping không báo giả tóc gáy/tóc mái ngoài mặt và bắt tóc đâm lõi mặt', () => {
  const face = {
    cx: 0,
    cy: 0.06,
    cz: 0.03,
    rx: 0.062,
    ry: 0.072,
    rz: 0.064,
    faceMinZ: 0.02,
  };

  // Tóc gáy sau đầu (z < 0) và tóc mái rủ ngoài da trán (z = 0.11 > cz+rz) -> an toàn
  const safe = evaluateHairFaceClipping(
    [
      { joint: 'Hair_back1', x: 0.0, y: 0.04, z: -0.04 },
      { joint: 'HairBang1', x: 0.01, y: 0.09, z: 0.105 },
    ],
    face,
    0.010,
  );
  assert.equal(safe.flagged, false);

  // Lọn tóc đâm thẳng vào vùng mắt/mũi (x=0.01, y=0.06, z=0.045) -> gắn cờ!
  const pierce = evaluateHairFaceClipping(
    [{ joint: 'HairSideL_2', x: 0.01, y: 0.06, z: 0.045 }],
    face,
    0.010,
  );
  assert.equal(pierce.flagged, true);
  assert.equal(pierce.worstJoint, 'HairSideL_2');
  assert.ok(pierce.maxPenetrationMm > 30);
});

test('classifyMatrixCell gộp chẩn đoán 3 khung hình (start/mid/peak) chính xác', () => {
  const okCell = classifyMatrixCell([
    { tag: 'start', arm: { flagged: false, maxPenetrationMm: 0 }, hair: { flagged: false, maxPenetrationMm: 0 } },
    { tag: 'mid', arm: { flagged: false, maxPenetrationMm: 4.2 }, hair: { flagged: false, maxPenetrationMm: 0 } },
    { tag: 'peak', arm: { flagged: false, maxPenetrationMm: 8.1 }, hair: { flagged: false, maxPenetrationMm: 2.0 } },
  ]);
  assert.equal(okCell.status, 'ok');
  assert.deepEqual(okCell.reasons, []);

  const suspectCell = classifyMatrixCell([
    { tag: 'start', arm: { flagged: false, maxPenetrationMm: 0 }, hair: { flagged: false, maxPenetrationMm: 0 } },
    {
      tag: 'mid',
      arm: { flagged: true, maxPenetrationMm: 34.5, worstBone: 'leftHand' },
      hair: { flagged: false, maxPenetrationMm: 0 },
    },
    {
      tag: 'peak',
      arm: { flagged: true, maxPenetrationMm: 48.2, worstBone: 'leftLowerArm' },
      hair: { flagged: true, maxPenetrationMm: 19.7, worstJoint: 'HairBang2' },
    },
  ]);
  assert.equal(suspectCell.status, 'suspect');
  assert.deepEqual(suspectCell.reasons, ['tay_vao_than', 'toc_qua_mat']);
  assert.equal(suspectCell.maxArmPenMm, 48.2);
  assert.equal(suspectCell.maxHairPenMm, 19.7);
  assert.equal(suspectCell.worstArmBone, 'leftLowerArm');
  assert.equal(suspectCell.worstHairJoint, 'HairBang2');
  assert.equal(suspectCell.worstFrame, 'peak');
});
