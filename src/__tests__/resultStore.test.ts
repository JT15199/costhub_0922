import { describe, expect, it } from 'vitest';
import { createResultStore, externalizeAgentToolResult } from '../ai/resultStore';
import { createPiNativeTool } from '../ai/piRuntime';

function execution() {
  const files = new Map<string, string>();
  const env: any = {
    writeFile: async (path: string, content: string) => { files.set(path, content); return { ok: true, value: undefined }; },
    readTextFile: async (path: string) => files.has(path) ? { ok: true, value: files.get(path) } : { ok: false, error: new Error('not found') },
    absolutePath: async (path: string) => ({ ok: true, value: path }),
  };
  return { context: { workspace: 'workspace', env } as any, files };
}

describe('local tool result store', () => {
  it('persists a result reference and reads it by range or query', async () => {
    const { context, files } = execution();
    const store = createResultStore(context);
    const stored = await store.store('query_project_bom', '第一行\n目标成本 390\n第三行\n供应商 X', '项目 BOM 摘要');

    expect(stored.id).toMatch(/^result_[0-9a-f-]{36}$/i);
    expect(files.has(`${stored.id ? '.costhub-results/' + stored.id : ''}.meta.json`)).toBe(true);
    const page = await store.read(stored.id, { offset: 1, limit: 2 });
    expect(page.lines).toEqual(['目标成本 390', '第三行']);
    expect(page.nextOffset).toBe(3);
    const matches = await store.read(stored.id, { query: '供应商' });
    expect(matches.matches).toEqual([{ line: 4, text: '供应商 X' }]);
  });

  it('puts only a resultId reference in the model-facing content', async () => {
    const { context } = execution();
    const store = createResultStore(context);
    const compacted = await externalizeAgentToolResult(store, 'query_project_bom', { content: [{ type: 'text', text: 'x'.repeat(7000) }] });
    expect(compacted).toBeDefined();
    const payload = JSON.parse(compacted!.content[0].text);
    expect(payload.resultId).toMatch(/^result_/);
    expect(payload.instruction).toContain('result_read');
    expect(payload.fullContentPath).toBeUndefined();
  });

  it('continues all literal search matches and keeps the cursor when a matching page is too large', async () => {
    const { context } = execution();
    const store = createResultStore(context);
    const facts = Array.from({ length: 7 }, (_, index) => `price[+] row ${index}: 14.09375 quantity 0.333333333`);
    const stored = await store.store('query_project_bom', facts.join('\nseparator\n'), '原始分页依据');
    const found: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = await store.read(stored.id, { query: 'price[+]', offset, limit: 2 });
      found.push(...page.matches!.map(match => match.text));
      if (page.nextOffset !== null) expect(page.nextOffset).toBeGreaterThan(offset);
      offset = page.nextOffset;
    }
    expect(found).toEqual(facts);
    const long = await store.store('query_project_bom', `${'x'.repeat(7100)}price[+] first\nseparator\n${'y'.repeat(7100)}price[+] last 14.09375`, '长行依据');
    const tool = createPiNativeTool(context, 'result_read')!;
    const firstResult = await tool.execute('first', { resultId: long.id, query: 'price[+]', limit: 1 });
    const first = JSON.parse((firstResult.content[0] as { text: string }).text);
    expect(first).toMatchObject({ lineNumbers: [1], nextOffset: 1 });
    const lastResult = await tool.execute('last', { resultId: long.id, query: 'price[+]', offset: first.nextOffset, limit: 1 });
    const last = JSON.parse((lastResult.content[0] as { text: string }).text);
    expect(last).toMatchObject({ lineNumbers: [3], nextOffset: null });
    const read = await createPiNativeTool(context, 'read')!.execute('facts', { path: last.fullContentPath, offset: 3, charOffset: 6000, limit: 1 });
    expect((read.content[0] as { text: string }).text).toContain('price[+] last 14.09375');
  });

  it('rejects malformed native tool arguments before file access and accepts a corrected request', async () => {
    const { context, files } = execution();
    const stored = await createResultStore(context).store('query_project_bom', 'price 14.09375', '原值');
    let reads = 0;
    const originalRead = context.env.readTextFile;
    context.env.readTextFile = (...args: unknown[]) => { reads++; return originalRead(...args); };
    for (const [name, args] of [
      ['read', { path: stored.fullContentPath, offset: -1 }],
      ['read', { path: stored.fullContentPath, limit: 0.5 }],
      ['read', { path: stored.fullContentPath, sheet_name: '不应静默读取默认表' }],
      ['result_read', { resultId: stored.id, query: { text: 'price' } }],
      ['result_read', { resultId: stored.id, limit: 201 }],
      ['write', { path: 'report.txt', content: 0 }],
      ['edit', { path: 'report.txt', edits: [{ oldText: 'price', newText: null }] }],
    ] as const) await expect(createPiNativeTool(context, name)!.execute('invalid', args)).rejects.toThrow('参数无效');
    expect(reads).toBe(0);
    expect(files.has('report.txt')).toBe(false);
    const correct = await createPiNativeTool(context, 'read')!.execute('correct', { path: stored.fullContentPath, offset: 1, limit: 1 });
    expect((correct.content[0] as { text: string }).text).toContain('price 14.09375');
  });

  it('registers existing task result files without copying their full content', async () => {
    const { context, files } = execution();
    files.set('.costhub-results/source.txt', '保留的原始结果');
    const store = createResultStore(context);
    const compacted = await externalizeAgentToolResult(store, 'analyze_spreadsheet', {
      content: [{ type: 'text', text: JSON.stringify({ fullResultPath: '.costhub-results/source.txt', summary: '表格摘要' }) }],
      details: { fullResultPath: '.costhub-results/source.txt' },
    });
    const payload = JSON.parse(compacted!.content[0].text);
    const restored = await store.read(payload.resultId);
    expect(restored.lines).toEqual(['保留的原始结果']);
    expect(files.has('.costhub-results/source.txt')).toBe(true);
  });

  it('locates an oversized matching line and continues it without losing exact financial facts', async () => {
    const { context } = execution();
    const stored = await createResultStore(context).store('read_evidence', `header\n${'x'.repeat(7100)}GAP_13 price 14.09375 quantity 0.333333333\nfooter`, '原始依据');
    const resultTool = createPiNativeTool(context, 'result_read')!;
    const result = await resultTool.execute('result', { resultId: stored.id, query: 'GAP_13' });
    const hint = JSON.parse((result.content[0] as { text: string }).text);
    expect(hint.lineNumbers).toEqual([2]);
    expect(hint.fullContentPath).toBe(stored.fullContentPath);
    expect(JSON.stringify(result).length).toBeLessThan(6000);
    const read = createPiNativeTool(context, 'read')!;
    const first = await read.execute('first', { path: hint.fullContentPath, offset: hint.lineNumbers[0], limit: 1 });
    const page = JSON.parse((first.content[0] as { text: string }).text);
    expect(page.nextOffset).toBe(2);
    expect(page.nextCharOffset).toBe(6000);
    const continued = await read.execute('continued', { path: hint.fullContentPath, offset: page.nextOffset, charOffset: page.nextCharOffset, limit: 1 });
    expect((continued.content[0] as { text: string }).text).toContain('GAP_13 price 14.09375 quantity 0.333333333');
    for (const name of ['write', 'edit']) {
      const args = name === 'write' ? { path: stored.fullContentPath, content: '0' } : { path: stored.fullContentPath, edits: [{ oldText: '14.09375', newText: '0' }] };
      await expect(createPiNativeTool(context, name)!.execute('overwrite', args)).rejects.toThrow('原始结果不能由 AI 覆写');
    }
    expect((await createResultStore(context).read(stored.id, { query: 'GAP_13' })).matches?.[0].text).toContain('price 14.09375 quantity 0.333333333');
  });
});
