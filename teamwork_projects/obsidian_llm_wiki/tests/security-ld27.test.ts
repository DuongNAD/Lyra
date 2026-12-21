import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { promises as fsp } from 'fs';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { QueryParser, VaultManager, validateAndResolvePath } from '../src/vault.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_ROOT = path.resolve(__dirname, '..');

describe('LD27 security regression tests (obsidian_llm_wiki)', () => {
  let tempVaultPath: string;
  let manager: VaultManager;

  beforeEach(async () => {
    tempVaultPath = await fsp.mkdtemp(path.join(os.tmpdir(), 'ld27-vault-sec-'));
    await fsp.mkdir(path.join(tempVaultPath, 'Knowledge'), { recursive: true });
    await fsp.writeFile(
      path.join(tempVaultPath, 'Knowledge', 'sample.md'),
      `---\ntitle: "sample"\ntags:\n  - liva/knowledge\nauthor: "tester"\n---\n# Sample\nhello world\n`,
      'utf8',
    );
    manager = new VaultManager(tempVaultPath);
  });

  afterEach(async () => {
    manager?.close();
    await fsp.rm(tempVaultPath, { recursive: true, force: true });
  });

  test('LD27-01: gitnexus-obsidian-sync uses execFileSync (no execSync) and rejects shell metacharacters in --symbol', () => {
    const scriptPath = path.join(PKG_ROOT, 'scripts', 'gitnexus-obsidian-sync.ts');
    const source = fs.readFileSync(scriptPath, 'utf8');
    expect(source).not.toMatch(/\bexecSync\b/);
    expect(source).toMatch(/\bexecFileSync\b/);

    const tsxBin = path.resolve(
      PKG_ROOT,
      '../../node_modules/.bin',
      process.platform === 'win32' ? 'tsx.cmd' : 'tsx',
    );
    const res = spawnSync(
      process.platform === 'win32' ? 'cmd.exe' : tsxBin,
      process.platform === 'win32'
        ? ['/d', '/s', '/c', tsxBin, scriptPath, '--symbol', 'foo" & echo PWNED']
        : [scriptPath, '--symbol', 'foo" & echo PWNED'],
      { cwd: PKG_ROOT, encoding: 'utf8' },
    );
    expect(res.status).not.toBe(0);
    expect(`${res.stdout}\n${res.stderr}`).toMatch(/invalid symbol/i);
  });

  test('LD27-02: QueryParser and VaultManager.searchVault handle Object.prototype keys without crashing or matching prototype properties', () => {
    expect(() => QueryParser.parse('constructor:test __proto__:x toString:y')).not.toThrow();
    const parsed = QueryParser.parse('constructor:test __proto__:x');
    expect(parsed.fields['constructor']).toEqual(['test']);

    expect(() => manager.searchVault('constructor:function')).not.toThrow();
    expect(manager.searchVault('constructor:function')).toEqual([]);
    expect(manager.searchVault('toString:object')).toEqual([]);
  });

  test('LD27-03: readMarkdown and writeMarkdown reject non-.md files, hidden directories (.obsidian/.git), and oversized payloads', async () => {
    expect(() =>
      manager.writeMarkdown('.obsidian/plugins/evil/main.js', 'alert(1)'),
    ).toThrow(/access denied/i);

    expect(() =>
      manager.writeMarkdown('.git/hooks/pre-commit', '#!/bin/sh\necho pwn'),
    ).toThrow(/access denied/i);

    expect(() =>
      manager.writeMarkdown('.obsidian/note.md', '# hidden dir'),
    ).toThrow(/access denied/i);

    await fsp.mkdir(path.join(tempVaultPath, 'notes'), { recursive: true });
    await fsp.writeFile(path.join(tempVaultPath, 'notes', 'script.js'), 'console.log(1);', 'utf8');
    expect(() => manager.readMarkdown('notes/script.js')).toThrow(/access denied/i);

    const oversized = 'a'.repeat(3 * 1024 * 1024);
    expect(() => manager.writeMarkdown('Knowledge/oversized.md', oversized)).toThrow(
      /maximum allowed size/i,
    );

    const bigDiskPath = path.join(tempVaultPath, 'Knowledge', 'big_on_disk.md');
    await fsp.writeFile(bigDiskPath, oversized, 'utf8');
    expect(() => manager.readMarkdown('Knowledge/big_on_disk.md')).toThrow(
      /maximum allowed size/i,
    );
  });

  test('LD27-03: symlink target with literal percent sign is not double-URL-decoded', async () => {
    const literalPercentTarget = path.join(tempVaultPath, 'Knowledge', '100%real.md');
    await fsp.writeFile(literalPercentTarget, '# ok\n', 'utf8');
    const linkPath = path.join(tempVaultPath, 'Knowledge', 'link_percent.md');

    let created = false;
    try {
      await fsp.symlink(literalPercentTarget, linkPath, 'file');
      created = true;
    } catch {
      // Symlink creation may require Developer Mode / elevation on some Windows runners.
    }

    if (created) {
      expect(() => validateAndResolvePath(tempVaultPath, 'Knowledge/link_percent.md')).not.toThrow();
    } else {
      // Verify directly that validateAndResolvePath source does not re-decode symlink targets.
      const vaultSrc = fs.readFileSync(path.join(PKG_ROOT, 'src', 'vault.ts'), 'utf8');
      expect(vaultSrc).toMatch(/decodeInput\s*:\s*boolean/);
    }
  });
});
