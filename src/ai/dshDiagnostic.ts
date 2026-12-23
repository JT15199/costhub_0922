import * as XLSX from 'xlsx';
import { normalizeLocalAiBaseUrl } from '../securityPolicy';
import { newSession, appendPiEvent } from '../aiPanelChat';
import { loadModelOptions, type LocalBackend } from '../localBackend';
import { createPiExecutionContext, copyPiAttachment } from './piExecution';
import { createPiNativeTool } from './piRuntime';
import { dshToolCatalog } from './dshToolCatalog';
import { runDshRuntimeTurn, cancelDshRuntime, resolveDshTool } from './dshRuntime';
import { handleDshToolRequest } from './dshToolBridge';

export interface DshDiagnosticStep { name: string; status: 'waiting' | 'running' | 'ok' | 'failed'; durationMs: number; detail: string; }
export interface DshDiagnosticReport { ok: boolean; cancelled: boolean; sessionId?: number; durationMs: number; steps: DshDiagnosticStep[]; path?: string; workspace?: string; error?: string; }
const sample = [['同料 A', 2, 1.255], ['同料 A', 2, 1.255], ['器件 B', 3, .955], ['零价件', 1, 0]];
const expected = sample.reduce((sum, row) => sum + Number(row[1]) * Number(row[2]), 0);
const allowed = ['read', 'analyze_spreadsheet', 'python', 'present_file'];
const close = (a: unknown, b: number) => typeof a === 'number' && Number.isFinite(a) && Math.abs(a - b) < 1e-12;

export async function runDshDiagnostic(connection: { backend: LocalBackend; baseUrl: string; model: string }, signal?: AbortSignal, onProgress?: (report: DshDiagnosticReport) => void): Promise<DshDiagnosticReport> {
  const started = performance.now(), runId = crypto.randomUUID(), controller = new AbortController();
  const report: DshDiagnosticReport = { ok: false, cancelled: false, durationMs: 0, steps: ['隔离文件环境', '本地模型与 DSH', '读取仿真 Excel', '程序计算与工具续答', '生成 Excel 并读回'].map(name => ({ name, status: 'waiting', durationMs: 0, detail: '' })) };
  const emit = () => { report.durationMs = Math.round(performance.now() - started); onProgress?.({ ...report, steps: report.steps.map(step => ({ ...step })) }); };
  const step = (index: number, status: DshDiagnosticStep['status'], detail = '', durationMs = 0) => { report.steps[index] = { ...report.steps[index], status, detail, durationMs }; emit(); };
  const abort = () => { controller.abort(); void cancelDshRuntime(runId).catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, 300_000);
  let audit = Promise.resolve(), auditFailure: unknown, toolFailure: unknown, calculated = false, read = false, outputPath = '';
  const pending = new Set<Promise<void>>();
  try {
    if (signal?.aborted) throw new Error('自检已取消');
    const baseUrl = normalizeLocalAiBaseUrl(connection.baseUrl);
    if (!connection.model.trim()) throw new Error('请先在本地模型连接中选择实际模型');
    step(0, 'running');
    const execution = await createPiExecutionContext(undefined, true);
    if (!execution.dependencies.python?.available) throw new Error('隔离文件环境缺少随包 Python；请检查当前 EXE 的运行环境，重新解压后重试');
    report.workspace = execution.workspace;
    const book = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([['名称', '数量', '单价'], ...sample]), '仿真 BOM');
    const sourceBase64 = XLSX.write(book, { type: 'base64', bookType: 'xlsx' });
    const path = await copyPiAttachment(execution, '仿真BOM.xlsx', sourceBase64, 'attachments-dsh-check');
    const sessionId = await newSession('DSH 仿真全链路自检'); report.sessionId = sessionId;
    const options = await loadModelOptions(connection.backend, baseUrl, connection.model);
    const prompt = `这是 CostHub DSH 全链路自检，只用任务目录中的仿真文件，不读取业务数据库，不联网。必须依次实际调用工具后完成：
1. read(path=${JSON.stringify(path)},sheet="仿真 BOM",offset=0,limit=10) 核对原行。
2. analyze_spreadsheet(action="calculate",source={path:${JSON.stringify(path)},sheet:"仿真 BOM",startRow:2,endRow:5,priceColumn:"C",quantityColumn:"B",keyColumns:["A"],basis:"CNY 未税，单台 BOM"})。收到真实工具回执后才继续，重复行和零价保留。
3. python 用随包 openpyxl 读取该原件，逐行用数量×单价计算，另存 dsh-check-result.xlsx。工作表名「自检结果」，A1:D1=名称、数量、单价、小计，2—5 行保留原来的全部四行，D6=各行小计合计，A6=合计；所有数字保存原始精度的数值，不要写公式或显示文本，不得改原件。
4. present_file(path="dsh-check-result.xlsx")，最后用一句话报告程序合计及已生成文件。不要只描述计划，不要创建子任务。`;
    await appendPiEvent(sessionId, `${runId}:diagnostic-input`, runId, 0, 'dsh_diagnostic_input', { prompt, sourceBase64 });
    step(0, 'ok', '独立任务目录；仅仿真数据', Math.round(performance.now() - started));
    step(1, 'running', '沿用当前地址、模型及输出／上下文设置');
    const requestAt = performance.now();
    const result = await runDshRuntimeTurn({ runId, sessionId, text: prompt, model: connection.model, baseUrl, resident: false,
      ...(options.maxTokens ? { maxTokens: options.maxTokens } : {}),
      ...(connection.backend !== 'llama.cpp' ? { localApi: { contextWindow: options.contextWindow, vision: options.vision } } : {}),
      toolCatalog: dshToolCatalog(execution).filter(tool => allowed.includes(tool.id)), initialTools: allowed,
    }, event => {
      audit = audit.then(() => appendPiEvent(sessionId, `${runId}:diagnostic:${event.seq}`, runId, event.seq, 'dsh_diagnostic_event', event).then(() => {})).catch(error => { auditFailure = error; abort(); });
      if (event.type === 'token' || event.type === 'thought' || event.type === 'tool_request') {
        if (report.steps[1].status === 'running') step(1, 'ok', 'DSH 已收到模型事件', Math.round(performance.now() - requestAt));
      }
      if (event.type !== 'tool_request') return;
      const task = handleDshToolRequest({ ...event, sessionId }, {
        directTools: true, allowedToolIds: allowed, signal: controller.signal,
        isActive: () => !controller.signal.aborted, isInterrupted: () => !!toolFailure,
        requestApproval: async () => false, markInterrupted: () => { toolFailure = new Error('自检触发了不允许的业务写入'); }, resolve: resolveDshTool,
        execute: async (toolId, args, executeOptions) => {
          if (!allowed.includes(toolId)) throw new Error('自检仅允许隔离任务文件工具');
          const index = toolId === 'read' ? 2 : toolId === 'analyze_spreadsheet' ? 3 : 4, toolAt = performance.now(),priorDuration=report.steps[index].durationMs;
          step(index, 'running', toolId,priorDuration);
          const tool = createPiNativeTool(execution, toolId); if (!tool) throw new Error(`${toolId} 未注册`);
          const value = await tool.execute(`diagnostic:${runId}:${toolId}`, args, executeOptions?.signal);
          const text = value.content.filter(item => item.type === 'text').map(item => (item as { text: string }).text).join('\n');
          if (toolId === 'read' && args.path === path) read = true;
          if (toolId === 'analyze_spreadsheet' && args.action === 'calculate') {
            const payload = JSON.parse(text);
            calculated = payload.current?.rowCount === 4 && close(payload.current?.total, expected);
            if (!calculated) throw new Error('程序计算未读到完整四行或精确合计不一致；请核对工具返回的原范围');
          }
          if (toolId === 'present_file') outputPath = String(args.path || '');
          step(index, 'ok', toolId === 'analyze_spreadsheet' ? `四行合计 ${expected}；由程序计算` : toolId, priorDuration+Math.round(performance.now() - toolAt));
          return { ok: true, text };
        },
      }).catch(error => { toolFailure = error; abort(); });
      pending.add(task); void task.finally(() => pending.delete(task));
    });
    await Promise.all([...pending]); await audit;
    if (auditFailure) throw new Error(`本地审计未保存：${String(auditFailure)}`);
    if (toolFailure) throw toolFailure;
    if (controller.signal.aborted || result.outcome === 'cancelled') throw new Error('自检已取消或超过五分钟；已完成步骤保留');
    if (result.outcome !== 'completed') throw new Error(result.errorMessage || `DSH ${result.outcome}，请检查模型服务日志和本地运行记录`);
    if (!read || !calculated) throw new Error('模型未实际完成原件读取、程序计算与工具续答；请检查当前模型的原生工具调用能力');
    if (outputPath !== 'dsh-check-result.xlsx') throw new Error('未收到预期 Excel 的真实交付回执；请检查文件生成步骤');
    const verificationAt=performance.now(),output = await execution.env.readBinaryFile(outputPath), original = await execution.env.readBinaryFile(path);
    if (!output.ok) throw output.error; if (!original.ok) throw original.error;
    // 比较原始字节；不能用重新打包后的 ZIP 字节判断是否被修改。
    const sourceBytes = Uint8Array.from(atob(sourceBase64), ch => ch.charCodeAt(0));
    if (original.value.length !== sourceBytes.length || original.value.some((value, index) => value !== sourceBytes[index])) throw new Error('仿真原件被修改，自检未通过');
    const generated = XLSX.read(output.value, { type: 'array', cellFormula: true }), sheet = generated.Sheets['自检结果'];
    if (!sheet || sample.some((row, index) => sheet[`A${index + 2}`]?.v !== row[0] || !close(sheet[`B${index + 2}`]?.v, Number(row[1])) || !close(sheet[`C${index + 2}`]?.v, Number(row[2])) || !close(sheet[`D${index + 2}`]?.v, Number(row[1]) * Number(row[2])) || !!sheet[`D${index + 2}`]?.f) || !close(sheet.D6?.v, expected) || !!sheet.D6?.f) throw new Error('Excel 逐行读回不一致：需保留全部重复行、零价、原始单价和程序小计');
    report.ok = true; report.path = outputPath; step(4, 'ok', '可编辑 Excel 逐项核验通过；原件未改动', report.steps[4].durationMs+Math.round(performance.now()-verificationAt));
  } catch (error) {
    report.cancelled = !!signal?.aborted; report.error = String((error as Error)?.message || error);
    const index = report.steps.findIndex(item => item.status === 'running');
    step(index < 0 ? report.steps.findIndex(item => item.status === 'waiting') < 0 ? 4 : report.steps.findIndex(item => item.status === 'waiting') : index, 'failed', report.error);
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); emit(); }
  return report;
}
