import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import MaterialInsightResultView from '../components/MaterialInsightResultView';

it('shows Skill findings and evidence gaps without inventing a price curve or citation', () => {
  const snapshot = {
    id: 1, trend_item_id: 3, query_time: '2026-09-27T10:00:00', source_type: 'direct_query',
    raw_search_results: JSON.stringify([{ title: '本轮检索', url: 'https://example.com/market' }]),
    result_json: JSON.stringify({
      summary: '公开行情无法判断具体型号价格', trend_direction: '信号不明确', confidence_level: '低',
      search_rounds:2,search_sources:[{url:'https://example.com/market',publishedDate:'2026-08-02'},{url:'https://example.com/weak',weak:true,publishedDate:'2026-09-12'}],
      dimensions: [{ dimension_type: '供给因子', content: '交期需要询价核实', evidence_strength: '未验证', source_url: 'https://invented.example/fake' }],
      info_sufficiency: { sufficient: false, missing_dimensions: ['近期同规格报价'], reason: '搜索结果没有可靠日期' },
    }),
  };
  const html = renderToStaticMarkup(<MaterialInsightResultView snapshot={snapshot} snapshots={[snapshot]}
    skillName="价格趋势分析" sources={[{ id: 8, trend_item_id: 3, source_url: 'https://example.com/market', source_title: '本轮检索' }]} />);
  expect(html).toContain('分析框架：价格趋势分析');
  expect(html).toContain('检索 2 轮 · 2 条来源 · 匹配规格 1 条 · 其中近 3 个月有日期 1 条');
  expect(html).toContain('供给因子');
  expect(html).toContain('搜索结果没有可靠日期');
  expect(html).toContain('已绑定证据');
  expect(html).toContain('0 条');
  expect(html).not.toContain('AI 模拟趋势');
  expect(html).not.toContain('https://invented.example/fake');
});
