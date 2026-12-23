import {useEffect,useState} from 'react';
import {Button,Empty,Select} from 'antd';
import {Alert} from '../uiFeedback';
import {getProjects,getSkuBomBasis} from '../db';
import {usePageActivity} from '../pageActivity';
import {watchProjectOverviews} from '../projectOverviewData';
import CostWallPanel from './CostWallPanel';

export default function CompetitorProductComparison({competitor,isActive}:{competitor:any;isActive:boolean}){
  const active=usePageActivity() && isActive;
  const [projects,setProjects]=useState<any[]>([]),[projectId,setProjectId]=useState<number>(),[skuId,setSkuId]=useState<number>();
  const [refresh,setRefresh]=useState(0),[listBusy,setListBusy]=useState(false),[listError,setListError]=useState('');
  const [context,setContext]=useState<{projectId:number;skuId?:number;basis:Awaited<ReturnType<typeof getSkuBomBasis>>}|null>(null);
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  useEffect(()=>{if(active)return watchProjectOverviews(()=>setRefresh(value=>value+1));},[active]);
  useEffect(()=>{
    if(!active)return;
    let alive=true;setListBusy(true);
    void getProjects().then(rows=>{if(alive){setProjects(rows);setListError('');}}).catch(e=>{if(alive)setListError(String(e));}).finally(()=>{if(alive)setListBusy(false);});
    return()=>{alive=false;};
  },[active,refresh]);
  useEffect(()=>{
    if(!active || !projectId)return;
    let alive=true;setBusy(true);setError('');
    void getSkuBomBasis(projectId,skuId,skuId==null).then(basis=>{if(alive)setContext({projectId,skuId,basis});}).catch(e=>{if(alive)setError(String(e));}).finally(()=>{if(alive)setBusy(false);});
    return()=>{alive=false;};
  },[active,projectId,skuId,refresh]);
  const project=projects.find(row=>row.id===projectId),basis=context && context.projectId===projectId?context.basis:null;
  const current=!!basis && context?.skuId===skuId && !busy;
  const problem=listError || error || (projectId && !listBusy && !project?'所选项目已不存在，请重新选择我方项目':'');
  const sku=basis?.skus.find(row=>row.id===skuId);
  return <section aria-label="竞品与我方产品对比">
    <div className="competitor-product-context">
      <label>我方项目<Select status={listError || projectId && !listBusy && !project?'error':undefined} aria-label="竞品对比我方项目" showSearch allowClear loading={listBusy} optionFilterProp="label" placeholder="选择我方项目" value={projectId} options={projects.map(row=>({value:row.id,label:`${row.code} · ${row.name}`}))} onChange={value=>{setProjectId(value);setSkuId(undefined);setContext(null);setError('');}}/></label>
      <label>配置<Select status={error && skuId?'error':undefined} aria-invalid={!!error && !!skuId} aria-label="竞品对比我方配置" value={skuId || 0} disabled={!projectId || !basis || busy} options={[{value:0,label:`基础配置 · ${project?.base_config || '当前 BOM'}`},...(basis?.skus || []).map(row=>({value:row.id,label:`SKU · ${row.sku_code}${row.bom_state==='planned'?' · 待录入 BOM':''}`}))]} onChange={value=>{setSkuId(value || undefined);setError('');}}/></label>
      <span>当前 BOM · 单台人民币未税 · 模块成本不含平台分摊费</span>
    </div>
    {problem?<Alert role="alert" type="error" showIcon message="产品对比尚未读取成功" description={`${problem}。请重新读取；SKU 差异失效时，请在项目中核对或重新导入对应配置的完整 BOM。`} action={<Button size="small" onClick={()=>setRefresh(value=>value+1)}>重新读取</Button>}/>:
      listBusy || busy?<p role="status">正在读取我方项目与所选配置…</p>:
      project && current && competitor?<><p className="competitor-sheet-note">{project.code} · {sku?`SKU ${sku.sku_code}${sku.spec_desc?` · ${sku.spec_desc}`:''}`:`基础配置 ${project.base_config || ''}`} ↔ {competitor.brand} {competitor.model}。与项目页共用成本依据和维度配置；规格评分按主项目维护。</p><CostWallPanel key={`${projectId}:${skuId || 0}:${competitor.id}`} projectId={projectId!} project={project} boms={basis!.boms} skuId={sku?.id} skuCode={sku?.sku_code || ''} fixedCompetitor={competitor} isActive={active}/></>:
      <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="选择我方项目，即可在这里查看成本长城；配置可切换基础版或 SKU。"/>}
  </section>;
}
