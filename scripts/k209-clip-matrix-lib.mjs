/**
 * k209-clip-matrix-lib.mjs — Thư viện thuần cho công cụ ma trận clip × nhân vật (K209)
 * ====================================================================================
 * - Khám phá và chọn bản chuẩn mới nhất của mỗi clip `.vrma` trong `artifacts/anim-v1/**`
 *   theo thứ tự ưu tiên: `song-dong > tu-nhien > case > mac > lead` (hoặc toàn bộ khi `--all`).
 * - Chọn 3 mốc khung hình: đầu (`start`), giữa (`mid`), đỉnh động tác (`peak`).
 * - Đánh dấu ô nghi xuyên:
 *   1. Bàn tay / cẳng tay đi sâu vào hộp bao elip của thân (`arm_in_torso`).
 *   2. Khớp/lưới tóc đâm sâu vào vùng lõi mặt phía trước (`hair_in_face`).
 *
 * Thuần ES Module, không sửa 4 tệp avatar, chạy trực tiếp được bằng `node --test` và trình duyệt.
 */
import fs from 'node:fs';
import path from 'node:path';

/** Độ ưu tiên nguồn thư mục trong `artifacts/anim-v1/**` (số lớn hơn = bản mới hơn). */
export const SOURCE_GROUP_PRIORITY = {
  'song-dong': 50,
  'tu-nhien': 40,
  case: 35,
  mac: 20,
  lead: 10,
};

/** Ngưỡng xuyên mặc định (có tính bán kính cẳng tay ~22 mm) để phân biệt chạm nhẹ hợp lệ với xuyên thật. */
export const DEFAULT_ARM_RADIUS_M = 0.022;
export const DEFAULT_ARM_TORSO_MARGIN_M = 0.016; // lưới cẳng tay/bàn tay xuyên > 16 mm vào hộp bao thân
export const DEFAULT_HAIR_FACE_MARGIN_M = 0.010; // 10 mm đâm vào lõi mặt trước

function finiteOr(v, fallback = 0) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function clamp(v, lo, hi) {
  if (!Number.isFinite(v)) return lo;
  return v <= lo ? lo : v >= hi ? hi : v;
}

/** Xác định tên nhóm nguồn từ đường dẫn tương đối trong `artifacts/anim-v1/`. */
export function resolveSourceGroup(relPath) {
  const norm = String(relPath).replace(/\\/g, '/').replace(/^\/+/, '');
  const seg = norm.split('/')[0] || 'other';
  return seg;
}

/** Quét đệ quy mọi tệp `.vrma` trong `animRoot` và lọc bản chuẩn mới nhất (trừ khi `includeAll=true`). */
export function discoverCanonicalVrmaClips(animRoot, options = {}) {
  const includeAll = Boolean(options.includeAll);
  const found = [];

  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.vrma')) {
        const rel = path.relative(animRoot, full).replace(/\\/g, '/');
        const group = resolveSourceGroup(rel);
        const clipId = ent.name.replace(/\.vrma$/i, '');
        const priority = SOURCE_GROUP_PRIORITY[group] ?? 5;
        found.push({
          clipId,
          fileName: ent.name,
          group,
          priority,
          relPath: rel,
          fullPath: full,
        });
      }
    }
  }

  walk(animRoot);
  found.sort((a, b) => a.relPath.localeCompare(b.relPath));

  if (includeAll) {
    return found.map((item) => ({
      ...item,
      uniqueKey: `${item.group}__${item.clipId}`,
    }));
  }

  const byClipId = new Map();
  for (const item of found) {
    const prev = byClipId.get(item.clipId);
    if (!prev || item.priority > prev.priority) {
      byClipId.set(item.clipId, item);
    }
  }

  return Array.from(byClipId.values())
    .sort((a, b) => a.clipId.localeCompare(b.clipId))
    .map((item) => ({
      ...item,
      uniqueKey: item.clipId,
    }));
}

/**
 * Chọn 3 mốc khung hình (`startS`, `midS`, `peakS`) cho một clip:
 * - `startS`: đầu động tác (`5%` thời lượng, tránh khung 0 cứng).
 * - `midS`: giữa động tác (`50%` thời lượng).
 * - `peakS`: thời điểm có điểm biên độ vận động lớn nhất trong `[12%..88%]` thời lượng
 *   (ưu tiên khác `startS`/`midS` tối thiểu `8%` thời lượng nếu đỉnh gần bằng nhau).
 */
export function selectClipKeyframes(durationS, motionSamples = []) {
  const dur = Math.max(0.05, finiteOr(durationS, 1.0));
  const startS = Number((dur * 0.05).toFixed(4));
  const midS = Number((dur * 0.5).toFixed(4));

  const valid = (Array.isArray(motionSamples) ? motionSamples : [])
    .filter((s) => s && Number.isFinite(s.t) && Number.isFinite(s.score))
    .filter((s) => s.t >= dur * 0.12 && s.t <= dur * 0.88);

  if (valid.length === 0) {
    return {
      startS,
      midS,
      peakS: Number((dur * 0.72).toFixed(4)),
      peakScore: 0,
    };
  }

  let best = valid[0];
  for (const s of valid) {
    const distBonus = Math.abs(s.t - midS) >= dur * 0.08 ? 1.0 : 0.96;
    const bestBonus = Math.abs(best.t - midS) >= dur * 0.08 ? 1.0 : 0.96;
    if (s.score * distBonus > best.score * bestBonus) {
      best = s;
    }
  }

  return {
    startS,
    midS,
    peakS: Number(clamp(best.t, 0, dur).toFixed(4)),
    peakScore: Number(best.score.toFixed(4)),
  };
}

/**
 * Đánh giá xuyên bàn tay / cẳng tay vào hộp bao elip của thân (trong hệ toạ độ cục bộ của thân).
 *
 * `torsoBox`:
 * - `yMin`, `yMax`: dải chiều cao thân trên/hông theo cục bộ thân (m)
 * - `cx`, `cz`: tâm ngang/trước-sau cục bộ (m)
 * - `rxLower`, `rzLower`: bán trục elip ở đáy thân (hông/eo dưới)
 * - `rxUpper`, `rzUpper`: bán trục elip ở ngực trên
 */
export function evaluateArmTorsoClipping(
  armPointsLocal,
  torsoBox,
  marginM = DEFAULT_ARM_TORSO_MARGIN_M,
  armRadiusM = DEFAULT_ARM_RADIUS_M,
) {
  if (!torsoBox || !Array.isArray(armPointsLocal) || armPointsLocal.length === 0) {
    return { flagged: false, maxPenetrationMm: 0, worstBone: null, insideCount: 0 };
  }

  const yMin = finiteOr(torsoBox.yMin, -0.1);
  const yMax = finiteOr(torsoBox.yMax, 0.45);
  const spanY = Math.max(0.05, yMax - yMin);
  const cx = finiteOr(torsoBox.cx, 0);
  const czLower = finiteOr(torsoBox.czLower, finiteOr(torsoBox.cz, 0));
  const czUpper = finiteOr(torsoBox.czUpper, finiteOr(torsoBox.cz, 0));
  const margin = Math.max(0, finiteOr(marginM, DEFAULT_ARM_TORSO_MARGIN_M));
  const armR = Math.max(0, finiteOr(armRadiusM, DEFAULT_ARM_RADIUS_M));

  let maxPenM = 0;
  let worstBone = null;
  let insideCount = 0;

  for (const pt of armPointsLocal) {
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y) || !Number.isFinite(pt.z)) continue;
    if (pt.y < yMin || pt.y > yMax) continue;

    const u = clamp((pt.y - yMin) / spanY, 0, 1);
    const cz = czLower * (1 - u) + czUpper * u;
    const rx = Math.max(0.03, finiteOr(torsoBox.rxLower, 0.11) * (1 - u) + finiteOr(torsoBox.rxUpper, 0.12) * u);
    const rz = Math.max(0.03, finiteOr(torsoBox.rzLower, 0.08) * (1 - u) + finiteOr(torsoBox.rzUpper, 0.09) * u);

    const dx = pt.x - cx;
    const dz = pt.z - cz;
    const normDist = Math.hypot(dx / rx, dz / rz);

    // Chiều sâu xuyên tính cả bán kính thực của cẳng tay/bàn tay (`armR`, ~22 mm)
    const dirLen = Math.hypot(dx, dz);
    const localRadius = dirLen > 1e-6 ? dirLen / normDist : Math.min(rx, rz);
    const signedCenterPenM = localRadius * (1.0 - normDist);
    const penM = signedCenterPenM + armR;
    if (penM > margin) {
      insideCount += 1;
      if (penM > maxPenM) {
        maxPenM = penM;
        worstBone = pt.bone || pt.label || 'arm';
      }
    }
  }

  return {
    flagged: maxPenM > margin,
    maxPenetrationMm: Number((maxPenM * 1000).toFixed(1)),
    worstBone,
    insideCount,
  };
}

/**
 * Đánh giá tóc đâm vào vùng lõi khuôn mặt phía trước (trong hệ toạ độ cục bộ của xương `head`).
 *
 * Chỉ bắt các điểm tóc đi vào vùng lõi phía trước tai (`z >= faceMinZ`, nằm trong elip 3D của
 * hốc mắt/mũi/má đã co lùi một khoảng `marginM`), để tóc mái rủ bình thường ngoài da trán không bị
 * báo nhầm.
 */
export function evaluateHairFaceClipping(
  hairPointsHeadLocal,
  faceEllipsoid,
  marginM = DEFAULT_HAIR_FACE_MARGIN_M,
) {
  if (!faceEllipsoid || !Array.isArray(hairPointsHeadLocal) || hairPointsHeadLocal.length === 0) {
    return { flagged: false, maxPenetrationMm: 0, worstJoint: null, insideCount: 0 };
  }

  const cx = finiteOr(faceEllipsoid.cx, 0);
  const cy = finiteOr(faceEllipsoid.cy, 0.06);
  const cz = finiteOr(faceEllipsoid.cz, 0.03);
  const rx = Math.max(0.025, finiteOr(faceEllipsoid.rx, 0.062));
  const ry = Math.max(0.03, finiteOr(faceEllipsoid.ry, 0.075));
  const rz = Math.max(0.025, finiteOr(faceEllipsoid.rz, 0.065));
  const faceMinZ = finiteOr(faceEllipsoid.faceMinZ, cz - rz * 0.15);
  const margin = Math.max(0, finiteOr(marginM, DEFAULT_HAIR_FACE_MARGIN_M));

  let maxPenM = 0;
  let worstJoint = null;
  let insideCount = 0;

  for (const pt of hairPointsHeadLocal) {
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y) || !Number.isFinite(pt.z)) continue;
    // Chỉ xét nửa trước khuôn mặt (phía mũi/mắt/má), bỏ qua tóc gáy sau đầu
    if (pt.z < faceMinZ) continue;

    const dx = pt.x - cx;
    const dy = pt.y - cy;
    const dz = pt.z - cz;
    const normDist = Math.hypot(dx / rx, dy / ry, dz / rz);

    if (normDist < 1.0) {
      const dirLen = Math.hypot(dx, dy, dz);
      const localRadius = dirLen > 1e-6 ? dirLen / normDist : Math.min(rx, ry, rz);
      const penM = localRadius * (1.0 - normDist);
      if (penM > margin) {
        insideCount += 1;
        if (penM > maxPenM) {
          maxPenM = penM;
          worstJoint = pt.joint || pt.label || 'hair';
        }
      }
    }
  }

  return {
    flagged: maxPenM > margin,
    maxPenetrationMm: Number((maxPenM * 1000).toFixed(1)),
    worstJoint,
    insideCount,
  };
}

/** Tổng hợp chẩn đoán qua 3 khung hình (`start`, `mid`, `peak`) của một ô (clip × nhân vật). */
export function classifyMatrixCell(frameDiagnostics) {
  const frames = Array.isArray(frameDiagnostics) ? frameDiagnostics : [];
  let maxArmPenMm = 0;
  let maxHairPenMm = 0;
  let armFlagged = false;
  let hairFlagged = false;
  let worstArmBone = null;
  let worstHairJoint = null;
  let worstFrame = null;

  for (const f of frames) {
    if (!f) continue;
    const arm = f.arm || {};
    const hair = f.hair || {};
    if (arm.flagged) {
      armFlagged = true;
      if (finiteOr(arm.maxPenetrationMm, 0) > maxArmPenMm) {
        maxArmPenMm = arm.maxPenetrationMm;
        worstArmBone = arm.worstBone ?? null;
        worstFrame = f.tag ?? worstFrame;
      }
    } else if (finiteOr(arm.maxPenetrationMm, 0) > maxArmPenMm) {
      maxArmPenMm = arm.maxPenetrationMm;
    }

    if (hair.flagged) {
      hairFlagged = true;
      if (finiteOr(hair.maxPenetrationMm, 0) > maxHairPenMm) {
        maxHairPenMm = hair.maxPenetrationMm;
        worstHairJoint = hair.worstJoint ?? null;
        if (!armFlagged) worstFrame = f.tag ?? worstFrame;
      }
    } else if (finiteOr(hair.maxPenetrationMm, 0) > maxHairPenMm) {
      maxHairPenMm = hair.maxPenetrationMm;
    }
  }

  const reasons = [];
  if (armFlagged) reasons.push('tay_vao_than');
  if (hairFlagged) reasons.push('toc_qua_mat');

  return {
    status: reasons.length > 0 ? 'suspect' : 'ok',
    reasons,
    maxArmPenMm: Number(maxArmPenMm.toFixed(1)),
    maxHairPenMm: Number(maxHairPenMm.toFixed(1)),
    worstArmBone,
    worstHairJoint,
    worstFrame,
  };
}
