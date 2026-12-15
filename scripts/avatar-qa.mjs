#!/usr/bin/env node
/**
 * scripts/avatar-qa.mjs — Công cụ chạy lớp tự kiểm avatar 3D bằng số (KA22)
 * =========================================================================
 * Chạy toàn bộ ma trận `VRM models × 33 clip VRMA Lyra` ở 30 Hz (không cần GPU/trình duyệt),
 * kiểm 8 nhóm bất biến giải phẫu/vật lý/kỹ thuật + 3 phép hiệu chuẩn bắt buộc,
 * và xuất `report.json` + trang `report.html` (100% offline).
 *
 * Cách dùng:
 *   npm run avatar:qa
 *   npm run avatar:qa -- --advisory --out-dir liva-ui/coverage/avatar-qa
 *   npm run avatar:qa -- --model "to15=G:\...\bellatrix-0.2.3-mieng-to15.vrm" --out-dir "G:\...\artifacts\avatar-qa"
 */

import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function printHelp() {
  process.stdout.write(
    [
      'Sử dụng: node scripts/avatar-qa.mjs [tuỳ chọn]',
      '',
      'Tuỳ chọn:',
      '  --model <đường_dẫn | mã=đường_dẫn>  Thêm model .vrm (có thể lặp nhiều lần)',
      '  --models-dir <thư_mục>              Thư mục tự tìm *.vrm (mặc định: liva-ui/public/models/vrm)',
      '  --clips-dir <thư_mục>               Thư mục chứa *.vrma (mặc định: liva-ui/public/animations/lyra)',
      '  --clips <ds_cách_nhau_dấu_phẩy>     Chỉ chạy một số khoá clip cụ thể',
      '  --out-dir <thư_mục>                 Thư mục xuất report.json & report.html (mặc định: liva-ui/coverage/avatar-qa)',
      '  --advisory                          Chế độ CI cảnh báo: thoát 0 dù main có cảnh báo đỏ/vàng,',
      '                                      CHỈ thoát 1 nếu công cụ hỏng hoặc hiệu chuẩn (a)/(b) trượt',
      '  --strict                            Thoát 1 nếu bất kỳ ô model × clip nào bị ĐỎ',
      '  --no-calibrate                      Bỏ qua bộ hiệu chuẩn (a)/(b)/(c)',
      '  --fps <số>                          Tần số lấy mẫu Hz (mặc định: 30)',
      '  -h, --help                          In hướng dẫn này',
      '',
      'Biến môi trường:',
      '  LIVA_AVATAR_QA_MODELS               Danh sách đường dẫn .vrm cách nhau bằng dấu phân tách PATH',
      '',
    ].join('\n'),
  );
}

export function parseCliArgs(argv) {
  const opts = {
    models: [],
    modelsDir: path.join(REPO_ROOT, 'liva-ui', 'public', 'models', 'vrm'),
    clipsDir: path.join(REPO_ROOT, 'liva-ui', 'public', 'animations', 'lyra'),
    clipsFilter: null,
    outDir: path.join(REPO_ROOT, 'liva-ui', 'coverage', 'avatar-qa'),
    advisory: false,
    strict: false,
    calibrate: true,
    fps: 30,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--advisory') {
      opts.advisory = true;
    } else if (arg === '--strict') {
      opts.strict = true;
    } else if (arg === '--no-calibrate') {
      opts.calibrate = false;
    } else if (arg === '--model' && i + 1 < argv.length) {
      opts.models.push(argv[++i]);
    } else if (arg.startsWith('--model=')) {
      opts.models.push(arg.slice('--model='.length));
    } else if (arg === '--models-dir' && i + 1 < argv.length) {
      opts.modelsDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--models-dir=')) {
      opts.modelsDir = path.resolve(arg.slice('--models-dir='.length));
    } else if (arg === '--clips-dir' && i + 1 < argv.length) {
      opts.clipsDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--clips-dir=')) {
      opts.clipsDir = path.resolve(arg.slice('--clips-dir='.length));
    } else if (arg === '--clips' && i + 1 < argv.length) {
      opts.clipsFilter = argv[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg.startsWith('--clips=')) {
      opts.clipsFilter = arg
        .slice('--clips='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg === '--out-dir' && i + 1 < argv.length) {
      opts.outDir = path.resolve(argv[++i]);
    } else if (arg.startsWith('--out-dir=')) {
      opts.outDir = path.resolve(arg.slice('--out-dir='.length));
    } else if (arg === '--fps' && i + 1 < argv.length) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed >= 10 && parsed <= 120) {
        opts.fps = Math.round(parsed);
      }
    } else {
      throw new Error(`Tuỳ chọn không hợp lệ: ${arg}`);
    }
  }
  return opts;
}

function getGitShortCommit() {
  try {
    return execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return 'unknown';
  }
}

function parseModelSpec(spec) {
  // Hỗ trợ `id=C:\path\to\model.vrm` (lưu ý dấu `=` không xuất hiện trong ổ đĩa Windows `C:\`)
  const eqIdx = spec.indexOf('=');
  if (eqIdx > 0 && !spec.slice(0, eqIdx).includes(path.sep) && !spec.slice(0, eqIdx).includes('/')) {
    const id = spec.slice(0, eqIdx).trim();
    const filePath = path.resolve(spec.slice(eqIdx + 1).trim());
    return { id, label: `${id} (${path.basename(filePath)})`, filePath };
  }
  const filePath = path.resolve(spec);
  const base = path.basename(filePath, path.extname(filePath));
  return { id: base, label: base, filePath };
}

export async function discoverVrmSpecs(opts) {
  const specs = [];
  const seen = new Set();

  const addSpec = (raw) => {
    const parsed = parseModelSpec(raw);
    const key = parsed.filePath.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      specs.push(parsed);
    }
  };

  for (const m of opts.models) {
    addSpec(m);
  }

  if (process.env.LIVA_AVATAR_QA_MODELS) {
    for (const part of process.env.LIVA_AVATAR_QA_MODELS.split(path.delimiter)) {
      const trimmed = part.trim();
      if (trimmed) addSpec(trimmed);
    }
  }

  // Nếu người dùng không truyền --model tường minh thì quét thư mục model nội bộ
  // (hỗ trợ cả dạng phẳng `<dir>/*.vrm` và cấu trúc 1 cấp `<dir>/<nhan-vat>/*.vrm`, bỏ qua `_refs`/`.`).
  if (specs.length === 0) {
    try {
      const entries = await fs.readdir(opts.modelsDir, { withFileTypes: true });
      const vrmFiles = [];
      for (const entry of entries) {
        if (entry.isFile() && entry.name.toLowerCase().endsWith('.vrm')) {
          vrmFiles.push(path.join(opts.modelsDir, entry.name));
        } else if (
          entry.isDirectory() &&
          !entry.name.startsWith('.') &&
          !entry.name.startsWith('_')
        ) {
          const subDir = path.join(opts.modelsDir, entry.name);
          const subEntries = await fs.readdir(subDir, { withFileTypes: true });
          for (const sub of subEntries) {
            if (sub.isFile() && sub.name.toLowerCase().endsWith('.vrm')) {
              vrmFiles.push(path.join(subDir, sub.name));
            }
          }
        }
      }
      vrmFiles.sort();
      for (const f of vrmFiles) addSpec(f);
    } catch {
      // Thư mục không tồn tại (bình thường trên CI vì *.vrm bị gitignore)
    }
  }

  return specs;
}

async function loadQaEngineModule() {
  const cacheDir = path.join(REPO_ROOT, 'node_modules', '.cache', 'liva-avatar-qa');
  await fs.mkdir(cacheDir, { recursive: true });
  const outFile = path.join(cacheDir, `qa-engine.${process.pid}.${Date.now()}.mjs`);
  const entryPoint = path.join(REPO_ROOT, 'liva-ui', 'src', 'qa', 'index.ts');

  await esbuild.build({
    entryPoints: [entryPoint],
    outfile: outFile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    packages: 'external',
    logLevel: 'silent',
  });

  try {
    const mod = await import(pathToFileURL(outFile).href);
    return mod;
  } finally {
    await fs.rm(outFile, { force: true }).catch(() => {});
  }
}

async function readBinaryBytes(filePath) {
  const buf = await fs.readFile(filePath);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function formatStatusTag(status) {
  if (status === 'fail') return 'ĐỎ  ';
  if (status === 'warn') return 'VÀNG';
  if (status === 'pass') return 'XANH';
  return 'SKIP';
}

function printConsoleSummary(report, outDir) {
  const lines = [];
  lines.push('====================================================================');
  lines.push(
    `LỚP TỰ KIỂM AVATAR 3D BẰNG SỐ (KA22) — Tổng: ${formatStatusTag(report.overallStatus)} | ${(report.durationMs / 1000).toFixed(2)}s | ${report.sampleRateHz} Hz | commit ${report.gitCommit ?? 'unknown'}`,
  );
  lines.push('====================================================================');

  for (const m of report.models) {
    lines.push(
      `Model [${m.modelId}] (VRM ${m.vrmVersion}, ${m.boneCount} xương, ${m.springCount} lò xo, ${m.colliderCount} collider, cao ${m.restHeightM}m): ` +
        `Xanh=${m.summary.passClips}, Vàng=${m.summary.warnClips}, Đỏ=${m.summary.failClips} / ${m.summary.totalClips} clip`,
    );
    const badClips = m.clips.filter((c) => c.status !== 'pass');
    for (const c of badClips.slice(0, 12)) {
      const badChecks = Object.values(c.checks)
        .filter((ck) => ck.status !== 'pass')
        .map((ck) => `${ck.id}:${ck.status}(${ck.peakMetric}${ck.peakUnit})`)
        .join(', ');
      lines.push(`  - [${formatStatusTag(c.status)}] ${c.clipKey}: ${badChecks}`);
    }
    if (badClips.length > 12) {
      lines.push(`  ... và còn ${badClips.length - 12} clip có cảnh báo (xem report.html)`);
    }
  }

  if (report.calibration) {
    const cal = report.calibration;
    lines.push('--------------------------------------------------------------------');
    lines.push(
      `Hiệu chuẩn (a) PR #274: ${cal.pr274Contrast.passed ? 'ĐẠT' : 'TRƯỢT'} — ${cal.pr274Contrast.summary}`,
    );
    const caught = cal.faultInjections.filter((x) => x.passed).length;
    lines.push(
      `Hiệu chuẩn (b) Tiêm lỗi: ${caught}/${cal.faultInjections.length} bắt trúng (${cal.allFaultsCaught ? 'ĐẠT' : 'TRƯỢT'})`,
    );
    for (const f of cal.faultInjections) {
      if (!f.passed) {
        lines.push(`  ! BỎ SÓT ${f.id} (${f.targetCheck}): ${f.detail}`);
      }
    }
    lines.push('Hiệu chuẩn (c) Giải thích cảnh báo trên main:');
    for (const note of cal.mainFindingsNotes) {
      lines.push(`  * ${note}`);
    }
  }

  lines.push('--------------------------------------------------------------------');
  lines.push(`Đã xuất JSON: ${path.join(outDir, 'report.json')}`);
  lines.push(`Đã xuất HTML: ${path.join(outDir, 'report.html')}`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    printHelp();
    return 0;
  }

  const qa = await loadQaEngineModule();

  // 1. Nạp danh sách model VRM (hoặc fallback SyntheticVrmRig trên CI khi không có file .vrm)
  const vrmSpecs = await discoverVrmSpecs(opts);
  const rigs = [];
  if (vrmSpecs.length === 0) {
    rigs.push(qa.createSyntheticVrmRig('synthetic-vrm-1.0', 'Khung xương VRM 1.0 mẫu (CI không có .vrm)'));
  } else {
    for (const spec of vrmSpecs) {
      const bytes = await readBinaryBytes(spec.filePath);
      rigs.push(qa.loadVrmRigFromGlb(bytes, spec.id, spec.label, spec.filePath));
    }
  }

  // 2. Nạp danh sách clip VRMA từ bảng đăng ký thật + quét bổ sung thư mục clipsDir
  const regByKey = new Map(qa.AVATAR_ANIMATION_REGISTRY.map((d) => [d.key, d]));
  const allPaths = qa.getAllLyraClipPaths();
  let clipKeys = [...qa.ALL_LYRA_VRMA_CLIP_KEYS];
  if (opts.clipsFilter && opts.clipsFilter.length > 0) {
    const allow = new Set(opts.clipsFilter);
    clipKeys = clipKeys.filter((k) => allow.has(k));
  }

  const clips = [];
  for (const key of clipKeys) {
    const relPath = allPaths[key];
    const fileName = relPath ? path.basename(relPath) : `${key}.vrma`;
    const filePath = path.join(opts.clipsDir, fileName);
    const bytes = await readBinaryBytes(filePath);
    const def = regByKey.get(key);
    clips.push(
      qa.loadVrmaClipFromGlb(bytes, key, {
        path: relPath ?? `/animations/lyra/${fileName}`,
        loop: Boolean(def?.loop),
      }),
    );
  }

  if (clips.length === 0) {
    throw new Error(`Không nạp được clip VRMA nào từ ${opts.clipsDir}`);
  }

  // 3. Chạy kiểm định toàn ma trận + hiệu chuẩn
  const report = qa.runAvatarQaSuite(rigs, clips, {
    sampleRateHz: opts.fps,
    runCalibration: opts.calibrate,
    gitCommit: getGitShortCommit(),
  });

  // 4. Xuất JSON + HTML offline
  await fs.mkdir(opts.outDir, { recursive: true });
  await fs.writeFile(
    path.join(opts.outDir, 'report.json'),
    qa.serializeAvatarQaReportJson(report),
    'utf8',
  );
  await fs.writeFile(
    path.join(opts.outDir, 'report.html'),
    qa.renderAvatarQaReportHtml(report),
    'utf8',
  );

  printConsoleSummary(report, opts.outDir);

  // Kiểm tra điều kiện thoát:
  // - Hiệu chuẩn (a) & (b) bắt buộc phải ĐẠT nếu bật calibration (bắt hỏng động cơ kiểm định).
  if (report.calibration) {
    if (!report.calibration.pr274Contrast.passed) {
      process.stderr.write('LỖI HIỆU CHUẨN (a): Đối chứng PR #274 không đạt!\n');
      return 1;
    }
    if (!report.calibration.allFaultsCaught) {
      process.stderr.write('LỖI HIỆU CHUẨN (b): Một hoặc nhiều lỗi tiêm giả bị bỏ sót!\n');
      return 1;
    }
  }

  if (opts.strict && report.overallStatus === 'fail') {
    return 1;
  }

  // Ở chế độ --advisory hoặc chạy cục bộ mặc định: xuất báo cáo đầy đủ và thoát 0
  return 0;
}

export function isExecutedAsMain(argv1 = process.argv[1], moduleUrl = import.meta.url) {
  if (!argv1) return false;
  const resolveCanonical = (targetPath) => {
    try {
      return fsSync.realpathSync(targetPath);
    } catch {
      return path.resolve(targetPath);
    }
  };
  const invoked = resolveCanonical(argv1);
  const current = resolveCanonical(fileURLToPath(moduleUrl));
  if (process.platform === 'win32') {
    return invoked.toLowerCase() === current.toLowerCase();
  }
  return invoked === current;
}

if (isExecutedAsMain()) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`[avatar-qa] Lỗi nghiêm trọng: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
