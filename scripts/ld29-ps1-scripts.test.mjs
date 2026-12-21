import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function findPowerShellBinary() {
  const candidates = process.platform === 'win32' ? ['pwsh', 'powershell'] : ['pwsh'];
  for (const bin of candidates) {
    const probe = spawnSync(bin, ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    if (probe.status === 0 && !probe.error) {
      return bin;
    }
  }
  return null;
}

/**
 * CHỈ phân tích cú pháp PowerShell (AST) bằng `[Parser]::ParseFile` — KHÔNG thực thi bất kỳ script nào.
 */
function parsePs1Errors(psBin, filePath) {
  const cmd = `
$tokens = $null; $errors = $null
$null = [System.Management.Automation.Language.Parser]::ParseFile($env:LIVA_PS_PARSE_TARGET, [ref]$tokens, [ref]$errors)
@($errors | ForEach-Object { $_.Message }) | ConvertTo-Json -Compress
`;
  const res = spawnSync(psBin, ['-NoProfile', '-NonInteractive', '-Command', cmd], {
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...process.env, LIVA_PS_PARSE_TARGET: filePath },
  });
  assert.equal(res.status, 0, `Parser::ParseFile lỗi trên ${filePath}: ${res.stderr || res.stdout}`);
  const out = res.stdout.trim();
  if (!out || out === 'null') return [];
  const parsed = JSON.parse(out);
  return Array.isArray(parsed) ? parsed : [parsed];
}

function stripPsComments(src) {
  return src
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*#.*$/, ''))
    .join('\n');
}

const psBin = findPowerShellBinary();

test('LD29-02 (messenger-chrome.ps1): cú pháp hợp lệ, bọc @(...) cho Get-NetTCPConnection, kiểm miền Port và ghim 127.0.0.1', () => {
  const filePath = path.join(REPO_ROOT, 'scripts', 'messenger-chrome.ps1');
  if (psBin) {
    assert.deepEqual(parsePs1Errors(psBin, filePath), []);
  }
  const code = stripPsComments(fs.readFileSync(filePath, 'utf8'));

  assert.match(
    code,
    /\$dangGiu\s*=\s*@\(\s*Get-NetTCPConnection\b/,
    'LD29-02: $dangGiu phải bọc @(...) để tránh lỗi scalar [0] trên PowerShell 5.1'
  );
  assert.match(
    code,
    /1024[\s\S]{0,80}65535/,
    'LD29-02: phải kiểm tra miền hợp lệ 1024..65535 cho $Port'
  );
  assert.match(
    code,
    /--remote-debugging-address=127\.0\.0\.1/,
    'LD29-02: phải ghim tường minh --remote-debugging-address=127.0.0.1'
  );
  assert.doesNotMatch(
    code,
    /WebSocket 8002/i,
    'LD29-02: không còn nhắc tới WebSocket 8002 đã gỡ'
  );
});

test('LD29-05 (start_all.ps1): bỏ cổng cũ 8002 khỏi danh sách dọn cổng và dừng trọn cây tiến trình con của vite khi thoát', () => {
  const filePath = path.join(REPO_ROOT, 'scripts', 'start_all.ps1');
  if (psBin) {
    assert.deepEqual(parsePs1Errors(psBin, filePath), []);
  }
  const code = stripPsComments(fs.readFileSync(filePath, 'utf8'));

  assert.doesNotMatch(
    code,
    /foreach\s*\(\s*\$port\s+in\s+@\([^)]*8002[^)]*\)\s*\)/,
    'LD29-05: không còn dọn cổng WebSocket cũ 8002 đã gỡ'
  );
  assert.match(
    code,
    /taskkill(?:\.exe)?[\s\S]{0,80}\/T\b/i,
    'LD29-05: phải dừng trọn cây tiến trình con (taskkill /T) để không rò node.exe (vite) trên cổng 5173'
  );
});

test('LD29-05 B1 (start_all.ps1): Stop-ProcessTree không ném NativeCommandError trên PowerShell 5.1 khi PID đã thoát dưới EAP Stop', () => {
  const filePath = path.join(REPO_ROOT, 'scripts', 'start_all.ps1');
  const code = stripPsComments(fs.readFileSync(filePath, 'utf8'));
  const fnMatch = code.match(/function\s+Stop-ProcessTree\s*\{([\s\S]*?)^\}/m);
  assert.ok(fnMatch, 'Phải có hàm Stop-ProcessTree trong scripts/start_all.ps1');
  const fnBody = fnMatch[1];

  assert.match(
    fnBody,
    /\$ErrorActionPreference\s*=\s*['"]Continue['"]/,
    'Stop-ProcessTree phải hạ cục bộ $ErrorActionPreference = Continue quanh taskkill.exe để PowerShell 5.1 không ném NativeCommandError'
  );
  assert.match(
    fnBody,
    /\btry\s*\{[\s\S]*taskkill(?:\.exe)?[\s\S]*\}\s*catch\s*\{/,
    'Stop-ProcessTree phải bọc taskkill.exe trong try/catch để không bao giờ cắt ngang finally dọn llama-server'
  );

  if (process.platform === 'win32') {
    const extractAndRun = `
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:LIVA_PS_PARSE_TARGET, [ref]$tokens, [ref]$errors)
if ($errors.Count -gt 0) { throw "Parse errors: $($errors.Count)" }
$fnAst = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Stop-ProcessTree' }, $true)
if (-not $fnAst) { throw 'Stop-ProcessTree AST not found' }
$ErrorActionPreference = 'Stop'
Invoke-Expression $fnAst.Extent.Text
Stop-ProcessTree -ParentPid 999999
'DEN_DUOC'
`;
    const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', extractAndRun], {
      encoding: 'utf8',
      timeout: 20_000,
      env: { ...process.env, LIVA_PS_PARSE_TARGET: filePath },
    });
    assert.equal(
      res.status,
      0,
      `Stop-ProcessTree trên PowerShell 5.1 dưới EAP=Stop phải trả exit 0 khi PID 999999 không tồn tại (stderr=${res.stderr})`
    );
    assert.equal(res.stdout.trim(), 'DEN_DUOC');
  }
});

test('LD29-06 (train-wakeword-matrix.ps1): dùng -j 2 cho cargo, tôn trọng CARGO_TARGET_DIR và kiểm định Item.id / model_name', () => {
  const filePath = path.join(REPO_ROOT, 'scripts', 'train-wakeword-matrix.ps1');
  if (psBin) {
    assert.deepEqual(parsePs1Errors(psBin, filePath), []);
  }
  const code = stripPsComments(fs.readFileSync(filePath, 'utf8'));

  assert.match(
    code,
    /cargo\s+build\s+-p\s+liva-native-core\s+--bin\s+wakeword_benchmark[^\n]*-j\s+2/,
    'LD29-06: cargo build wakeword_benchmark phải truyền -j 2'
  );
  assert.match(
    code,
    /\$env:CARGO_TARGET_DIR/,
    'LD29-06: phải tôn trọng CARGO_TARGET_DIR thay vì gắn cứng target\\debug\\wakeword_benchmark.exe'
  );
  assert.match(
    code,
    /Assert-SafeVariantToken/,
    'LD29-06: phải kiểm định regex an toàn cho Item.id và Item.model_name trước Join-Path'
  );
});

test('LD29-07 (run-u2-sandbox.ps1): phát hiện WindowsSandbox.exe thoát sớm và chặn xoá đệ quy qua ReparsePoint', () => {
  const filePath = path.join(REPO_ROOT, 'scripts', 'u2-sandbox', 'run-u2-sandbox.ps1');
  if (psBin) {
    assert.deepEqual(parsePs1Errors(psBin, filePath), []);
  }
  const code = stripPsComments(fs.readFileSync(filePath, 'utf8'));

  assert.match(
    code,
    /\$proc\.HasExited[\s\S]{0,400}exit\s+1/,
    'LD29-07: vòng đợi DONE.flag phải kiểm $proc.HasExited để thoát sớm khi WindowsSandbox.exe chết'
  );
  assert.match(
    code,
    /ReparsePoint/,
    'LD29-07: phải kiểm ReparsePoint trước Remove-Item -Recurse trên $stageDir'
  );
});
