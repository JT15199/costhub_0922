import { Alert, message } from '../uiFeedback';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Empty, Input, Space, Tag } from 'antd';
import { DeleteOutlined, MessageOutlined, SearchOutlined, StarFilled, StarOutlined } from '@ant-design/icons';
import { getAnalysisLibraryItems, updateAnalysisItemMeta, type AnalysisDomain, type AnalysisLibraryItem } from '../db';

type Tab = 'overview' | Exclude<AnalysisDomain, 'material'> | 'favorites';
const DOMAIN_LABEL: Record<AnalysisDomain, string> = { material: '物料洞察', project: '项目成本', quote: '报价与供应商', product: '产品与用户', unclassified: '待归类' };
const DOMAIN_PURPOSE: Record<string, string> = { overview:'集中回看已保存的项目、报价和产品分析。', project:'项目成本结论及其决策依据。', quote:'报价审查与谈价依据。', product:'用户反馈、产品特性与卖点分析。', unclassified:'尚未归类的分析记录。', favorites:'已收藏的分析记录。' };
const domainLabel = (value: string) => DOMAIN_LABEL[value as AnalysisDomain] || value;
const formatTime = (value: unknown) => String(value || '').slice(0, 16).replace('T', ' ') || '未知时间';
const RESULT_CONTENT: Record<string, string> = {
  project_cost: '当前 BOM、目标成本、成本差距、降本措施与阶段健康度',
  quote_review: '供应商报价对比、逐项合理价、偏高项与议价筹码',
  product_voice: '用户原声主题、声量与反馈、卖点价值及产品取舍',
  material_overview: '物料趋势、证据、项目影响与下一步动作',
};
const parseJson = (value: unknown) => { try { return JSON.parse(String(value || '{}')); } catch { return {}; } };
export const buildContinuePrompt = (item: AnalysisLibraryItem) => {
  const data = parseJson(item.data_json);
  const source = parseJson(item.source_json);
  const context = JSON.stringify({ domain: domainLabel(item.domain), resultForm: item.result_form, objectType: item.object_type, objectId: item.object_id, objectName: item.object_name, title: item.title, summary: item.summary, savedData: data, savedSources: source }).slice(0, 9000);
  return `请继续分析这条已保存的 CostHub 成果，保留并使用上下文，不要从零开始。\n业务域：${domainLabel(item.domain)}\n对象：${item.object_name || item.title}\n本页呈现：${RESULT_CONTENT[item.result_form] || '结构化分析结论与依据'}\n已保存结论：${item.summary || '暂无'}\n结构化上下文：${context}\n请基于已有对象继续追问：先识别需要补充的数据并调用对应工具，再输出新的结论、依据、机会/风险、项目影响估算和下一步动作；如果证据不足必须明确说明。`;
};

function DomainList({ items, domain, onFavorite, onArchive, onContinue }: { items: AnalysisLibraryItem[]; domain: Tab; onFavorite: (item: AnalysisLibraryItem, value: boolean) => void; onArchive: (item: AnalysisLibraryItem) => void; onContinue: (item: AnalysisLibraryItem) => void }) {
  const groups = useMemo(() => { const map = new Map<string, AnalysisLibraryItem[]>(); items.forEach(item => { const key = `${item.domain}:${item.object_id || item.object_name || item.item_key}`; map.set(key, [...(map.get(key) || []), item]); }); return [...map.values()]; }, [items]);
  return <div className="analysis-domain-results"><section className="content-card analysis-domain-purpose"><div><h2>{domain === 'overview' ? '全部分析' : domain === 'favorites' ? '收藏记录' : domainLabel(domain)}</h2><p>{DOMAIN_PURPOSE[domain] || '用于保存可回看的分析结论与证据。'}</p></div><Tag>{groups.length} 个对象 · {items.length} 条成果</Tag></section><div className="analysis-object-list">{groups.map(group => { const item = group[0]; return <article className="analysis-object-card" key={item.item_key}><div className="analysis-object-card-head"><div><Space size={4} wrap><Tag color={item.domain === 'quote' ? 'gold' : 'blue'}>{domainLabel(item.domain)}</Tag>{item.freshness === 'stale' && <Tag color="orange">数据已过期</Tag>}{item.freshness === 'draft' && <Tag color="gold">引用草稿</Tag>}</Space><h2>{item.object_name || item.title}</h2><small>{group.length} 条相关成果 · 最近更新 {formatTime(item.created_at)}</small></div><Button aria-label={item.favorite ? '取消收藏' : '收藏'} type="text" icon={item.favorite ? <StarFilled style={{ color: '#F59E0B' }} /> : <StarOutlined />} onClick={() => onFavorite(item, !item.favorite)} /></div><div className="analysis-object-card-content"><small className="analysis-object-card-context">本条成果包含：{RESULT_CONTENT[item.result_form] || '分析结论、数据上下文与依据'}</small><p>{item.summary || '暂无结论摘要'}</p></div><div className="analysis-object-card-footer"><span>{item.result_form === 'quote_review' ? '专用审价结果' : item.result_form === 'project_cost' ? '成本结论' : item.result_form === 'product_voice' ? '产品洞察' : '结构化成果'}</span><div><Button size="small" icon={<MessageOutlined />} onClick={() => onContinue(item)}>继续问 AI</Button><Button size="small" danger type="text" icon={<DeleteOutlined />} aria-label="归档成果" onClick={() => onArchive(item)}>归档</Button></div></div></article>; })}{!groups.length && <div className="content-card analysis-empty"><Empty description={domain === 'overview' ? '还没有保存的分析记录' : domain === 'favorites' ? '还没有收藏记录' : `还没有${domainLabel(domain)}记录`} /></div>}</div></div>;
}

export default function AnalysisResults() {
  const [tab, setTab] = useState<Tab>('overview');
  const [items, setItems] = useState<AnalysisLibraryItem[]>([]);
  const [keyword, setKeyword] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const seq = useRef(0);
  const load = useCallback(async () => {
    const request=++seq.current;setLoading(true);setError('');
    try { const library=await getAnalysisLibraryItems(180,false);if(request===seq.current)setItems(library); }
    catch (reason) { if(request===seq.current)setError(String(reason)); }
    finally { if(request===seq.current)setLoading(false); }
  }, []);
  useEffect(() => {
    void load();
    const events=['costhub-analysis-artifact-saved','costhub-project-analysis-updated','costhub-quote-review-updated','costhub-selling-updated'];
    events.forEach(event=>window.addEventListener(event,load));
    return ()=>{seq.current++;events.forEach(event=>window.removeEventListener(event,load));};
  },[load]);
  const filteredItems=useMemo(()=>{
    const query=keyword.trim().toLocaleLowerCase();
    return items.filter(item=>(!query || `${item.title} ${item.summary} ${item.object_name}`.toLocaleLowerCase().includes(query)) && (tab==='overview' || (tab==='favorites' ? item.favorite : item.domain===tab)));
  },[items,keyword,tab]);
  const action=async(item:AnalysisLibraryItem,patch:{favorite?:boolean;archived?:boolean})=>{
    try { await updateAnalysisItemMeta(item.item_key,patch);await load(); }
    catch(reason){message.error(`记录更新失败：${String(reason)}`);}
  };
  const continueAI=(item:AnalysisLibraryItem)=>{
    localStorage.setItem('costhub-ai-prompt-pending',JSON.stringify({prompt:buildContinuePrompt(item),auto:true}));
    window.dispatchEvent(new CustomEvent('costhub-ai-ctx',{detail:{label:`分析记录 · ${domainLabel(item.domain)} · ${item.object_name || item.title}`}}));
    window.dispatchEvent(new Event('costhub-ai-focus'));window.dispatchEvent(new Event('costhub-open-ai-prompt'));
  };
  return <div className="analysis-library-page">
    <header className="analysis-library-header"><h2>分析记录</h2><p>回看项目、报价和产品分析；物料结论与历史在「物料洞察」中查看。</p></header>
    <nav className="analysis-library-tabs" aria-label="分析记录领域">{[['overview','全部'],['project','项目成本'],['quote','报价与供应商'],['product','产品与用户'],['unclassified','待归类'],['favorites','收藏']].map(([key,label])=><button type="button" key={key} aria-pressed={tab===key} className={tab===key ? 'is-active' : ''} onClick={()=>setTab(key as Tab)}>{label}</button>)}</nav>
    <div className="analysis-library-toolbar"><Input allowClear prefix={<SearchOutlined />} value={keyword} onChange={event=>setKeyword(event.target.value)} placeholder="搜索项目、报价或分析记录" aria-label="搜索分析记录" /><span>{loading ? '读取中…' : `${filteredItems.length} 条记录`}</span></div>
    {error && <Alert type="error" showIcon message="分析记录加载失败" description={error} action={<Button onClick={()=>void load()}>重试</Button>} />}
    {!loading && <DomainList items={filteredItems} domain={tab} onFavorite={(item,value)=>void action(item,{favorite:value})} onArchive={item=>void action(item,{archived:true})} onContinue={continueAI} />}
  </div>;
}
