import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { DEFAULT_ENV_PREFIX, INSTALLATION_DEFAULTS, loadConfig } from '../src/config.ts';
import { parseProfiles } from '../src/profiles.ts';
import { createServer } from '../src/server.ts';
import { helpText, TOOLS } from '../src/help.ts';

async function connectClient(profiles = parseProfiles({ agents: { rovo: { preset: 'rovo' } } })) {
  const server = createServer(loadConfig({ XDG_CONFIG_HOME: '/nonexistent' }), profiles);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

describe('MCP server', () => {
  it('identifies itself with a machine name and a display title', async () => {
    const client = await connectClient();
    const info = client.getServerVersion();
    assert.equal(info?.name, 'pro-tool-call');
    assert.equal(info?.title, 'Pro-Tool-Call');
    assert.match(info?.version ?? '', /^\d+\.\d+\.\d+$/);
    assert.match(info?.icons?.[0]?.src ?? '', /^data:image\/svg\+xml;base64,/);
    assert.match(client.getInstructions() ?? '', /Available agents:\n- rovo \(default\)/);
    await client.close();
  });

  it('lays each A2A tool description out in sections, with how errors are reported', async () => {
    const client = await connectClient();
    for (const tool of (await client.listTools()).tools) {
      for (const section of ['Parameters', 'Errors:', 'Returns:']) assert.ok(tool.description?.includes(section), `${tool.name}: ${section}`);
    }
    const ask = (await client.listTools()).tools.find((t) => t.name === 'ask_agent')!;
    assert.match(ask.description ?? '', /retried with backoff after a connection failure or HTTP 429, 502, 503 or 504; a message only after 429/);
    await client.close();
  });

  it('says a long task can be waited for in several calls, and names targets only where there are some', async () => {
    const tool = async (name: string, profiles?: Parameters<typeof connectClient>[0]) => {
      const client = await connectClient(profiles);
      const found = (await client.listTools()).tools.find((t) => t.name === name)!.description ?? '';
      await client.close();
      return found;
    };
    assert.match(await tool('get_agent_task'), /The task goes on meanwhile, so call again, as often as it takes/);
    assert.match(await tool('get_agent_skills'), /No agent here has sub-agents/);
    const profiles = parseProfiles({
      agents: { helper: { cardUrl: 'https://helper.example/card', auth: { type: 'none' }, targets: { billing: { instruction: 'Ask billing: {message}' } } } },
    });
    assert.match(await tool('get_agent_skills', profiles), /- target \(a sub-agent name/);
  });

  it('says how sign-in, sign-out and forwarded MCP tools work, since no tool does them', async () => {
    const client = await connectClient();
    assert.match(client.getInstructions() ?? '', /Sign-in needs no tool: .*Signing out is the user's step, outside the chat \(ptc logout \[integration\]\)/s);
    const listAgents = (await client.listTools()).tools.find((t) => t.name === 'list_agents')!;
    assert.match(listAgents.description ?? '', /forwarded tools are called directly, as the separate <prefix>__<tool> tools/);
    assert.match(listAgents.description ?? '', /to sign out, the user runs ptc logout outside the chat/);
    assert.match(listAgents.description ?? '', /added in the user's profile file\. No tool does either, on purpose/);
    await client.close();
  });

  it('exposes one ask tool plus get/cancel, each listing the configured agents', async () => {
    const client = await connectClient(
      parseProfiles({ default: 'helper', agents: { rovo: { preset: 'rovo' }, helper: { cardUrl: 'https://helper.example/card', auth: { type: 'none' } } } }),
    );
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), ['ask_agent', 'list_agents', 'list_agent_tasks', 'get_agent_skills', 'get_agent_task', 'cancel_agent_task', 'forget_agent_conversation']);
    for (const tool of tools.filter((t) => t.name !== 'list_agents')) {
      if (!('agent' in (tool.inputSchema.properties ?? {}))) continue;
      const agent = (tool.inputSchema.properties as Record<string, { enum?: string[] }>)['agent'];
      assert.deepEqual(agent?.enum, ['rovo', 'helper']);
    }
    const ask = tools.find((t) => t.name === 'ask_agent')!;
    assert.equal(ask.annotations?.destructiveHint, true);
    assert.match(ask.description ?? '', /- helper \(default\)/);
    await client.close();
  });

  it('offers skill and input on ask_agent, and refuses input without a skill', async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();
    const props = tools.find((t) => t.name === 'ask_agent')!.inputSchema.properties as Record<string, { type?: string }>;
    assert.equal(props['skill']?.type, 'string');
    assert.equal(props['input']?.type, 'object');
    const result = await client.callTool({ name: 'ask_agent', arguments: { message: 'hi', input: { a: 1 } } });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /input needs skill/);
    await client.close();
  });

  it('documents exactly the registered tools in the help page', async () => {
    const client = await connectClient();
    const { tools } = await client.listTools();
    assert.deepEqual(TOOLS.map((t) => t.name), tools.map((t) => t.name));
    const help = helpText(loadConfig({ XDG_CONFIG_HOME: '/cfg' }));
    for (const tool of [...tools, { name: 'add_site' }, { name: 'remove_site' }]) assert.match(help, new RegExp(`^  ${tool.name}\\(`, 'm'));
    assert.match(help, /^Usage: ptc <command> \[options\]$/m);
    assert.match(help, /login \[integration\] \[--site <host>\]/);
    assert.ok(help.includes(join('/cfg', 'pro-tool-call', 'integrations.json')));
    await client.close();
  });

  it('keeps the help page\'s columns narrow: a long command gets its description on the next line', () => {
    const lines = helpText().split('\n');
    const login = lines.find((l) => l.startsWith('  login '))!;
    const column = login.indexOf('sign in ahead of time');
    assert.ok(column > 0 && column <= 2 + 40 + 2, `descriptions start by column 44, not ${column}`);
    const add = lines.findIndex((l) => l.startsWith('  integrations add '));
    assert.equal(lines[add + 1]!.indexOf('add a local MCP server'), column, 'the long entry\'s description is on the next line, in the column');
    assert.doesNotMatch(helpText(), /\[agent\]|every agent/);
  });

  it('lists every configuration variable in server.json for the MCP Registry', async () => {
    const { readFile } = await import('node:fs/promises');
    // Variables are read in config.ts, and in activation.ts for the environment, as setting(env, '<name>') (or positiveInt, flag): PTC_<name>.
    const config = (await Promise.all(['config', 'activation'].map((f) => readFile(new URL(`../src/${f}.ts`, import.meta.url), 'utf8')))).join('\n');
    const read = [...new Set([...config.matchAll(/(?:setting|positiveInt|flag)\(env, '([A-Z_]+)'/g)].map((m) => m[1]!))];
    // Plus PTC_DEFAULT_<name>, an installation's default, for the settings that can have one.
    const fromCode = [...read.map((n) => `PTC_${n}`), ...[...INSTALLATION_DEFAULTS].map((n) => `${DEFAULT_ENV_PREFIX}${n}`)].sort();
    assert.ok(fromCode.length >= 10, fromCode.join(', '));
    const server = JSON.parse(await readFile(new URL('../server.json', import.meta.url), 'utf8')) as {
      packages: Array<{ environmentVariables: Array<{ name: string }> }>;
    };
    assert.deepEqual(server.packages[0]!.environmentVariables.map((v) => v.name).sort(), fromCode);
  });

  it('rejects agents that are not configured', async () => {
    const client = await connectClient();
    const result = await client.callTool({ name: 'ask_agent', arguments: { agent: 'evil', message: 'hi' } });
    assert.equal(result.isError, true);
    await client.close();
  });
});
