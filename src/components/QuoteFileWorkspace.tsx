import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, message, Checkbox, Input, Modal, Segmented, Select, Space, Table, Tag } from 'antd';
import { FolderOpenOutlined } from '@ant-design/icons';
import { getProject, getProjects } from '../db/projects';
import { savePartAlias } from '../db/compare';
import { undoHistoricalPrices } from '../db/historicalPrices';
import { importTenderQuoteBatches } from '../db/tender';
import { extractPriceLines, PRICE_CURRENCIES, priceSheetKey, type PriceAlias, type PriceLine, type PriceSheetChoice } from '../priceHistory';
import { pickProjectFileFolder, projectFileFolder } from '../projectFiles';
import { deliverPriceTask, planPriceTask, quoteBatchInputs, readPriceTaskFiles, QUOTE_FILE_WORKSPACE_EVENT, type PriceTaskMode,
  type PriceTaskPlan, type QuoteFileWorkspaceRequest, type UploadedQuote } from '../quoteFileTask';
import { requestQuoteReview, type QuoteWorkbook } from '../quoteImportReview';
import { quoteQuestions } from '../quoteView';
import { rememberQuoteFormats } from '../quoteFormats';
import { QuoteTotals, QuoteMatrix } from './QuoteDesk';
import GeneratedFileCard from './GeneratedFileCard';

const money = (price: number|null, currency: string) => price==null ? '待补' : `${currency} ${price}`;
const keyFor = (line: PriceLine) => JSON.stringify([line.hash,line.sheet,line.row,line.cell]);
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

function Workspace({request,onClose}: {request:QuoteFileWorkspaceRequest; onClose:()=>void}) {
  const quick=!!request.prepared;
  const [books,setBooks]=useState<QuoteWorkbook[]>(request.prepared?.books || []);
  const [choices,setChoices]=useState<Record<string,PriceSheetChoice>>(request.prepared?.choices || {});
  const [mode,setMode]=useState<PriceTaskMode>(request.mode || 'compare');
  const [plan,setPlan]=useState<PriceTaskPlan|null>(request.prepared?.plan || null);
  const [folder,setFolder]=useState('');
  const [projectLabel,setProjectLabel]=useState('');
  const [error,setError]=useState('');
  const [sourceErrors,setSourceErrors]=useState<string[]>(request.prepared?.errors || []);
  const [busy,setBusy]=useState('');
  const [collect,setCollect]=useState(!quick);
  const [currency,setCurrency]=useState('');
  const [result,setResult]=useState<Awaited<ReturnType<typeof deliverPriceTask>>|null>(null);
  const [selected,setSelected]=useState<PriceLine[]>([]);
  const [intake,setIntake]=useState('');
  const [showIntake,setShowIntake]=useState(!!request.intake);
  const [target,setTarget]=useState(request.projectId);
  const [projects,setProjects]=useState<Awaited<ReturnType<typeof getProjects>>>([]);
  const [showAllSheets,setShowAllSheets]=useState(false);
  const [localAliases,setLocalAliases]=useState<PriceAlias[]>(request.prepared?.localAliases || []);
  const initialChoices=useRef({choices,localAliases});
  const [receipt,setReceipt]=useState('');
  const alive=useRef(true);
  const lock=useRef(false);
  const picker=useRef<HTMLInputElement>(null);
  const run=useCallback(async(label:string,job:()=>Promise<void>)=>{
    if(lock.current)return;
    lock.current=true;
    setBusy(label);setError('');
    try{await job();}catch(e){if(alive.current)setError(errorText(e));}
    finally{lock.current=false;if(alive.current)setBusy('');}
  },[]);

  const load=useCallback((files:(File|UploadedQuote)[])=>run('读取原表',async()=>{
    const next=await readPriceTaskFiles(files);
    if(!alive.current)return;
    if(next.books.length){
      setBooks(next.books);setChoices({});setPlan(null);setResult(null);setIntake('');setReceipt('');setLocalAliases([]);
    }
    setSourceErrors(next.errors);
  }),[run]);

  useEffect(()=>{
    alive.current=true;
    if(request.projectId) {
      void Promise.all([getProject(request.projectId),projectFileFolder(request.projectId)]).then(([project,path])=>{
        if(alive.current){setProjectLabel(project? `${project.code} · ${project.name}` : '项目已移除');setFolder(path);}
      }).catch(e=>{if(alive.current)setError(errorText(e));});
    }
    if(!request.prepared && request.files?.length)void load(request.files);
    return ()=>{alive.current=false;};
  },[request,load]);

  useEffect(()=>{
    if(showIntake && !request.projectId)
      void getProjects().then(items=>{if(alive.current)setProjects(items);}).catch(e=>{if(alive.current)setError(errorText(e));});
  },[request.projectId,showIntake]);

  useEffect(()=>{
    if(!quick || !books.length)return;
    if(books===request.prepared?.books && mode==='compare' && choices===initialChoices.current.choices && localAliases===initialChoices.current.localAliases){
      setPlan(request.prepared.plan);
      return;
    }
    let current=true;
    void planPriceTask(books,choices,mode,currency,localAliases,{projectId:request.projectId}).then(next=>{
      if(!current)return;
      setPlan(next);
      if(next.mode==='compare' && books===request.prepared?.books)request.onPrepared?.({books,plan:next,choices,localAliases,errors:request.prepared.errors});
    })
      .catch(e=>{if(current)setError(errorText(e));});
    return ()=>{current=false;};
  },[books,choices,currency,localAliases,mode,quick,request]);

  const batches=useMemo(()=>showIntake && target && plan?.mode==='compare'?quoteBatchInputs(target,books.filter(book=>
    !book.sheets.every(s=>choices[priceSheetKey(book.hash,s.name)]?.skip || plan.sheets.some(item=>item.hash===book.hash && item.name===s.name && ['history','reference'].includes(item.choice.kind))) ||
    !book.sheets.some(s=>choices[priceSheetKey(book.hash,s.name)]?.skip)),plan):[],[showIntake,target,books,choices,plan]);
  const saveQuotes=()=>run('保存报价',async()=>{
    const inputs=batches.map(row=>row.input);
    if(!inputs.length || sourceErrors.length || inputs.some(row=>!row))throw new Error('请先处理提示中的原稿疑点');
    const receipts=await importTenderQuoteBatches(inputs.filter(row=>row!=null));
    const added=receipts.filter(row=>!row.duplicate).length;
    const project=projectLabel || projects.find(project=>project.id===target)?.name;
    const summary=`已核对并保存「${project || '当前项目'}」的摸底报价。新增 ${added} 份，已存在 ${receipts.length-added} 份。`;
    setReceipt(summary);
    request.onSaved?.(summary);
    try{
      await rememberQuoteFormats(target!,batches.flatMap((b,i)=>b.input && !receipts[i].duplicate?
        [{supplier:b.input.supplier_name,sheets:b.book.sheets,choices:b.active.map(s=>s.choice)}]:[]));
    }catch{message.warning('报价已保存，未记住本次表头。');}
  });
  const updateChoice=(hash:string,sheet:string,patch:PriceSheetChoice)=>{
    const key=priceSheetKey(hash,sheet);
    setChoices(current=>({...current,[key]:{...current[key],...patch}}));setPlan(null);setResult(null);setReceipt('');setError('');
  };
  const inspect=(line:PriceLine)=>setSelected([line]);
  const sourceLabel=(line:PriceLine)=><Button type="link" size="small" onClick={()=>inspect(line)}>{line.file} · {line.sheet}!{line.cell || line.row}</Button>;
  const openProjectReview=(hash=intake)=>run('打开项目审核',async()=>{
    const book=books.find(b=>b.hash===hash) || (books.length===1 ? books[0] : undefined);
    if(!book || !target)throw new Error('请选择要存入此项目的原始报价');
    const original=new File([Uint8Array.from(atob(book.base64),ch=>ch.charCodeAt(0))],book.name);
    await requestQuoteReview({projectId:target,file:original,importTarget:'quote',retainForResume:true,locateIssues:true});
    onClose();
  });

  const sheetRows=books.flatMap(book=>book.sheets.map(sheet=>{
    const key=priceSheetKey(book.hash,sheet.name);
    return {book,sheet,choice:choices[key],key};
  }));
  const available=useMemo(()=>books.flatMap(b=>extractPriceLines(b,choices)),[books,choices]);
  const currencyMissing=new Set(available.filter(r=>r.issue==='币种待核对').map(r=>priceSheetKey(r.hash,r.sheet)));
  const scopes=plan?.mode==='compare'?plan.sheets:request.prepared?.plan.sheets || [];
  const sheetMap=new Map(scopes.map(sheet=>[sheet.key,sheet]));
  const totalIssues=scopes.filter(sheet=>!sheet.previous && sheet.totalIssue);
  const editableIssues=new Set(scopes.filter(sheet=>sheet.issue || showIntake && sheet.choice.kind==='configuration' && !sheet.supplier).map(sheet=>sheet.key));
  const needsSheetCheck=editableIssues.size>0 || currencyMissing.size>0;
  const visibleSheets=quick && needsSheetCheck && !showAllSheets ? sheetRows.filter(({key})=>editableIssues.has(key) || currencyMissing.has(key)) : sheetRows;
  const missingOffers=new Set(scopes.filter(sheet=>!sheet.previous && sheet.choice.kind==='configuration' && !scopes.some(other=>other.choice.kind==='configuration' &&
    other.choice.config===sheet.choice.config && (other.supplier || other.hash)!==(sheet.supplier || sheet.hash))).map(sheet=>sheet.key));
  const exceptionRows:(PriceLine & {related?:PriceLine[]})[]=plan?.mode==='compare'?
    quoteQuestions(plan).filter(({lines})=>!quick || !sheetMap.get(priceSheetKey(lines[0].hash,lines[0].sheet))?.issue)
      .flatMap(({lines,reason})=>quick && lines.length>1?[{...lines[0],issue:reason,related:lines}]:lines.map(line=>({...line,issue:reason}))):[];


  return <Modal open title={quick?'供应商报价对齐':'原表比价与估价'} className="workflow-dialog" width={1040} destroyOnHidden
    closable={!busy} mask={{closable:false}} onCancel={()=>{if(!busy)onClose();}}
    footer={<Space wrap>
      {busy && <span role="status">{busy}…</span>}
      <Button onClick={onClose} disabled={!!busy}>关闭</Button>
      {!quick && <Button disabled={!books.length || !!busy} onClick={()=>void run('核对原表',async()=>{setResult(null);setPlan(await planPriceTask(books,choices,mode,currency));})}>查看结果</Button>}
      {!(quick && showIntake && mode==='compare') && <Button type="primary" disabled={!books.length || !!busy || quick && (!plan || !!sourceErrors.length)} onClick={()=>void run('生成 Excel',async()=>{
        const next=plan || await planPriceTask(books,choices,mode,currency,localAliases);
        setPlan(next);setResult(await deliverPriceTask(next,books,request.projectId,collect));
      })}>{mode==='compare' && collect?'生成 Excel 并积累价格':'生成 Excel'}</Button>}
      {quick && mode==='compare' && (showIntake?
        <Button type="primary" disabled={!!busy || !!receipt || !!sourceErrors.length || !batches.length || batches.some(row=>!row.input)}
          onClick={()=>void saveQuotes()}>确认保存 {batches.length || ''} 份报价</Button>:
        <Button disabled={!!busy || !plan} onClick={()=>setShowIntake(true)}>核对入库</Button>)}
    </Space>}>
    <div style={{display:'grid',gridTemplateColumns:'minmax(0,1fr)',gap:12}}>
      {!(quick && showIntake) && <Space wrap>
        <Button disabled={!!busy} onClick={()=>picker.current?.click()}>选择原始 Excel / CSV</Button>
        <input ref={picker} type="file" hidden multiple accept=".xlsx,.xls,.csv,.tsv" onChange={e=>{
          const files=Array.from(e.currentTarget.files || []);e.currentTarget.value='';if(files.length)void load(files);
        }}/>
        <Segmented<PriceTaskMode> aria-label="报价文件任务" value={mode} disabled={!!busy} options={[{value:'compare',label:'原表比价'},{value:'estimate',label:'缺价 BOM 估算'}]}
          onChange={next=>{setMode(next);setPlan(null);setResult(null);}}/>
        {mode==='compare'?(!quick && <Checkbox checked={collect} disabled={!!busy} onChange={e=>setCollect(e.target.checked)}>积累到历史成本库</Checkbox>)
          : <Select style={{minWidth:140}} aria-label="估算币种" value={currency} disabled={!!busy} onChange={c=>{setCurrency(c);setPlan(null);setResult(null);}}
            options={[{value:'',label:'保留原币种'},...PRICE_CURRENCIES.map(code=>({value:code,label:code}))]} />}
      </Space>}
      {!(quick && showIntake && mode==='compare') && <Space wrap>
        <span>{request.projectId ? `项目 · ${projectLabel || '读取中'}` : '独立任务'}</span>
        <span style={{overflowWrap:'anywhere'}}>{folder || '交付位置 · AI 工作文件夹'}</span>
        {request.projectId && <Button size="small" icon={<FolderOpenOutlined/>} disabled={!!busy} onClick={()=>void run('绑定项目文件夹',async()=>{
          const path=await pickProjectFileFolder(request.projectId!);if(path)setFolder(path);
        })}>{folder?'更换项目文件夹':'绑定项目文件夹'}</Button>}
      </Space>}
      {error && <Alert type="error" showIcon message={error}/>}
      {!!sourceErrors.length && <Alert type="warning" showIcon message="部分原表未读取" description={`${sourceErrors.join('。')}。请重新选择原稿。`}/>}
      {!showIntake && totalIssues.length>0 && <Alert type="warning" showIcon message="整机总价需核对"
        description={totalIssues.map(sheet=><div key={sheet.key}>{sheet.file} · {sheet.name} · {sheet.totalIssue}</div>)}/>}
      {receipt && <Alert type="success" showIcon message={receipt}/>}
      {quick && showIntake && mode==='compare' && <section className="quote-file-intake" aria-label="本批入库范围">
        <strong>保存为项目摸底报价</strong>
        {request.projectId && <span>{projectLabel || '读取入库项目…'}</span>}
        {!request.projectId && <Select value={target} onChange={value=>{setTarget(value);setReceipt('');setError('');}} disabled={!!busy} aria-label="报价入库项目"
          placeholder="选择入库项目" showSearch={{optionFilterProp:'label'}} options={projects.map(project=>({value:project.id,label:`${project.code} · ${project.name}`}))}/>}
        <small>按勾选的原稿保存，保留现有 BOM 和 SKU。{scopes.some(s=>s.previous) && '含前轮原件，比价仅用最新一轮。'}</small>
        {plan?.mode==='compare' && <QuoteTotals plan={plan} inspect={setSelected}/>}
        {batches.map(({book,error:issue})=>issue && <div key={book.hash} className="quote-file-issue" role="status">{book.name} · {issue}
          <Button type="link" size="small" disabled={!!busy} onClick={()=>void openProjectReview(book.hash)}>打开单份审核</Button>
        </div>)}
      </section>}
      {!!books.length && <section aria-label="原稿与工作表">
        <details open={!quick && sheetRows.length===1 || needsSheetCheck || undefined}>
          <summary>{books.length} 份原稿 · {sheetRows.length} 张工作表 · {available.length} 行</summary>
          <div style={{display:'grid',gap:6,maxHeight:240,overflow:'auto',paddingBlock:6}}>
            {visibleSheets.map(({book,sheet,key,choice})=>{
              const scope=sheetMap.get(key), editable=quick && mode==='compare' && scope && scope.choice.kind!=='history' &&
                (scope.choice.kind!=='reference' || choice?.skip);
              return <Space wrap key={key}>
              <Checkbox checked={!choice?.skip && (!quick || !scope || ['configuration','pending'].includes(scope.choice.kind))}
                disabled={!!busy || quick && (scope?.choice.kind==='history' || scope?.choice.kind==='reference' && !choice?.skip)}
                onChange={e=>updateChoice(book.hash,sheet.name,{skip:!e.target.checked})}>{book.name} · {sheet.name}</Checkbox>
              {editable && <Input size="small" style={{width:124}} aria-label={`${book.name} ${sheet.name} 配置`} placeholder="填写对应配置"
                defaultValue={choice?.config || (scope.choice.kind==='pending'?'':scope.choice.config)} disabled={!!busy || !!choice?.skip}
                onPressEnter={e=>e.currentTarget.blur()} onBlur={e=>{const config=e.target.value.trim();if(config && config!==(choice?.config || (scope.choice.kind==='pending'?'':scope.choice.config)))updateChoice(book.hash,sheet.name,{config});}}/>}
              {editable && showIntake && <Input size="small" style={{width:130}} aria-label={`${book.name} ${sheet.name} 供应商`} placeholder="填写供应商"
                defaultValue={choice?.supplier || scope.supplier} disabled={!!busy || !!choice?.skip}
                onPressEnter={e=>e.currentTarget.blur()} onBlur={e=>{const supplier=e.target.value.trim();if(supplier && supplier!==(choice?.supplier || scope.supplier))updateChoice(book.hash,sheet.name,{supplier});}}/>}
              {(currencyMissing.has(key) || choice?.currency) && mode==='compare' &&
                <Select size="small" aria-label={`${book.name} ${sheet.name} 缺失币种`} placeholder="补缺失币种" style={{width:132}} value={choice?.currency || undefined} allowClear
                  disabled={!!busy || choice?.skip} options={PRICE_CURRENCIES.map(code=>({value:code,label:code}))} onChange={code=>updateChoice(book.hash,sheet.name,{currency:code || ''})}/>}
              {scope?.previous?<small>{scope.date} · 前轮留档</small>:scope?.issue || scope?.totalIssue ? <span className="quote-file-issue">{scope.issue || scope.totalIssue}</span> :
                editable && missingOffers.has(key) ? <small>同配置暂无其他供应商报价</small> : null}
            </Space>;
            })}
            {visibleSheets.length<sheetRows.length && <Button size="small" type="link" onClick={()=>setShowAllSheets(true)}>显示全部 {sheetRows.length} 张工作表</Button>}
          </div>
        </details>
      </section>}
      {result && <section aria-label="本次交付">
        <GeneratedFileCard file={result.file}/>
        {result.history && <Space wrap><span>历史成本新增 {result.history.added} 条，已存在 {result.history.duplicates} 条</span>
          {result.history.added>0 && <Button type="link" disabled={!!busy} onClick={()=>void run('撤销本次积累',async()=>{
            await undoHistoricalPrices(result.history!.collectionId);
            setResult({...result,history:{...result.history!,added:0}});
          })}>撤销本次新增</Button>}</Space>}
        {!!result.archiveErrors?.length && <Alert type="warning" showIcon message="Excel 已保存，部分历史价格未积累" description={result.archiveErrors.join('。')}/>}
      </section>}
      {plan?.mode==='compare' && <section aria-label="原表比价结果">
        <p>可对比 {plan.comparable.length} 组 · 原表可读单价 {plan.priced.length} 行{plan.unmatched.length?` · 无匹配 ${plan.unmatched.length} 行`:''}</p>
        {!!exceptionRows.length && <details open={quick || undefined}><summary>待核对 · {exceptionRows.length} 项</summary>
          <Table size="small" rowKey={keyFor} pagination={{pageSize:8,hideOnSinglePage:true}} scroll={{x:580}} dataSource={exceptionRows}
            expandable={quick?{rowExpandable:r=>!!r.related,expandedRowRender:r=><Space wrap>{r.related?.map(line=><span key={keyFor(line)}>{sourceLabel(line)}</span>)}</Space>}:undefined}
            columns={[{title:'描述 / 型号',render:(_,r)=><>{r.description} <small>{r.model} {r.config}</small></>},
              {title:'待核对事项',dataIndex:'issue'},{title:'原行',render:(_,r)=>r.related?`${r.related.length} 个原行`:sourceLabel(r)}]}/>
          {plan.unresolved.filter(group=>group.canConfirm).map(({lines})=><Space key={keyFor(lines[0])} wrap>
            <span>{[...new Set(lines.map(line=>line.name))].join(' / ')} · {lines[0].model}</span>
            <Button size="small" disabled={!!busy} onClick={()=>void run('记住同料对应',async()=>{
              const first=lines[0];
              const aliases:PriceAlias[]=[];
              for(const line of new Map(lines.map(row=>[row.name,row])).values()){
                if(line.name!==first.name)aliases.push({alias_name:line.name,alias_model:line.model,canonical_name:first.name,canonical_model:first.model});
              }
              for(const alias of aliases)await savePartAlias({module_name:'历史成本',...alias});
              if(quick){setPlan(null);setLocalAliases(current=>[...current,...aliases]);}
              else setPlan(await planPriceTask(books,choices,mode,currency));
              setResult(null);
            })}>确认同料并记住</Button>
          </Space>)}
        </details>}
        <details open={!quick || undefined}><summary>查看已对齐单价 · {plan.comparable.length} 组</summary>
          <QuoteMatrix plan={plan} inspect={setSelected}/>
        </details>
      </section>}
      {plan?.mode==='estimate' && <section aria-label="缺价估算结果">
        <p>缺价 {plan.estimates.length} 行 · 有历史依据 {plan.estimates.filter(r=>r.ranges.length).length} 行</p>
        <Table size="small" rowKey={r=>keyFor(r.line)} pagination={{pageSize:8,hideOnSinglePage:true}} scroll={{x:620}} dataSource={plan.estimates}
          columns={[{title:'描述 / 型号',render:(_,r)=><>{r.line.description} <small>{r.line.model}</small></>},
            {title:'估算单价',render:(_,r)=>r.ranges.length?r.ranges.map(range=><Tag key={range.currency}>{money(range.low,range.currency)}{range.low!==range.high?`–${range.high}`:''}</Tag>):r.references.length?'相近记录待核对':'待询价'},
            {title:'BOM 原行',render:(_,r)=>sourceLabel(r.line)}]}/>
      </section>}
      {!quick && request.projectId && plan?.mode==='compare' && !!books.length && <Space wrap>
        {books.length>1 && <Select aria-label="入库报价原稿" style={{minWidth:170}} value={intake || undefined} placeholder="选择要保存的报价" options={books.map(b=>({value:b.hash,label:b.name}))} onChange={setIntake}/>}
        <Button disabled={!!busy || (books.length>1 && !intake)} onClick={()=>void openProjectReview()}>核对保存本项目报价</Button>
      </Space>}
    </div>
    <Modal open={!!selected.length} title="报价原行" onCancel={()=>setSelected([])} footer={null} width={680}>
      <div className="qd-source">{selected.map((r,i)=><p key={i}><strong>{r.file} · {r.sheet} · 第 {r.row} 行</strong><br/>
        {books.find(b=>b.hash===r.hash)?.sheets.find(s=>s.name===r.sheet)?.rows[r.row-1]?.map(textCell).filter(Boolean).join(' · ')}</p>)}</div>
    </Modal>
  </Modal>;
}

const textCell = (value: unknown,index: number) => value==='' || value==null ? '' : `${index+1} 列 ${String(value)}`;

export default function QuoteFileWorkspace() {
  const [request,setRequest]=useState<QuoteFileWorkspaceRequest|null>(null);
  useEffect(()=>{
    const open=(event:Event)=>setRequest(current=>current || (event as CustomEvent<QuoteFileWorkspaceRequest>).detail || {});
    window.addEventListener(QUOTE_FILE_WORKSPACE_EVENT,open);
    return ()=>window.removeEventListener(QUOTE_FILE_WORKSPACE_EVENT,open);
  },[]);
  return request && <Workspace request={request} onClose={()=>setRequest(null)}/>;
}

