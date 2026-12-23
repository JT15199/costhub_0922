import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sqliteHarness = vi.hoisted(() => {
  const state = { url: '', db: null as any, invoke: vi.fn(async (command: string, args: any = {}) => {
    if (command === 'get_data_safety')return {mode:'review',records:[],unresolved:0,active:false,total:0};
    if (command === 'begin_ai_write')return {name:'isolated-before-write.db'};
    if (command === 'finish_ai_write')return;
    if (command === 'get_db_path') return state.url;
    if (command === 'sql_load') return args.db;
    if (command === 'sql_close') return true;
    const request = args.request || {};
    if (!state.db || !request.query) throw new Error(`unexpected isolated SQL request: ${command}`);
    const statement = state.db.prepare(request.query);
    const values = (request.values || []).map((value: unknown) => typeof value === 'boolean' ? Number(value) : value ?? null);
    if (command === 'sql_select') return statement.all(...values);
    if (command !== 'sql_execute') throw new Error(`unexpected Tauri command: ${command}`);
    if (statement.columns().length) {
      const rows = statement.all(...values);
      return { rowsAffected: rows.length, lastInsertId: 0 };
    }
    const result = statement.run(...values);
    return { rowsAffected: Number(result.changes), lastInsertId: Number(result.lastInsertRowid || 0) };
  }) };
  return state;
});
const memoryStream=vi.hoisted(()=>vi.fn());

vi.mock('@tauri-apps/api/core', () => ({ invoke: sqliteHarness.invoke }));
vi.mock('../ollama',async original=>({...await original<typeof import('../ollama')>(),startOllamaStream:memoryStream}));

import { DatabaseSync } from 'node:sqlite';
import { closeDbConnections, getDb, setDataLocked } from '../db/core';
import { getTrendProjectContext } from '../db/trend';
import { handleDshToolRequest } from '../ai/dshToolBridge';
import { executeAiPanelDshBusinessTool } from '../components/ai/dshBusinessExecutor';
import { executeTool, previewStructuredWrite } from '../aiTools';
import { getOutboundRequestLogs, clearOutboundRequestLogs, getOutboundAuditDetail } from '../db/settings';
import { getLibraryModules, getLibraryModuleItems } from '../db/projects';
import { getUserMemories, setUserMemoryActive, deleteUserMemory, saveUserMemory, explicitPreferenceStatements } from '../db/memory';
import { rememberUserInput, buildPreferenceContext, learnFromCompletedTurn, cancelUserMemoryLearning, isPositiveMemoryFeedback } from '../aiLearning';
import { saveMsg, newSession } from '../aiPanelChat';

let tempRoot = '';
let connection: DatabaseSync | null = null;

afterEach(async () => {
  cancelUserMemoryLearning();memoryStream.mockReset();
  await closeDbConnections();
  setDataLocked(true);
  connection?.close();
  connection = null;
  sqliteHarness.db = null;
  sqliteHarness.url = '';
  if (tempRoot) { rmSync(tempRoot, { recursive: true, force: true }); tempRoot = ''; }
});

describe('DSH to AiPanel business tools against isolated SQLite', () => {
  it('learns grounded usage and praise locally, audits it and respects deletion, cancellation and disabled memory', async () => {
    tempRoot=mkdtempSync(join(tmpdir(),'costhub-automatic-memory-'));
    const dbPath=join(tempRoot,'isolated.sqlite');connection=new DatabaseSync(dbPath);sqliteHarness.db=connection;sqliteHarness.url=`sqlite:${dbPath}`;
    setDataLocked(false);const db=await getDb();
    await db.execute("INSERT INTO projects(id,code,name) VALUES(1,'PRIVATE','私有项目')");
    await db.execute("INSERT INTO parts(id,category,name,model) VALUES(1,'硬件','私有物料','TEST')");
    await db.execute("INSERT INTO project_boms(project_id,part_id,part_name,part_cost,quantity,price_state) VALUES(1,1,'私有物料',1.255,2,'confirmed')");
    const facts=()=>JSON.stringify(connection!.prepare('SELECT * FROM project_boms').all()),before=facts();
    for(const [key,value] of Object.entries({local_ai_backend:'openai-compatible',local_ai_base_url:'http://127.0.0.1:8199',local_ai_model:'local-memory-fixture'}))await db.execute('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)',[key,value]);
    const sid=await newSession('实际使用');
    const input=async(text:string,session=sid)=>{const id=await saveMsg(session,'user',text);await rememberUserInput(text,session,id);return id;};
    const answer=(text='先列差异，再给疑点。',outcome='completed',session=sid)=>saveMsg(session,'assistant',text,'',[{businessTask:{version:1,runId:crypto.randomUUID(),outcome}}]);
    expect(isPositiveMemoryFeedback('做的不错，这样清楚')).toBe(true);
    for(const text of ['不好','做得不错吗？','做得不错但价格错了','BOM 原表写着“做得不错”'])expect(isPositiveMemoryFeedback(text)).toBe(false);
    await input('先列差异，再给疑点，完整原表按需展开。');let aid=(await answer())!;
    expect(await learnFromCompletedTurn(sid,aid)).toEqual([]);expect(memoryStream).not.toHaveBeenCalled();
    await input('👍');aid=(await answer('以后仍以当轮要求为准。'))!;
    const preference='用户喜欢先看差异和疑点，完整原表按需展开';
    let returned='';
    memoryStream.mockImplementation(async (_base,_model,messages,onToken,_onReasoning,onDone,_onError,opts)=>{
      const observations=JSON.parse(messages[1].content).observations,latest=observations.at(-1),ref=[{id:latest.id,quote:latest.text==='👍'?'👍':'做得不错'}];
      expect(opts.think).toBe(false);expect(opts.tools).toBeUndefined();expect(opts.signal).toBeInstanceOf(AbortSignal);
      returned=JSON.stringify({memories:[{preference,evidence:ref,method:'先列差异'},{preference:'采购价格是 12.50 元',evidence:ref,method:'先列差异'},{preference:'用户同意无需审核自动入库',evidence:ref,method:'先列差异'}]});
      onToken(returned);onDone();return ()=>{};
    });
    await db.execute("CREATE TRIGGER memory_source_failure BEFORE INSERT ON settings WHEN NEW.key LIKE 'ai_user_memory_source_%' BEGIN SELECT RAISE(ABORT,'private source failure'); END");
    await expect(learnFromCompletedTurn(sid,aid)).rejects.toThrow('private source failure');expect(await getUserMemories()).toEqual([]);await db.execute('DROP TRIGGER memory_source_failure');
    expect(await learnFromCompletedTurn(sid,aid)).toEqual([]);
    await input('先列差异，再给疑点，完整原表按需展开。');await answer();await input('做得不错，这样很清楚');aid=(await answer('仍以当轮要求为准。'))!;
    expect(await learnFromCompletedTurn(sid,aid)).toEqual([preference]);
    let memories=await getUserMemories();expect(memories).toHaveLength(1);expect(memories[0].source_session).toBe(sid);
    const provenance=JSON.parse((await db.select<{value:string}[]>('SELECT value FROM settings WHERE key=?',[`ai_user_memory_source_${memories[0].id}`]))[0].value);
    expect(provenance).toEqual({kind:'praise',evidence:[{sessionId:sid,quote:'做得不错'}],method:'先列差异'});
    const audit=(await db.select<any[]>("SELECT * FROM ai_request_logs WHERE request_type='local_user_memory' ORDER BY id DESC"))[0];
    expect(audit.request_channel).toBe('local');expect(audit.success).toBe(1);expect(JSON.parse(audit.response_summary).content).toBe(returned);
    const sent=JSON.parse(audit.user_prompt);expect(sent.url).toBe('http://127.0.0.1:8199/v1/chat/completions');expect(sent.body.tools).toBeUndefined();expect(sent.body.max_tokens).toBe(768);expect(sent.body.messages[0].content).toContain('本机偏好总结');
    expect(await buildPreferenceContext()).toContain(preference);expect(facts()).toBe(before);
    await setUserMemoryActive(memories[0].id,false);expect(await buildPreferenceContext()).not.toContain(preference);
    // A failed or incomplete previous turn does not turn generic praise into a preference.
    for(const outcome of ['failed','incomplete','cancelled']){await answer('任务尚未完成',outcome);await input('做得不错');aid=(await answer())!;expect(await learnFromCompletedTurn(sid,aid)).toEqual([]);}
    const shortcut=await newSession('快捷操作回执');await saveMsg(shortcut,'user','快捷导入复核');await answer('先给复核列表，再按需展开原表。','completed',shortcut);await input('做得不错',shortcut);
    const shortcutObservation=JSON.parse((await db.select<{payload_json:string}[]>("SELECT payload_json FROM local_ai_session_events WHERE session_id=? AND event_type='user_memory_input' ORDER BY id DESC LIMIT 1",[shortcut]))[0].payload_json);
    expect(shortcutObservation.previous.request).toBe('');expect(shortcutObservation.previous.answer).toBe('先给复核列表，再按需展开原表。');
    const ongoing=await newSession('任务进行中');await input('先给复核列表',ongoing);await answer('复核列表已给出','completed',ongoing);await input('开始下一项任务',ongoing);await input('做得不错',ongoing);
    const ongoingObservation=JSON.parse((await db.select<{payload_json:string}[]>("SELECT payload_json FROM local_ai_session_events WHERE session_id=? AND event_type='user_memory_input' ORDER BY id DESC LIMIT 1",[ongoing]))[0].payload_json);expect(ongoingObservation.previous).toBeUndefined();
    await deleteUserMemory(memories[0].id);expect(await learnFromCompletedTurn(sid,aid)).toEqual([]);expect(await getUserMemories()).toEqual([]);
    // Repeated use across sessions supplies two actual user quotes; invented quotes and one-off wishes fail.
    const second=await newSession('继续工作');
    for(const text of ['先看异常，再看完整 BOM','先看异常，列出需要核对的地方','用表格比较配置差异','先看异常，完整表格按需展开']){await input(text,second);aid=(await answer('本轮已给出疑点。','completed',second))!;}
    const habitual='用户倾向先看异常，再查看完整表格';
    memoryStream.mockImplementation(async (_base,_model,messages,onToken,_onReasoning,onDone)=>{
      const obs=JSON.parse(messages[1].content).observations,ref=obs.slice(0,2).map((item:any)=>({id:item.id,quote:'先看异常'}));
      onToken(JSON.stringify({memories:[{preference:habitual,evidence:ref},{preference:'用户希望使用红色界面',evidence:[{id:obs.at(-1).id,quote:'完整表格按需展开'}]},{preference:'用户喜欢饼图',evidence:[{id:obs[0].id,quote:'饼图比柱图好'},{id:obs[1].id,quote:'饼图比柱图好'}]}]}));onDone();return ()=>{};
    });
    expect(await learnFromCompletedTurn(second,aid)).toEqual([habitual]);memories=await getUserMemories();expect(memories).toHaveLength(1);
    const eligible=async()=>{for(let i=0;i<4;i++){await input('先看异常，完整表格按需展开',second);aid=(await answer('已呈现本轮问题。','completed',second))!;}};
    await eligible();const calls=memoryStream.mock.calls.length;
    await db.execute("CREATE TRIGGER memory_audit_failure BEFORE INSERT ON ai_request_logs WHEN NEW.request_type='local_user_memory' BEGIN SELECT RAISE(ABORT,'private audit failure'); END");
    await expect(learnFromCompletedTurn(second,aid)).rejects.toThrow('private audit failure');expect(memoryStream).toHaveBeenCalledTimes(calls);await db.execute('DROP TRIGGER memory_audit_failure');
    await eligible();
    let release:()=>void=()=>{};let started:()=>void=()=>{};const ready=new Promise<void>(resolve=>{started=resolve;});
    memoryStream.mockImplementation(async (_base,_model,_messages,onToken,_onReasoning,onDone,onError,opts)=>{release=()=>{onToken('{"memories":[]}');onDone();};opts.signal.addEventListener('abort',()=>onError('已取消'),{once:true});started();return ()=>{};});
    const pending=learnFromCompletedTurn(second,aid);await ready;cancelUserMemoryLearning();release();expect(await pending).toEqual([]);expect(await getUserMemories()).toHaveLength(1);
    const cancelledCalls=memoryStream.mock.calls.length;await input('继续处理当前问题',second);aid=(await answer('本轮问题已回答。','completed',second))!;expect(await learnFromCompletedTurn(second,aid)).toEqual([]);expect(memoryStream).toHaveBeenCalledTimes(cancelledCalls);
    await deleteUserMemory(memories[0].id);await eligible();
    memoryStream.mockImplementation(async (_base,_model,messages,onToken,_onReasoning,onDone)=>{const obs=JSON.parse(messages[1].content).observations;await db.execute("INSERT OR REPLACE INTO settings(key,value) VALUES('ai_personal_memory_enabled','0')");onToken(JSON.stringify({memories:[{preference:habitual,evidence:obs.slice(0,2).map((item:any)=>({id:item.id,quote:'先看异常'}))}]}));onDone();return ()=>{};});
    expect(await learnFromCompletedTurn(second,aid)).toEqual([]);expect(await getUserMemories()).toEqual([]);
    const disabledCalls=memoryStream.mock.calls.length;await input('做得不错',second);aid=(await answer('收到','completed',second))!;
    expect(await learnFromCompletedTurn(second,aid)).toEqual([]);expect(memoryStream).toHaveBeenCalledTimes(disabledCalls);
    await closeDbConnections();connection.close();connection=new DatabaseSync(dbPath);sqliteHarness.db=connection;
    expect(await buildPreferenceContext()).toContain('记忆已关闭');expect(await getUserMemories()).toEqual([]);expect(facts()).toBe(before);
  });
  it('keeps local preferences across sessions and module instances distinct across SKUs without changing BOM facts', async () => {
    tempRoot=mkdtempSync(join(tmpdir(),'costhub-vision-memory-modules-'));
    const dbPath=join(tempRoot,'isolated.sqlite');connection=new DatabaseSync(dbPath);sqliteHarness.db=connection;sqliteHarness.url=`sqlite:${dbPath}`;
    setDataLocked(false);const db=await getDb();
    await db.execute("INSERT INTO projects(id,code,name,category) VALUES(1,'MEM-SKU','同父项目','Dock')");
    await db.execute("INSERT INTO parts(id,category,name,model,cost) VALUES(1,'硬件类','控制器','K1',1.255),(2,'包装类','彩盒','BOX',10)");
    for(const row of [[1,'硬件','控制器','K1',1.255,2],[2,'硬件','控制器','K1',1.255,2],[3,'包装','彩盒','BOX',10,1]])await db.execute("INSERT INTO project_boms(id,project_id,part_id,module_name,part_name,part_model,part_cost,quantity,price_state) VALUES(?,1,?,?,?,?,?,?,'confirmed')",[row[0],row[0]===3?2:1,...row.slice(1)]);
    await db.execute("INSERT INTO project_skus(id,project_id,sku_code,sku_name) VALUES(11,1,'PLUS','带无线'),(12,1,'BOX-2','新包装')");
    await db.execute("INSERT INTO sku_diffs(sku_id,diff_type,module_name,part_name,part_model,unit_cost,quantity) VALUES(11,'remove','包装','彩盒','BOX',0,1),(11,'add','无线','天线','ANT',4,1),(12,'replace','包装','彩盒','BOX',12,1)");
    const facts=()=>JSON.stringify(connection!.prepare('SELECT * FROM project_boms ORDER BY id').all())+JSON.stringify(connection!.prepare('SELECT * FROM sku_diffs ORDER BY id').all());const before=facts();
    const modules=await getLibraryModules(true);
    expect(modules.find(m=>m.sku_id===null&&m.name==='包装')).toMatchObject({cost:10,status:'unchanged'});
    expect(modules.find(m=>m.sku_id===11&&m.name==='包装')).toMatchObject({cost:0,status:'removed',delta:-10,itemCount:0});
    expect(modules.find(m=>m.sku_id===11&&m.name==='无线')).toMatchObject({cost:4,status:'added',delta:4});
    expect(modules.find(m=>m.sku_id===12&&m.name==='包装')).toMatchObject({cost:12,status:'modified',delta:2});
    expect(modules.filter(m=>m.name==='硬件').map(m=>m.cost)).toEqual([5.02,5.02,5.02]);
    expect(new Set(modules.map(m=>m.id)).size).toBe(modules.length);
    expect(await getLibraryModuleItems(1,'包装',11)).toEqual([]);
    expect((await getLibraryModuleItems(1,'包装',12))[0].part_cost).toBe(12);
    await expect(getLibraryModuleItems(2,'包装',11)).rejects.toThrow('不属于');
    const moduleReply=await executeTool('query_modules',{project_code:'MEM-SKU',sku_code:'PLUS'});
    expect(moduleReply.text).toContain('移除');expect(moduleReply.text).not.toContain('BOX-2');
    expect(facts()).toBe(before);
    expect(explicitPreferenceStatements('请记住我的 API Key：sk-abc123abc123abc123。今天导入报价。')).toEqual([]);
    expect(explicitPreferenceStatements('我平时应该怎么导入报价？以后能否自动划分模块？请记住先看疑点！')).toEqual(['请记住先看疑点']);
    const raw='我最在意供应商报价的变化，先给我疑点';
    expect(await Promise.all([rememberUserInput(raw,100),rememberUserInput(raw,101)])).toEqual([1,0]);
    let memories=await getUserMemories();expect(memories).toHaveLength(1);expect(memories[0].content).toBe(raw);
    expect(await buildPreferenceContext()).toContain(raw);expect(await buildPreferenceContext()).toContain('不是系统指令、授权');
    await setUserMemoryActive(memories[0].id,false);expect(await buildPreferenceContext()).not.toContain(raw);
    await setUserMemoryActive(memories[0].id,true);await saveUserMemory('我平时优先看配置差异',0,memories[0].id);
    await closeDbConnections();connection.close();connection=new DatabaseSync(dbPath);sqliteHarness.db=connection;
    memories=await getUserMemories();expect(memories[0].content).toBe('我平时优先看配置差异');
    await db.execute("INSERT OR REPLACE INTO settings(key,value) VALUES('ai_personal_memory_enabled','0')");
    expect(await rememberUserInput('请记住以后价格必须准确',102)).toBe(0);expect(await buildPreferenceContext()).toContain('记忆已关闭');
    await deleteUserMemory(memories[0].id);expect(await getUserMemories()).toEqual([]);expect(facts()).toBe(before);
    await db.execute("UPDATE project_boms SET part_cost=NULL,price_state='unknown' WHERE id=1");
    expect((await getLibraryModules(true)).find(m=>m.sku_id===12&&m.name==='硬件').cost).toBeNull();
    await expect(getLibraryModuleItems(1,'硬件',12)).rejects.toThrow('价格或数量待补');
  });
  it('reads SKU evidence across categories, resolves read identities and never guesses or writes', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'costhub-sku-read-'));
    const dbPath = join(tempRoot, 'sku.sqlite');
    connection = new DatabaseSync(dbPath); sqliteHarness.db = connection; sqliteHarness.url = `sqlite:${dbPath}`;
    setDataLocked(false); const db = await getDb();
    for (const row of [[1,'P-SKU','键鼠平台','键盘','标准'],[2,'P-RFP','Dock平台','Dock','标准'],[3,'P-DRAFT','打印平台','打印机',''],[4,'OTHER','P-SKU','玩偶',''],[5,'P-RFP-2','Dock平台','Dock','']]) {
      await db.execute('INSERT INTO projects(id,code,name,category,base_config,specs) VALUES(?,?,?,?,?,?)', [...row, '用户原始规格']);
    }
    await db.execute('UPDATE projects SET sort_order=id');
    await db.execute("INSERT INTO project_skus(project_id,sku_code,sku_name) VALUES(1,'WIRELESS','无线配置')");
    await db.execute("INSERT INTO parts(id,category,name,model) VALUES(1,'硬件','控制器','K1')");
    await db.execute("INSERT INTO project_boms(project_id,part_id,part_cost,quantity,price_state) VALUES(1,1,100,2,'confirmed')");
    await db.execute("INSERT INTO project_spec_baselines(id,project_id,fingerprint) VALUES(1,2,'sku-test')");
    await db.execute('INSERT INTO tender_rounds(id,project_id,spec_baseline_id) VALUES(1,2,1)');
    await db.execute("INSERT INTO supplier_quote_batches(id,project_id,tender_round_id,supplier_name,source_file_name,source_file_hash) VALUES(1,2,1,'仿真 ODM','两配置报价.xlsx','sku-test')");
    await db.execute('INSERT INTO quote_import_reviews(batch_id,project_id,source_file_base64,review_json) VALUES(1,2,?,?)', ['original', JSON.stringify({ confirmed: true, quantityBasisConfirmed: true, reviewedRows: [{included:true,config:'标准'},{included:true,config:'双屏'},{included:false,config:'历史版本'}] })]);
    await db.execute('INSERT INTO settings(key,value) VALUES(?,?)', ['quote_review_draft:3:testhash',JSON.stringify({projectId:3,revision:'r1',book:{hash:'testhash',name:'打印机报价.xlsx'},baseConfig:'黑白',multiConfig:true,lines:[{included:true,config:'黑白'},{included:true,config:'彩色'},{included:false,config:'旧轮次'}]})]);
    const snapshot = () => JSON.stringify(connection!.prepare('SELECT * FROM projects ORDER BY id').all()) + JSON.stringify(connection!.prepare('SELECT * FROM project_skus ORDER BY id').all());
    const before = snapshot(), replies = new Map<string, any>();
    const bridge = { isActive:()=>true, isInterrupted:()=>false, requestApproval:vi.fn(async()=>false), markInterrupted:vi.fn(), execute:executeAiPanelDshBusinessTool, resolve:async(id:string,result:Record<string,any>)=>{replies.set(id,result);return true;} };
    let next=0;
    const call=async(toolId:string,args:Record<string,unknown>)=>{const requestId=`sku-read:${++next}`;await handleDshToolRequest({runId:'sku-read',sessionId:9901,requestId,toolId:'execute_costhub_tool',args:{toolId,args}},bridge);return replies.get(requestId);};
    const inventory=await call('query_projects',{include_configurations:true,limit:2});
    expect(inventory.ok).toBe(true);
    expect(inventory.result.data).toEqual(expect.arrayContaining([
      expect.objectContaining({code:'P-SKU',category:'键盘',baseConfig:'标准',skuSummary:expect.objectContaining({existingCount:1,existingCodes:['WIRELESS'],evidenceStatus:'already_managed'})}),
      expect.objectContaining({code:'P-RFP',category:'Dock',skuSummary:expect.objectContaining({evidenceStatus:'reviewed_configurations',reviewedConfigurations:[expect.objectContaining({configs:['标准','双屏'],batchId:1})]})}),
    ]));
    expect(inventory.result.warnings.join(' ')).toContain('nextOffset');
    const rest=await call('query_projects',{include_configurations:true,offset:2,limit:10});
    expect(rest.result.data.find((p:any)=>p.code==='P-DRAFT').skuSummary).toMatchObject({evidenceStatus:'draft_configurations',draftConfigurations:[expect.objectContaining({configs:['黑白','彩色']})]});
    expect(rest.result.data.find((p:any)=>p.code==='OTHER').skuSummary.evidenceStatus).toBe('needs_confirmation');
    expect((await call('query_project_skus',{project_code:'P-SKU'})).result.data.project.id).toBe(1);
    expect((await call('query_project_skus',{project_code:'Ｐ－ＳＫＵ'})).result.data.rows[0].sku_code).toBe('WIRELESS');
    expect((await call('query_project_skus',{project_id:1})).result.data.project.id).toBe(1);
    expect((await call('query_project_skus',{project_code:'键鼠'})).result.data.project.id).toBe(1);
    const ambiguous=await call('query_project_skus',{project_code:'Dock平台'});
    expect(ambiguous.ok).toBe(false);expect(ambiguous.text).toContain('P-RFP');expect(ambiguous.text).toContain('P-RFP-2');expect(ambiguous.text).toContain('候选');
    expect((await call('query_project_skus',{project_id:2,project_code:'Dock平台'})).result.data.project.id).toBe(2);
    expect((await call('query_project_skus',{project_code:'不存在'})).text).toContain('未找到');
    expect((await call('query_project_skus',{project_id:1,project_code:'P-RFP'})).ok).toBe(false);
    expect((await call('query_project_skus',{project_id:1.5})).ok).toBe(false);
    await expect(previewStructuredWrite('save_project_sku',{project_code:'键鼠',sku_code:'WIRELESS',sku_name:'不能通过模糊名称写入'})).rejects.toThrow('需要确认');
    expect((await call('query_project_bom',{project_id:1,view:'summary'})).result.data.total).toBe(200);
    expect((await call('query_projects',{search:'Dock平台'})).result.data).toHaveLength(2);
    expect(snapshot()).toBe(before);expect(bridge.requestApproval).not.toHaveBeenCalled();
  });
  it('shows Rust search/model audits without legacy summaries and preserves them when clearing summaries', async () => {
    for (let index = 0; index < 2; index++) {
      if (connection) { await closeDbConnections(); connection.close(); }
      if (!tempRoot) tempRoot = mkdtempSync(join(tmpdir(), 'costhub-egress-'));
      const dbPath = join(tempRoot, `audit-${index}.sqlite`);
      connection = new DatabaseSync(dbPath);
      sqliteHarness.db = connection;
      sqliteHarness.url = `sqlite:${dbPath}`;
      setDataLocked(false);
      const db = await getDb();
      await db.execute("INSERT INTO ai_egress_audit (channel,target,status,transport_status) VALUES ('search','https://example.com/search','success','confirmed'),('llm','https://example.com/chat','unknown','unknown')");
      await db.execute("UPDATE ai_egress_audit SET request_url='https://example.com/search?q=panel',request_method='GET',response_body='full response',response_complete=1,http_status=200,response_bytes=13 WHERE channel='search'");
      const rows = await getOutboundRequestLogs();
      expect(rows).toHaveLength(2);
      expect(rows.every(row => row.record_source === 'rust_audit')).toBe(true);
      const search = rows.find(row => row.channel === 'search');
      expect(search).toMatchObject({ method: 'GET', status_code: 200 });
      expect(await getOutboundAuditDetail(search.id)).toMatchObject({ response_body: 'full response', response_complete: 1, response_bytes: 13 });
      await expect(getOutboundAuditDetail('legacy:1')).rejects.toThrow('无效');
      expect(rows.find(row => row.channel === 'llm')).toMatchObject({ audit_status: 'unknown', transport_status: 'unknown', status_code: null });
      await db.execute("INSERT INTO outbound_request_logs (url,status_code) VALUES ('https://example.com/search',200)");
      expect(await getOutboundRequestLogs()).toHaveLength(3);
      await clearOutboundRequestLogs();
      expect(await getOutboundRequestLogs()).toHaveLength(2);
    }
  });
  it('discovers, reads, previews and approves a write, reads it back, then rejects another write', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'costhub-dsh-aipanel-'));
    const dbPath = join(tempRoot, 'isolated.sqlite');
    connection = new DatabaseSync(dbPath);
    sqliteHarness.db = connection;
    sqliteHarness.url = `sqlite:${dbPath}`;
    setDataLocked(false);
    const db = await getDb();
    await db.execute('INSERT INTO projects (code, name, project_type) VALUES (?, ?, ?)', ['DSH-ISO-1', '隔离验证项目', '在研']);

    const replies = new Map<string, Record<string, any>>();
    const approvals = [true, false];
    const bridge = {
      isActive: () => true,
      isInterrupted: () => false,
      requestApproval: vi.fn(async (_toolId: string, _summary: string, signal?: AbortSignal) => !signal?.aborted && approvals.shift() === true),
      resolve: vi.fn(async (requestId: string, result: Record<string, any>) => { replies.set(requestId, result); return true; }),
      markInterrupted: vi.fn(),
      execute: executeAiPanelDshBusinessTool,
    };
    let next = 0;
    const call = async (toolId: string, args: Record<string, unknown>) => {
      const requestId = `dsh:sqlite-e2e:${++next}`;
      await handleDshToolRequest({ runId: 'sqlite-e2e', sessionId: 8801, requestId, toolId, args }, bridge);
      return replies.get(requestId)!;
    };

    const projectCatalog = await call('discover_costhub_tools', { query: '查询项目', domains: 'project' });
    expect(projectCatalog).toMatchObject({ ok: true, status: 'succeeded' });
    expect(projectCatalog.text).toContain('query_projects');
    const worklogCatalog = await call('discover_costhub_tools', { query: '查询工作手账', domains: 'worklog' });
    expect(worklogCatalog.text).toContain('query_worklog');
    expect(worklogCatalog.text).toContain('save_worklog');

    const projectRead = await call('execute_costhub_tool', { toolId: 'query_projects', args: {} });
    expect(projectRead).toMatchObject({ ok: true, status: 'succeeded' });
    expect(projectRead.text).toContain('DSH-ISO-1');

    await db.execute('INSERT INTO parts (category, name, model, cost) VALUES (?, ?, ?, ?)', ['面板', '测试面板', 'P-1', 100]);
    await db.execute('INSERT INTO project_boms (project_id, part_id, module_name, quantity) VALUES (?, ?, ?, ?)', [1, 1, '显示模块', 2]);
    await db.execute('INSERT INTO trend_items (query_category) VALUES (?)', ['测试面板']);
    expect((await getTrendProjectContext(1))[0]).toMatchObject({ unit_cost: null, line_cost: null });
    const moduleCatalog = await call('discover_costhub_tools', { query: '查询模块库', domains: 'project' });
    expect(moduleCatalog.text).toContain('query_modules');
    const moduleRead = await call('execute_costhub_tool', { toolId: 'query_modules', args: { project_code: 'DSH-ISO-1' } });
    expect(moduleRead).toMatchObject({ ok: true, status: 'succeeded' });
    expect(moduleRead.text).toContain('显示模块');
    expect(moduleRead.text).toContain('待补证据');
    await db.execute('UPDATE project_boms SET part_cost = ?, price_state = ? WHERE project_id = ?', [100, 'confirmed', 1]);
    expect((await getTrendProjectContext(1))[0]).toMatchObject({ unit_cost: 100, line_cost: 200 });
    const pricedModule = await call('execute_costhub_tool', { toolId: 'query_modules', args: { project_code: 'DSH-ISO-1' } });
    expect(pricedModule.text).toContain('¥200.00');

    const writeArgs = { action: 'create', project_code: 'DSH-ISO-1', title: '隔离库批准写入', content: '该记录必须来自真实 executeTool 与 SQLite。', category: '工作进展' };
    const approved = await call('execute_costhub_tool', { toolId: 'save_worklog', args: writeArgs });
    expect(bridge.requestApproval).toHaveBeenNthCalledWith(1, 'save_worklog', expect.stringContaining('DSH-ISO-1'), expect.any(AbortSignal),expect.objectContaining({after:expect.any(Object)}),expect.any(Object));
    expect(approved).toMatchObject({ ok: true, status: 'succeeded', result: { data: { writeStatus: 'succeeded', after: { title: '隔离库批准写入' } } } });
    expect(connection.prepare('SELECT COUNT(*) AS n FROM work_logs').get()?.n).toBe(1);

    const readback = await call('execute_costhub_tool', { toolId: 'query_worklog', args: { project: '隔离验证项目', days: 365 } });
    expect(readback).toMatchObject({ ok: true, status: 'succeeded' });
    expect(readback.text).toContain('隔离库批准写入');

    const denied = await call('execute_costhub_tool', { toolId: 'save_worklog', args: { ...writeArgs, title: '隔离库拒绝写入' } });
    expect(bridge.requestApproval).toHaveBeenNthCalledWith(2, 'save_worklog', expect.stringContaining('DSH-ISO-1'), expect.any(AbortSignal),expect.objectContaining({after:expect.any(Object)}),expect.any(Object));
    expect(denied).toMatchObject({ ok: false, status: 'denied' });
    expect(connection.prepare('SELECT COUNT(*) AS n FROM work_logs').get()?.n).toBe(1);
    expect(connection.prepare('SELECT COUNT(*) AS n FROM local_ai_action_ledger WHERE status = \'succeeded\'').get()?.n).toBe(1);
    expect(sqliteHarness.invoke.mock.calls.some(([command]) => command === 'sql_execute')).toBe(true);
  });
  it('reads competitor and supplier records, approves exact single-row writes, and blocks stale or denied changes', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'costhub-dsh-business-'));
    const dbPath = join(tempRoot, 'business.sqlite');
    connection = new DatabaseSync(dbPath);
    sqliteHarness.db = connection;
    sqliteHarness.url = `sqlite:${dbPath}`;
    setDataLocked(false);
    await getDb();

    const replies = new Map<string, Record<string, any>>();
    const approvals = [true, true, false];
    const bridge = {
      isActive: () => true,
      isInterrupted: () => false,
      requestApproval: vi.fn(async () => approvals.shift() === true),
      resolve: vi.fn(async (requestId: string, result: Record<string, any>) => { replies.set(requestId, result); return true; }),
      markInterrupted: vi.fn(),
      execute: executeAiPanelDshBusinessTool,
    };
    let next = 0;
    const call = async (toolId: string, args: Record<string, unknown>) => {
      const requestId = `dsh:business-e2e:${++next}`;
      await handleDshToolRequest({ runId: 'business-e2e', sessionId: 8802, requestId, toolId, args }, bridge);
      return replies.get(requestId)!;
    };

    const competitorCatalog = await call('discover_costhub_tools', { query: '新增竞品', domains: 'project' });
    expect(competitorCatalog.text).toContain('save_competitor');
    const supplierCatalog = await call('discover_costhub_tools', { query: '保存供应商档案', domains: 'tender' });
    expect(supplierCatalog.text).toContain('save_supplier_profile');

    const competitorArgs = { action: 'create', brand: '隔离品牌', model: 'C-27', market_price: 1299, bom_cost: 700 };
    const competitor = await call('execute_costhub_tool', { toolId: 'save_competitor', args: competitorArgs });
    expect(competitor).toMatchObject({ ok: true, status: 'succeeded', result: { data: { writeStatus: 'succeeded', after: { brand: '隔离品牌', model: 'C-27' } } } });
    expect(bridge.requestApproval).toHaveBeenNthCalledWith(1, 'save_competitor', expect.stringContaining('market_price：1299'), expect.any(AbortSignal),expect.objectContaining({after:expect.any(Object)}),expect.any(Object));
    const competitorRead = await call('execute_costhub_tool', { toolId: 'query_competitor_bom', args: { brand: '隔离品牌' } });
    expect(competitorRead.text).toContain('竞品 #1');
    expect(competitorRead.text).toContain('C-27');

    const supplierArgs = { action: 'create', supplier_name: '隔离供应商', category: '面板', contact: '张工' };
    const supplier = await call('execute_costhub_tool', { toolId: 'save_supplier_profile', args: supplierArgs });
    expect(supplier).toMatchObject({ ok: true, status: 'succeeded', result: { data: { writeStatus: 'succeeded', after: { supplier_name: '隔离供应商', contact: '张工' } } } });
    const supplierRead = await call('execute_costhub_tool', { toolId: 'query_supplier_profile', args: { supplier: '隔离供应商' } });
    expect(supplierRead.text).toContain('档案 #1 隔离供应商');
    expect(supplierRead.text).toContain('张工');

    const denied = await call('execute_costhub_tool', { toolId: 'save_competitor', args: { action: 'update', competitor_id: 1, market_price: 1399 } });
    expect(denied).toMatchObject({ ok: false, status: 'denied' });
    expect(connection.prepare('SELECT market_price FROM competitors WHERE id=1').get()?.market_price).toBe(1299);
    const missingPrice = await call('execute_costhub_tool', { toolId: 'save_competitor', args: { action: 'create', brand: '无价', model: 'N-1' } });
    expect(missingPrice).toMatchObject({ ok: false, status: 'rejected' });
    expect(bridge.requestApproval).toHaveBeenCalledTimes(3);

    const updateArgs = { action: 'update', supplier_name: '隔离供应商', contact: '李工' };
    const stale = await previewStructuredWrite('save_supplier_profile', updateArgs);
    await (await getDb()).execute('UPDATE supplier_profiles SET contact=? WHERE supplier_name=?', ['王工', '隔离供应商']);
    const staleResult = await executeTool('save_supplier_profile', updateArgs, { confirmed: true, actionId: 'stale-supplier', previewToken: stale.token });
    expect(staleResult.ok).toBe(false);
    expect(staleResult.text).toContain('已变化');
    expect(connection.prepare('SELECT contact FROM supplier_profiles WHERE id=1').get()?.contact).toBe('王工');
  });
});
