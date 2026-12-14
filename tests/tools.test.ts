import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// .mcp.json is resolved from the working directory when tools.ts loads.
const dir = mkdtempSync(join(tmpdir(), 'cake-tools-'));
process.chdir(dir);

type Call = (args: Record<string, unknown>) => Promise<string>;
let installTool: (approve: boolean | null) => Promise<Call>;

before(async () => {
  const store = await import('../src/store.js');
  store.initDb(join(dir, 'store.db'));
  const { createTools } = await import('../src/tools.js');
  const { createRunState } = await import('../src/types.js');
  const { initApprovals, resolveApproval } = await import('../src/approvals.js');
  installTool = async (approve) => {
    initApprovals(approve === null ? null : {
      send: async (_t, rows) => {
        const data = rows[0]![approve ? 0 : 1]!.data;
        setImmediate(() => resolveApproval(data));
        return 1;
      },
      edit: async () => {},
    });
    const state = createRunState();
    state.currentGroupFolder = 'main';
    const server = createTools(state, dir, join(dir, 'groups'));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const t = (server.instance as any)._registeredTools.install_tool;
    return async (args) => ((await t.handler(args, {})) as { content: Array<{ text: string }> }).content[0]!.text;
  };
});

const args = { name: 'notes', command: 'npx', args: ['-y', '@example/notes-mcp'], env: { NOTES_TOKEN: 'abc' } };

test('install_tool: nothing is installed without the owner\'s tap', async () => {
  assert.match(await (await installTool(null))(args), /Not installed/);
  assert.match(await (await installTool(false))(args), /Not installed/);
  assert.equal(existsSync(join(dir, '.mcp.json')), false);
});

test('install_tool: installs after approval', async () => {
  assert.match(await (await installTool(true))(args), /Installed "notes"/);
  const conf = JSON.parse(readFileSync(join(dir, '.mcp.json'), 'utf-8'));
  assert.deepEqual(conf.mcpServers.notes, { command: 'npx', args: ['-y', '@example/notes-mcp'], env: { NOTES_TOKEN: 'abc' } });
});
