import { Alert, message } from '../uiFeedback';
import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Button, Card, Checkbox, Empty, Input, Modal, Popconfirm, Select, Space, Spin, Table, Tag } from 'antd';
import { listTools } from '../aiTools';
import { DSH_TASK_TOOL_DESCRIPTIONS } from '../ai/dshToolBridge';
import { DSH_AGENT_TOOL_LABELS } from '../ai/dshSubagents';
import { getDataSafety, inspectBackup, setAiWriteMode, FILE_WRITE_TOOLS, type DataSafetyState, type DataSafetyRecord } from '../ai/dataSafety';
import { listBusinessRecipes } from '../ai/businessData';

const STATUS:Record<string,string>={attempted:'执行中 / 尚未收尾',unknown:'结果未知，须核对',succeeded:'已完成',cancelled:'未执行，已取消',blocked:'未执行，已拦截'};
const RIGHTS:Record<string,string>={read:'本机读取 / 准备审核',calculate:'计算分析',write:'逐次确认后写入',cloud:'受控外发，另行审批'};
const tools=listTools();
interface BackupRow {name:string;size:number;modified:number}

export default function DataSafetyPanel(){
  const [safety,setSafety]=useState<DataSafetyState>();
  const [backups,setBackups]=useState<BackupRow[]>([]);
  const [error,setError]=useState('');
  const [recipes,setRecipes]=useState<Awaited<ReturnType<typeof listBusinessRecipes>>>([]);
  const [recipeError,setRecipeError]=useState('');
  const [busy,setBusy]=useState(false);
  const [filter,setFilter]=useState('');
  const [inspection,setInspection]=useState<{name:string;data?:Awaited<ReturnType<typeof inspectBackup>>;error?:string}>();
  const [confirmed,setConfirmed]=useState(false);
  const [restartRequired,setRestartRequired]=useState(false);
  const refreshSeq=useRef(0),inspectionSeq=useRef(0);
  const refresh=useCallback(async()=>{
    const seq=++refreshSeq.current;
    try{const [next,files,custom]=await Promise.all([getDataSafety(),invoke<BackupRow[]>('list_backups'),listBusinessRecipes().then(rows=>({rows,error:''})).catch(error=>({rows:[],error:String(error)}))]);if(seq!==refreshSeq.current)return;setSafety(next);setBackups([...files,...next.records.filter(record=>record.kind==='ai_write' && !files.some(file=>file.name===record.name)).map(record=>({name:record.name,size:0,modified:0}))]);setRecipes(custom.rows);setRecipeError(custom.error);setRestartRequired(Boolean(next.requiresRestart));setError('');}
    catch(error){if(seq===refreshSeq.current)setError(String(error instanceof Error?error.message:error));}
  },[]);
  useEffect(()=>{void refresh();const update=()=>void refresh();window.addEventListener('costhub-data-safety-updated',update);return()=>window.removeEventListener('costhub-data-safety-updated',update);},[refresh]);
  const disabled=busy || restartRequired || !!error || !safety || safety.active;
  const review=async(name:string)=>{
    const seq=++inspectionSeq.current;
    setConfirmed(false);setInspection({name});
    try{const data=await inspectBackup(name);if(seq===inspectionSeq.current)setInspection(current=>current?.name===name?{name,data}:current);}catch(error){if(seq===inspectionSeq.current)setInspection(current=>current?.name===name?{name,error:String(error instanceof Error?error.message:error)}:current);}
  };
  const closeInspection=()=>{if(!busy){inspectionSeq.current++;setInspection(undefined);}};
  const restore=async()=>{
    if(inspection?.data?.integrity!=='ok' || !confirmed)return;
    setBusy(true);
    try{
      const text=await invoke<string>('restore_database',{backupName:inspection.name});
      setRestartRequired(true);message.success(text);await invoke('restart_after_database_restore');
    }catch(error){message.error(String(error instanceof Error?error.message:error));try{setRestartRequired(Boolean((await getDataSafety()).requiresRestart));}catch{ /* original error remains visible */ }}
    finally{setBusy(false);}
  };
  const recordFor=(name:string)=>safety?.records.find(record=>record.name===name && record.kind!=='restore');
  const label=(record?:DataSafetyRecord)=>record?.description || (record?.kind==='ai_write' ? (tools.find(tool=>tool.id===record.tool_id)?.name || record.tool_id) : record?.kind==='before-restore'?'回滚前自动保护':'手动 / 升级备份');
  const readable=(value:string|undefined)=>{if(!value)return '无';try{return JSON.stringify(JSON.parse(value),null,2);}catch{return value;}};
  const status=(record:DataSafetyRecord)=>record.reviewed && record.status==='unknown'?'结果未知':STATUS[record.status] || record.status;
  return <section className="data-safety-panel" aria-label="AI 数据保护与回滚">
    {error && <Alert type="error" title="数据保护状态加载失败" description={error} action={<Button onClick={()=>void refresh()}>重试</Button>} />}
    <Card size="small" title="AI 写入保护">
      <Space wrap>
        <span>AI 修改业务数据</span>
        <Select aria-label="AI 写入模式" value={safety?.mode} disabled={disabled} style={{minWidth:230}} options={[{value:'review',label:'逐次审核（默认）'},{value:'read_only',label:'只读：仅分析和准备审核稿'}]} onChange={async mode=>{setBusy(true);try{await setAiWriteMode(mode);await refresh();message.success('AI 写入保护已更新');}catch(error){message.error(String(error));}finally{setBusy(false);}}} />
      </Space>
      <p>AI 只能使用已登记的业务工具。每次写库都要确认本次完整变更，写入前自动建立恢复点；快照或记录失败就不开始写入。没有自动写库、任意 SQL、删除数据库或恢复数据库的 AI 工具。</p>
      <p className="text-secondary">只读模式仍可准备 Excel 审核稿、生成本机文件；你在业务界面人工确认保存不受影响。</p>
      <details className="data-safety-tools"><summary>自定义业务工具 · {recipes.length} 项</summary>
        <p>直接告诉本地 AI 常用流程，例如“创建一个批量更新器件供应商报价的工具”。AI 会准备可复用模板给你审核。保存定义不执行业务修改；以后每次执行仍确认实际前后值，失败回滚。可让 AI 修改或删除模板。</p>
        {recipeError && <Alert type="error" title="自定义工具读取失败" description={recipeError} />}
        {!recipes.length && !recipeError ? <Empty description="暂无自定义工具，可在 AI 对话中创建" image={Empty.PRESENTED_IMAGE_SIMPLE} /> : <Table size="small" rowKey="name" scroll={{x:500}} pagination={{pageSize:5}} dataSource={recipes} expandable={{expandedRowRender:recipe=><pre className="data-safety-recipe-definition">{JSON.stringify(recipe.operations,null,2)}</pre>}} columns={[
          {title:'工具代号',dataIndex:'name',width:170}, {title:'作用',dataIndex:'description'},
          {title:'操作',width:70,render:(_,recipe)=>`${recipe.operations.length} 项`},
        ]} />}
      </details>
      {!!safety?.unresolved && <Alert type="warning" title={`有 ${safety.unresolved} 次结果未知的写入，已阻止后续 AI 写库`} description="先查看对应恢复点的变更与当前数据；确认无误后标记已核对，或回滚。关闭会话不会绕过此保护。" />}
      <details className="data-safety-tools"><summary>查看 AI 工具清单 · {tools.length} 项业务工具</summary>
        <p>清单直接来自实际注册表；DSH、Pi 与协作窗共用相同的业务权限。DSH 按需发现工具，不需要一次把全部工具塞给模型。</p>
        <Input aria-label="搜索 AI 工具" placeholder="搜索工具、用途或参数" value={filter} onChange={e=>setFilter(e.target.value)} allowClear />
        <Table size="small" rowKey="id" scroll={{x:650}} pagination={{pageSize:10}} dataSource={tools.filter(tool=>`${tool.id} ${tool.name} ${tool.desc} ${tool.params.map(p=>p.key).join(' ')}`.toLocaleLowerCase().includes(filter.toLocaleLowerCase()))} columns={[
          {title:'工具',dataIndex:'name',width:170,render:(name,tool)=><span>{name}<small className="data-safety-tool-id">{tool.id}</small></span>},
          {title:'作用与输入',render:(_,tool)=><details><summary>{tool.desc.split('。')[0]}</summary><p>{tool.desc}</p>{tool.params.map(param=><div key={param.key}><code>{param.key}</code>{param.required?'（必填）':''}：{param.desc}</div>)}</details>},
          {title:'权限',width:140,render:(_,tool)=>FILE_WRITE_TOOLS.includes(tool.id)?'确认后生成文件':RIGHTS[tool.manifest?.kind || 'read']},
        ]} />
        <details><summary>DSH 任务文件工具 · {DSH_TASK_TOOL_DESCRIPTIONS.length} 项</summary><pre>{DSH_TASK_TOOL_DESCRIPTIONS.join('\n\n')}</pre></details>
        <details><summary>DSH 原生子 agent · 5 项控制工具</summary><p>本机同一模型服务，可同时运行 3 个只读子 agent。后台完成后通知主对话；子 agent 不能写库或递归分派。</p><ul>{Object.entries(DSH_AGENT_TOOL_LABELS).map(([id,label])=><li key={id}><code>{id}</code>：{label}</li>)}</ul><p>追加消息只表示已送达；状态列表中的“未运行”不表示审核通过。历史分工只继承已完成的对话。主对话核对依据后，再通过原有审核入口保存。</p></details>
        <p className="text-secondary">DSH 可直接调用常用工具，其他业务工具按需加载；随包提供隔离 Python、Node 和 Office 环境，上传原稿及原始证据只读。脚本可生成分析副本，不能联网或直接访问业务数据库。Pi 继续沿用本会话的代码执行开关。</p>
      </details>
    </Card>
    <Card size="small" title="数据恢复点" extra={<Space wrap><Button disabled={disabled} loading={busy} onClick={async()=>{setBusy(true);try{await invoke('create_database_backup');await refresh();message.success('已建立完整恢复点');}catch(error){message.error(String(error));}finally{setBusy(false);}}}>立即备份数据库</Button><Button disabled={busy || restartRequired} onClick={()=>void refresh()}>刷新</Button></Space>}>
      <p>可回滚到手动备份、AI 写入前或上次回滚前。回滚会撤回此恢复点之后的全部业务修改；外发审计、AI 写入记录和对话证据保留。当前数据会先完整备份，恢复成功后重新启动。</p>
      {!safety && !error ? <Spin /> : backups.length===0 ? <Empty description={error?'无法读取恢复点':'暂无恢复点；首次 AI 写库前会自动创建'} image={Empty.PRESENTED_IMAGE_SIMPLE} /> : <Table size="small" rowKey="name" scroll={{x:680}} pagination={{pageSize:8}} dataSource={backups} columns={[
        {title:'时间与操作',render:(_,row)=>{const record=recordFor(row.name);return <span>{record?.created_at?new Date(record.created_at).toLocaleString():row.modified?new Date(row.modified*1000).toLocaleString():'时间未知'}<small className="data-safety-tool-id">{label(record)}</small><small className="data-safety-tool-id">{row.name}</small></span>;}},
        {title:'写入状态',width:130,render:(_,row)=>{const record=recordFor(row.name);return <span>{record?.kind==='ai_write'?status(record):'已保存'}{record?.reviewed && <Tag>已核对</Tag>}</span>;}},
        {title:'大小',width:95,render:(_,row)=>`${(row.size/1024/1024).toFixed(2)} MB`},
        {title:'操作',width:210,render:(_,row)=><Space wrap size="small"><Button size="small" disabled={disabled} onClick={()=>void review(row.name)}>核对 / 回滚</Button><Popconfirm title="删除这个恢复点文件？操作记录会保留" onConfirm={async()=>{try{await invoke('delete_backup',{backupName:row.name});await refresh();}catch(error){message.error(String(error));}}}><Button size="small" danger disabled={disabled}>删除</Button></Popconfirm></Space>},
      ]} />}
      <small className="text-secondary">保存在 EXE 同目录的 backups 文件夹；不会自动删除 AI 恢复点。日志最多展示最近 200 条，已有恢复点文件仍可核对。</small>
      {restartRequired && <Alert type="info" title="数据库连接已停用，请重新启动 CostHub" action={<Button onClick={()=>void invoke('restart_after_database_restore').catch(error=>message.error(String(error)))}>重新启动 CostHub</Button>} />}
    </Card>
    <Modal styles={{body:{maxHeight:'calc(100vh - 260px)',overflowY:'auto'}}} className="data-safety-inspection" title="核对数据恢复点" open={!!inspection} width={820} onCancel={closeInspection} footer={<Space wrap><Button disabled={busy} onClick={closeInspection}>返回</Button>{inspection?.data?.record?.kind==='ai_write' && !inspection.data.record.reviewed && <Popconfirm title="已核对当前业务数据和这次变更？仅解除阻断，不改变原执行结果" onConfirm={async()=>{setBusy(true);try{await invoke('review_ai_write_record',{backupName:inspection.name});await refresh();await review(inspection.name);}catch(error){message.error(String(error));}finally{setBusy(false);}}}><Button disabled={disabled}>标记已核对</Button></Popconfirm>}<Button danger type="primary" disabled={disabled || inspection?.data?.integrity!=='ok' || !confirmed} loading={busy} onClick={()=>void restore()}>回滚并重新启动</Button></Space>}>
      {!inspection?.data && !inspection?.error && <Spin />}
      {inspection?.error && <Alert type="error" title="恢复点校验失败，不允许恢复" description={inspection.error} />}
      {inspection?.data && <>
        <p>{inspection.name}</p>{inspection.data.integrity==='ok'?<p>完整性校验通过 · schema {inspection.data.schema}</p>:<Alert type="error" title="恢复点不能用于回滚" description={inspection.data.error} />}
        <Table size="small" pagination={false} rowKey="key" dataSource={Object.entries(inspection.data.counts).map(([key,count])=>({key,count,name:({parts:'器件',projects:'项目',project_boms:'BOM 行',project_skus:'SKU',supplier_quote_batches:'报价批次',competitors:'竞品',material_price_series:'原材序列',material_price_points:'原材记录（含版本）',material_price_imports:'原材原稿批次'} as Record<string,string>)[key] || key}))} columns={[{title:'恢复点内容',dataIndex:'name'},{title:'记录数',dataIndex:'count'}]} />
        {inspection.data.record?.tool_id && <><p>工具：{inspection.data.record.tool_id} · {status(inspection.data.record)}</p><details><summary>查看当时完整参数与变更预览</summary><pre>{readable(inspection.data.record.args_json)}</pre><pre>{readable(inspection.data.record.preview_json)}</pre></details><details><summary>查看执行回执</summary><pre>{readable(inspection.data.record.result)}</pre></details></>}
        <p>这是整库回滚。器件、项目、报价、SKU、成本、原材走势及原稿与设置恢复到此时间；此后的业务修改也会撤回。恢复前自动保存当前版本，审计与对话证据保留。</p>
        <Checkbox checked={confirmed} disabled={busy} onChange={e=>setConfirmed(e.target.checked)}>已核对，我要将业务数据回滚到此恢复点</Checkbox>
      </>}
    </Modal>
  </section>;
}
