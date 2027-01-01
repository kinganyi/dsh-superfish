import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { remoteDriverUploadFiles } from '../src/host/adapters/agent-link-remote-factory.ts';

// Set DSH_ELECTRON to the installed executable. When Vitest itself runs under
// Electron, supply DSH_SYSTEM_NODE for the independent, non-Electron stdio peer.
const electron = process.versions.electron ? process.execPath : process.env.DSH_ELECTRON;
const node = process.versions.electron ? process.env.DSH_SYSTEM_NODE : process.execPath;
const sdk = '@agentclientprotocol/sdk';
const cordis = '@deepseek-ai/cordis';
const local = '@deepseek-ai/dsh-subprocess-local';
const uploadUrls: string[] = [];
let base: string;
let poolUrl: string;

function file(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function decoy(dir: string, name: string, main = './index.js') {
  file(join(dir, 'package.json'), JSON.stringify({ name, main }));
  file(join(dir, 'index.js'), `require('node:fs').writeFileSync('unexpected-load', '1'); throw Error('decoy executed')`);
}

beforeAll(() => {
  base = mkdtempSync(join(realpathSync(tmpdir()), 'acp-packaged-'));
  // Use the production upload's constructor rewrite, so both Node 24 and 26
  // can run exactly these four files with built-in type stripping and no loader.
  const files = remoteDriverUploadFiles();
  expect(files).toHaveLength(4);
  for (const entry of files) {
    const path = join(base, entry.remoteRelativePath);
    file(path, entry.sourceText ?? readFileSync(entry.localPath, 'utf8'));
    uploadUrls.push(pathToFileURL(path).href);
    if (path.endsWith('PersistentAcpClientPool.ts')) poolUrl = pathToFileURL(path).href;
  }
  for (const id of [sdk, cordis, local]) decoy(join(base, 'node_modules', id), id);
});

afterAll(() => {
  if (base && dirname(base) === realpathSync(tmpdir()) && realpathSync(base) === base) {
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  }
});

const peer = String.raw`
  const assert = require('node:assert/strict');
  assert.equal(process.versions.electron, undefined);
  const lines = require('node:readline').createInterface({ input: process.stdin });
  let count = 0;
  lines.on('line', line => {
    const { method, id, params } = JSON.parse(line);
    assert.equal(method, ['initialize', 'session/list'][count++]);
    const result = method === 'initialize'
      ? { protocolVersion: params.protocolVersion, agentCapabilities: { sessionCapabilities: { list: {} } } }
      : { sessions: [{ sessionId: String(process.pid), cwd: params.cwd, title: 'synthetic' }] };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  });
  lines.on('close', () => assert.equal(count, 2));
`;

function probe(exe: string, source?: string, setup = '') {
  expect(isAbsolute(exe)).toBe(true);
  const cwd = mkdtempSync(join(base, 'work-'));
  const env: NodeJS.ProcessEnv = {
    SystemRoot: process.env.SystemRoot, HOME: cwd, USERPROFILE: cwd, TEMP: cwd, TMP: cwd, TMPDIR: cwd,
    ELECTRON_RUN_AS_NODE: '1', DSH_HOME: cwd, DSH_INSTALL_DIR: base, NODE_PATH: join(base, 'node_modules'),
  };
  if (source !== undefined) env.DSH_SOURCE = source;
  const program = `
    import assert from 'node:assert/strict';
    import { PersistentAcpClientPool } from ${JSON.stringify(poolUrl)};
    ${setup}
    const pool = new PersistentAcpClientPool({ timeoutMs: 5000 });
    try {
      const cwd = process.cwd();
      const client = await pool.acquire({ cwd, permissionPolicy: 'reject', command: process.argv[1],
        args: ['--input-type=commonjs', '-e', ${JSON.stringify(peer)}] });
      assert.equal(client.initialized.protocolVersion, 1);
      const page = await client.listSessions({ cwd });
      const pid = Number(page.sessions[0]?.sessionId);
      assert.ok(Number.isSafeInteger(pid) && pid > 0);
      assert.deepEqual(page, { sessions: [{ sessionId: String(pid), title: 'synthetic', cwd }], nextCursor: null });
      const exit = await pool.close(client.key);
      assert.deepEqual(exit, { exitCode: 0, signal: null, forced: false, treeExited: true });
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      assert.equal(pool.size, 0);
      console.log('ACP verified', process.version, process.versions.electron, process.pid, pid);
    } finally { await pool.shutdown(); }
  `;
  const child = spawnSync(exe, ['--input-type=module', '-e', program, node ?? 'unused'], {
    cwd, env, encoding: 'utf8', windowsHide: true, timeout: 15_000,
  });
  expect(child.error).toBeUndefined();
  expect(existsSync(join(cwd, 'unexpected-load'))).toBe(false);
  return child;
}

function refused(child: ReturnType<typeof probe>, reason: RegExp) {
  expect(child.status, child.stderr).toBe(1);
  expect(child.stderr).toMatch(reason);
  expect(child.stderr).toContain('Set DSH_SOURCE'); // remote factory's missing-runtime diagnostic
  expect(child.stdout).not.toContain('ACP verified');
}

describe('ACP host dependency resolution', () => {
  it.skipIf(!node)('rejects ordinary Node without a source despite environment hints and ancestor packages', () => {
    refused(probe(node!, undefined, `assert.equal(process.versions.electron, undefined);`), /No trusted DSH desktop runtime/);
  });

  it.each(['', 'relative', 'missing'])('never falls back from an invalid explicit checkout (%s)', value => {
    const source = value === 'missing' ? join(base, 'missing') : value;
    refused(probe(electron ?? process.execPath, source), /Invalid DSH_SOURCE/);
  });

  it.each(['missing', 'external link', 'sibling entry', 'wrong package', 'missing Cordis'])(
    'rejects %s before evaluating even the first dependency', fault => {
      const source = mkdtempSync(join(base, 'checkout-'));
      const anchor = join(source, 'packages/acp/acp');
      const dir = join(anchor, 'node_modules', sdk);
      file(join(source, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-root' }));
      file(join(anchor, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-acp' }));
      file(join(source, 'packages/subprocess/subprocess-local/package.json'), JSON.stringify({ name: local }));
      if (fault === 'external link') {
        mkdirSync(dirname(dir), { recursive: true });
        symlinkSync(join(base, 'node_modules', sdk), dir, 'junction');
      } else if (fault === 'sibling entry') {
        decoy(dir, sdk, '../sdk-shadow/index.js');
        decoy(`${dir}-shadow`, sdk);
      } else if (fault !== 'missing') {
        decoy(dir, fault === 'wrong package' ? cordis : sdk);
      }
      const child = probe(process.execPath, source);
      refused(child, /Invalid DSH_SOURCE/);
      if (fault === 'external link' || fault === 'sibling entry') expect(child.stderr).toContain('outside its expected directory');
      if (fault === 'wrong package') expect(child.stderr).toContain('Invalid ACP runtime package');
    },
  );

  it.skipIf(!electron)('rejects a foreign Electron resources directory before reading its contents', () => {
    const resources = join(base, 'resources');
    mkdirSync(resources);
    refused(probe(electron!, undefined, `Object.defineProperty(process, 'resourcesPath', { value: ${JSON.stringify(resources)} });`),
      /Unexpected Electron resources/);
  });

  it.skipIf(!electron).each([sdk, cordis, local])('rejects a misplaced installed entry for %s', id => {
    // Confine the resolver hook to this one child. Exercise both a same-name
    // package outside the archive and another package inside the same archive.
    const child = probe(electron!, undefined, `
      import { registerHooks } from 'node:module';
      registerHooks({ resolve(spec, context, next) {
        if (spec !== ${JSON.stringify(id)}) return next(spec, context);
        if (spec === ${JSON.stringify(sdk)}) return next(${JSON.stringify(cordis)}, context);
        return { url: ${JSON.stringify(pathToFileURL(join(base, 'node_modules', id, 'index.js')).href)}, shortCircuit: true };
      }});
    `);
    refused(child, /outside its expected directory/);
  });

  it.skipIf(!electron || !node)('DSH_ELECTRON and system Node: installed SDK initializes, lists and closes without DSH_SOURCE', () => {
    expect(isAbsolute(node!)).toBe(true);
    const child = probe(electron!, undefined, `
      assert.ok(process.versions.electron);
      assert.equal(process.env.DSH_SOURCE, undefined);
      await Promise.all(${JSON.stringify(uploadUrls)}.map(url => import(url)));
    `);
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toContain('ACP verified');
  });
});
