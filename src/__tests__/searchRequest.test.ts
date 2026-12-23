import { expect, it } from 'vitest';
import { buildSearchRequest, buildSearchRequestFromUrl, serperNewsSearchEndpoint } from '../ai/searchRequest';

it('只在已批准的搜索提供商请求中要求来源正文提取，不构造任意 URL 抓取', () => {
  const query = '铜 近三个月公开价格趋势';
  const tavily = buildSearchRequest('tavily', 'https://api.tavily.com/search', query);
  expect(tavily.url).toBe('https://api.tavily.com/search');
  expect(JSON.parse(tavily.body || '{}')).toMatchObject({ query, search_depth: 'advanced', max_results: 20, include_raw_content: 'markdown', include_published_date: true });

  const exa = buildSearchRequest('exa', 'https://api.exa.ai/search', query);
  expect(exa.url).toBe('https://api.exa.ai/search');
  expect(JSON.parse(exa.body || '{}')).toMatchObject({ query, numResults: 20, contents: { text: { maxCharacters: 6000 } } });
});

it('Serper 新闻检索正文和审批完全一致，不改检索主题或跳到任意主机', () => {
  const query = 'HDI PCB板 现货价格 涨跌';
  const newsUrl = serperNewsSearchEndpoint('https://google.serper.dev/search');
  expect(newsUrl).toBe('https://google.serper.dev/news');
  const request = buildSearchRequest('serper', newsUrl, query);
  expect(request).toEqual(buildSearchRequestFromUrl(newsUrl, query));
  expect(request.url).toBe(newsUrl);
  expect(JSON.parse(request.body || '{}')).toMatchObject({ q: query, num: 20, tbs: 'qdr:m3' });
  expect(JSON.parse(buildSearchRequest('serper', 'https://google.serper.dev/search', query).body || '{}')).not.toHaveProperty('tbs');
  expect(serperNewsSearchEndpoint('https://api.tavily.com/search')).toBe('https://api.tavily.com/search');
});
