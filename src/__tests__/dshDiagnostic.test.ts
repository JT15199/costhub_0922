import { expect, it, vi } from 'vitest';
import * as XLSX from 'xlsx';
const state=vi.hoisted(()=>({mode:'success',files:new Map<string,Uint8Array>(),resolves:new Map<string,(value:unknown)=>void>(),audits:0,cancelled:0}));
vi.mock('../aiPanelChat',()=>({newSession:async()=>42,appendPiEvent:async()=>{state.audits++;if(state.mode==='audit')throw Error('audit rejected');}}));
vi.mock('../localBackend',()=>({loadModelOptions:async()=>({})}));
vi.mock('../ai/piExecution',()=>({createPiExecutionContext:async()=>({workspace:'isolated',dependencies:{python:{available:true}},env:{readBinaryFile:async(path:string)=>({ok:true,value:state.files.get(path)})}}),copyPiAttachment:async(_:unknown,name:string,base64:string,folder:string)=>{const path=folder+'/'+name;state.files.set(path,Uint8Array.from(atob(base64),ch=>ch.charCodeAt(0)));return path;}}));
vi.mock('../ai/dshToolCatalog',()=>({dshToolCatalog:()=>['read','analyze_spreadsheet','python','present_file','write_business_data'].map(id=>({id}))}));
vi.mock('../ai/dshToolBridge',()=>({handleDshToolRequest:async(request:any,options:any)=>{try{const value=await options.execute(request.toolId,request.args,{});await options.resolve(request.requestId,value);}catch(error){await options.resolve(request.requestId,{ok:false,text:String(error)});}}}));
vi.mock('../ai/dshRuntime',()=>({cancelDshRuntime:async()=>{state.cancelled++;return true;},resolveDshTool:async(id:string,value:unknown)=>{state.resolves.get(id)?.(value);return true;},runDshRuntimeTurn:async(request:any,onEvent:any)=>{
  expect(request.toolCatalog.map((tool:any)=>tool.id)).toEqual(['read','analyze_spreadsheet','python','present_file']);expect(request.projectId).toBeUndefined();
  if(state.mode==='skip')return {outcome:'completed',text:'Excel 已生成',elapsedMs:1};
  const steps=[['read',{path:'attachments-dsh-check/仿真BOM.xlsx'}],['analyze_spreadsheet',{action:'calculate'}],['python',{code:'synthetic'}],['present_file',{path:'dsh-check-result.xlsx'}]];
  for(const [seq,[toolId,args]]of steps.entries())await new Promise<void>(resolve=>{state.resolves.set(String(seq),()=>resolve());onEvent({type:'tool_request',runId:request.runId,sessionId:42,requestId:String(seq),toolId,args,seq});});
  return {outcome:'completed',text:'完成',elapsedMs:1};
}}));
vi.mock('../ai/piRuntime',()=>({createPiNativeTool:(_:unknown,name:string)=>({execute:async()=>{
  if(name==='python'){
    const original=XLSX.read(state.files.get('attachments-dsh-check/仿真BOM.xlsx'),{type:'array'}),input=XLSX.utils.sheet_to_json<any[]>(original.Sheets['仿真 BOM'],{header:1}).slice(1),rows=input.map(row=>[...row,Number(row[1])*Number(row[2])]);
    const book=XLSX.utils.book_new();XLSX.utils.book_append_sheet(book,XLSX.utils.aoa_to_sheet([['名称','数量','单价','小计'],...rows,['合计',null,null,rows.reduce((sum,row)=>sum+row[3],0)+(state.mode==='wrong'?1:0)]]),'自检结果');state.files.set('dsh-check-result.xlsx',new Uint8Array(XLSX.write(book,{type:'array',bookType:'xlsx'})));
    if(state.mode==='original')state.files.get('attachments-dsh-check/仿真BOM.xlsx')![0]^=1;
  }
  return {content:[{type:'text',text:name==='analyze_spreadsheet'?JSON.stringify({current:{rowCount:4,total:1.255*4+.955*3}}):'实际工具回执'}]};
}})}));
import { runDshDiagnostic } from '../ai/dshDiagnostic';

it('DSH 自检只认完整工具与精确 Excel 读回，拒绝空口完成、错误金额、原件篡改和审计失败',async()=>{
  for(const mode of ['success','skip','wrong','original','audit']){
    state.mode=mode;state.files.clear();state.resolves.clear();state.audits=0;
    const report=await runDshDiagnostic({backend:'openai-compatible',baseUrl:'http://127.0.0.1:8081',model:'fixture'});
    expect(report.ok,mode).toBe(mode==='success');expect(state.audits).toBeGreaterThan(0);
    if(mode==='success'){expect(report.steps.every(step=>step.status==='ok')).toBe(true);expect(report.path).toBe('dsh-check-result.xlsx');}
    else expect(report.error).toMatch(mode==='skip'?/未实际完成/:mode==='original'?/原件被修改/:mode==='audit'?/audit rejected/:/读回不一致/);
  }
  const controller=new AbortController();controller.abort();expect((await runDshDiagnostic({backend:'openai-compatible',baseUrl:'http://127.0.0.1:8081',model:'fixture'},controller.signal)).cancelled).toBe(true);
});
