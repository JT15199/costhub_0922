import { useEffect, useRef, useState, lazy, Suspense, type ReactNode } from 'react';
import { Button, Input, Tabs, Typography } from 'antd';
import { AppstoreOutlined, BarChartOutlined, ReloadOutlined } from '@ant-design/icons';
import { getDb } from '../db/core';
import { getLibraryModules } from '../db/projects';
import './Library.css';
import {PageActivity,usePageActivity} from '../pageActivity';

function LibrarySearch(){
  const [result,setResult]=useState<{kind:string;detail:string;origin:string}[]>([]);
  const [status,setStatus]=useState('');
  const sequence=useRef(0);
  async function search(text:string){
    const n=++sequence.current,terms=text.trim().split(/\s+/).filter(Boolean);
    setResult([]);
    if(!terms.length){setStatus('');return;}
    if(terms.length>8){setStatus('请保留最关键的 8 个关键词');return;}
    setStatus('正在查找…');
    try{
      const db=await getDb();
      const sql=[
        "SELECT '历史单价' kind,description||' '||model||' · '||unit_price||' '||currency||' '||source_unit detail,source_name||' · '||source_sheet||'!'||source_cell origin FROM historical_prices ORDER BY id DESC",
        "SELECT '器件基线' kind,name||' '||model||' '||ifnull(specs,'') detail,main_category||' · '||ifnull(sub_category,'')||' #'||id origin FROM parts ORDER BY id DESC",
        "SELECT '项目 BOM' kind,coalesce(nullif(b.part_name,''),a.name,'')||' '||coalesce(nullif(b.part_model,''),a.model,'')||' '||ifnull(b.module_name,'') detail,p.code||' · '||p.name origin FROM project_boms b JOIN projects p ON b.project_id=p.id LEFT JOIN parts a ON a.id=b.part_id WHERE ifnull(b.is_deleted,0)=0 AND ifnull(p.is_deleted,0)=0 ORDER BY b.id DESC",
        "SELECT '配置' kind,s.sku_code||' '||s.sku_name||' '||ifnull(s.spec_desc,'') detail,p.code||' · '||p.name origin FROM project_skus s JOIN projects p ON p.id=s.project_id WHERE ifnull(p.is_deleted,0)=0 ORDER BY s.id DESC",
        "SELECT '报价原行' kind,l.raw_name||' '||ifnull(l.raw_model,'')||' '||ifnull(l.raw_specs,'') detail,p.code||' · '||b.supplier_name||' · '||b.source_file_name||' 第 '||l.source_row||' 行' origin FROM supplier_quote_lines l JOIN supplier_quote_batches b ON l.batch_id=b.id JOIN projects p ON b.project_id=p.id WHERE ifnull(p.is_deleted,0)=0 ORDER BY b.id DESC,l.source_row",
        "SELECT '竞品' kind,c.brand||' '||c.model||' '||ifnull(c.specs,'') detail,ifnull(b.module_name,'')||' '||ifnull(b.part_name,'')||' '||ifnull(b.part_model,'') origin FROM competitors c LEFT JOIN competitor_boms b ON b.competitor_id=c.id ORDER BY c.id DESC",
        "SELECT '供应商' kind,supplier_name detail,ifnull(category,'')||' #'||id origin FROM supplier_profiles ORDER BY id DESC",
        "SELECT '手账' kind,title||' '||content detail,log_date||' · '||ifnull(work_project,'') origin FROM work_logs ORDER BY id DESC"
      ];
      const where=terms.map(()=>"instr(lower(detail||' '||origin),lower(?))>0").join(' AND ');
      const rows=await db.select<typeof result>(sql.map(s=>'SELECT kind,substr(detail,1,200) detail,origin FROM (SELECT * FROM ('+s+') WHERE '+where+' LIMIT 8)').join(' UNION ALL '),sql.flatMap(()=>terms));
      if(n!==sequence.current)return;
      setResult(rows);setStatus(rows.length?'每类最多显示 8 条 · 历史单价保留原币种':'未找到匹配资料，试试型号或缩短关键词');
    }catch(e){if(n===sequence.current)setStatus('读取失败，请重试。'+String(e));}
  }
  return <div style={{gridColumn:'1/-1',minWidth:0}}>
    <Input.Search allowClear maxLength={120} aria-label="跨库查找" placeholder="查型号、描述、供应商或项目，空格组合关键词" onSearch={search} onChange={()=>{sequence.current++;setStatus('');setResult([]);}}/>
    <small role="status">{status}</small>
    <div style={{maxHeight:'36vh',overflow:'auto',overflowWrap:'anywhere'}}>{result.map((r,i)=><div key={i} style={{padding:'7px 0'}}><b>{r.kind}</b>　{r.detail}　<small>{r.origin}</small></div>)}</div>
  </div>;
}

const PartsLibrary = lazy(() => import('./PartsLibrary'));
const ModuleLibrary = lazy(() => import('./ModuleLibrary'));
const SupplierManagement = lazy(() => import('./SupplierManagement'));
const Competitors = lazy(() => import('./Competitors'));
const HistoricalPrices = lazy(() => import('./HistoricalPrices'));

type LibraryTab = 'overview' | 'parts' | 'modules' | 'suppliers' | 'competitors' | 'historicalPrices';

const LIBRARY_FOLDERS: Array<{ key: Exclude<LibraryTab,'overview'>; label: string; copy: string; tone: string }> = [
  { key: 'parts', label: '器件成本基线', copy: '器件成本与价格依据', tone: 'blue' },
  { key: 'modules', label: '模块成本基线', copy: '模块成本与器件组合', tone: 'teal' },
  { key: 'suppliers', label: '供应商资料', copy: '供应商档案与报价关系', tone: 'violet' },
  { key: 'competitors', label: '竞品资料', copy: '竞品 BOM 与规格对比', tone: 'amber' },
  { key: 'historicalPrices', label: '历史成本库', copy: '跨项目单价和来源', tone: 'blue' },
];

export function resolveLibraryTab(value: unknown): LibraryTab | undefined {
  if(value==='overview')return value;
  if (value === 'parts' || value === 'modules' || value === 'suppliers' || value === 'competitors' || value === 'historicalPrices') return value;
  if (value === 'supplierManagement') return 'suppliers';
  return undefined;
}

type Slice={label:string;n:number};
const count=(n:number)=>n.toLocaleString('zh-CN');
async function libraryTotals(){
  const d=await getDb();
  const [modules,parts,currencies,competitors,[scope]]=await Promise.all([
    getLibraryModules(true),
    d.select<Slice[]>("SELECT COALESCE(NULLIF(trim(main_category),''),'未分类') AS label,count(*) AS n FROM parts GROUP BY label ORDER BY n DESC,label"),
    d.select<Slice[]>('SELECT currency AS label,count(*) AS n FROM historical_prices GROUP BY currency ORDER BY n DESC,currency'),
    d.select<Slice[]>("SELECT COALESCE(NULLIF(trim(category),''),'未分类') AS label,count(*) AS n FROM competitors GROUP BY label ORDER BY n DESC,label"),
    d.select<{suppliers:number;files:number;projects:number}[]>(`SELECT
      (SELECT count(DISTINCT trim(supplier_name)) FROM (
        SELECT supplier_name FROM supplier_profiles UNION ALL SELECT supplier_name FROM supplier_sites
        UNION ALL SELECT supplier_name FROM part_suppliers
        UNION ALL SELECT s.supplier_name FROM project_suppliers s JOIN projects p ON s.project_id=p.id AND COALESCE(p.is_deleted,0)=0
        UNION ALL SELECT b.supplier_name FROM supplier_quote_batches b JOIN projects p ON b.project_id=p.id AND COALESCE(p.is_deleted,0)=0
      ) WHERE trim(supplier_name)<>'') AS suppliers,
      (SELECT count(DISTINCT source_hash) FROM historical_prices) AS files,
      (SELECT count(*) FROM projects WHERE COALESCE(is_deleted,0)=0) AS projects`),
  ]);
  const names=new Map<string,string>();
  for(const m of modules)if(!names.has(m.name) || names.get(m.name)==='未分类')names.set(m.name,m.module_category || '未分类');
  const categories=new Map<string,number>();
  for(const name of names.values())categories.set(name,(categories.get(name) || 0)+1);
  const sum=(rows:Slice[])=>rows.reduce((n,r)=>n+r.n,0);
  return {totals:{parts:sum(parts),modules:names.size,suppliers:scope.suppliers,competitors:sum(competitors),historicalPrices:sum(currencies)},
    rows:{parts,modules:[...categories].map(([label,n])=>({label,n})).sort((a,b)=>b.n-a.n),competitors,historicalPrices:currencies},
    scope,configurations:new Set(modules.map(m=>m.configuration_key)).size};
}

const units={parts:'种器件',modules:'组模块',suppliers:'家供应商',competitors:'款竞品',historicalPrices:'条单价'};
function Breakdown({title,rows,open}:{title:string;rows:Slice[];open:()=>void}){
  const total=rows.reduce((n,r)=>n+r.n,0);
  return <section className="library-mix"><h3><button onClick={open}>{title} <span aria-hidden>↗</span></button></h3>
    {total?<>{rows.slice(0,5).map(r=><div className="library-mix-row" key={r.label} title={r.label+' · '+count(r.n)+' / '+count(total)}>
      <span>{r.label}</span><i aria-hidden><b style={{width:(100*r.n/total)+'%'}}/></i><strong>{count(r.n)}</strong><small>{(100*r.n/total).toFixed(1)}%</small>
    </div>)}{rows.length>5 && <button onClick={open}>查看全部 {rows.length} 类 →</button>}</>:<button onClick={open}>暂无记录，打开资料夹 →</button>}
  </section>;
}

export default function Library() {
  const pageActive=usePageActivity();
  const [tab, setTab] = useState<LibraryTab>(() => {
    return resolveLibraryTab(localStorage.getItem('costhub-library-tab')) || 'overview';
  });
  const [data,setData]=useState<Awaited<ReturnType<typeof libraryTotals>>>();
  const [error,setError]=useState(false);
  const [revision,refresh]=useState(0);
  useEffect(()=>{
    if(!pageActive)return;
    let active=true,timer:number;
    const load=()=>{window.clearTimeout(timer);timer=window.setTimeout(()=>refresh(n=>n+1),180);};
    const events=['costhub-project-saved','costhub-project-bom-updated','costhub-suppliers-changed','costhub-competitor-updated','costhub-price-history-updated','costhub-data-safety-updated','costhub-parts-updated'];
    for(const name of events)window.addEventListener(name,load);
    void libraryTotals().then(next=>{if(active){setData(next);setError(false);}}).catch(()=>{if(active){setError(true);setData(undefined);}});
    return ()=>{active=false;window.clearTimeout(timer);for(const name of events)window.removeEventListener(name,load);};
  },[pageActive,revision]);

  useEffect(() => {
    localStorage.setItem('costhub-library-tab', tab);
    window.dispatchEvent(new CustomEvent('app-page-active', { detail: { page: tab } }));
  }, [tab]);

  useEffect(() => {
    const syncTab = (event: Event) => {
      const detail = (event as CustomEvent).detail || {};
      const next = resolveLibraryTab(detail.page) || resolveLibraryTab(localStorage.getItem('costhub-library-tab'));
      if (next) setTab(next);
    };
    window.addEventListener('app-page-active', syncTab);
    return () => window.removeEventListener('app-page-active', syncTab);
  }, []);

  const page = (key:LibraryTab,element: ReactNode) => <PageActivity.Provider value={pageActive && tab===key}><Suspense fallback={<div className="hub-page-loading">正在加载资料库…</div>}>{element}</Suspense></PageActivity.Provider>;

  return (
    <div className="hub-page library-home">
      <header className="hub-page-header">
        <div>
          <span className="eyebrow">COSTHUB · KNOWLEDGE BASE</span>
          <Typography.Title level={1}><AppstoreOutlined /> 资料库</Typography.Title>
        </div>
        <div className="library-home-switch"><Button aria-label="资料总览" icon={<BarChartOutlined/>} aria-pressed={tab==='overview'} type={tab==='overview'?'primary':'default'} onClick={()=>{setTab('overview');refresh(n=>n+1);}}>资料总览</Button>
          <Button type="text" icon={<ReloadOutlined/>} title="刷新资料统计" aria-label="刷新资料统计" onClick={()=>refresh(n=>n+1)}/></div>
      </header>
      {error && <div role="alert">资料统计暂未读全。<Button type="link" onClick={()=>refresh(n=>n+1)}>重新读取</Button></div>}
      <div className="library-folder-row" aria-label="资料库分类">
        {LIBRARY_FOLDERS.map(folder => (
          <button
            key={folder.key}
            type="button"
            aria-label={folder.label}
            className={`library-folder-card tone-${folder.tone} ${tab === folder.key ? 'is-active' : ''}`}
            aria-pressed={tab === folder.key}
            title={`${folder.label} · ${folder.copy}`}
            onClick={() => setTab(folder.key)}
          >
            <span className="library-folder-back" aria-hidden="true" />
            <span className="library-folder-paper" aria-hidden="true" />
            <span className="library-folder-front">
              <strong>{folder.label}</strong>
              <small>{data?<><b>{count(data.totals[folder.key])}</b> {units[folder.key]}</>:error?folder.copy:'正在统计…'}</small>
            </span>
          </button>
        ))}
      </div>
      <Tabs
        activeKey={tab}
        onChange={value => setTab(value as LibraryTab)}
        renderTabBar={() => <></>}
        items={[
          {key:'overview',label:'资料总览',children:data?<section className="library-overview" aria-label="资料总览">
            <LibrarySearch/>
            <p>覆盖 <b>{count(data.scope.projects)}</b> 个项目，<b>{count(data.configurations)}</b> 个配置有模块明细。历史单价来自 <b>{count(data.scope.files)}</b> 份原表。</p>
            <Breakdown title="器件大类" rows={data.rows.parts} open={()=>setTab('parts')}/>
            <Breakdown title="模块分类" rows={data.rows.modules} open={()=>setTab('modules')}/>
            <Breakdown title="竞品品类" rows={data.rows.competitors} open={()=>setTab('competitors')}/>
            <Breakdown title="历史单价币种" rows={data.rows.historicalPrices} open={()=>setTab('historicalPrices')}/>
            <small>器件按基线档案计数，模块按基础配置和 SKU 的同名模块归组。供应商取档案、工厂和报价中的不同名称。历史单价按原格计数。</small>
          </section>:!error && <div role="status">正在读取资料统计…</div>},
          { key: 'parts', label: '器件成本基线', children: page('parts',<PartsLibrary />) },
          { key: 'modules', label: '模块成本基线', children: page('modules',<ModuleLibrary />) },
          { key: 'suppliers', label: '供应商', children: page('suppliers',<SupplierManagement />) },
          { key: 'competitors', label: '竞品', children: page('competitors',<Competitors />) },
          { key: 'historicalPrices', label: '历史成本库', children: page('historicalPrices',<HistoricalPrices />) },
        ]}
      />
    </div>
  );
}
