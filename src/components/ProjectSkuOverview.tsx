import { Alert, message } from '../uiFeedback';
import {useState} from 'react';
import { Button, Checkbox, Input, Modal, Select, Space, Spin, Table, Tag, Tooltip } from 'antd';
import {EditOutlined} from '@ant-design/icons';
import {saveSku} from '../db';
import {skuDifferenceSummary,skuModuleSummaries,type SkuCostResult,type SkuDiff} from '../skuCalc';
import {skuWithPlatformFee,platformMoney} from '../platformFee';
import {sumBomCostStrict} from '../ai/contracts';

type Props={projectId:number;project?:any;selectedSkuId?:number|null;onAdd?:()=>void;platformFeeRate:unknown;skus:any[];boms:any[];diffs:Record<number,SkuDiff[]>;loading:boolean;error:string;costFor:(sku:any)=>SkuCostResult;onOpen:(id:number)=>void;onRefresh:()=>Promise<void>};
export default function ProjectSkuOverview({projectId,project,selectedSkuId,platformFeeRate,skus,boms,diffs,loading,error,costFor,onOpen,onRefresh,onAdd}:Props) {
  const [page,setPage]=useState(1),[editing,setEditing]=useState<{sku:any;text:string}|null>(null),[saving,setSaving]=useState(false),[saveError,setSaveError]=useState('');
  const [moduleFilter,setModuleFilter]=useState(''),[onlyChanged,setOnlyChanged]=useState(false);
  const baseTotal=sumBomCostStrict(boms);
  const configurations=project?[{id:0,sku_code:project.base_config || '基础配置',sku_name:'基础配置',spec_desc:project.specs || project.category_specs || '',target_cost:project.financial_target_cost>0?project.financial_target_cost:null,bom_state:boms.length?'ready':'planned',current_quote:project.current_quote},...skus]:skus;
  const moduleMap=new Map(configurations.map(sku=>[sku.id,skuModuleSummaries(boms,diffs[sku.id] || [],sku)]));
  const moduleNames=[...new Set([...moduleMap.values()].flatMap(modules=>modules.map(m=>m.name)))];
  const filtered=configurations.filter(sku=>moduleMap.get(sku.id)!.some(m=>(!moduleFilter || m.name===moduleFilter) && (!onlyChanged || m.status!=='unchanged')) || (!moduleFilter && !onlyChanged));
  const save=async()=>{
    if(!editing)return;
    const {sku,text}=editing;setSaving(true);setSaveError('');let saved=false;
    try{
      await saveSku({...sku,project_id:projectId,supplier_name:undefined,target_cost:undefined,bom_state:undefined,spec_desc:text.trim(),expectedInfo:JSON.stringify([sku.sku_code,sku.sku_name || '',sku.spec_desc || '',sku.remark || ''])});saved=true;setEditing(null);
      await onRefresh();message.success('SKU 差异摘要已保存');
    }catch(e){setSaveError(saved?`摘要已保存，刷新失败，请重新读取：${String(e)}`:`摘要未保存：${String(e)}`);}finally{setSaving(false);}
  };
  const price=(value:unknown)=>value==null?'待补':`¥${platformMoney(Number(value))}`;
  const costs=new Map<number,{bom:number|null;fee:number|null;total:number|null;issue?:string}>();
  const amount=(sku:any)=>{
    const cached=costs.get(sku.id);
    if(cached)return cached;
    const bom=sku.id===0
      ? {cost:baseTotal.missing.length || !boms.length?null:baseTotal.total,delta:0,issues:baseTotal.missing.length?['价格或用量待补']:[]}
      : costFor(sku);
    const whole=skuWithPlatformFee(bom,platformFeeRate);
    const cost={
      bom:bom.issues.length?null:bom.cost,
      fee:whole.platformFee,
      total:whole.issues.length?null:whole.cost,
      issue:whole.issues[0],
    };
    costs.set(sku.id,cost);
    return cost;
  };
  const costColumns=[
    {key:'bom',title:'BOM 成本',width:104},
    {key:'fee',title:'平台分摊费',width:104},
    {key:'total',title:'整机成本',width:108},
  ] as const;
  const stale=editing && skus.some(s=>s.id===editing.sku.id && JSON.stringify([s.sku_code,s.sku_name || '',s.spec_desc || '',s.remark || ''])!==JSON.stringify([editing.sku.sku_code,editing.sku.sku_name || '',editing.sku.spec_desc || '',editing.sku.remark || '']));
  return <section className="project-sku-overview" aria-label="SKU 配置概览" aria-busy={loading && !error}>
    <div className="project-sku-overview-heading"><h2>产品配置 <small>{loading?'读取中':`${configurations.length} 个配置`}</small></h2><Space>{onAdd && <Button size="small" onClick={onAdd}>添加配置</Button>}<span>单台人民币未税</span></Space></div>
    {error?<Alert type="error" showIcon message="配置读取失败" description={error} action={<Button size="small" onClick={()=>void onRefresh().catch(()=>{})}>重新读取</Button>} />:loading?<p role="status"><Spin size="small" /> 正在读取配置与 BOM…</p>:<>
      {skus.length>0 && <Space wrap className="project-config-filters"><Select aria-label="SKU 概览模块筛选" allowClear placeholder="按模块找配置" value={moduleFilter || undefined} onChange={v=>{setModuleFilter(v || '');setPage(1);}} options={moduleNames.map(value=>({value,label:value}))} style={{minWidth:150}} size="small"/><Checkbox checked={onlyChanged} onChange={e=>{setOnlyChanged(e.target.checked);setPage(1);}}>只看模块有差异的 SKU</Checkbox></Space>}
      <Table aria-label="项目配置与成本" size="small" rowKey="id" className="project-config-table" dataSource={filtered} scroll={{x:850}} pagination={filtered.length>6?{current:Math.min(page,Math.ceil(filtered.length/6)),pageSize:6,onChange:setPage,showSizeChanger:false}:false}
        rowClassName={row=>`project-sku-overview-row${row.id===(selectedSkuId || 0)?' is-selected':''}`}
        onRow={row=>({'data-sku-id':row.id,onClick:()=>onOpen(row.id)})}
        expandable={{expandedRowRender:row=><Space wrap>{moduleMap.get(row.id)?.map(m=><Tooltip key={m.name} title={m.issues[0] || `模块 BOM ${price(m.cost)} · 较基础 ${price(m.delta)}`}><Tag color={m.status==='removed'?'red':m.status==='unchanged'?undefined:'blue'}>{m.name} · {{added:'新增',removed:'移除',modified:'调整',unchanged:'一致'}[m.status]}</Tag></Tooltip>)}</Space>,rowExpandable:row=>!!moduleMap.get(row.id)?.length}}
        columns={[
          {title:'配置 / 主要区别',key:'config',width:224,render:(_,sku)=><div><Button type="link" size="small" className="project-sku-overview-code" aria-label={`查看 ${sku.id===0?'基础配置':sku.sku_code} BOM`} onClick={e=>{e.stopPropagation();onOpen(sku.id);}}>{sku.sku_code}{sku.sku_name && sku.sku_name!==sku.sku_code?` · ${sku.sku_name}`:''}</Button><div className="project-config-summary"><span title={sku.spec_desc || skuDifferenceSummary(boms,diffs[sku.id] || [],sku)}>{sku.spec_desc || (sku.id===0?'基础产品配置':skuDifferenceSummary(boms,diffs[sku.id] || [],sku))}</span>{sku.id!==0 && <Button type="text" size="small" icon={<EditOutlined />} aria-label={`编辑 ${sku.sku_code} 摘要`} onClick={e=>{e.stopPropagation();setSaveError('');setEditing({sku,text:sku.spec_desc || ''});}} />}</div></div>},
          {title:'目标成本',width:90,align:'right',className:'project-config-money',render:(_,sku)=>price(sku.target_cost)},
          ...costColumns.map(column=>({
            ...column,align:'right' as const,className:'project-config-money',
            render:(_:unknown,sku:any)=>{
              const cost=amount(sku),value=cost[column.key];
              const text=sku.bom_state==='planned'?'待录入':value==null?'待核对':price(value);
              const hint=sku.bom_state==='planned'?'录入 BOM 后核算':value==null?cost.issue
                :column.key==='fee'?`平台分摊费率 ${platformFeeRate ?? 0}%`
                :column.key==='total'?'按 BOM 成本和平台分摊费的原始金额相加后显示':undefined;
              return <Tooltip title={hint}>{column.key==='total'?<div><strong className="project-config-cost">{text}</strong>{sku.bom_state!=='planned' && value!=null && sku.target_cost>0 && <small className="project-config-source">{Math.abs(value-sku.target_cost)<0.005?'符合目标':(value>sku.target_cost?'高于目标 ':'低于目标 ')+price(Math.abs(value-sku.target_cost))}</small>}</div>:<span>{text}</span>}</Tooltip>;
            },
          })),
          {title:'供应商 / 报价日期',width:140,render:(_,sku)=><div>{sku.current_quote?.supplier || sku.supplier_name || '待补'}<small className="project-config-source">{sku.current_quote?.date || sku.quote_date || '日期待补'}</small></div>},
          {title:'状态',width:86,render:(_,sku)=>sku.bom_state==='planned'?<Tag>待导入 BOM</Tag>:amount(sku).issue?<Tag color="orange">待核对</Tag>:<Tag color="blue">已录入</Tag>},
        ]} locale={{emptyText:moduleFilter || onlyChanged?'没有匹配配置，清除筛选可查看全部':'先添加配置，BOM 可稍后导入'}} />
    </>}
    <Modal title={`编辑 ${editing?.sku.sku_code || ''} 差异摘要`} open={!!editing} onCancel={()=>{if(!saving){setEditing(null);setSaveError('');}}} onOk={()=>void save()} confirmLoading={saving} okButtonProps={{disabled:!!stale}} okText="保存摘要" cancelText="取消" destroyOnHidden>
      {saveError && <Alert type="error" message={saveError}/>}
      {stale && <Alert type="warning" message="配置信息已有变化，编辑文字已保留" action={<Button onClick={()=>{const sku=skus.find(s=>s.id===editing!.sku.id);if(sku)setEditing({...editing!,sku});}}>已核对，继续编辑</Button>}/>}
      <Input.TextArea aria-label={`${editing?.sku.sku_code || ''} 差异摘要`} rows={4} maxLength={1000} value={editing?.text || ''} disabled={saving} onChange={e=>setEditing(prior=>prior?{...prior,text:e.target.value}:prior)} placeholder="填写主要配置区别；留空恢复程序摘要"/>
    </Modal>
  </section>;
}
