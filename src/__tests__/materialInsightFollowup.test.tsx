import { beforeEach, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import MaterialInsightResultView from '../components/MaterialInsightResultView';

const state = vi.hoisted(() => ({ snapshots: [] as any[], sources: [] as any[], dimensions: [] as any[], events: [] as any[], fail: '' }));
vi.mock('../db', () => ({
  localNow: () => '2026-09-30 11:00:00',
  getTrendSnapshots: vi.fn(async () => state.snapshots.slice().reverse()),
  getTrendSources: vi.fn(async () => state.sources),
  saveTrendSource: vi.fn(async data => { const id = state.sources.length + 1; state.sources.push({ ...data, id }); return id; }),
  saveTrendSnapshot: vi.fn(async data => { const id = state.snapshots.length + 1; state.snapshots.push({ ...data, id, result_json: JSON.stringify(data.result) }); return id; }),
  saveTrendInsightDimensions: vi.fn(async (id, dimensions) => { if (state.fail === 'save') throw new Error('SQLite 写入失败'); state.dimensions.push({ id, dimensions }); }),
  saveTrendKeyEvent: vi.fn(async data => state.events.push(data)),
  deleteTrendSnapshot: vi.fn(async id => { state.snapshots = state.snapshots.filter(snapshot => snapshot.id !== id); state.dimensions = state.dimensions.filter(item => item.id !== id); state.events = state.events.filter(item => item.trend_snapshot_id !== id); }),
}));
vi.mock('../trendService', () => ({
  BUILTIN_SKILLS: [{ id: 'price-trend', name: '价格趋势' }],
  getSkill: vi.fn(id => ({ id, name: id })),
  getActiveSkills: vi.fn(() => [{ id: 'different-active', name: '另一个框架' }]),
  createStructuredInsight: vi.fn(async (_material, skill, _sources, _summary, options) => {
    if (state.fail === 'model') throw new Error('云端格式错误');
    return { trend_direction: '信号不明确', confidence_level: '低', summary: `追问修订-${skill.id}`, suggested_action: '补充同规格询价',
      magnitude_min: null, magnitude_max: null, magnitude_reference: '未核实',
      dimensions: [{ dimension_type: '供给因子', dimension_order: 1, content: '交期尚待核实', source_url: 'https://example.com/new', source_title: '新增证据' }],
      key_events: [{ event_description: '公开产能事件', event_date: '2026-09-30', source_url: 'https://example.com/new' }],
      info_sufficiency: options.infoSufficiency,
    };
  }),
}));

import { syncMaterialInsightFollowup } from '../materialInsightFollowup';
import { createStructuredInsight } from '../trendService';

const research = { trend_direction: '信号不明确', confidence_level: '低', summary: '公开检索摘要', suggested_action: '观望', searchRounds: 2,
  allSources: [{ title: '新增证据', url: 'https://example.com/new', snippet: '公开产能资料', publishedDate: '2026-09-30' }],
  directEvidence: true, infoSufficiency: { sufficient: false, missing_dimensions: ['同规格询价'], reason: '未获取可靠价格' },
};
beforeEach(() => {
  vi.clearAllMocks(); state.fail = ''; state.dimensions = []; state.events = [];
  state.snapshots = [{ id: 1, trend_item_id: 7, query_time: '2026-09-29 12:00:00', skill_used: 'price-trend', summary: '旧价格判断' },
    { id: 2, trend_item_id: 7, query_time: '2026-09-29 12:00:00', skill_used: 'supply-chain', summary: '旧供应判断' }];
  state.sources = [{ id: 1, trend_item_id: 7, source_url: 'https://example.com/old', source_title: '原证据', excerpt: '历史资料' }];
});

it('同步沿用原批次全部 Skill，保存新维度/事件/来源并直接呈现在现有结果格式中', async () => {
  const ids = await syncMaterialInsightFollowup(7, '铜', '交期是否有变化？', '目前交期需要核实', research);
  expect(ids).toEqual([3, 4]);
  expect(vi.mocked(createStructuredInsight).mock.calls.map(call => call[1].id)).toEqual(['supply-chain', 'price-trend']);
  expect(vi.mocked(createStructuredInsight).mock.calls[0][4]).toMatchObject({ cloudOnly: true, infoSufficiency: research.infoSufficiency });
  expect(vi.mocked(createStructuredInsight).mock.calls[0][4]?.followupContext).toContain('交期是否有变化');
  expect(state.snapshots[0].summary).toBe('旧价格判断');
  expect(state.sources[0].source_title).toBe('原证据');
  expect(state.dimensions).toHaveLength(2); expect(state.events).toHaveLength(2);
  const latest = state.snapshots.at(-1);
  expect(latest).toMatchObject({ source_type: 'followup_update', suggested_action: '补充同规格询价', magnitude_min: null, confidence_level: '低' });
  expect(latest.result.evidenceIds).toEqual([2]);
  expect(latest.result.search_sources[0].publishedDate).toBe('2026-09-30');
  const html = renderToStaticMarkup(<MaterialInsightResultView snapshot={latest} snapshots={state.snapshots} sources={state.sources} skillName="价格趋势" />);
  for (const text of ['追问更新', '追问修订-price-trend', '供给因子', '交期尚待核实', '同规格询价', '新增证据', '低置信']) expect(html).toContain(text);
  expect(html).toContain('1 条可点击来源');
  const emptySources = { ...latest, result_json: JSON.stringify({ ...latest.result, search_sources: [], dimensions: [], keyEvents: [], evidenceIds: [] }) };
  const emptyHtml = renderToStaticMarkup(<MaterialInsightResultView snapshot={emptySources} sources={state.sources} />);
  expect(emptyHtml).toContain('0 条可点击来源');
  expect(emptyHtml).toContain('未获取可点击公开来源');
});

it('模型失败或维度落库失败均保留原结论，不留下不完整的新批次', async () => {
  state.fail = 'model';
  await expect(syncMaterialInsightFollowup(7, '铜', '追问', '回答', research)).rejects.toThrow('云端格式错误');
  expect(state.snapshots).toHaveLength(2); expect(state.sources).toHaveLength(1);
  state.fail = 'save';
  await expect(syncMaterialInsightFollowup(7, '铜', '追问', '回答', research)).rejects.toThrow('SQLite 写入失败');
  expect(state.snapshots).toHaveLength(2); expect(state.dimensions).toHaveLength(0);
});
