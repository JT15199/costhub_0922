// 检索来源质量闸门（2026-09-21）
//
// 背景（用户实测）：洞察链路"没有获得有效的信息"。查库核实——检索回来的来源是
//   · 「示例体育官方网站-领先的数字体育与娱乐技术平台」(casino.invalid)  ← 赌博站
//   · 驱动之家 blog 索引页（不是文章页）
//   · 招股说明书、证券公告等不相关 PDF
// 研判模型（本地或云端）拿到这些来源后只能如实写"公开信息不足"——链路本身没错，是**检索结果没把关**。
// 旧代码里 isRelevantSearchResult 只用在"测试搜索连接"上，真正的洞察链路一条都不过滤。
//
// 本模块是纯函数（可测、确定、不依赖模型）：
//   ① 硬剔除垃圾站（赌博/色情/站群 SEO）——这类来源一旦进入证据列表，会污染结论并损害可信度
//   ② 按"物料特征词命中"打分排序——特征词=物料名里去掉通用品类词后的部分（27寸/LCD/OC 而不是"面板"）
//   ③ 一条都没命中时**不返回空**：保留背景来源并标记 weak，让模型说实话（"来源未直接提及该物料"），
//      而不是把整条链路推回"未获取可点击公开来源"的硬降级（用户明确反感的"什么都没收集到"）

export interface QualitySource {
  title: string;
  url: string;
  snippet?: string;
  pageContent?: string;
  publishedDate?: string;
  /** 由本模块写入：该来源未直接提及物料名，只能作为背景参考。 */
  weak?: boolean;
  /** 由本模块写入：与物料的特征词命中数（越大越相关）。 */
  relevance?: number;
}

export interface SourceQualityResult<T extends QualitySource> {
  /** 通过闸门、按相关度降序排列的来源（已截断到 limit）。weak/relevance 由闸门写入。 */
  kept: (T & { weak?: boolean; relevance?: number })[];
  /** 被硬剔除的垃圾来源（赌博/站群等），用于审计与提示。 */
  dropped: T[];
  /** 保留但未直接命中物料特征词、只能当背景参考的来源条数。 */
  weak: number;
}

/** 赌博/色情/站群 SEO 等必须硬剔除的域名与标题特征。 */
const JUNK_DOMAIN = /(leyu|leyu[-_]?network|bet\d|casino|gambl|poker|slot|jackpot|porn|xxx|sex\d|188bet|365bet|vns\d|mgm|pgsoft|jdb|ky[-_]?game|tiyu|bocai|caipiao)/i;
const JUNK_TITLE = /(开户|注册送|首存|返水|博彩|娱乐城|娱乐平台|真人视讯|棋牌|体育赛事竞猜|彩票|投注|下载\s*APP\s*赢|威尼斯人|新葡京|太阳城|银河娱乐)/;

/**
 * 通用品类/业务词——出现在物料名里也不具备区分度。
 * 「27寸 LCD OC面板」真正有信息量的是 27寸 / LCD / OC；只命中"面板"的显示器新闻不算相关。
 */
const GENERIC_TERMS = new Set([
  '面板', '屏幕', '显示', '原材料', '材料', '价格', '报价', '行情', '市场', '趋势', '走势',
  '供应', '供需', '采购', '成本', '物料', '器件', '元件', '模块', '组件', '部件', '零配件', '配件',
  '产品', '商品', '规格', '参数', '型号', '品牌', '厂家', '供应商', '厂商', '最新', '分析', '数据',
  '其他', '通用', '制造', '加工', '包装', '结构', '硬件', '电源', '线材', '电子', '电器', '设备',
  '中国', '国内', '全球', '行业', '产业', '公司', '有限', '股份', '集团', '有限公司',
]);

const fullWidth = (value: string) => value.replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0)).replace(/\u3000/g, ' ');

/** 归一化文本：全角转半角、英寸统一成寸、去空白、统一小写。 */
export function normalizeSourceText(value: string): string {
  return fullWidth(String(value || ''))
    .replace(/\bHDI[-‐‑–]?PCB\b/gi, 'HDI PCB')
    .replace(/\bHDI\s*(?:线路板|印制电路板|电路板|板)/gi, 'HDI PCB')
    .replace(/英寸/g, '寸')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * 把物料名拆成特征词。
 * 强特征词 = 含拉丁字母/数字，或是不在通用词表里的中文词（如「适配器」「支架」）。
 * 只取强特征词做命中判定；全部落空时才退化为整名匹配。
 */
export function materialTerms(materialName: string): string[] {
  const text = normalizeSourceText(materialName);
  const terms = new Set<string>();
  // 拉丁词 / 数字+单位 / 中文词组
  for (const match of text.matchAll(/[a-z][a-z0-9+._-]*|\d+(?:\.\d+)?\s?(?:寸|mm|cm|w|v|a|mah|gb|g|kg|khz|hz|mp|nm|um|k|m)|[\u4e00-\u9fff]{2,}/g)) {
    const token = match[0].trim();
    if (!token) continue;
    if (GENERIC_TERMS.has(token)) continue;
    if (token.length < 2) continue;
    terms.add(token);
  }
  if (terms.size === 0) {
    const fallback = text.trim();
    if (fallback) terms.add(fallback);
  }
  return [...terms];
}

/** 垃圾来源判定（赌博/站群等），导出以便审计与测试。 */
export function isJunkSource(source: QualitySource): boolean {
  let host: string;
  try { host = new URL(source.url).hostname; } catch { return true; }
  const title = String(source.title || '');
  return JUNK_DOMAIN.test(host) || JUNK_TITLE.test(title);
}

/** 单条来源与物料特征词的命中得分：每个命中词计 1 分（长词优先不重复计）。 */
export function scoreSource(source: QualitySource, terms: string[]): number {
  const text = normalizeSourceText(`${source.title || ''} ${source.snippet || ''} ${source.pageContent || ''}`);
  let score = 0;
  for (const term of terms) if (text.includes(term)) score += 1;
  return score;
}

/**
 * 来源质量闸门：硬剔垃圾 → 按相关度排序 → 截断。
 * 一条都没命中时保留分数最高的 fallbackLimit 条并标记 weak（不返回空）。
 */
export function gateSources<T extends QualitySource>(
  sources: T[],
  materialName: string,
  options: { limit?: number; fallbackLimit?: number } = {},
): SourceQualityResult<T> {
  const limit = options.limit ?? sources.length;
  const fallbackLimit = options.fallbackLimit ?? limit;
  const terms = materialTerms(materialName);
  const byUrl = new Map<string,{source:T;score:number}>();
  const dropped: T[] = [];
  for (const source of sources || []) {
    if (!source || !source.url || !source.title) continue;
    const key = String(source.url).replace(/#.*$/, '');
    if (isJunkSource(source)) { dropped.push(source); continue; }
    // 同一网址可能同时出现在自然结果和新闻卡片。先判相关性，再保留有日期的直接来源。
    const score = scoreSource(source, terms), prior = byUrl.get(key);
    if (!prior || score > prior.score || (score === prior.score && !source.weak &&
        hasRecentDatedSource([source]) && !hasRecentDatedSource([prior.source]))) {
      const sameArticle = prior && prior.score===score && !prior.source.weak && prior.source.title===source.title;
      byUrl.set(key,{source:sameArticle ? {...source,snippet:source.snippet || prior.source.snippet,pageContent:source.pageContent || prior.source.pageContent} : source,score});
    }
  }
  const scored = [...byUrl.values()];
  scored.sort((a, b) => b.score - a.score);
  const hits = scored.filter(item => item.score > 0);
  const weakPool = hits.length > 0 ? [] : scored.slice(0, fallbackLimit);
  // 命中为 0、但确实取回了来源：保留最高分的少量来源并标注弱相关（让模型能说清"来源未提及该物料"）
  const chosen = (hits.length > 0 ? hits : weakPool).slice(0, limit);
  const kept = chosen.map(({ source, score }) => ({
    ...source,
    relevance: score,
    // A mention of "27寸" alone is not evidence for a "27寸 LCD OC面板" quote.
    ...(score < terms.length ? { weak: true } : {}),
  }));
  return { kept, dropped, weak: kept.filter(source => source.weak).length };
}

/** 给用户/模型看的一句话说明（来源质量）。 */
export function describeSourceQuality(result: SourceQualityResult<QualitySource>, terms?: string[]): string {
  const parts: string[] = [];
  if (result.weak > 0) {
    parts.push(`${result.weak}/${result.kept.length} 条来源未覆盖全部物料特征词${terms && terms.length ? `（${terms.join('/')}）` : ''}，已标注"弱相关·仅背景参考"`);
  }
  if (result.dropped.length > 0) parts.push(`已剔除 ${result.dropped.length} 条无关/垃圾来源`);
  const extracted = result.kept.filter(source => String(source.pageContent || '').trim()).length;
  const dated = result.kept.filter(source => String(source.publishedDate || '').trim()).length;
  parts.push(`${extracted}/${result.kept.length} 条来源含搜索服务提取的正文，${dated}/${result.kept.length} 条有搜索服务标注的发布日期`);
  parts.push('正文与发布日期来自搜索服务，应用未独立打开网页核验；缺失日期保持未知，不可表述为已独立核验或最新发布');
  return parts.join('；');
}

export function sourcePublishedTime(value: string, now = Date.now()): number {
  const text = String(value || '').trim();
  if (!text) return NaN;
  const relative = text.match(/^(\d+)\s*(分钟|小时|天|周|个月|minutes?|hours?|days?|weeks?|months?)\s*(?:前|ago)$/i);
  if (relative) {
    const units: Record<string, number> = { 分钟: 1, minute: 1, 小时: 60, hour: 60, 天: 1440, day: 1440, 周: 10080, week: 10080, 个月: 43200, month: 43200 };
    return new Date(now - Number(relative[1]) * units[relative[2].toLowerCase().replace(/s$/, '')] * 60_000).getTime();
  }
  // 只接受包含年份的绝对日期；不把“10月”或“最新”等模糊文字补成今年。
  if (!/\b\d{4}\b|\d{4}年/.test(text)) return NaN;
  let normalized = text.replace(/年|月/g, '-').replace(/日/g, '').replace(/^(\d{4})-(\d{1,2})-?$/, '$1-$2-01');
  const calendar = normalized.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?=$|[ T])/);
  if (calendar) {
    const [, year, month, day] = calendar.map(Number);
    const checked = new Date(Date.UTC(year, month - 1, day));
    if (checked.getUTCFullYear() !== year || checked.getUTCMonth() !== month - 1 || checked.getUTCDate() !== day) return NaN;
    normalized = normalized.replace(calendar[0], `${calendar[1]}-${calendar[2].padStart(2, '0')}-${calendar[3].padStart(2, '0')}`);
  }
  return Date.parse(normalized);
}

export function hasRecentDatedSource(sources: QualitySource[], now = Date.now()): boolean {
  return sources.some(source => {
    const text = String(source.publishedDate || '').trim();
    // 新检索已在入口把相对日期固定为绝对时间；旧记录没有原检索锚点，不能按今天重算。
    const date = /(?:前|ago)$/i.test(text) ? NaN : sourcePublishedTime(text, now);
    return !source.weak && Number.isFinite(date) && date <= now && now - date <= 92 * 24 * 60 * 60_000;
  });
}


/** Keep direct evidence separate from generic background when combining research rounds. */
export function mergeSearchSources<T extends QualitySource>(previous: T[], incoming: T[]): T[] {
  const sources = new Map(previous.map(source => [source.url.split('#')[0], source]));
  for (const source of incoming) {
    const key = source.url.split('#')[0];
    const old = sources.get(key);
    if (!old) { sources.set(key, source); continue; }
    if (!old.weak && source.weak) continue;
    if (old.weak && !source.weak) { sources.set(key, source); continue; }
    sources.set(key, { ...old, ...source, snippet: source.snippet || old.snippet, pageContent: source.pageContent || old.pageContent,
      publishedDate: source.publishedDate || old.publishedDate, weak: Boolean(old.weak && source.weak) });
  }
  return [...sources.values()].sort((a, b) => Number(Boolean(a.weak)) - Number(Boolean(b.weak))
    || Number(hasRecentDatedSource([b])) - Number(hasRecentDatedSource([a])));
}

/** 按 UTF-8 上下文预算分配正文，不按前几页截断；全量来源和原始收发仍保存在审计中。 */
export function formatSourceEvidence<T extends QualitySource>(sources: T[], byteBudget = 96_000): { text: string; sources: T[] } {
  const encoder = new TextEncoder();
  const headers: string[] = [];
  const included: T[] = [];
  let used = 400;
  for (const source of sources) {
    const header = `[${included.length + 1}] 标题：${source.title.slice(0, 100)}\nURL：${source.url}\n搜索服务标注发布时间：${String(source.publishedDate || '未知（未提供）').slice(0, 80)}\n相关性：${source.weak ? '弱相关，仅背景参考' : '直接相关'}\n正文摘录（搜索服务提取，未独立核验）：`;
    const size = encoder.encode(header).length + 4;
    if (used + size + (included.length + 1) * 200 > byteBudget) break;
    used += size;
    included.push(source); headers.push(header);
  }
  const excerptBytes = included.length ? Math.floor((byteBudget - used) / included.length) : 0;
  let truncated = included.length < sources.length;
  const blocks = included.map((source, index) => {
    const excerpt = [source.snippet, source.pageContent].filter(Boolean).join('\n');
    const bytes = encoder.encode(excerpt);
    let end = Math.min(bytes.length, excerptBytes);
    while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
    truncated ||= end < bytes.length;
    return headers[index] + new TextDecoder().decode(bytes.subarray(0, end));
  });
  return { sources: included, text: blocks.join('\n\n') + (truncated ? `\n\n[上下文预算] 本轮提供 ${included.length}/${sources.length} 条来源，正文按字节预算摘录；未读全文，不得补造被省略的内容。` : '') };
}

export const searchEvidenceFingerprint = (sources: QualitySource[]) => JSON.stringify(sources.map(source => [source.url.split('#')[0], source.title, source.snippet || '', source.pageContent || '', source.publishedDate || '', Boolean(source.weak)]));
