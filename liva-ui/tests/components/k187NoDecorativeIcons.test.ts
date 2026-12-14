import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const UI_ROOT = path.resolve(__dirname, "../..");

const EXCLUDED_FILES = new Set([
  "VRMEngine.vue",
  "use3DModel.ts",
  "useAvatarWorkerBridge.ts",
  "avatarWorker.ts",
  "CupApp.vue",
]);

const DECORATIVE_ICON_RE =
  /[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{2300}-\u{23FF}\u{2139}\u{21BA}\u{21BB}\u{FE0F}\u{2B50}\u{2B55}]/gu;

// Ký hiệu chức năng nhỏ gọn được phép giữ lại (sao tầm quan trọng, nút đóng/gửi có aria-label,
// dấu mở rộng accordion, dấu kiểm bảng kiểm tra hệ thống).
const ALLOWED_FUNCTIONAL_GLYPHS = new Set(["★", "✕", "×", "✓", "✗", "▶", "⌄", "●", "➤"]);

function collectUiFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const relDir = path.relative(UI_ROOT, full).replace(/\\/g, "/");
      if (relDir === "src/cup" || relDir.startsWith("src/cup/")) continue;
      results.push(...collectUiFiles(full));
    } else if (/\.(vue|ts|js|html|css)$/.test(entry.name)) {
      if (EXCLUDED_FILES.has(entry.name)) continue;
      results.push(full);
    }
  }
  return results;
}

function stripNonVisibleLines(relPath: string, source: string): Array<{ line: number; text: string }> {
  const out: Array<{ line: number; text: string }> = [];
  let inBlockComment = false;
  const lines = source.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();

    if (inBlockComment) {
      if (trimmed.includes("*/") || trimmed.includes("-->")) {
        inBlockComment = false;
      }
      continue;
    }

    if (trimmed.startsWith("/*") || trimmed.startsWith("<!--")) {
      if (!trimmed.includes("*/") && !trimmed.includes("-->")) {
        inBlockComment = true;
      }
      continue;
    }

    if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
    if (trimmed.includes("logger.") || trimmed.includes("console.")) continue;
    // `richText.ts` chứa bộ khớp đầu vào `matchIcon` để bóc thẻ từ câu trả lời LLM, không vẽ ra UI.
    if (relPath === "src/utils/richText.ts" && trimmed.includes("matchIcon:")) continue;

    // Bỏ phần chú thích inline phía sau `//` ở dòng code (tránh bắt nhầm chú thích URL `http://`).
    const codeOnly = raw.replace(/(^|[^:])\/\/.*$/, "$1");
    out.push({ line: i + 1, text: codeOnly });
  }
  return out;
}

describe("K187 — PC UI không dùng icon/emoji trang trí dư thừa", () => {
  it("không còn emoji trang trí trong mã nguồn giao diện PC (src/ và public/, trừ vùng Cup và 4 tệp avatar)", () => {
    const files = [
      ...collectUiFiles(path.join(UI_ROOT, "src")),
      ...collectUiFiles(path.join(UI_ROOT, "public")),
    ];
    expect(files.length).toBeGreaterThan(30);

    const violations: string[] = [];
    for (const file of files) {
      const rel = path.relative(UI_ROOT, file).replace(/\\/g, "/");
      const content = fs.readFileSync(file, "utf8");
      for (const { line, text } of stripNonVisibleLines(rel, content)) {
        const matches = [...text.matchAll(DECORATIVE_ICON_RE)]
          .map((m) => m[0])
          .filter((ch) => !ALLOWED_FUNCTIONAL_GLYPHS.has(ch));
        if (matches.length > 0) {
          violations.push(`${rel}:${line} [${matches.join(" ")}] ${text.trim().slice(0, 100)}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("useI18n.ts không chứa tiền tố dấu trang trí (✓, ✕, ▶, ➕) trong chuỗi dịch", () => {
    const i18nPath = path.join(UI_ROOT, "src/composables/useI18n.ts");
    const content = fs.readFileSync(i18nPath, "utf8");
    const badPrefixRe = /:\s*['"`](?:✓|✕|▶|➕)\s/;
    const hits = content
      .split(/\r?\n/)
      .map((line, idx) => ({ line: idx + 1, text: line }))
      .filter(({ text }) => !text.trim().startsWith("//") && badPrefixRe.test(text))
      .map(({ line, text }) => `useI18n.ts:${line} ${text.trim()}`);

    expect(hits).toEqual([]);
  });

  it("các nút/chỉ báo chỉ có icon chức năng giữ đủ aria-label", () => {
    const memoryViewer = fs.readFileSync(
      path.join(UI_ROOT, "src/components/dashboard/MemoryViewer.vue"),
      "utf8",
    );
    expect(memoryViewer).toContain('data-testid="btn-edit-fact"');
    expect(memoryViewer).toMatch(/class="btn-edit"[\s\S]*?:aria-label=/);
    expect(memoryViewer).toMatch(/class="btn-delete"[\s\S]*?:aria-label=/);

    const widgetApp = fs.readFileSync(path.join(UI_ROOT, "src/WidgetApp.vue"), "utf8");
    expect(widgetApp).toMatch(/v-if="isCameraActive"[\s\S]*?:aria-label="t\('wg_cam_on'\)"/);
    expect(widgetApp).toMatch(/data-testid="timer-fired-dismiss"[\s\S]*?:aria-label=/);

    const resourceMeter = fs.readFileSync(
      path.join(UI_ROOT, "src/components/ResourceMeter.vue"),
      "utf8",
    );
    expect(resourceMeter).toMatch(/v-if="dangNhuong"[\s\S]*?:aria-label=/);
  });
});
