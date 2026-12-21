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

    const tsxCli = path.resolve(PKG_ROOT, '../../node_modules/tsx/dist/cli.mjs');
    const res = spawnSync(
      process.execPath,
      [tsxCli, scriptPath, '--symbol', 'foo" & echo PWNED'],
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

  test('LD27-03: absolute symlink target inside a vault under a symlinked parent directory (e.g. macOS /var -> /private/var) resolves inside vault and still blocks escapes/loops', async () => {
    const realParent = await fsp.mkdtemp(path.join(os.tmpdir(), 'ld27-real-parent-'));
    const aliasBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'ld27-alias-base-'));
    const aliasParent = path.join(aliasBase, 'var_alias');
    const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';

    try {
      const realVault = path.join(realParent, 'vault');
      const realSubDir = path.join(realVault, 'Knowledge', 'sub');
      await fsp.mkdir(realSubDir, { recursive: true });
      await fsp.writeFile(path.join(realSubDir, 'note.md'), '# ok\n', 'utf8');
      await fsp.symlink(realParent, aliasParent, dirLinkType);

      const aliasedVault = path.join(aliasParent, 'vault');
      const aliasedTargetDir = path.join(aliasedVault, 'Knowledge', 'sub');
      const internalLinkDir = path.join(realVault, 'Knowledge', 'link_sub');
      await fsp.symlink(aliasedTargetDir, internalLinkDir, dirLinkType);

      const resolved = validateAndResolvePath(aliasedVault, 'Knowledge/link_sub/note.md');
      const expected = fs.realpathSync(path.join(realSubDir, 'note.md'));
      expect(resolved.toLowerCase()).toBe(expected.toLowerCase());

      // Escaping symlink through the aliased parent must still be rejected.
      const outsideDir = path.join(realParent, 'outside');
      await fsp.mkdir(outsideDir, { recursive: true });
      await fsp.writeFile(path.join(outsideDir, 'secret.md'), '# secret\n', 'utf8');
      const escapeLink = path.join(realVault, 'Knowledge', 'escape_dir');
      await fsp.symlink(path.join(aliasParent, 'outside'), escapeLink, dirLinkType);
      expect(() => validateAndResolvePath(aliasedVault, 'Knowledge/escape_dir/secret.md')).toThrow(
        /access denied/i,
      );

      // Circular directory symlinks via aliased path must trigger loop detection.
      const loopA = path.join(realVault, 'Knowledge', 'loop_a');
      const loopB = path.join(realVault, 'Knowledge', 'loop_b');
      await fsp.symlink(path.join(aliasedVault, 'Knowledge', 'loop_b'), loopA, dirLinkType);
      await fsp.symlink(path.join(aliasedVault, 'Knowledge', 'loop_a'), loopB, dirLinkType);
      expect(() => validateAndResolvePath(aliasedVault, 'Knowledge/loop_a/note.md')).toThrow(
        /symlink loop/i,
      );
    } finally {
      await fsp.rm(aliasBase, { recursive: true, force: true });
      await fsp.rm(realParent, { recursive: true, force: true });
    }
  });
});
