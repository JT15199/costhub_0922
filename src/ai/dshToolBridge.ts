import { executeTool, getTool, getToolManifest, previewStructuredWrite, WRITE_TOOL_IDS } from '../aiTools';
import { logWriteAudit } from '../db/dataImport';
import { claimPiAction, getPiAction, preparePiAction, updatePiAction } from '../aiPanelChat';
import { clearApprovalBinding, setApprovalBinding } from '../cloudConfirm';
import { discoverTools, formatToolCatalog } from './toolSelection';
import { ANALYSIS_CHART_TYPES } from './analysisChart';
import { SUBAGENT_READ_TOOLS } from './subagentCapabilities';
import type { WritePreview } from './writePreview';
import { localImageParts } from '../localBackend';

export interface DshToolRequest {
  runId: string;
  sessionId: number;
  requestId: string;
  toolId: string;
  args: Record<string, unknown>;
}

type ToolResult = Awaited<ReturnType<typeof executeTool>> & { images?: { mimeType: string; data: string }[] };
const nativeTaskTools = new Set(['read', 'write', 'edit', 'search_files', 'present_file', 'result_read', 'analyze_spreadsheet', 'render_analysis_chart', 'list_skills', 'read_skill', 'search_history', 'read_evidence', 'python', 'node', 'powershell', 'load_workspace_dependencies']);
const MAX_DSH_TOOL_REPLY_BYTES = 40 * 1024;
export const DSH_TOOL_TIMEOUT_MS = 60_000;
const DSH_HUMAN_TOOL_TIMEOUT_MS = 9 * 60_000;
const inFlight = new Set<string>();
const stableJson = (value: any): string => JSON.stringify(value, (_key, nested) => nested && typeof nested === 'object' && !Array.isArray(nested)
  ? Object.fromEntries(Object.keys(nested).sort().map(key => [key, nested[key]]))
  : nested);

export async function makeDshBusinessActionId(sessionId: number, toolId: string, args: Record<string, unknown>) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(stableJson(args)));
  const suffix = [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `dsh:${sessionId}:${toolId}:${suffix}`;
}

export function formatDshWritePreview(toolId: string, args: Record<string, unknown>) {
  const parts: string[] = [];
  for (const key of ['project_code', 'brand', 'model', 'product', 'file_name', 'material']) {
    if (args[key]) parts.push(`${key}=${String(args[key]).slice(0, 40)}`);
  }
  const rows = args.items ?? args.rows;
  if (Array.isArray(rows)) parts.push(`${rows.length} 条数据`);
  if (Array.isArray(args.sheets)) parts.push(`${args.sheets.length} 个工作表`);
  const fileOutput = toolId === 'write_excel' || toolId === 'generate_report';
  return `${getTool(toolId)?.name || toolId}${parts.length ? `（${parts.join('，')}）` : ''}——${fileOutput ? '将在 AI 工作文件夹生成文件，同名文件另存为新文件' : '将写入 CostHub 业务数据'}，请核对完整参数后确认。\n\n完整写入预览：\n${JSON.stringify(args, null, 2)}`;
}

export const DSH_TASK_TOOL_DESCRIPTIONS = [
    'read｜读取任务文件，视觉模型可读取 PNG/JPEG/WebP/GIF 原图；看不清的金额不得猜测。路径限制在当前 CostHub 隔离任务目录；不允许 Shell、网络或数据库访问。参数：path:string, sheet?:string, offset?:integer, limit?:integer, charOffset?:integer。',
    'search_files｜在任务目录内按相对路径 glob 或字面文本搜索；跳过 .skills 与符号链接，最多遍历 500 项/8 层、读取 2 MiB 文本并返回 40 条。参数：pattern?:string, query?:string, maxResults?:integer；pattern 或 query 至少一个。',
    'present_file｜把任务目录中的 xlsx/xls/csv/txt/md/json/pdf/docx/pptx 文件显示为 AiPanel 交付卡片，用户可打开或定位；不执行文件。参数：path:string。',
    'write｜创建或覆盖任务目录内文本文件，不写 CostHub 业务库。覆盖前先读取并核对目标。参数：path:string, content:string。',
    'edit｜按唯一原文片段修改任务目录内文件，不写 CostHub 业务库。参数：path:string, edits:[{oldText:string,newText:string}]。',
    'result_read｜读取任务目录中的大结果文件，限本会话。参数：resultId:string, offset?:integer, limit?:integer, query?:string。关键词查询同样分页；保持 query 不变，使用返回的 nextOffset 继续，null 才是结束。',
    'analyze_spreadsheet｜本地 Excel/CSV 结构/范围读取、筛选分组统计和金额核对。action=inspect|read|aggregate|calculate；inspect(path,sheet?) 返回原稿sha256；read(path,sheet,range,offset?,limit?,filters?) 返回值/公式；aggregate(path,sheet,range,filters?,groupBy?,metrics:[{column,operation:sum|mean|min|max|count,name?}])，filters=[{column,op:eq|contains|gt|gte|lt|lte,value}]；calculate(source={path,sheet,startRow,endRow,priceColumn,quantityColumn,keyColumns,groupColumn?,subtotalColumn?,basis},reference?) 做数量×单价对比。不执行公式、不信任缓存，未知不补零。改原表调用 write_excel(edit_source={file_name,sha256,patches:[{sheet,range,values}]}): 数字/文字/布尔/null或{formula:安全本地公式}，另存副本并保留原格式与其他sheet；公式须Excel重算，不能把生成公式当核实金额。不写业务库、不联网。',
    `render_analysis_chart｜用已观察数据生成交互图和完整 SVG；支持 ${ANALYSIS_CHART_TYPES.join('|')}。先 list_skills/read_skill(name=analysis-charts) 读取选图与高级格式。参数 spec:string，JSON {title,takeaway,type,unit,source,basis,labels,series:[{name,values}]}；散点/气泡用数值元组和 axes，雷达需 maxima，箱线传原始样本。程序核对瀑布总额、计算累计占比和分位数；不得编数字/缺价补零，无需 Shell/外发/写业务库。`,
    'list_skills｜列出 CostHub 随包的只读 Skills。不会加载外部或动态插件。参数：无。',
    'read_skill｜读取一个随包 Skill 的完整说明。参数：name:string（必须来自 list_skills）。',
    'search_history｜搜索当前对话的原始消息、工具回执与事件；用于压缩后找回依据，不搜索其他会话。参数：query:string（字面关键词）, limit?:integer（1—20）。',
    'read_evidence｜读取 search_history 返回的 reference 原始依据，限当前对话；不要把摘要当精确财务依据。参数：reference:string。',
    'load_workspace_dependencies｜返回随包 Python、Node、Office 库与转换引擎的实际路径和状态。参数：无。',
    'python｜在本会话隔离任务目录运行 Python 分析或创建 Office 副本；无联网和业务库访问能力，上传原稿和证据只读。参数：code:string, timeout?:number。',
    'node｜在同一隔离环境执行 Node 脚本，包括随包 Office 重算、渲染与 PDF 转换。参数：code:string, timeout?:number。',
    'powershell｜在同一隔离环境执行本地文件操作，不能借此绕过数据库写入和外发边界。参数：command:string, timeout?:number。',
    'skill｜DSH 原生按需加载七个 Office 技能：路由、Excel、PPT、Word、渲染、重算和导出 PDF。参数：name:string。',
  ];

function dshDiscoveryCatalog(query: string, domains: string, allowedToolIds?: readonly string[], directTools = false) {
  const found = discoverTools(query, domains).filter(tool => !allowedToolIds || allowedToolIds.includes(tool.id)).slice(0, 8);
  const files = /file|excel|xlsx|python|node|powershell|office|ppt|word|pdf|脚本|分析|统计|表格|文件|附件|导出|生成|技能|skill|图表/i.test(`${query} ${domains}`);
  const native = directTools ? [...nativeTaskTools].filter(id => (!allowedToolIds || allowedToolIds.includes(id)) && (query.includes(id) || files && !['search_history', 'read_evidence'].includes(id))) : [];
  return { text: directTools
    ? [...found.map(tool => `mcp__costhub__${tool.id}｜${tool.name}｜${tool.desc}`), ...native.map(id => `mcp__costhub__${id}｜任务文件工具，按其参数 schema 调用`)].join('\n') || '没有匹配工具，请换一个任务关键词。'
    : formatToolCatalog(found, true), ids: [...new Set([...found.map(tool => tool.id), ...native])] };
}

export async function handleDshToolRequest(
  request: DshToolRequest,
  options: {
    isActive: () => boolean;
    isInterrupted: () => boolean;
    requestApproval: (toolId: string, summary: string, signal?: AbortSignal, preview?:WritePreview, args?:Record<string,unknown>) => Promise<boolean | 'bound_project'>;
    resolve: (requestId: string, result: Record<string, unknown>) => Promise<boolean>;
    markInterrupted: () => void;
    execute?: (toolId: string, args: Record<string, unknown>, executeOptions: Parameters<typeof executeTool>[2]) => Promise<ToolResult>;
    onChart?: (artifact: unknown) => void;
    storeResult?: (toolId: string, result: Record<string, unknown>, signal?: AbortSignal) => Promise<{ id: string; fullContentPath: string }>;
    signal?: AbortSignal;
    timeoutMs?: number;
    allowedToolIds?: readonly string[];
    directTools?: boolean;
  },
) {
  const controller = new AbortController();
  let timedOut = false;
  const toolId = request.toolId === 'execute_costhub_tool' ? String(request.args.toolId || '') : '';
  const isWrite = WRITE_TOOL_IDS.includes(toolId);
  const sideEffect = isWrite || getToolManifest(toolId)?.kind === 'cloud';
  const taskTimeout = ['python', 'node', 'powershell'].includes(toolId)
    ? Math.min(600, Math.max(1, Math.ceil(Number((request.args.args as Record<string, unknown>)?.timeout) || 120))) * 1000 + 5000
    : DSH_TOOL_TIMEOUT_MS;
  const timeout = options.timeoutMs ?? (isWrite || ['insight_material_trend', 'ask_user'].includes(toolId)
    ? DSH_HUMAN_TOOL_TIMEOUT_MS : toolId === 'delegate_readonly_task' ? 195_000 : taskTimeout);
  const deadline = Date.now() + timeout;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writePhase: 'preview' | 'approval' | 'submit' = 'preview';
  const resetTimeout = (budget: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => { timedOut = true; controller.abort('dsh_tool_timeout'); }, Math.min(budget, deadline - Date.now()));
  };
  const stopText = () => !timedOut ? '本轮已取消；CostHub 工具已停止。'
    : !isWrite ? 'CostHub 工具桥等待超时；已发送取消信号。'
      : writePhase === 'approval' ? '等待本次变更确认超时；未写入数据。请重新提交后核对确认卡。'
        : writePhase === 'submit' ? '确认后的写入准备超时；未开始写入。请等当前数据操作结束后重试。'
          : '生成写入预览超时；未开始写入。请等当前数据操作结束后重新生成预览。';
  const abortFromRun = () => controller.abort('run_cancelled');
  if (options.signal?.aborted) abortFromRun();
  else options.signal?.addEventListener('abort', abortFromRun, { once: true });
  resetTimeout(isWrite ? DSH_TOOL_TIMEOUT_MS : timeout);
  const signal = controller.signal;
  let replyStarted = false;
  let executorStarted = false;
  let activeActionId: string | undefined;
  const resolveOnce = async (requestId: string, result: Record<string, unknown>) => {
    if (replyStarted) return false;
    if (signal.aborted && result.ok === true) {
      const uncertain = executorStarted && sideEffect;
      const status = uncertain ? 'unknown' : timedOut ? 'timeout' : 'cancelled';
      const stopped = {
        ...result,
        ok: false,
        status,
        text: uncertain ? '取消或超时发生在写入/云请求执行期间；结果需核对，禁止自动重放。' : stopText(),
      };
      if (activeActionId) void updatePiAction(activeActionId, uncertain ? 'unknown' : 'cancelled', stopped).catch(() => {});
      if (uncertain) options.markInterrupted();
      result = stopped;
    }
    replyStarted = true;
    try { return await options.resolve(requestId, result); } catch { return false; }
  };
  const requestApproval = (toolId: string, summary: string, _signal?:AbortSignal, preview?:WritePreview, args?:Record<string,unknown>) => new Promise<boolean | 'bound_project'>(resolve => {
    let settled = false;
    const finish = (approved: boolean | 'bound_project') => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abortApproval);
      if (!signal.aborted) {
        writePhase = 'submit';
        resetTimeout(DSH_TOOL_TIMEOUT_MS);
      }
      resolve(approved);
    };
    const abortApproval = () => finish(false);
    signal.addEventListener('abort', abortApproval, { once: true });
    if (signal.aborted) abortApproval();
    else {
      writePhase = 'approval';
      resetTimeout(DSH_HUMAN_TOOL_TIMEOUT_MS - DSH_TOOL_TIMEOUT_MS);
      void options.requestApproval(toolId, summary, signal, preview, args).then(finish, () => finish(false));
    }
  });
  const requestOptions = {
    ...options,
    resolve: resolveOnce,
    signal,
    isActive: () => options.isActive() && !signal.aborted,
    requestApproval,
  };
  let abortListener!: () => void;
  const aborted = new Promise<boolean>(resolve => {
    abortListener = () => resolve(true);
    signal.addEventListener('abort', abortListener, { once: true });
    if (signal.aborted) abortListener();
  });
  try {
    const work = handleDshToolRequestCore(request, requestOptions, () => timedOut, stopText, () => { executorStarted = true; }, actionId => { activeActionId = actionId; });
    const stoppedEarly = await Promise.race([work.then(() => false), aborted]);
    if (stoppedEarly && !replyStarted) {
      const uncertain = executorStarted && sideEffect;
      if (uncertain) options.markInterrupted();
      const stopped = {
        ok: false,
        status: uncertain ? 'unknown' : timedOut ? 'timeout' : 'cancelled',
        text: uncertain ? '取消或超时发生在写入/云请求执行期间；结果需核对，禁止自动重放。' : stopText(),
        result: null,
        evidence: [],
      };
      if (activeActionId) void updatePiAction(activeActionId, uncertain ? 'unknown' : 'cancelled', stopped).catch(() => {});
      await resolveOnce(request.requestId, stopped);
    }
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abortFromRun);
    signal.removeEventListener('abort', abortListener);
  }
}

async function handleDshToolRequestCore(
  request: DshToolRequest,
  options: Parameters<typeof handleDshToolRequest>[1],
  timedOut: () => boolean,
  stopText: () => string,
  onExecuteStarted: () => void,
  onActionId: (actionId: string) => void,
) {
  const readOnly = request.toolId === 'discover_costhub_readonly_tools' || request.toolId === 'execute_costhub_readonly_tool';
  if (readOnly) {
    options = { ...options, allowedToolIds: SUBAGENT_READ_TOOLS.filter(id => !options.allowedToolIds || options.allowedToolIds.includes(id)) };
    request = { ...request, toolId: request.toolId === 'discover_costhub_readonly_tools' ? 'discover_costhub_tools' : 'execute_costhub_tool' };
  }
  const actualToolId = request.toolId === 'execute_costhub_tool' ? String(request.args.toolId || '') : '';
  const reply = async (result: Record<string, unknown>) => {
    try {
      const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
      if (result.images !== undefined) {
        const images = result.images as ToolResult['images'];
        try {
          if (actualToolId !== 'read' || result.ok !== true || result.status !== 'succeeded' || !Array.isArray(images)) throw new Error('图片只允许来自成功的本地 read 工具');
          localImageParts(images.map(image=>`data:${image.mimeType};base64,${image.data}`));
          if (bytes({ ...result, images:undefined }) > MAX_DSH_TOOL_REPLY_BYTES) throw new Error('图片读取的文字回执超过上限');
        }catch(error){return await options.resolve(request.requestId,{ok:false,status:'rejected',text:`图片回执未交付：${String(error)}`,result:null,evidence:[]});}
        return await options.resolve(request.requestId, result);
      }
      if (bytes(result) <= MAX_DSH_TOOL_REPLY_BYTES) return await options.resolve(request.requestId, result);
      if (result.ok === true && result.status === 'succeeded' && options.storeResult
        && (getToolManifest(actualToolId)?.kind === 'read' || ['analyze_spreadsheet', 'read_evidence', 'search_history'].includes(actualToolId))) {
        try {
          const stored = await options.storeResult(actualToolId, result, options.signal);
          return await options.resolve(request.requestId, {
            ok: true, status: 'succeeded',
            text: `完整结果已保存到本地，未重新执行查询。用 result_read 读取 ${stored.id}，按 offset/limit 分页或 query 查找；不得猜测省略的数据。`,
            result: { ok: true, summary: '完整本地结果已保留', data: { resultId: stored.id, fullContentPath: stored.fullContentPath, truncated: true }, evidence: [], warnings: [], freshness: '本机原始工具回执' }, evidence: [],
          });
        } catch (error) {
          return await options.resolve(request.requestId, { ok: false, status: 'failed', text: `完整结果本地保存失败：${String((error as Error)?.message || error).slice(0, 300)}；请检查任务目录权限和空间，或缩小分页。`, result: null, evidence: [] });
        }
      }
      const original = result.result && typeof result.result === 'object' ? result.result as Record<string, any> : null;
      const originalData = original?.data && typeof original.data === 'object' ? original.data as Record<string, unknown> : {};
      const compactData = Object.fromEntries(['writeStatus', 'actionId', 'id', 'file'].filter(key => key in originalData).map(key => [key, originalData[key]]));
      const committed = result.status === 'succeeded' && ['write', 'cloud'].includes(String(getToolManifest(actualToolId)?.kind || ''));
      const compact: Record<string, unknown> = {
        ok: committed,
        status: committed ? 'succeeded' : 'too_large',
        text: `${String(result.text || '').slice(0, 2000)}\n${committed ? '详细回执已压缩；CostHub 动作记录保留完整结果。' : '结果超过桥接上限；请缩小查询范围或分页重试。'}`,
        result: committed ? { ok: true, summary: String(original?.summary || result.text || '').slice(0, 1000), data: compactData, evidence: [] } : null,
        evidence: Array.isArray(result.evidence) ? result.evidence.slice(0, 8) : [],
      };
      if (bytes(compact) > MAX_DSH_TOOL_REPLY_BYTES) return await options.resolve(request.requestId, { ok: false, status: committed ? 'unknown' : 'too_large', text: 'CostHub 工具回执超过桥接上限；未传送完整结果，请核对动作记录或使用更小分页。', result: null, evidence: [] });
      return await options.resolve(request.requestId, compact);
    } catch { return false; }
  };
  const fail = (text: string, status = 'rejected') => ({ ok: false, status, text, result: null, evidence: [] });
  const abortedReply = () => fail(stopText(), timedOut() ? 'timeout' : 'cancelled');
  if (options.signal?.aborted) { await reply(abortedReply()); return; }
  if (request.toolId === 'discover_costhub_tools') {
    const query = String(request.args.query || '').slice(0, 300);
    const domains = String(request.args.domains || '').slice(0, 160);
    const catalog = dshDiscoveryCatalog(query, domains, options.allowedToolIds, options.directTools);
    await reply({ ok: true, status: 'succeeded', text: catalog.text, result: { tools: catalog.ids }, evidence: [] });
    return;
  }
  if (request.toolId !== 'execute_costhub_tool') {
    await reply(fail('未知 DSH CostHub 入口；未执行任何业务操作。'));
    return;
  }

  const toolId = String(request.args.toolId || '');
  if (options.allowedToolIds && !options.allowedToolIds.includes(toolId)) {
    await reply(fail(`当前 DSH 任务未授权工具「${toolId}」；未执行。`));
    return;
  }
  const rawArgs = request.args.args;
  const manifest = getToolManifest(toolId);
  if ((!manifest && !nativeTaskTools.has(toolId)) || !rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    await reply(fail(`未知或不可用的 CostHub 工具「${toolId}」；未执行。`));
    return;
  }
  const args = rawArgs as Record<string, unknown>;
  if (!options.isActive()) {
    await reply(abortedReply());
    return;
  }
  const isWrite = WRITE_TOOL_IDS.includes(toolId as typeof WRITE_TOOL_IDS[number]);
  const isCloudAction = manifest?.kind === 'cloud';
  if ((isWrite || isCloudAction) && options.isInterrupted()) {
    await reply(fail('上次写入或外部请求结果尚未核实，已禁止自动重放。请核对状态后新建任务。', 'unknown'));
    return;
  }

  let identity = args;
  if (toolId==='write_business_data' && (args.sheet_rows || Array.isArray(args.organize_files))) {
    try {
      const {sheetSource}=await import('./sheetOperations');
      if(Array.isArray(args.organize_files)){
        if(args.organize_files.length>12)throw Error('请分批整理，每批最多 12 份');
        const hashes=[];
        for(const file of args.organize_files)hashes.push((await sheetSource(file)).hash);
        identity={args,hashes};
      }else identity={args,hash:(await sheetSource((args.sheet_rows as {file:string}).file)).hash};
    } catch(error) {
      await reply(fail('无法核对 Excel 原件，未写入。'+String((error as Error).message).slice(0,200)));
      return;
    }
  }
  const requestKey = isWrite || isCloudAction
    ? await makeDshBusinessActionId(request.sessionId, toolId,
      toolId==='write_excel' && args.quote_analysis && (args.quote_analysis as {collect?:boolean}).collect!==true
        ? {args,runId:request.runId} : identity)
    : '';
  if (requestKey && inFlight.has(requestKey)) {
    await reply(fail('相同写入请求正在处理中；为避免重复执行，本次未再次启动。', 'duplicate'));
    return;
  }
  if (requestKey) inFlight.add(requestKey);
  let actionId = requestKey;
  try {
    if (actionId) {
      let previous = await getPiAction(actionId);
      // A fresh user turn may ask again after declining. Keep the original decision and
      // follow the same retry chain so a completed or unresolved retry is never replayed.
      while (isWrite && previous?.status==='cancelled' && previous.result_json===JSON.stringify('user_denied')
          && previous.run_id && previous.run_id!==request.runId && previous.tool_id===toolId && previous.args_json===JSON.stringify(args)) {
        actionId = await makeDshBusinessActionId(request.sessionId,toolId,{retryOf:actionId});
        previous = await getPiAction(actionId);
      }
      if (previous) {
        let priorArgs: unknown;
        try { priorArgs = JSON.parse(previous.args_json || '{}'); } catch { priorArgs = null; }
        if (previous.tool_id !== toolId || stableJson(priorArgs) !== stableJson(args)) {
          options.markInterrupted();
          await reply(fail('已记录动作与本次工具参数不一致；已阻止写入，请人工核对。', 'unknown'));
          return;
        }
        if (previous.status === 'succeeded') {
          try { await reply(JSON.parse(previous.result_json || '{}')); }
          catch { options.markInterrupted(); await reply(fail('已完成动作的回执损坏，请先核对实际结果。', 'unknown')); }
          return;
        }
        if (!['failed', 'cancelled'].includes(previous.status)) {
          options.markInterrupted();
          await reply(fail('该动作存在未核实状态，禁止自动重放；请人工核对。', 'unknown'));
          return;
        }
        await reply(fail('该动作已结束；为避免重复写入，本次没有重试。', previous.status));
        return;
      }
      await preparePiAction(actionId, request.sessionId, request.runId, toolId, args);
      onActionId(actionId);
    }

    let previewToken: string | undefined;
    let writePreview: WritePreview | undefined;
    if (isWrite) {
      let summary = formatDshWritePreview(toolId, args as Record<string, unknown>);
      if (isWrite) {
        try {
          const preview = await previewStructuredWrite(toolId, args as Record<string, unknown>);
          summary = preview.summary;
          previewToken = preview.token;
          writePreview = preview;
        } catch (error) {
          const text = `无法安全预览本次写入：${String((error as Error)?.message || error).slice(0, 300)}；未修改数据。`;
          if (actionId) await updatePiAction(actionId, 'failed', { text });
          await reply(fail(text));
          return;
        }
      }
      if (!options.isActive()) {
        if (actionId) await updatePiAction(actionId, 'cancelled', 'run_ended_before_approval');
        await reply(abortedReply());
        return;
      }
      const approval = await options.requestApproval(toolId, summary, options.signal, writePreview, args);
      if (approval !== true) {
        if (actionId) await updatePiAction(actionId, 'cancelled', options.signal?.aborted ? 'run_ended_during_approval' : 'user_denied');
        await reply(options.signal?.aborted ? abortedReply() : fail(approval === 'bound_project'
          ? '用户选择改用本对话绑定项目。旧预览已取消。按会话项目 ID 重新查询目标与原行，重新提交预览；不得复用其他项目的记录 ID。'
          : '用户未批准本次写入；未修改数据。', 'denied'));
        return;
      }
      if (!options.isActive()) {
        if (actionId) await updatePiAction(actionId, 'cancelled', 'run_ended_after_approval');
        await reply(abortedReply());
        return;
      }
    }
    if (!options.isActive()) {
      if (actionId) await updatePiAction(actionId, 'cancelled', 'run_ended_before_claim');
      await reply(abortedReply());
      return;
    }
    if (actionId && !await claimPiAction(actionId)) {
      options.markInterrupted();
      await reply(fail('该动作无法原子领取，已禁止重试；请人工核对实际数据。', 'unknown'));
      return;
    }
    if (!options.isActive()) {
      if (actionId) await updatePiAction(actionId, 'cancelled', 'run_ended_before_execution');
      await reply(abortedReply());
      return;
    }

    const approvalContext = {
      sessionId: String(request.sessionId), runId: request.runId,
      messageId: `${request.runId}:${request.requestId}`, requestId: request.requestId,
      payloadVersion: 1, sourceType: 'tool_request' as const,
    };
    let result: ToolResult;
    try {
      setApprovalBinding(approvalContext);
      onExecuteStarted();
      result = await (options.execute || executeTool)(toolId, args, {
        confirmed: isWrite, actionId: actionId || undefined, previewToken,
        signal: options.signal, approvalContext,
      });
    } catch (error) {
      const unknown = isWrite || isCloudAction;
      const text = `${unknown ? '工具执行结果未知' : '读取失败，未执行业务写入'}：${String((error as Error)?.message || error).slice(0, 300)}`;
      if (actionId) await updatePiAction(actionId, 'unknown', { error: text });
      if (unknown) options.markInterrupted();
      await reply(fail(text, unknown ? 'unknown' : 'failed'));
      return;
    } finally { clearApprovalBinding(); }

    const artifact = (result.result as any)?.data?.artifact;
    if (artifact) options.onChart?.(artifact);
    // Legacy business JSON must survive the native UI's short text preview.
    if (!result.result) {
      try {
        const data: unknown = JSON.parse(result.text);
        if (data && typeof data === 'object') result.result = { ok: result.ok, summary: result.text, data, evidence: [], warnings: [], freshness: '本机工具回执' };
      } catch { /* Plain text remains a normal tool receipt. */ }
    }
    let auditWritten = true;
    if (isWrite) {
      try {
        auditWritten = await logWriteAudit(toolId, JSON.stringify({ actionId, args }), result.text, '', {
          source: 'dsh_ai_panel', actor: 'local_user', actionId,
          before: (result.result?.data as any)?.before ?? undefined,
          after: (result.result?.data as any)?.after ?? undefined,
        });
      } catch { auditWritten = false; }
    }
    const failureKind = (result as any).failureKind as 'cancelled' | 'blocked' | 'failed' | 'unknown' | undefined;
    const safeStop = !result.ok && (failureKind === 'cancelled' || failureKind === 'blocked');
    const unknown = (result.result?.data as any)?.writeStatus === 'unknown'
      || failureKind === 'unknown'
      || ((isWrite || isCloudAction) && !safeStop && (!result.ok || (isWrite && !auditWritten)))
      || (options.signal?.aborted && (isWrite || isCloudAction) && result.ok);
    const status = unknown ? 'unknown'
      : options.signal?.aborted ? (timedOut() ? 'timeout' : 'cancelled')
        : result.ok ? 'succeeded'
          : failureKind === 'cancelled' ? 'cancelled'
            : failureKind === 'blocked' ? 'rejected' : 'failed';
    const response = {
      ok: result.ok && !unknown && !options.signal?.aborted,
      status,
      text: unknown && result.ok && isWrite && !auditWritten ? '写入已完成但审计未成功；请核对业务数据和审计记录。'
        : options.signal?.aborted && result.ok ? '工具完成信号与本轮取消/超时同时到达；本次未按成功返回。' : result.text,
      // Keep the complete chart in chat history; avoid returning raw samples twice to the model.
      result: toolId === 'render_analysis_chart' && artifact && result.result ? { ...result.result, data: { path: artifact.path, title: artifact.chart?.title, type: artifact.chart?.type } } : result.result ?? null,
      evidence: result.result?.evidence ?? [],
      ...(result.images?.length && toolId === 'read' && status === 'succeeded' ? { images: result.images } : {}),
    };
    if (actionId) {
      await updatePiAction(actionId, (status === 'rejected' ? 'failed' : status === 'timeout' ? 'cancelled' : status) as 'failed' | 'cancelled' | 'succeeded' | 'unknown', response);
      if (unknown) options.markInterrupted();
    }
    // The saved, audited result survives loss of the model-facing receipt. A retry
    // with the same action identity reads that result without replaying the write.
    await reply(response);
  } finally {
    if (requestKey) inFlight.delete(requestKey);
  }
}
