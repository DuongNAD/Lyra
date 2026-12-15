#!/usr/bin/env node
/**
 * scripts/avatar-visual-qa.mjs — Lớp 2: Tự kiểm avatar 3D bằng ảnh thật trong Chromium chạy ngầm (KA23)
 * =====================================================================================================
 * Dựa trên hạ tầng máy chủ tĩnh loopback + dò Chrome từ `scripts/e2e-ban-thu-ui.mjs` (K218)
 * và bộ đèn app cốc `#327` từ `scripts/avatar-standard-sheet.mjs` (K224).
 *
 * Lưu ý quan trọng:
 *  - Chạy trên máy agent / máy phát triển, KHÔNG chạy trong GitHub Actions CI.
 *  - KHÔNG đưa tệp `.vrm` hay ảnh chụp model Tripo vào repo Git; ảnh chuẩn đặt trên hub
 *    (`artifacts/avatar-qa/chuan/`) qua cờ `--golden-dir`.
 *  - Chỉ cập nhật ảnh chuẩn khi truyền tường minh `--update-golden` (sau khi phiên 3D hoặc chủ dự án duyệt).
 *
 * Ví dụ:
 *   npm run avatar:qa:visual -- \
 *     --model "to15=/duong/dan/bellatrix-0.2.3-mieng-to15.vrm" \
 *     --golden-dir "/duong/dan/hub/artifacts/avatar-qa/chuan" \
 *     --out-dir "/duong/dan/hub/artifacts/avatar-qa/ka23"
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
  buildStaticServer,
  resolveChromeExecutable,
} from './e2e-ban-thu-ui.mjs';
import {
  CUP_LIGHTING_327,
  getAvailableRamGiB,
  sanitizeOutputPrefix,
} from './avatar-standard-sheet.mjs';
import {
  KA23_SCHEMA_VERSION,
  REFERENCE_CUP_HEIGHT_PX,
  STANDARD_18_EXPRESSIONS,
  STANDARD_5_VISEMES,
  compareWithGoldenRgba,
  composeFaultSheetRgba,
  decodePngToRgba,
  drawFaultBoxesOnRgba,
  encodeRgbaToPng,
  evaluateTemporalFlicker,
  evaluateVisualFrame,
  mergeVisualIntoKa22ReportHtml,
  renderStandaloneVisualQaHtml,
} from './lib/avatar-visual-qa-metrics.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_VISUAL_WIDTH = 270;
export const DEFAULT_VISUAL_HEIGHT = 600;
export const DEFAULT_CLIPS_DIR = path.join(REPO_ROOT, 'liva-ui', 'public', 'animations', 'lyra');
export const DEFAULT_OUT_DIR = path.join(REPO_ROOT, 'liva-ui', 'coverage', 'avatar-qa-visual');

export function printHelp() {
  console.log(`Sử dụng: node scripts/avatar-visual-qa.mjs [tuỳ chọn]

Tuỳ chọn:
  --model <đường_dẫn | mã=đường_dẫn>   Thêm model .vrm (có thể lặp nhiều lần)
  --clips-dir <thư_mục>                Thư mục chứa *.vrma (mặc định: liva-ui/public/animations/lyra)
  --clips <ds_cách_nhau_dấu_phẩy>      Chỉ kiểm một số clip cụ thể (mặc định: toàn bộ *.vrma)
  --framings <full_body,bust>          Khung hình kiểm (mặc định: full_body,bust)
  --width <px>                         Chiều rộng khung vẽ (mặc định: ${DEFAULT_VISUAL_WIDTH}, tỉ lệ 9:20 cốc)
  --height <px>                        Chiều cao khung vẽ (mặc định: ${DEFAULT_VISUAL_HEIGHT})
  --golden-dir <thư_mục>               Thư mục ảnh chuẩn trên hub (vd. .../artifacts/avatar-qa/chuan)
  --update-golden                      Ghi/cập nhật ảnh chuẩn vào --golden-dir (chỉ khi đã duyệt)
  --out-dir <thư_mục>                  Thư mục xuất visual_report.json, report.html, tờ lỗi & WebM
  --merge-ka22-report <report.json>    Gộp kết quả KA23 vào report.json & report.html của KA22
  --no-calibrate                       Bỏ qua 5 phép hiệu chuẩn tiêm lỗi (mặc định: BẬT)
  --no-webm                            Không xuất WebM cho clip lỗi (mặc định: tự xuất bằng ffmpeg nếu có)
  --strict                             Thoát mã 1 nếu có bất kỳ lỗi ĐỎ nào
  --chrome <đường_dẫn>                 Đường dẫn Chrome/Chromium tuỳ chọn
  --skip-ram-check                     Bỏ kiểm tra RAM khả dụng >= 4 GiB
  -h, --help                           Hiện hướng dẫn này`);
}

export function parseVisualCliArgs(argv = process.argv.slice(2), env = process.env) {
  const opts = {
    models: [],
    clipsDir: DEFAULT_CLIPS_DIR,
    clipFilter: null,
    framings: ['full_body', 'bust'],
    width: DEFAULT_VISUAL_WIDTH,
    height: DEFAULT_VISUAL_HEIGHT,
    goldenDir: '',
    updateGolden: false,
    outDir: DEFAULT_OUT_DIR,
    mergeKa22Report: '',
    calibrate: true,
    recordWebm: true,
    strict: false,
    chromePath: env.LIVA_CHROME_PATH || '',
    skipRamCheck: false,
    help: false,
    errors: [],
  };

  const requireVal = (flag, idx) => {
    if (idx + 1 >= argv.length || String(argv[idx + 1]).startsWith('--')) {
      opts.errors.push(`Thiếu giá trị cho cờ ${flag}`);
      return null;
    }
    return argv[idx + 1];
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--model' || arg === '-m') {
      const val = requireVal(arg, i);
      if (val !== null) {
        const eq = val.indexOf('=');
        if (eq > 0 && !val.slice(0, eq).includes(path.sep) && !val.slice(0, eq).includes('/')) {
          const id = sanitizeOutputPrefix(val.slice(0, eq));
          opts.models.push({ id, path: path.resolve(val.slice(eq + 1)) });
        } else {
          const p = path.resolve(val);
          opts.models.push({ id: sanitizeOutputPrefix(p), path: p });
        }
        i += 1;
      }
    } else if (arg === '--clips-dir') {
      const val = requireVal(arg, i);
      if (val !== null) {
        opts.clipsDir = path.resolve(val);
        i += 1;
      }
    } else if (arg === '--clips') {
      const val = requireVal(arg, i);
      if (val !== null) {
        opts.clipFilter = val
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        i += 1;
      }
    } else if (arg === '--framings') {
      const val = requireVal(arg, i);
      if (val !== null) {
        const list = val
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter((s) => s === 'full_body' || s === 'bust');
        if (list.length === 0) {
          opts.errors.push(`--framings chỉ nhận full_body và/hoặc bust (nhận '${val}')`);
        } else {
          opts.framings = Array.from(new Set(list));
        }
        i += 1;
      }
    } else if (arg === '--width') {
      const val = requireVal(arg, i);
      if (val !== null) {
        const n = Number(val);
        if (!Number.isInteger(n) || n < 120 || n > 1620) {
          opts.errors.push(`--width phải là số nguyên trong [120, 1620] (nhận '${val}')`);
        } else {
          opts.width = n;
        }
        i += 1;
      }
    } else if (arg === '--height') {
      const val = requireVal(arg, i);
      if (val !== null) {
        const n = Number(val);
        if (!Number.isInteger(n) || n < 200 || n > 2400) {
          opts.errors.push(`--height phải là số nguyên trong [200, 2400] (nhận '${val}')`);
        } else {
          opts.height = n;
        }
        i += 1;
      }
    } else if (arg === '--golden-dir') {
      const val = requireVal(arg, i);
      if (val !== null) {
        opts.goldenDir = path.resolve(val);
        i += 1;
      }
    } else if (arg === '--update-golden') {
      opts.updateGolden = true;
    } else if (arg === '--out-dir' || arg === '-o') {
      const val = requireVal(arg, i);
      if (val !== null) {
        opts.outDir = path.resolve(val);
        i += 1;
      }
    } else if (arg === '--merge-ka22-report') {
      const val = requireVal(arg, i);
      if (val !== null) {
        opts.mergeKa22Report = path.resolve(val);
        i += 1;
      }
    } else if (arg === '--no-calibrate') {
      opts.calibrate = false;
    } else if (arg === '--no-webm') {
      opts.recordWebm = false;
    } else if (arg === '--strict') {
      opts.strict = true;
    } else if (arg === '--chrome') {
      const val = requireVal(arg, i);
      if (val !== null) {
        opts.chromePath = val;
        i += 1;
      }
    } else if (arg === '--skip-ram-check') {
      opts.skipRamCheck = true;
    } else {
      opts.errors.push(`Cờ không hợp lệ: ${arg}`);
    }
  }

  if (!opts.help) {
    if (opts.models.length === 0) {
      opts.errors.push('Thiếu ít nhất một model .vrm (truyền --model <mã=đường_dẫn.vrm>).');
    }
    if (opts.updateGolden && !opts.goldenDir) {
      opts.errors.push('--update-golden bắt buộc đi kèm --golden-dir <thư_mục_trên_hub>.');
    }
  }
  return opts;
}

/** Khắc phục silent false-PASS khi chạy qua đường dẫn symlink (`/tmp` -> `/private/tmp` trên macOS). */
export function isExecutedAsMain(argv1 = process.argv[1], moduleUrl = import.meta.url) {
  if (!argv1) return false;
  const resolveCanonical = (targetPath) => {
    try {
      return fs.realpathSync(targetPath);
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

function loadPlaywright() {
  const candidates = [
    path.join(REPO_ROOT, 'liva-ui', 'package.json'),
    path.join(REPO_ROOT, 'package.json'),
  ];
  for (const pkgPath of candidates) {
    if (!fs.existsSync(pkgPath)) continue;
    const req = createRequire(pkgPath);
    for (const mod of ['playwright-core', 'playwright']) {
      try {
        return req(mod);
      } catch {
        // Thử gói tiếp theo
      }
    }
  }
  throw new Error('Không tìm thấy playwright-core/playwright trong node_modules');
}

function resolveNodePkgDir(pkgName) {
  const candidates = [
    path.join(REPO_ROOT, 'liva-ui', 'node_modules', pkgName),
    path.join(REPO_ROOT, 'node_modules', pkgName),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return fs.realpathSync(dir);
  }
  throw new Error(`Không tìm thấy gói ${pkgName} trong node_modules`);
}

function resolveFfmpegBin() {
  for (const candidate of ['ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg']) {
    try {
      execFileSync(candidate, ['-version'], { stdio: 'ignore', timeout: 2500 });
      return candidate;
    } catch {
      // thử ứng viên tiếp theo
    }
  }
  return null;
}

function encodeFramesToWebm(ffmpegBin, framePngBuffers, outWebmPath, fps = 15) {
  if (!ffmpegBin || framePngBuffers.length === 0) return false;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'liva-ka23-webm-'));
  try {
    for (let i = 0; i < framePngBuffers.length; i += 1) {
      const name = `f_${String(i).padStart(4, '0')}.png`;
      fs.writeFileSync(path.join(tmpDir, name), framePngBuffers[i]);
    }
    fs.mkdirSync(path.dirname(outWebmPath), { recursive: true });
    execFileSync(
      ffmpegBin,
      [
        '-y',
        '-framerate',
        String(fps),
        '-i',
        path.join(tmpDir, 'f_%04d.png'),
        '-c:v',
        'libvpx',
        '-b:v',
        '600k',
        '-pix_fmt',
        'yuv420p',
        '-auto-alt-ref',
        '0',
        outWebmPath,
      ],
      { stdio: 'ignore', timeout: 20_000 }
    );
    return fs.existsSync(outWebmPath);
  } catch {
    return false;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function buildVisualQaStudioHtml(width, height) {
  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8"/>
<title>KA23 Avatar Visual QA Studio</title>
<style>html,body{margin:0;padding:0;background:#000;overflow:hidden}canvas{display:block}</style>
<script type="importmap">
{
  "imports": {
    "three": "/__ka23/vendor/three/build/three.module.js",
    "three/addons/": "/__ka23/vendor/three/examples/jsm/",
    "@pixiv/three-vrm": "/__ka23/vendor/three-vrm/lib/three-vrm.module.js",
    "@pixiv/three-vrm-animation": "/__ka23/vendor/three-vrm-animation/lib/three-vrm-animation.module.js"
  }
}
</script>
</head>
<body>
<canvas id="stage" width="${width}" height="${height}"></canvas>
<script type="module">
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';
import { VRMAnimationLoaderPlugin, createVRMAnimationClip } from '@pixiv/three-vrm-animation';

const LIGHTING = ${JSON.stringify(CUP_LIGHTING_327)};
const WIDTH = ${width};
const HEIGHT = ${height};

const canvas = document.getElementById('stage');
const renderer = new THREE.WebGLRenderer({
  canvas,
  antialias: true,
  alpha: false,
  preserveDrawingBuffer: true,
});
renderer.setPixelRatio(1);
renderer.setSize(WIDTH, HEIGHT, false);
renderer.toneMapping = THREE.NoToneMapping;
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.setClearColor(0x000000, 1);

const scene = new THREE.Scene();
scene.background = new THREE.Color(LIGHTING.backgroundHex);
const camera = new THREE.PerspectiveCamera(24, WIDTH / HEIGHT, 0.05, 50);

const loader = new GLTFLoader();
loader.register((parser) => new VRMLoaderPlugin(parser));
loader.register((parser) => new VRMAnimationLoaderPlugin(parser));

let currentVrm = null;
let currentMixer = null;
let currentMetrics = null;
let lightsAdded = [];
const vrmaCache = new Map();

function clearLights() {
  for (const l of lightsAdded) scene.remove(l);
  lightsAdded = [];
}

function detectLightRig(root) {
  let mtoon = 0;
  let pbr = 0;
  root.traverse((obj) => {
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const m of mats) {
      if (!m || typeof m !== 'object') continue;
      if (m.isMToonMaterial === true) mtoon += 1;
      else if (m.isMeshStandardMaterial === true || m.isMeshPhysicalMaterial === true) pbr += 1;
    }
  });
  return mtoon > 0 && mtoon >= pbr ? 'toon' : 'pbr';
}

function addCupLights327(rig) {
  clearLights();
  if (rig === 'toon') {
    const key = new THREE.DirectionalLight(0xffffff, LIGHTING.toon.keyIntensity);
    key.position.set(...LIGHTING.toon.keyPosition);
    const amb = new THREE.AmbientLight(0xffffff, LIGHTING.toon.ambientIntensity);
    scene.add(key, amb);
    lightsAdded.push(key, amb);
  } else {
    const amb = new THREE.AmbientLight(0xffffff, LIGHTING.pbr.ambientIntensity);
    const hemi = new THREE.HemisphereLight(0xffffff, LIGHTING.pbr.hemiGroundColor, LIGHTING.pbr.hemiIntensity);
    const key = new THREE.DirectionalLight(LIGHTING.pbr.keyColor, LIGHTING.pbr.keyIntensity);
    key.position.set(...LIGHTING.pbr.keyPosition);
    const fill = new THREE.DirectionalLight(LIGHTING.pbr.fillColor, LIGHTING.pbr.fillIntensity);
    fill.position.set(...LIGHTING.pbr.fillPosition);
    const rim = new THREE.DirectionalLight(LIGHTING.pbr.rimColor, LIGHTING.pbr.rimIntensity);
    rim.position.set(...LIGHTING.pbr.rimPosition);
    scene.add(amb, hemi, key, fill, rim);
    lightsAdded.push(amb, hemi, key, fill, rim);
  }
}

function applyNaturalArmsPose(vrm) {
  const hum = vrm.humanoid;
  if (!hum) return;
  const getBone = (name) => hum.getNormalizedBoneNode?.(name) || hum.getRawBoneNode?.(name) || null;
  const dropArm = (arm, hand, angleRad) => {
    if (!arm || !hand) return;
    const pA = new THREE.Vector3();
    const pB = new THREE.Vector3();
    arm.rotation.z = angleRad;
    vrm.update(0);
    vrm.scene.updateMatrixWorld(true);
    hand.getWorldPosition(pA);
    arm.rotation.z = -angleRad;
    vrm.update(0);
    vrm.scene.updateMatrixWorld(true);
    hand.getWorldPosition(pB);
    arm.rotation.z = pA.y <= pB.y ? angleRad : -angleRad;
  };
  dropArm(getBone('leftUpperArm'), getBone('leftHand') || getBone('leftLowerArm'), 1.08);
  dropArm(getBone('rightUpperArm'), getBone('rightHand') || getBone('rightLowerArm'), 1.08);
  vrm.update(0);
  vrm.scene.updateMatrixWorld(true);
}

function computeBodyMetrics(vrm) {
  vrm.scene.updateMatrixWorld(true);
  const bbox = new THREE.Box3().setFromObject(vrm.scene);
  const size = new THREE.Vector3();
  const center = new THREE.Vector3();
  bbox.getSize(size);
  bbox.getCenter(center);

  const hum = vrm.humanoid;
  const headNode = hum?.getNormalizedBoneNode?.('head') || hum?.getRawBoneNode?.('head');
  const neckNode = hum?.getNormalizedBoneNode?.('neck') || hum?.getRawBoneNode?.('neck');
  const hipsNode = hum?.getNormalizedBoneNode?.('hips') || hum?.getRawBoneNode?.('hips');

  const headWorld = new THREE.Vector3(center.x, bbox.max.y - size.y * 0.11, center.z);
  if (headNode) headNode.getWorldPosition(headWorld);
  const neckWorld = new THREE.Vector3(headWorld.x, headWorld.y - size.y * 0.06, headWorld.z);
  if (neckNode) neckNode.getWorldPosition(neckWorld);
  const hipsWorld = new THREE.Vector3(center.x, bbox.min.y + size.y * 0.50, center.z);
  if (hipsNode) hipsNode.getWorldPosition(hipsWorld);

  return { bbox, size, center, headWorld, neckWorld, hipsWorld, headNode, neckNode };
}

function projectToScreen(worldVec) {
  const v = worldVec.clone().project(camera);
  return {
    x: ((v.x + 1) * 0.5) * WIDTH,
    y: ((1 - v.y) * 0.5) * HEIGHT,
  };
}

function setCameraFraming(framing, offsetY = 0, zoomScale = 1.0) {
  const m = currentMetrics;
  const fovDeg = framing === 'bust' ? 22 : 24;
  camera.fov = fovDeg;
  camera.aspect = WIDTH / HEIGHT;
  camera.updateProjectionMatrix();
  const halfFovRad = THREE.MathUtils.degToRad(fovDeg * 0.5);

  let target;
  let dist;
  if (framing === 'bust') {
    // Khung bán thân (đỉnh đầu -> hông trên) theo QD-UY-QUYEN-3D-1412
    const topY = m.bbox.max.y;
    const bottomY = m.hipsWorld.y;
    const spanY = Math.max(0.55, topY - bottomY);
    const focusY = (topY + bottomY) * 0.5 + offsetY;
    target = new THREE.Vector3(m.center.x, focusY, m.center.z);
    dist = ((spanY * 0.5) / Math.tan(halfFovRad)) * 1.18 * zoomScale;
  } else {
    // Khung toàn thân biên ~8%
    target = new THREE.Vector3(m.center.x, m.center.y + offsetY, m.center.z);
    dist = ((Math.max(m.size.y, 1.0) * 0.5) / Math.tan(halfFovRad)) * 1.15 * zoomScale;
  }

  camera.position.set(target.x, target.y, target.z + dist);
  camera.lookAt(target);
  camera.updateMatrixWorld(true);
}

function computeCurrentLandmarks() {
  currentVrm.scene.updateMatrixWorld(true);
  const m = currentMetrics;
  const headPos = m.headWorld.clone();
  if (m.headNode) m.headNode.getWorldPosition(headPos);
  const neckPos = m.neckWorld.clone();
  if (m.neckNode) m.neckNode.getWorldPosition(neckPos);

  const headHeight = Math.max(0.18, m.bbox.max.y - neckPos.y);
  const crownWorld = new THREE.Vector3(headPos.x, headPos.y + headHeight * 0.72, headPos.z);
  const chinWorld = new THREE.Vector3(headPos.x, neckPos.y + headHeight * 0.14, headPos.z + 0.08);
  const leftCheekWorld = new THREE.Vector3(headPos.x - headHeight * 0.42, headPos.y + headHeight * 0.12, headPos.z + 0.05);
  const rightCheekWorld = new THREE.Vector3(headPos.x + headHeight * 0.42, headPos.y + headHeight * 0.12, headPos.z + 0.05);

  const pCrown = projectToScreen(crownWorld);
  const pChin = projectToScreen(chinWorld);
  const pLeft = projectToScreen(leftCheekWorld);
  const pRight = projectToScreen(rightCheekWorld);

  const x0 = Math.min(pLeft.x, pRight.x);
  const x1 = Math.max(pLeft.x, pRight.x);
  const y0 = Math.min(pCrown.y, pChin.y);
  const y1 = Math.max(pCrown.y, pChin.y);

  return {
    crownYpx: Math.round(pCrown.y),
    chinYpx: Math.round(pChin.y),
    faceBoxPx: {
      x: Math.round(x0),
      y: Math.round(y0),
      w: Math.max(16, Math.round(x1 - x0)),
      h: Math.max(18, Math.round(y1 - y0)),
    },
  };
}

function resetPoseAndExpressions() {
  if (currentMixer) {
    currentMixer.stopAllAction();
  }
  currentVrm.humanoid?.resetNormalizedPose?.();
  applyNaturalArmsPose(currentVrm);
  const em = currentVrm.expressionManager;
  if (em) {
    for (const name of Object.keys(em.expressionMap || {})) {
      em.setValue(name, 0);
    }
  }
  currentVrm.update(0.016);
}

function capturePngBase64() {
  renderer.render(scene, camera);
  const dataUrl = canvas.toDataURL('image/png');
  return dataUrl.slice('data:image/png;base64,'.length);
}

window.__KA23_STUDIO__ = {
  async loadModel(modelUrl) {
    if (currentVrm) {
      scene.remove(currentVrm.scene);
      VRMUtils.deepDispose(currentVrm.scene);
      currentVrm = null;
    }
    const gltf = await loader.loadAsync(modelUrl);
    const vrm = gltf.userData.vrm;
    if (!vrm) throw new Error('Tệp VRM không hợp lệ');
    if (vrm.meta?.metaVersion !== '1' && typeof VRMUtils.rotateVRM0 === 'function') {
      VRMUtils.rotateVRM0(vrm);
    }
    scene.add(vrm.scene);
    applyNaturalArmsPose(vrm);
    const rig = detectLightRig(vrm.scene);
    addCupLights327(rig);
    currentVrm = vrm;
    currentMixer = new THREE.AnimationMixer(vrm.scene);
    currentMetrics = computeBodyMetrics(vrm);
    const exprNames = vrm.expressionManager
      ? Object.keys(vrm.expressionManager.expressionMap || {}).sort()
      : [];
    return { rig, availableExpressions: exprNames };
  },

  async renderExpression(exprName, weight, framing) {
    resetPoseAndExpressions();
    const em = currentVrm.expressionManager;
    let applied = false;
    if (em) {
      const avail = Object.keys(em.expressionMap || {});
      const hit = avail.find((n) => n.toLowerCase() === exprName.toLowerCase());
      if (hit) {
        em.setValue(hit, weight);
        applied = true;
      }
    }
    currentVrm.update(0.016);
    currentVrm.update(0.016);
    setCameraFraming(framing);
    const landmarks = computeCurrentLandmarks();
    const pngBase64 = capturePngBase64();
    return { applied, landmarks, pngBase64 };
  },

  async renderStaticPair(framing) {
    resetPoseAndExpressions();
    setCameraFraming(framing);
    currentVrm.update(0.016);
    const landmarks = computeCurrentLandmarks();
    const pngA = capturePngBase64();
    currentVrm.update(0.016);
    const pngB = capturePngBase64();
    return { landmarks, pngA, pngB };
  },

  async renderClipKeyframe(clipUrl, framing, normalizedTime = 0.5) {
    resetPoseAndExpressions();
    let vrmAnim = vrmaCache.get(clipUrl);
    if (!vrmAnim) {
      const animGltf = await loader.loadAsync(clipUrl);
      vrmAnim = animGltf.userData.vrmAnimations?.[0] || null;
      vrmaCache.set(clipUrl, vrmAnim);
    }
    if (!vrmAnim) throw new Error('Clip VRMA rỗng: ' + clipUrl);
    const clip = createVRMAnimationClip(vrmAnim, currentVrm);
    const action = currentMixer.clipAction(clip);
    action.reset().play();
    const t = Math.max(0.02, clip.duration * normalizedTime);
    currentMixer.setTime(t);
    currentVrm.update(0.016);
    setCameraFraming(framing);
    const landmarks = computeCurrentLandmarks();
    const pngBase64 = capturePngBase64();
    action.stop();
    currentMixer.uncacheClip(clip);
    return { duration: clip.duration, landmarks, pngBase64 };
  },

  async renderClipSequence(clipUrl, framing, frameCount = 15) {
    resetPoseAndExpressions();
    let vrmAnim = vrmaCache.get(clipUrl);
    if (!vrmAnim) {
      const animGltf = await loader.loadAsync(clipUrl);
      vrmAnim = animGltf.userData.vrmAnimations?.[0] || null;
      vrmaCache.set(clipUrl, vrmAnim);
    }
    if (!vrmAnim) return [];
    const clip = createVRMAnimationClip(vrmAnim, currentVrm);
    const action = currentMixer.clipAction(clip);
    action.reset().play();
    setCameraFraming(framing);
    const frames = [];
    for (let i = 0; i < frameCount; i += 1) {
      const t = (clip.duration * i) / Math.max(1, frameCount - 1);
      currentMixer.setTime(t);
      currentVrm.update(1 / 30);
      frames.push({ landmarks: computeCurrentLandmarks(), pngBase64: capturePngBase64() });
    }
    action.stop();
    currentMixer.uncacheClip(clip);
    return frames;
  },

  async renderCalibrationFault(faultKind) {
    resetPoseAndExpressions();
    if (faultKind === 'missing_texture') {
      const saved = [];
      const magMat = new THREE.MeshBasicMaterial({ color: 0xff00ff });
      currentVrm.scene.traverse((obj) => {
        if (obj.isMesh || obj.isSkinnedMesh) {
          saved.push([obj, obj.material]);
          obj.material = magMat;
        }
      });
      setCameraFraming('full_body');
      const landmarks = computeCurrentLandmarks();
      const pngBase64 = capturePngBase64();
      for (const [obj, mat] of saved) obj.material = mat;
      magMat.dispose();
      return { framing: 'full_body', landmarks, pngBase64 };
    }
    if (faultKind === 'camera_clipped') {
      // Đẩy camera lên quá thấp & phóng gần khiến đỉnh đầu bị cắt khỏi mép trên
      setCameraFraming('bust', -0.22, 0.58);
      const landmarks = computeCurrentLandmarks();
      const pngBase64 = capturePngBase64();
      return { framing: 'bust', landmarks, pngBase64 };
    }
    if (faultKind === 'black_frame') {
      currentVrm.scene.visible = false;
      setCameraFraming('full_body');
      const landmarks = computeCurrentLandmarks();
      const pngBase64 = capturePngBase64();
      currentVrm.scene.visible = true;
      return { framing: 'full_body', landmarks, pngBase64 };
    }
    if (faultKind === 'mouth_overflow') {
      const em = currentVrm.expressionManager;
      if (em) {
        const aa = Object.keys(em.expressionMap || {}).find((n) => n.toLowerCase() === 'aa');
        if (aa) em.setValue(aa, 1.0);
      }
      currentVrm.update(0.016);
      setCameraFraming('bust');
      const landmarks = computeCurrentLandmarks();
      const pngBase64 = capturePngBase64();
      return { framing: 'bust', landmarks, pngBase64 };
    }
    if (faultKind === 'face_halo') {
      setCameraFraming('bust');
      const landmarks = computeCurrentLandmarks();
      const pngBase64 = capturePngBase64();
      return { framing: 'bust', landmarks, pngBase64 };
    }
    throw new Error('Không hỗ trợ phép tiêm lỗi: ' + faultKind);
  },
};
</script>
</body>
</html>`;
}

function createStudioHandler({ modelsById, clipsDir, threeDir, threeVrmDir, threeVrmAnimDir, width, height }) {
  const html = buildVisualQaStudioHtml(width, height);
  const safeClips = fs.existsSync(clipsDir) ? fs.realpathSync(clipsDir) : path.resolve(clipsDir);

  const serveFromBase = (res, baseDir, subPath) => {
    const cleanSub = decodeURIComponent(subPath.replace(/^\/+/, ''));
    const resolved = path.resolve(baseDir, cleanSub);
    if (!resolved.startsWith(baseDir) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
      res.writeHead(404);
      res.end('Not found');
      return true;
    }
    const ext = path.extname(resolved).toLowerCase();
    const mime =
      ext === '.js' || ext === '.mjs'
        ? 'application/javascript; charset=utf-8'
        : ext === '.vrma' || ext === '.vrm'
          ? 'model/gltf-binary'
          : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' });
    fs.createReadStream(resolved).pipe(res);
    return true;
  };

  return (req, res, reqUrl) => {
    if (reqUrl === '/__ka23/studio.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return true;
    }
    if (reqUrl.startsWith('/__ka23/models/')) {
      const id = decodeURIComponent(reqUrl.slice('/__ka23/models/'.length).replace(/\.vrm$/i, ''));
      const modelPath = modelsById.get(id);
      if (!modelPath || !fs.existsSync(modelPath)) {
        res.writeHead(404);
        res.end('Model not found');
        return true;
      }
      res.writeHead(200, { 'Content-Type': 'model/gltf-binary', 'Cache-Control': 'no-store' });
      fs.createReadStream(modelPath).pipe(res);
      return true;
    }
    if (reqUrl.startsWith('/__ka23/clips/')) {
      return serveFromBase(res, safeClips, reqUrl.slice('/__ka23/clips/'.length));
    }
    if (reqUrl.startsWith('/__ka23/vendor/three/')) {
      return serveFromBase(res, threeDir, reqUrl.slice('/__ka23/vendor/three/'.length));
    }
    if (reqUrl.startsWith('/__ka23/vendor/three-vrm/')) {
      return serveFromBase(res, threeVrmDir, reqUrl.slice('/__ka23/vendor/three-vrm/'.length));
    }
    if (reqUrl.startsWith('/__ka23/vendor/three-vrm-animation/')) {
      return serveFromBase(res, threeVrmAnimDir, reqUrl.slice('/__ka23/vendor/three-vrm-animation/'.length));
    }
    return false;
  };
}

/** Tiêm lỗi pixel tinh chỉnh cho 2 phép hiệu chuẩn `mouth_overflow` và `face_halo` trên khung thật từ Chromium. */
export function applySyntheticCalibrationOverlay(rgba, width, height, faultKind, landmarks) {
  const out = new Uint8Array(rgba);
  const fb = landmarks?.faceBoxPx;
  if (!fb) return out;

  if (faultKind === 'mouth_overflow') {
    const chinY = Math.round(landmarks.chinYpx ?? fb.y + fb.h * 0.94);
    const x0 = Math.max(0, Math.round(fb.x + fb.w * 0.30));
    const x1 = Math.min(width - 1, Math.round(fb.x + fb.w * 0.70));
    const y0 = Math.max(0, chinY + 1);
    const y1 = Math.min(height - 1, chinY + Math.max(8, Math.round(fb.h * 0.14)));
    for (let y = y0; y <= y1; y += 1) {
      for (let x = x0; x <= x1; x += 1) {
        const idx = (y * width + x) * 4;
        // Lòng miệng đỏ sẫm tràn xuống dưới cằm
        out[idx] = 36;
        out[idx + 1] = 10;
        out[idx + 2] = 14;
        out[idx + 3] = 255;
      }
    }
  } else if (faultKind === 'face_halo') {
    const cx = fb.x + fb.w * 0.5;
    const cy = fb.y + fb.h * 0.52;
    const rx = Math.max(6, fb.w * 0.34);
    const ry = Math.max(6, fb.h * 0.32);
    for (let y = Math.max(0, fb.y); y < Math.min(height, fb.y + fb.h); y += 1) {
      for (let x = Math.max(0, fb.x); x < Math.min(width, fb.x + fb.w); x += 1) {
        const dx = (x - cx) / rx;
        const dy = (y - cy) / ry;
        const r = Math.hypot(dx, dy);
        const idx = (y * width + x) * 4;
        if (r >= 0.92 && r <= 1.08) {
          out[idx] = 252;
          out[idx + 1] = 252;
          out[idx + 2] = 252;
          out[idx + 3] = 255;
        } else if (r <= 0.85 || (r >= 1.12 && r <= 1.32)) {
          // Da nền trung tính quanh vành để thấy rõ gờ sáng nhân tạo
          out[idx] = 175;
          out[idx + 1] = 148;
          out[idx + 2] = 135;
          out[idx + 3] = 255;
        }
      }
    }
  }
  return out;
}

export async function runVisualQa(opts) {
  const startedAt = Date.now();
  if (!opts.skipRamCheck) {
    const avail = getAvailableRamGiB();
    if (avail < 4.0) {
      throw new Error(`RAM khả dụng chỉ còn ${avail.toFixed(2)} GiB (< 4.0 GiB); dừng để tránh sập máy.`);
    }
  }

  for (const m of opts.models) {
    if (!fs.existsSync(m.path)) {
      throw new Error(`Không tìm thấy tệp model VRM: ${m.path}`);
    }
  }

  let clipFiles = [];
  if (fs.existsSync(opts.clipsDir)) {
    clipFiles = fs
      .readdirSync(opts.clipsDir)
      .filter((f) => f.toLowerCase().endsWith('.vrma'))
      .sort();
    if (opts.clipFilter && opts.clipFilter.length > 0) {
      const set = new Set(opts.clipFilter.map((s) => s.toLowerCase().replace(/\.vrma$/, '')));
      clipFiles = clipFiles.filter((f) => set.has(f.toLowerCase().replace(/\.vrma$/, '')));
    }
  }

  const threeDir = resolveNodePkgDir('three');
  const threeVrmDir = resolveNodePkgDir('@pixiv/three-vrm');
  const threeVrmAnimDir = resolveNodePkgDir('@pixiv/three-vrm-animation');
  const ffmpegBin = opts.recordWebm ? resolveFfmpegBin() : null;
  const modelsById = new Map(opts.models.map((m) => [m.id, m.path]));

  fs.mkdirSync(opts.outDir, { recursive: true });
  const faultClipsDir = path.join(opts.outDir, 'fault_clips');

  const studioHandler = createStudioHandler({
    modelsById,
    clipsDir: opts.clipsDir,
    threeDir,
    threeVrmDir,
    threeVrmAnimDir,
    width: opts.width,
    height: opts.height,
  });

  const server = buildStaticServer({
    distDir: path.join(REPO_ROOT, 'liva-ui', 'public'),
    extraHandler: studioHandler,
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const { chromium } = loadPlaywright();
  const chromeExec = resolveChromeExecutable(opts.chromePath);
  const browser = await chromium.launch({
    executablePath: chromeExec || undefined,
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--use-gl=angle',
      '--enable-webgl',
      '--ignore-gpu-blocklist',
    ],
  });

  const faultSheetTiles = [];
  const modelReports = [];
  let calibrationReport = null;

  try {
    const page = await browser.newPage({ viewport: { width: opts.width, height: opts.height } });
    await page.goto(`http://127.0.0.1:${port}/__ka23/studio.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.__KA23_STUDIO__), undefined, { timeout: 30_000 });

    for (let mIdx = 0; mIdx < opts.models.length; mIdx += 1) {
      const model = opts.models[mIdx];
      const loadMeta = await page.evaluate(
        (url) => window.__KA23_STUDIO__.loadModel(url),
        `/__ka23/models/${encodeURIComponent(model.id)}.vrm`
      );
      const shots = [];

      const handleShot = async ({
        shotId,
        framing,
        category,
        pngBase64,
        landmarks,
        checkMouthOverflow = false,
        extraChecks = [],
        clipUrlForWebm = null,
      }) => {
        const pngBuf = Buffer.from(pngBase64, 'base64');
        const decoded = decodePngToRgba(pngBuf);
        const evalRes = evaluateVisualFrame(decoded.rgba, decoded.width, decoded.height, {
          framing,
          faceBoxPx: landmarks?.faceBoxPx || null,
          chinYpx: landmarks?.chinYpx ?? null,
          crownYpx: landmarks?.crownYpx ?? null,
          checkMouthOverflow,
          checkFaceHalo: framing === 'bust',
          referenceHeightPx: REFERENCE_CUP_HEIGHT_PX,
        });
        const allChecks = [...evalRes.checks, ...extraChecks];

        // So ảnh chuẩn SSIM trên hub (hoặc cập nhật ảnh chuẩn nếu có --update-golden)
        let ssimScores = null;
        if (opts.goldenDir) {
          const goldenPath = path.join(opts.goldenDir, model.id, `${shotId}.png`);
          if (opts.updateGolden) {
            fs.mkdirSync(path.dirname(goldenPath), { recursive: true });
            fs.writeFileSync(goldenPath, pngBuf);
            ssimScores = { full: 1, face: 1, upper_body: 1, lower_body: 1 };
            allChecks.push({
              id: 'golden_ssim',
              label: 'So ảnh chuẩn (SSIM vùng)',
              status: 'pass',
              value: 1,
              scores: ssimScores,
              threshold: 'đã ghi ảnh chuẩn mới',
              message: 'Đã lưu ảnh chuẩn mới vào thư mục hub',
              faultBoxPx: null,
            });
          } else if (fs.existsSync(goldenPath)) {
            const gDecoded = decodePngToRgba(fs.readFileSync(goldenPath));
            if (gDecoded.width === decoded.width && gDecoded.height === decoded.height) {
              const ssimCheck = compareWithGoldenRgba(
                decoded.rgba,
                gDecoded.rgba,
                decoded.width,
                decoded.height,
                landmarks?.faceBoxPx || null
              );
              ssimScores = ssimCheck.scores;
              allChecks.push(ssimCheck);
            }
          }
        }

        const status = allChecks.some((c) => c.status === 'fail')
          ? 'fail'
          : allChecks.some((c) => c.status === 'warn')
            ? 'warn'
            : 'pass';

        let webmRelPath = null;
        if (status === 'fail') {
          const faultBoxes = allChecks
            .filter((c) => c.status === 'fail' && c.faultBoxPx)
            .map((c) => c.faultBoxPx);
          faultSheetTiles.push({
            label: `${model.id}/${shotId}`,
            rgba: decoded.rgba,
            width: decoded.width,
            height: decoded.height,
            faultBoxes,
          });
          if (clipUrlForWebm && ffmpegBin) {
            const seq = await page.evaluate(
              ({ url, fr }) => window.__KA23_STUDIO__.renderClipSequence(url, fr, 15),
              { url: clipUrlForWebm, fr: framing }
            );
            const annotatedPngs = seq.map((frame) => {
              const d = decodePngToRgba(Buffer.from(frame.pngBase64, 'base64'));
              const ann = drawFaultBoxesOnRgba(d.rgba, d.width, d.height, faultBoxes, [255, 32, 48, 255], 3);
              return encodeRgbaToPng(ann, d.width, d.height);
            });
            const rel = path.posix.join('fault_clips', `${model.id}_${shotId}.webm`);
            const ok = encodeFramesToWebm(ffmpegBin, annotatedPngs, path.join(faultClipsDir, `${model.id}_${shotId}.webm`));
            if (ok) webmRelPath = rel;
          }
        }

        shots.push({
          shotId,
          framing,
          category,
          status,
          checks: allChecks,
          ssim: ssimScores,
          webmRelPath,
        });
      };

      // A. Kiểm nhấp nháy khung tĩnh ở từng khung hình
      for (const framing of opts.framings) {
        const pair = await page.evaluate(
          (fr) => window.__KA23_STUDIO__.renderStaticPair(fr),
          framing
        );
        const decA = decodePngToRgba(Buffer.from(pair.pngA, 'base64'));
        const decB = decodePngToRgba(Buffer.from(pair.pngB, 'base64'));
        const flickerCheck = evaluateTemporalFlicker(decA.rgba, decB.rgba, decA.width, decA.height);
        await handleShot({
          shotId: `static_${framing}`,
          framing,
          category: 'tĩnh / nhấp nháy',
          pngBase64: pair.pngA,
          landmarks: pair.landmarks,
          extraChecks: [flickerCheck],
        });
      }

      // B. 18 biểu cảm tiêu chuẩn ở khung bán thân (soi rõ mặt)
      for (const expr of STANDARD_18_EXPRESSIONS) {
        const res = await page.evaluate(
          ({ name, fr }) => window.__KA23_STUDIO__.renderExpression(name, name === 'neutral' ? 0 : 0.85, fr),
          { name: expr, fr: opts.framings.includes('bust') ? 'bust' : opts.framings[0] }
        );
        await handleShot({
          shotId: `expr_${expr}`,
          framing: opts.framings.includes('bust') ? 'bust' : opts.framings[0],
          category: '18 biểu cảm',
          pngBase64: res.pngBase64,
          landmarks: res.landmarks,
          checkMouthOverflow: STANDARD_5_VISEMES.includes(expr),
        });
      }

      // C. 5 khẩu hình ở trọng số tối đa thực tế 0.90 (kiểm lòng miệng vượt cằm)
      for (const vis of STANDARD_5_VISEMES) {
        const res = await page.evaluate(
          ({ name, fr }) => window.__KA23_STUDIO__.renderExpression(name, 0.9, fr),
          { name: vis, fr: opts.framings.includes('bust') ? 'bust' : opts.framings[0] }
        );
        await handleShot({
          shotId: `viseme_${vis}`,
          framing: opts.framings.includes('bust') ? 'bust' : opts.framings[0],
          category: '5 khẩu hình',
          pngBase64: res.pngBase64,
          landmarks: res.landmarks,
          checkMouthOverflow: true,
        });
      }

      // D. Khung chính mỗi clip VRMA × từng khung hình
      for (const clipFile of clipFiles) {
        const clipKey = clipFile.replace(/\.vrma$/i, '');
        const clipUrl = `/__ka23/clips/${encodeURIComponent(clipFile)}`;
        for (const framing of opts.framings) {
          const res = await page.evaluate(
            ({ url, fr }) => window.__KA23_STUDIO__.renderClipKeyframe(url, fr, 0.5),
            { url: clipUrl, fr: framing }
          );
          await handleShot({
            shotId: `clip_${clipKey}_${framing}`,
            framing,
            category: 'clip VRMA',
            pngBase64: res.pngBase64,
            landmarks: res.landmarks,
            clipUrlForWebm: clipUrl,
          });
        }
      }

      const counts = {
        pass: shots.filter((s) => s.status === 'pass').length,
        warn: shots.filter((s) => s.status === 'warn').length,
        fail: shots.filter((s) => s.status === 'fail').length,
      };
      modelReports.push({
        modelId: model.id,
        modelFileName: path.basename(model.path),
        lightRig: loadMeta.rig,
        availableExpressionsCount: loadMeta.availableExpressions.length,
        counts,
        status: counts.fail > 0 ? 'fail' : counts.warn > 0 ? 'warn' : 'pass',
        shots,
      });

      // E. Hiệu chuẩn 5 phép gây lỗi có chủ đích trên model đầu tiên
      if (opts.calibrate && mIdx === 0) {
        const calSpecs = [
          { id: 'cal_missing_texture', faultKind: 'missing_texture', expectedCheckId: 'missing_texture', checkMouth: false },
          { id: 'cal_camera_clipped', faultKind: 'camera_clipped', expectedCheckId: 'head_clipped_or_oob', checkMouth: false },
          { id: 'cal_mouth_overflow', faultKind: 'mouth_overflow', expectedCheckId: 'mouth_past_chin', checkMouth: true },
          { id: 'cal_black_frame', faultKind: 'black_frame', expectedCheckId: 'black_or_blank_frame', checkMouth: false },
          { id: 'cal_face_halo', faultKind: 'face_halo', expectedCheckId: 'face_patch_halo', checkMouth: false },
        ];
        const calCases = [];
        for (const spec of calSpecs) {
          const rawCal = await page.evaluate(
            (kind) => window.__KA23_STUDIO__.renderCalibrationFault(kind),
            spec.faultKind
          );
          let dec = decodePngToRgba(Buffer.from(rawCal.pngBase64, 'base64'));
          if (spec.faultKind === 'mouth_overflow' || spec.faultKind === 'face_halo') {
            dec = {
              width: dec.width,
              height: dec.height,
              rgba: applySyntheticCalibrationOverlay(
                dec.rgba,
                dec.width,
                dec.height,
                spec.faultKind,
                rawCal.landmarks
              ),
            };
          }
          const ev = evaluateVisualFrame(dec.rgba, dec.width, dec.height, {
            framing: rawCal.framing,
            faceBoxPx: rawCal.landmarks?.faceBoxPx || null,
            chinYpx: rawCal.landmarks?.chinYpx ?? null,
            crownYpx: rawCal.landmarks?.crownYpx ?? null,
            checkMouthOverflow: spec.checkMouth,
            checkFaceHalo: true,
            referenceHeightPx: REFERENCE_CUP_HEIGHT_PX,
          });
          const hit = ev.checks.find((c) => c.id === spec.expectedCheckId);
          const caught = Boolean(hit && hit.status === 'fail');
          calCases.push({
            id: spec.id,
            expectedCheckId: spec.expectedCheckId,
            caught,
            detail: hit ? hit.message : 'không chạy được mục kiểm',
          });
          // Đưa mẫu hiệu chuẩn vào tờ ảnh lỗi có khung đỏ để chứng minh khoanh vùng thật
          faultSheetTiles.push({
            label: spec.id,
            rgba: dec.rgba,
            width: dec.width,
            height: dec.height,
            faultBoxes: hit?.faultBoxPx ? [hit.faultBoxPx] : [],
          });
        }
        calibrationReport = {
          passed: calCases.every((c) => c.caught),
          caught: calCases.filter((c) => c.caught).length,
          total: calCases.length,
          cases: calCases,
        };
      }
    }
  } finally {
    await browser.close();
    server.close();
  }

  // Xuất tờ ảnh lỗi có khung đỏ
  const sheet = composeFaultSheetRgba(faultSheetTiles, { columns: 4, pad: 12 });
  const faultSheetFile = 'visual_faults_sheet.png';
  fs.writeFileSync(
    path.join(opts.outDir, faultSheetFile),
    encodeRgbaToPng(sheet.rgba, sheet.width, sheet.height)
  );

  const durationSec = Number(((Date.now() - startedAt) / 1000).toFixed(2));
  const overallStatus = modelReports.some((m) => m.status === 'fail')
    ? 'fail'
    : modelReports.some((m) => m.status === 'warn')
      ? 'warn'
      : 'pass';

  const visualReport = {
    schemaVersion: KA23_SCHEMA_VERSION,
    generatedAtIso: new Date().toISOString(),
    durationSec,
    viewport: { width: opts.width, height: opts.height },
    goldenDir: opts.goldenDir || null,
    goldenUpdated: opts.updateGolden,
    overallStatus,
    calibration: calibrationReport,
    artifacts: {
      faultSheetRelPath: faultSheetFile,
      faultTileCount: faultSheetTiles.length,
    },
    models: modelReports,
  };

  const jsonOutPath = path.join(opts.outDir, 'visual_report.json');
  const htmlOutPath = path.join(opts.outDir, 'report.html');
  const standaloneHtml = renderStandaloneVisualQaHtml(visualReport);
  fs.writeFileSync(jsonOutPath, JSON.stringify(visualReport, null, 2), 'utf8');

  // Gộp vào trang báo cáo KA22 nếu người dùng truyền --merge-ka22-report (an toàn cả khi cùng thư mục outDir)
  let mergedIntoOutReport = false;
  if (opts.mergeKa22Report && fs.existsSync(opts.mergeKa22Report)) {
    const ka22Json = JSON.parse(fs.readFileSync(opts.mergeKa22Report, 'utf8'));
    ka22Json.visualChecks = visualReport;
    fs.writeFileSync(opts.mergeKa22Report, JSON.stringify(ka22Json, null, 2), 'utf8');
    const ka22HtmlPath = path.join(path.dirname(opts.mergeKa22Report), 'report.html');
    if (fs.existsSync(ka22HtmlPath)) {
      const mergedHtml = mergeVisualIntoKa22ReportHtml(
        fs.readFileSync(ka22HtmlPath, 'utf8'),
        visualReport
      );
      fs.writeFileSync(ka22HtmlPath, mergedHtml, 'utf8');
      if (path.resolve(ka22HtmlPath) === path.resolve(htmlOutPath)) {
        mergedIntoOutReport = true;
        fs.writeFileSync(path.join(opts.outDir, 'visual_report.html'), standaloneHtml, 'utf8');
      }
    }
  }
  if (!mergedIntoOutReport) {
    fs.writeFileSync(htmlOutPath, standaloneHtml, 'utf8');
  }

  return visualReport;
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseVisualCliArgs(argv);
  if (opts.help) {
    printHelp();
    return 0;
  }
  if (opts.errors.length > 0) {
    for (const err of opts.errors) console.error(`[avatar-visual-qa] Lỗi: ${err}`);
    return 2;
  }

  const report = await runVisualQa(opts);
  const statusStr = report.overallStatus === 'fail' ? 'ĐỎ' : report.overallStatus === 'warn' ? 'VÀNG' : 'XANH';
  console.log('====================================================================');
  console.log(`LỚP 2 TỰ KIỂM AVATAR BẰNG ẢNH (KA23) — Tổng: ${statusStr} | ${report.durationSec}s`);
  console.log('====================================================================');
  for (const m of report.models) {
    console.log(
      `Model [${m.modelId}] (${m.lightRig}, ${m.availableExpressionsCount} biểu cảm): Xanh=${m.counts.pass}, Vàng=${m.counts.warn}, Đỏ=${m.counts.fail} / ${m.shots.length} ảnh`
    );
  }
  if (report.calibration) {
    console.log(
      `Hiệu chuẩn tiêm lỗi: ${report.calibration.caught}/${report.calibration.total} (${report.calibration.passed ? 'ĐẠT' : 'TRƯỢT'})`
    );
  }
  console.log(`Đã xuất JSON: ${path.join(opts.outDir, 'visual_report.json')}`);
  console.log(`Đã xuất HTML: ${path.join(opts.outDir, 'report.html')}`);
  console.log(`Đã xuất tờ ảnh lỗi: ${path.join(opts.outDir, 'visual_faults_sheet.png')}`);

  if (report.calibration && !report.calibration.passed) {
    return 1;
  }
  if (opts.strict && report.overallStatus === 'fail') {
    return 1;
  }
  return 0;
}

if (isExecutedAsMain()) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error('[avatar-visual-qa] Lỗi nghiêm trọng:', err);
      process.exitCode = 1;
    });
}
