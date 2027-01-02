/**
 * userProfile.ts — Chuẩn hoá hồ sơ người dùng trước khi lưu / hiển thị (KD38)
 * ===========================================================================
 * Màn chào chỉ bắt buộc tên gọi; năm sinh và quốc tịch là tuỳ chọn. Khi bỏ
 * trống, các trường tuỳ chọn được lược bỏ khỏi payload gửi xuống lõi để tuyệt
 * đối không ghi số 0 hay chuỗi "undefined" / "null" vào `user_profile.json`.
 */

export function sanitizeOptionalBirthYear(raw: unknown): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return undefined;
    return String(Math.trunc(raw));
  }
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed === "undefined" || trimmed === "null" || trimmed === "NaN") {
    return undefined;
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return trimmed;
}

export function sanitizeOptionalText(raw: unknown): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed === "undefined" || trimmed === "null") {
    return undefined;
  }
  return trimmed;
}

export function buildCleanUserProfilePayload(
  raw: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== "object") return out;

  for (const [key, value] of Object.entries(raw)) {
    if (key === "birthYear" || key === "nationality") continue;
    if (value === undefined || value === null) continue;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed === "undefined" || trimmed === "null") continue;
      out[key] = key === "name" ? trimmed : value;
    } else if (typeof value === "number" && !Number.isFinite(value)) {
      continue;
    } else {
      out[key] = value;
    }
  }

  const birthYear = sanitizeOptionalBirthYear(raw.birthYear);
  if (birthYear !== undefined) {
    out.birthYear = birthYear;
  }

  const nationality = sanitizeOptionalText(raw.nationality);
  if (nationality !== undefined) {
    out.nationality = nationality;
  }

  return out;
}
