import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { rmSync, writeFileSync } from 'fs';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'child_process';
import { ensureBuilt, cliPath, tmpProject, runCli } from './helpers.js';

function sendAndReceive(proc: ChildProcess, message: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('timeout')), 10_000);
    let buffer = '';
    const handler = (data: Buffer) => {
      buffer += data.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed.jsonrpc === '2.0') {
            clearTimeout(timeout);
            proc.stdout?.off('data', handler);
            resolve(parsed);
            return;
          }
        } catch {
          // non-JSON
        }
      }
    };
    proc.stdout?.on('data', handler);
    proc.stdin?.write(JSON.stringify(message) + '\n');
  });
}

describe('MCP stdio: catalog diet (2.13 survivors + council_record + propose_candidate 3.2.0 + note_contradiction R-4, 12 tools + ping)', () => {
  let cwd: string;
  let child: ChildProcess;
  beforeAll(() => {
    ensureBuilt();
    cwd = tmpProject();
    child = spawn('node', [cliPath, 'mcp'], {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  });
  afterAll(() => {
    child.kill();
    rmSync(cwd, { recursive: true, force: true });
  });

  it('tools/list exposes exactly the diet survivors + propose_candidate (3.2.0) + note_contradiction (R-4) + knowledge + wiki + ping', async () => {
    await sendAndReceive(child, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0.1.0' } },
    });

    const tools = (await sendAndReceive(child, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    })) as { result?: { tools?: { name: string }[] } };

    const names = (tools.result?.tools ?? []).map((t) => t.name).sort();
    expect(names).toEqual([
      'add',
      'brief',
      'council_record',
      'get',
      'knowledge',
      'list',
      'note_contradiction',
      'ping',
      'propose_candidate',
      'recap',
      'search',
      'transition',
      'wiki',
    ]);
  });

  const call = async (id: number, args: object, name: 'knowledge' | 'wiki' = 'knowledge') => {
    const response = (await sendAndReceive(child, {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    })) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
    expect(response.result?.isError).not.toBe(true);
    return JSON.parse(response.result?.content?.[0].text ?? 'null');
  };

  it('searches and opens document sections through the knowledge tool', async () => {
    writeFileSync(join(cwd, 'knowledge.md'), '# Lantern\n\nA lantern payload.\n');
    const search = await call(6, { action: 'search', query: 'lantern payload' });
    const node = search.results[0].node;
    expect(node.id).toBe('doc:knowledge.md#lantern');
    const open = await call(7, { action: 'open', id: node.id, revision: node.revision });
    expect(open.text).toContain('A lantern payload.');
  });

  it('contributes, searches and checks a source-backed wiki page via MCP', async () => {
    writeFileSync(join(cwd, 'guide.md'), '# Beacon\n\nKeep the beacon lit.\n');
    const { results } = await call(8, { action: 'search', query: 'beacon' });
    const { id: sourceId, revision: sourceRevision } = results[0].node;
    const id = 'wiki:beacon';
    const input = {
      id,
      title: 'Beacon',
      type: 'topic',
      author: 'agent:mcp-test',
      summary: 'Keep the beacon lit.',
      aliases: ['маяк'],
      sources: [{ id: sourceId, revision: sourceRevision }],
    };
    const { page } = await call(9, { action: 'contribute', input }, 'wiki');
    expect(page).toMatchObject(input);
    const { revision } = page;
    expect(await call(10, { action: 'search', query: 'маяк', limit: 1 }, 'wiki')).toMatchObject({
      results: [{ id, revision }],
    });
    expect(await call(11, { action: 'open', id, revision }, 'wiki')).toMatchObject({ page: { id, revision } });
    const sourceView = await call(12, { action: 'sources', id, revision }, 'wiki');
    expect(sourceView).toMatchObject({ id, revision });
    expect(sourceView.sources).toMatchObject([
      { id: sourceId, revision: sourceRevision, state: 'matching', startLine: 1 },
    ]);
    expect(await call(13, { action: 'history', id, offset: 0, limit: 1 }, 'wiki')).toMatchObject({
      revisions: [{ revision }],
    });
    expect(await call(14, { action: 'status' }, 'wiki')).toMatchObject({ pages: 1, revisions: 1 });
    writeFileSync(join(cwd, 'guide.md'), '# Beacon\n\nRetire the beacon.\n');
    expect(await call(15, { action: 'open', id }, 'wiki')).toMatchObject({
      status: 'stale',
      sources: [{ id: sourceId, state: 'changed' }],
    });
  });

  it('applies and deduplicates an executor handoff through the existing wiki tool', async () => {
    const input = {
      author: 'agent:author',
      knowledge_delta: { contributions: [{ action: 'gap', reason: 'Who owns the fallback route?' }] },
    };
    expect(await call(16, { action: 'apply', input }, 'wiki')).toMatchObject({ results: [{ status: 'queued' }] });
    expect(await call(17, { action: 'apply', input }, 'wiki')).toMatchObject({ results: [{ status: 'duplicate' }] });
    expect(await call(18, { action: 'pending' }, 'wiki')).toMatchObject({
      proposals: [{ action: 'gap', author: input.author, input: input.knowledge_delta.contributions[0] }],
      nextOffset: null,
    });
  });

  it('tools/call of a removed tool (create_thread) returns an error hinting add/transition (P223)', async () => {
    // initialize выполнен предыдущим it — сразу вызов тула
    const res = (await sendAndReceive(child, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'create_thread', arguments: {} },
    })) as { error?: { message?: string } };
    const message = res.error?.message ?? '';
    expect(message).toContain("tool 'create_thread' was removed");
    expect(message).toContain('`add`');
    expect(message).toContain('`transition`');
  });

  it('tools/call of an unknown tool lists the available catalog', async () => {
    const res = (await sendAndReceive(child, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'frobnicate', arguments: {} },
    })) as { error?: { message?: string } };
    const message = res.error?.message ?? '';
    expect(message).toContain("unknown tool 'frobnicate'");
    expect(message).toContain('search/get/list/add/transition/brief/recap');
  });

  it('F-1 (R4 review): tools/call note_contradiction with an incomplete input fails at the schema level, no silent pass', async () => {
    // Сквозной пин: SDK валидирует вход ДО handler'а (обёртка T011) — неполный
    // report (нет reason/contradiction_evidence) обязан вернуть ошибку схемы,
    // а не тихий вызов/пропуск. Отклонения на уровне схемы подробно покрыты в
    // note-contradiction-mcp.test.ts; здесь — живой stdio-путь.
    const res = (await sendAndReceive(child, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'note_contradiction', arguments: { action: 'report', note_id: 'mem_x' } },
    })) as {
      error?: { message?: string };
      result?: { isError?: boolean; content?: { type: string; text: string }[] };
    };
    // MCP-форма schema-failure: CallToolResult с isError=true (не JSON-RPC error),
    // handler не вызывался; текст называет тул и недостающие поля действия.
    const text = res.result?.content?.map((c) => c.text).join('\n') ?? '';
    expect(res.result?.isError).toBe(true);
    expect(text).toContain('Invalid arguments for tool note_contradiction');
    expect(text).toContain('reason');
    expect(text).toContain('contradiction_evidence');
  });
  it('shares CLI evidence with an MCP replacement, handles feedback and withdraws stale answers', async () => {
    writeFileSync(join(cwd, 'handoff.md'), '# SessionBridge\n\nRetain the original receipt.');
    const { node } = (await call(501, { action: 'search', query: 'SessionBridge' })).results[0];
    const query = 'свидетельство';
    const author = 'agent:lead';
    const input = {
      id: 'wiki:bridge',
      type: 'region',
      title: 'Bridge',
      author,
      summary: 'Retain the receipt.',
      sources: [{ id: node.id, revision: node.revision }],
    };
    writeFileSync(join(cwd, 'page.json'), JSON.stringify(input));
    const cli = runCli(['wiki', 'contribute', '--input', 'page.json'], cwd);
    expect(cli.status, cli.stderr).toBe(0);
    const { id, revision } = JSON.parse(cli.stdout).page;
    await call(502, { action: 'confirm', input: { id, revision, author, query, reason: 'Verified original' } }, 'wiki');
    const ctx = await call(503, { action: 'context', query }, 'wiki');
    expect(ctx.results[0].id).toBe(id);
    expect(JSON.parse(runCli(['wiki', 'context', query], cwd).stdout)).toEqual(ctx);
    expect((await call(504, { action: 'map', region: id }, 'wiki')).documents).toBe(1);
    await call(505, { action: 'feedback', input: { id, revision, signal: 'insufficient' } }, 'wiki');
    expect((await call(506, { action: 'signals' }, 'wiki')).signals[0].problems).toBe(1);
    const list = await call(507, { action: 'steward', input: { action: 'worklist', limit: 20 } }, 'wiki');
    expect(list.items).toContainEqual(expect.objectContaining({ id, kind: 'feedback' }));
    writeFileSync(join(cwd, 'handoff.md'), '# SessionBridge\n\nReplace the receipt.');
    expect((await call(508, { action: 'context', query }, 'wiki')).results).toEqual([]);
  }, 30000);
});
