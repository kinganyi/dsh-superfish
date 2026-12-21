// S0a read-only probe: mount the installed public Cordis/Dsh core plugins over an in-memory composition.
// No profile, credentials, network, filesystem tools, skills, AGENTS context, or MCP plugins are mounted.
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { clearTimeout } from 'node:timers';

const ASAR = process.env.P05_DSH_PACKAGES_DIR;
if (!ASAR) throw new Error('Set P05_DSH_PACKAGES_DIR to the installed DSH @deepseek-ai packages directory.');
function pkgUrl(name) { return pathToFileURL(`${ASAR.replace(/[\\/]$/, '')}/${name}/lib/index.js`).href; }
async function load(name) { return await import(pkgUrl(name)); }

const root = new (await load('cordis')).Context();
const mounted = [];
async function mount(label, moduleName, plugin, config) {
  const fiber = root.plugin(plugin, config);
  mounted.push([label, fiber]);
  console.log('plugin requested:', label, 'state=', fiber.state, 'config=', JSON.stringify(config ?? null));
  return fiber;
}

try {
  await mount('llm', 'dsh-llm', (await load('dsh-llm')).default);
  await mount('session-store', 'dsh-session-store', (await load('dsh-session-store')).default);
  await mount('session-data-memory', 'dsh-session-data-persisted', (await load('dsh-session-data-persisted')).default);
  await mount('session-projections', 'dsh-session-projection', (await load('dsh-session-projection')).default);
  await mount('system-prompt', 'dsh-system-prompt', (await load('dsh-system-prompt')).default, {
    includeHarnessIdentity: false,
    includeRuntimeContext: false,
    personaPrefix: '',
  });
  await mount('tools', 'dsh-tools', (await load('dsh-tools')).default);
  const nativeTools = await load('dsh-tool-registry-native');
  await mount('tool-registry-native', 'dsh-tool-registry-native', nativeTools, { allow: ['proxy_echo'] });
  await mount('agents', 'dsh-agent', (await load('dsh-agent')).default);
  await mount('agent-loop', 'dsh-agent-loop', (await load('dsh-agent-loop')).default);
  await mount('token-meter', 'dsh-token-meter', (await load('dsh-token-meter')).default);

  await new Promise(r => setTimeout(r, 250));
  for (const [label, fiber] of mounted) console.log('state:', label, fiber.state);
  const keys = ['llm','sessions','sessionData','sessionProjections','systemPrompt','tools','agents','agentLoop','tokenMeter'];
  console.log('services:', Object.fromEntries(keys.map(k => [k, root.get(k) !== undefined])));
  console.log('llm providers:', root.llm?.listProviders?.());
  console.log('prompt?', typeof root.systemPrompt?.assemble, 'tools?', typeof root.tools?.execute, 'agent?', typeof root.agents?.create);
} catch (err) {
  console.error('BOOT ERROR:', err?.stack ?? err);
  process.exitCode = 1;
} finally {
  try { await root.fiber.dispose(); } catch (err) { console.error('DISPOSE ERROR:', err?.stack ?? err); process.exitCode = 1; }
  console.log('disposed');
}
