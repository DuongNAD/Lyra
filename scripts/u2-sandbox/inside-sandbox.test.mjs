import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const INSIDE_SANDBOX_PATH = path.join(__dirname, 'inside-sandbox.ps1');

const SKIP_DIRS = new Set(['.git', 'node_modules', 'target', 'dist', 'build', '.venv', 'venv']);

/**
 * Tìm trình thông dịch PowerShell chỉ để PHÂN TÍCH CÚ PHÁP (AST) bằng
 * `[System.Management.Automation.Language.Parser]::ParseFile`.
 * TUYỆT ĐỐI KHÔNG bao giờ thực thi bất kỳ script .ps1 nào của repo.
 */
function findPowerShellBinary() {
  const candidates = process.platform === 'win32'
    ? ['pwsh', 'powershell']
    : ['pwsh'];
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

const PS_AST_INSPECTOR = `
$ErrorActionPreference = 'Stop'
$target = $env:LIVA_PS_PARSE_TARGET
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($target, [ref]$tokens, [ref]$errors)

$parseErrors = @($errors | ForEach-Object { $_.Message })

$tryNodes = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.TryStatementAst] }, $true))
$firstTryStart = if ($tryNodes.Count -gt 0) {
  ($tryNodes | Sort-Object { $_.Extent.StartOffset } | Select-Object -First 1).Extent.StartOffset
} else {
  -1
}

$preTryGuards = @()
if ($firstTryStart -ge 0) {
  $ifNodes = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.IfStatementAst] }, $true))
  foreach ($ifNode in $ifNodes) {
    if ($ifNode.Extent.EndOffset -lt $firstTryStart) {
      $inNestedScope = $false
      $anc = $ifNode.Parent
      while ($null -ne $anc) {
        if (($anc -is [System.Management.Automation.Language.FunctionDefinitionAst]) -or
            ($anc -is [System.Management.Automation.Language.IfStatementAst]) -or
            ($anc -is [System.Management.Automation.Language.TryStatementAst])) {
          $inNestedScope = $true
          break
        }
        $anc = $anc.Parent
      }
      if ($inNestedScope) { continue }
      foreach ($clause in $ifNode.Clauses) {
        $condText = $clause.Item1.Extent.Text
        $bodyAst = $clause.Item2
        $hasExit = @($bodyAst.FindAll({
          param($n)
          ($n -is [System.Management.Automation.Language.ExitStatementAst]) -or
          ($n -is [System.Management.Automation.Language.ThrowStatementAst])
        }, $true)).Count -gt 0
        if (($condText -match '\\$env:USERNAME') -and ($condText -match '-(?:ne|cne|ine|notlike|notmatch)\\b') -and ($condText -match 'WDAGUtilityAccount') -and $hasExit) {
          $preTryGuards += [pscustomobject]@{
            line = $ifNode.Extent.StartLineNumber
            endOffset = $ifNode.Extent.EndOffset
            condition = $condText
          }
        }
      }
    }
  }
}

$powerCommands = @()
$cmdNodes = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true))
foreach ($cmd in $cmdNodes) {
  $name = $cmd.GetCommandName()
  if ($null -eq $name) { continue }
  if ($name -match '^(?:shutdown(?:\\.exe)?|restart-computer|stop-computer)$') {
    $guardedBySandboxIf = $false
    $guardCondition = $null
    $curr = $cmd
    while ($null -ne $curr.Parent) {
      $parent = $curr.Parent
      if ($parent -is [System.Management.Automation.Language.IfStatementAst]) {
        foreach ($clause in $parent.Clauses) {
          $body = $clause.Item2
          if ($cmd.Extent.StartOffset -ge $body.Extent.StartOffset -and $cmd.Extent.EndOffset -le $body.Extent.EndOffset) {
            $condText = $clause.Item1.Extent.Text
            if (($condText -match '\\$env:USERNAME') -and ($condText -match '-(?:eq|ceq|ieq)\\b') -and ($condText -match 'WDAGUtilityAccount')) {
              $guardedBySandboxIf = $true
              $guardCondition = $condText
            }
          }
        }
      }
      $curr = $parent
    }
    $powerCommands += [pscustomobject]@{
      name = $name
      line = $cmd.Extent.StartLineNumber
      guardedBySandboxIf = $guardedBySandboxIf
      guardCondition = $guardCondition
    }
  }
}

[pscustomobject]@{
  parseErrors = $parseErrors
  firstTryStart = $firstTryStart
  preTryGuards = $preTryGuards
  powerCommands = $powerCommands
} | ConvertTo-Json -Depth 6 -Compress
`;

function inspectPs1WithAst(psBin, filePath) {
  const res = spawnSync(psBin, ['-NoProfile', '-NonInteractive', '-Command', PS_AST_INSPECTOR], {
    encoding: 'utf8',
    timeout: 20_000,
    env: {
      ...process.env,
      LIVA_PS_PARSE_TARGET: filePath,
    },
  });
  assert.equal(
    res.status,
    0,
    `PowerShell AST parser thất bại (${psBin}) cho ${filePath}: ${res.stderr || res.stdout}`
  );
  const raw = res.stdout.trim();
  const parsed = JSON.parse(raw);
  // PowerShell 5.1 ConvertTo-Json nén mảng 1 phần tử thành object; chuẩn hoá về Array.
  const toArray = (v) => (Array.isArray(v) ? v : v ? [v] : []);
  return {
    parseErrors: toArray(parsed.parseErrors),
    firstTryStart: parsed.firstTryStart,
    preTryGuards: toArray(parsed.preTryGuards),
    powerCommands: toArray(parsed.powerCommands),
  };
}

/**
 * Fallback phân tích văn bản tĩnh (có chú thích) chỉ dùng khi môi trường Linux tối giản
 * không có cả `pwsh` lẫn `powershell`. Loại bỏ comment `#` trước khi đối chiếu.
 */
function stripPsLineComments(src) {
  return src
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*#.*$/, ''))
    .join('\n');
}

function inspectInsideSandboxFallback(filePath) {
  const src = stripPsLineComments(fs.readFileSync(filePath, 'utf8'));
  const firstTryIdx = src.search(/\btry\s*\{/);
  assert.ok(firstTryIdx >= 0, 'inside-sandbox.ps1 phải có khối try');
  const beforeTry = src.slice(0, firstTryIdx);
  const hasPreTryGuard = /if\s*\(\s*\$env:USERNAME\s*-(?:ne|cne|ine)\s*['"]WDAGUtilityAccount['"]\s*\)\s*\{[\s\S]*?\b(?:exit|throw)\b/i.test(beforeTry);

  const shutdownRe = /\b(?:shutdown(?:\.exe)?|Restart-Computer|Stop-Computer)\b/gi;
  const powerCommands = [];
  let m;
  while ((m = shutdownRe.exec(src)) !== null) {
    const windowBefore = src.slice(Math.max(0, m.index - 240), m.index);
    const guarded = /if\s*\(\s*\$env:USERNAME\s*-(?:eq|ceq|ieq)\s*['"]WDAGUtilityAccount['"]\s*\)\s*\{[^}]*$/i.test(windowBefore);
    powerCommands.push({
      name: m[0],
      line: src.slice(0, m.index).split('\n').length,
      guardedBySandboxIf: guarded,
    });
  }
  return {
    parseErrors: [],
    firstTryStart: firstTryIdx,
    preTryGuards: hasPreTryGuard ? [{ line: 1 }] : [],
    powerCommands,
  };
}

function collectPs1Files(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      out.push(...collectPs1Files(path.join(dir, entry.name)));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.ps1')) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

const psBin = findPowerShellBinary();

test('LD29-01 (a): inside-sandbox.ps1 phải có chốt WDAGUtilityAccount thoát ngay TRƯỚC khối try đầu tiên', () => {
  const info = psBin
    ? inspectPs1WithAst(psBin, INSIDE_SANDBOX_PATH)
    : inspectInsideSandboxFallback(INSIDE_SANDBOX_PATH);

  assert.deepEqual(info.parseErrors, [], `inside-sandbox.ps1 có lỗi cú pháp PowerShell: ${info.parseErrors.join('; ')}`);
  assert.ok(info.firstTryStart >= 0, 'inside-sandbox.ps1 phải có khối try');
  assert.ok(
    info.preTryGuards.length >= 1,
    'LD29-01: thiếu chốt kiểm $env:USERNAME -ne "WDAGUtilityAccount" (kèm exit/throw) đứng TRƯỚC khối try đầu tiên — chạy nhầm trên máy thật sẽ đi vào finally và gọi shutdown.exe!'
  );
});

test('LD29-01 (b): mọi lệnh shutdown.exe / Restart-Computer / Stop-Computer trong inside-sandbox.ps1 phải nằm trong if kiểm WDAGUtilityAccount', () => {
  const info = psBin
    ? inspectPs1WithAst(psBin, INSIDE_SANDBOX_PATH)
    : inspectInsideSandboxFallback(INSIDE_SANDBOX_PATH);

  assert.deepEqual(info.parseErrors, [], `inside-sandbox.ps1 có lỗi cú pháp PowerShell: ${info.parseErrors.join('; ')}`);
  assert.ok(info.powerCommands.length >= 1, 'inside-sandbox.ps1 phải chứa lệnh shutdown.exe để tự đóng Windows Sandbox');
  for (const cmd of info.powerCommands) {
    assert.equal(
      cmd.guardedBySandboxIf,
      true,
      `LD29-01: lệnh ${cmd.name} tại dòng ${cmd.line} KHÔNG nằm bên trong nhánh if kiểm $env:USERNAME -eq 'WDAGUtilityAccount'`
    );
  }
});

test('LD29-01 (c): mọi tệp *.ps1 khác trong repo không được gọi shutdown / Restart-Computer / Stop-Computer không có chốt WDAGUtilityAccount', () => {
  const ps1Files = collectPs1Files(REPO_ROOT);
  assert.ok(ps1Files.length >= 1, 'phải tìm thấy các tệp *.ps1 trong repo');

  for (const filePath of ps1Files) {
    if (path.resolve(filePath) === path.resolve(INSIDE_SANDBOX_PATH)) continue;
    if (psBin) {
      const info = inspectPs1WithAst(psBin, filePath);
      assert.deepEqual(info.parseErrors, [], `${path.relative(REPO_ROOT, filePath)} có lỗi cú pháp PowerShell`);
      for (const cmd of info.powerCommands) {
        assert.equal(
          cmd.guardedBySandboxIf,
          true,
          `${path.relative(REPO_ROOT, filePath)}:${cmd.line} gọi ${cmd.name} không có chốt WDAGUtilityAccount`
        );
      }
    } else {
      // Fallback tĩnh khi không có pwsh trên Linux tối giản: kiểm không có lệnh tắt/khởi động lại ngoài comment.
      const stripped = stripPsLineComments(fs.readFileSync(filePath, 'utf8'));
      const lines = stripped.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const tokens = lines[i].match(/\b(?:shutdown(?:\.exe)?|Restart-Computer|Stop-Computer)\b/gi);
        if (tokens) {
          assert.fail(
            `${path.relative(REPO_ROOT, filePath)}:${i + 1} chứa lệnh nguồn ${tokens.join(', ')} ngoài inside-sandbox.ps1`
          );
        }
      }
    }
  }
});
