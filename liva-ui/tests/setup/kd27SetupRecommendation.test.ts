import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const PUBLIC_DIR = path.resolve(__dirname, '../../public');
const SRC_DIR = path.resolve(__dirname, '../../src');
const SETUP_HTML_PATH = path.join(PUBLIC_DIR, 'setup.html');
const SETUP_CSS_PATH = path.join(PUBLIC_DIR, 'setup.css');
const SETUP_JS_PATH = path.join(PUBLIC_DIR, 'setup.js');

const TEXT_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.vue',
  '.css',
  '.scss',
  '.json',
  '.md',
  '.txt',
  '.svg',
]);

function collectTextFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTextFiles(full));
    } else if (entry.isFile() && TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

interface HardwareRecommendation {
  recommendedId: string | null;
  coPhanCungTuDong: boolean;
  tomTatPhanCung: string;
  canhBaoRam: string;
}

interface SetupApi {
  veTrangThai: () => Promise<void>;
  moTaYeuCauProfile: (id: string) => string;
  goiYProfileTheoCauHinh: (
    hardware: Record<string, unknown> | null | undefined,
    disk: Record<string, unknown> | null | undefined,
    profiles: Array<{ id: string }>,
  ) => HardwareRecommendation;
}

function loadSetup(statusPayload: Record<string, unknown>): SetupApi {
  const html = fs.readFileSync(SETUP_HTML_PATH, 'utf8');
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  document.body.innerHTML = bodyMatch
    ? bodyMatch[1].replace(/<script[\s\S]*?<\/script>/gi, '')
    : '';

  const invoke = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'native_ipc_call' && args?.command === 'setup:status') {
      return statusPayload;
    }
    if (cmd === 'native_ipc_call' && args?.command === 'setup:paths') {
      return {
        resourceRoot: 'E:\\LIVA\\models',
        llmDir: 'E:\\LIVA\\models\\llm',
        dataDir: 'E:\\LIVA\\data',
        configFile: 'E:\\LIVA\\data\\liva-config.json',
      };
    }
    return {};
  });

  (window as unknown as Record<string, unknown>).__TAURI__ = {
    core: { invoke },
    event: { listen: vi.fn().mockResolvedValue(() => {}) },
    window: { getCurrentWindow: () => ({ close: vi.fn() }) },
  };

  const js = fs.readFileSync(SETUP_JS_PATH, 'utf8');
  new Function(js)();
  return (window as unknown as Record<string, SetupApi>).__LIVA_SETUP__;
}

const SAMPLE_PROFILES = [
  {
    id: 'minimal',
    totalBytes: 6_070_000_000,
    missingBytes: 6_070_000_000,
    downloadableFiles: 13,
    missingDownloadableFiles: 13,
    manualFiles: 0,
  },
  {
    id: 'gọn',
    totalBytes: 5_400_000_000,
    missingBytes: 5_400_000_000,
    downloadableFiles: 11,
    missingDownloadableFiles: 11,
    manualFiles: 0,
  },
  {
    id: 'full',
    totalBytes: 9_660_000_000,
    missingBytes: 9_660_000_000,
    downloadableFiles: 30,
    missingDownloadableFiles: 30,
    manualFiles: 0,
  },
];

describe('KD27 — Gợi ý chọn gói cài trên màn hình setup trước khi tải', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    delete (window as unknown as Record<string, unknown>).__TAURI__;
    delete (window as unknown as Record<string, unknown>).__LIVA_SETUP__;
  });

  afterEach(() => {
    document.body.innerHTML = '';
    delete (window as unknown as Record<string, unknown>).__TAURI__;
    delete (window as unknown as Record<string, unknown>).__LIVA_SETUP__;
  });

  it('hiển thị khung gợi ý trước nút Tải, giữ dung lượng gói + 16 GB RAM, bỏ nhãn nháp và số đo cũ, tuân thủ CSP', () => {
    const html = fs.readFileSync(SETUP_HTML_PATH, 'utf8');
    const css = fs.readFileSync(SETUP_CSS_PATH, 'utf8');
    const normalizedHtml = html.replace(/\s+/g, ' ');

    const idxGoiY = html.indexOf('id="goi-y-may"');
    const idxTai = html.indexOf('id="tai"');
    expect(idxGoiY).toBeGreaterThan(-1);
    expect(idxTai).toBeGreaterThan(idxGoiY);

    // Giữ dung lượng gói, mức RAM khuyên dùng 16 GB và lời so sánh NVIDIA vs không card theo KD27B
    expect(html).toContain('6,1 GB');
    expect(html).toContain('9,7 GB');
    expect(html).toContain('16 GB RAM');
    expect(normalizedHtml).toContain(
      'Có card NVIDIA thì Lyra trả lời nhanh hơn. Không có card vẫn dùng được, mỗi câu có thể phải chờ vài giây.',
    );

    // Bỏ mọi nhãn [CHỜ ĐO LẠI] và mọi con số tốc độ / RAM đo cũ khỏi màn cài đặt
    expect(normalizedHtml).not.toMatch(/chờ\s+đo\s+lại/i);
    expect(normalizedHtml).not.toMatch(
      /26,8|30,3|1\.510|11,9|2,8\s+đến\s+3,9|6,7\s+đến\s+7,0|5060|14600|6–14|6-14|734|443 MB|5,15|86,3|7\/9/i,
    );

    // CSP: không inline style / script
    expect(html).not.toMatch(/<style(?:\s|>)/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
    expect(css).toContain('.goi-y-may');
    expect(css).toContain('.profile-hw');
    expect(css).toContain('.profile-badge');
  });

  it('KD27B: chặn chuỗi CHỜ ĐO LẠI trong toàn bộ liva-ui/public/ và liva-ui/src/', () => {
    const files = [...collectTextFiles(PUBLIC_DIR), ...collectTextFiles(SRC_DIR)];
    expect(files.length).toBeGreaterThan(10);

    const hits: string[] = [];
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      if (/chờ\s+đo\s+lại/i.test(text)) {
        hits.push(path.relative(path.resolve(__dirname, '../..'), file));
      }
    }
    expect(hits).toEqual([]);
  });

  it('khi lõi chưa trả trường hardware, vẫn hiển thị ổ trống và thông báo trung thực trước khi tải', async () => {
    loadSetup({
      profile: 'minimal',
      blocking: true,
      profiles: SAMPLE_PROFILES,
      groups: [{ key: 'chat', name: 'Chat', required: true, ready: false, broken: '' }],
      missing: [{ group: 'chat', dest: 'gemma.gguf', bytes: 4_215_695_776, downloadable: true }],
      disk: { enough: true, resourceFreeBytes: 35 * 1024 ** 3, warning: '' },
    });

    await vi.waitFor(() => {
      expect(document.querySelectorAll('input[name="setup-profile"]').length).toBe(3);
    });

    const cauHinhText = document.getElementById('goi-y-cauhinh')?.textContent ?? '';
    expect(cauHinhText).toContain('Lyra chưa đọc được RAM và card đồ hoạ của máy này');
    expect(cauHinhText).not.toContain('Lõi hiện tại');
    expect(cauHinhText).toContain('35,00 GB');
    expect(document.getElementById('goi-y-canhbao')?.hidden).toBe(true);

    // KD34: nút tải phải ghi tên gói người dùng thấy ("gói Cơ bản"), không ghi "gói minimal", và dùng dấu phẩy thập phân
    const taiText = document.getElementById('tai')?.textContent ?? '';
    expect(taiText).toContain('gói Cơ bản');
    expect(taiText).not.toContain('gói minimal');
    expect(taiText).toMatch(/~\d+,\d{2} GB/);

    // Mỗi thẻ profile đều có dòng yêu cầu cấu hình trước khi tải
    const hwLines = document.querySelectorAll('#profile-list .profile-hw');
    expect(hwLines.length).toBe(3);
    expect(hwLines[0].textContent).toContain('16 GB RAM');
    expect(document.querySelector('#profile-list .profile-badge')?.textContent).toBe('Gợi ý');
  });

  it('KD34: dòng gói đang chọn và nút Tải hiển thị khớp dung lượng khi dữ liệu setup:status nhất quán', async () => {
    const EXACT_MINIMAL = 6_066_641_306; // 5,65 GiB
    loadSetup({
      profile: 'minimal',
      blocking: true,
      profiles: [
        {
          id: 'minimal',
          totalBytes: EXACT_MINIMAL,
          missingBytes: EXACT_MINIMAL,
          downloadableFiles: 2,
          missingDownloadableFiles: 2,
          manualFiles: 0,
        },
      ],
      groups: [{ key: 'chat', name: 'Chat', required: true, ready: false, broken: '' }],
      missing: [
        { group: 'chat', dest: 'gemma.gguf', bytes: 4_215_695_776, downloadable: true },
        { group: 'stt', dest: 'stt.onnx', bytes: EXACT_MINIMAL - 4_215_695_776, downloadable: true },
      ],
      disk: { enough: true, resourceFreeBytes: 58 * 1024 ** 3, warning: '' },
    });

    await vi.waitFor(() => {
      expect(document.getElementById('tai')?.textContent).toContain('5,65 GB');
    });

    const profileSizeText = document.querySelector('#profile-list .profile-size')?.textContent ?? '';
    const taiBtnText = document.getElementById('tai')?.textContent ?? '';
    expect(profileSizeText).toContain('cần tải thêm ~5,65 GB');
    expect(taiBtnText).toBe('Tải 2 tệp gói Cơ bản (~5,65 GB)');
  });

  it('khi lõi trả trường hardware, tính đúng gợi ý cho máy 8 GB RAM, laptop 4–6 GB VRAM, GPU lớn, bản CPU có NVIDIA và máy không có card', async () => {
    const api = loadSetup({
      profile: 'minimal',
      blocking: true,
      profiles: SAMPLE_PROFILES,
      groups: [],
      missing: [],
      disk: { enough: true, resourceFreeBytes: 50 * 1024 ** 3, warning: '' },
      hardware: {
        totalRamBytes: 16 * 1024 ** 3,
        availableRamBytes: 9 * 1024 ** 3,
        gpuName: 'NVIDIA GeForce RTX 5060 Ti',
        gpuVendor: 'nvidia',
        vramTotalBytes: 16 * 1024 ** 3,
        vramFreeBytes: 14 * 1024 ** 3,
        cudaBuild: true,
      },
    });

    await vi.waitFor(() => {
      expect(document.getElementById('goi-y-cauhinh')?.textContent ?? '').toContain('RTX 5060 Ti');
    });
    expect(document.getElementById('goi-y-cauhinh')?.textContent).toContain('16,00 GB');

    const diskOk = { enough: true, resourceFreeBytes: 50 * 1024 ** 3 };

    // 1) Máy 8 GB RAM -> cảnh báo RAM < 16 GB, gợi ý minimal
    const lowRam = api.goiYProfileTheoCauHinh(
      { totalRamBytes: 8 * 1024 ** 3, availableRamBytes: 3 * 1024 ** 3, cudaBuild: false },
      diskOk,
      SAMPLE_PROFILES,
    );
    expect(lowRam.recommendedId).toBe('minimal');
    expect(lowRam.canhBaoRam).toContain('dưới 16 GB RAM');

    // 2) Laptop card NVIDIA 4-6 GB VRAM -> gợi ý minimal
    const vram6g = api.goiYProfileTheoCauHinh(
      {
        totalRamBytes: 16 * 1024 ** 3,
        gpuName: 'NVIDIA GeForce RTX 4050 Laptop GPU',
        gpuVendor: 'nvidia',
        vramTotalBytes: 6 * 1024 ** 3,
        vramFreeBytes: 5.5 * 1024 ** 3,
        cudaBuild: true,
      },
      diskOk,
      SAMPLE_PROFILES,
    );
    expect(vram6g.recommendedId).toBe('minimal');
    expect(vram6g.tomTatPhanCung).toContain('4–6 GB VRAM');

    // 3) Card NVIDIA 16 GB VRAM + CUDA -> gợi ý full
    const vram16g = api.goiYProfileTheoCauHinh(
      {
        totalRamBytes: 32 * 1024 ** 3,
        gpuName: 'NVIDIA GeForce RTX 5060 Ti',
        gpuVendor: 'nvidia',
        vramTotalBytes: 16 * 1024 ** 3,
        vramFreeBytes: 14 * 1024 ** 3,
        cudaBuild: true,
      },
      diskOk,
      SAMPLE_PROFILES,
    );
    expect(vram16g.recommendedId).toBe('full');

    // 4) Có NVIDIA nhưng đang chạy bản CPU -> khuyên chuyển sang bản CUDA
    const nvidiaOnCpuBuild = api.goiYProfileTheoCauHinh(
      {
        totalRamBytes: 16 * 1024 ** 3,
        gpuName: 'NVIDIA GeForce RTX 3060',
        gpuVendor: 'nvidia',
        vramTotalBytes: 6 * 1024 ** 3,
        cudaBuild: false,
      },
      diskOk,
      SAMPLE_PROFILES,
    );
    expect(nvidiaOnCpuBuild.recommendedId).toBe('minimal');
    expect(nvidiaOnCpuBuild.canhBaoRam).toContain('bản cài CUDA');

    // 5) Không có card NVIDIA -> chạy CPU, gợi ý minimal
    const cpuOnly = api.goiYProfileTheoCauHinh(
      { totalRamBytes: 16 * 1024 ** 3, gpuName: null, vramTotalBytes: null, cudaBuild: false },
      diskOk,
      SAMPLE_PROFILES,
    );
    expect(cpuOnly.recommendedId).toBe('minimal');
    expect(cpuOnly.tomTatPhanCung).toContain('chạy bằng CPU');
  });
});
