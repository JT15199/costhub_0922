import { executeTool } from '../../aiTools';
import type { ExecuteToolOptions } from '../../ai/contracts';

export async function executeAiPanelDshBusinessTool(toolId: string, args: Record<string, unknown>, options?: ExecuteToolOptions, progress?: { onProgress: (text: string) => void; onThought: (text: string) => void }) {
  if (toolId === 'insight_material_trend') {
    const { PUBLIC_TREND_QUESTION } = await import('../../trendService');
    const material = String(args.material_name || '').trim();
    if (!material) return { ok: false, failureKind: 'blocked' as const, text: '物料通用名不能为空；未联网。' };
    try {
      const { runDshMaterialInsight } = await import('../../ai/dshMaterialInsight');
      const research = await runDshMaterialInsight(
        material, String(args.category || ''), String(args.search_question || '').trim() || PUBLIC_TREND_QUESTION,
        progress?.onProgress, options?.networkTrace, { ...options?.approvalContext, signal: options?.signal }, progress?.onThought,
      );
      if (!research.allSources.length) return { ok: false, failureKind: 'failed' as const, text: '公开检索未返回可用来源；不能据此生成行情结论。' };
      const { prepareMaterialInsightSave } = await import('../../ai/materialInsightWrite');
      const save = await prepareMaterialInsightSave(material,String(args.category || ''),research,options?.signal);
      return { ok: true, text: JSON.stringify({
        ...save, trend_direction:research.trend_direction, confidence_level:research.confidence_level,
        suggested_action:research.suggested_action, status:'洞察完成，已准备保存；业务物料尚未写入',
        query: research.searchQuery, sourceQuality: research.sourceQuality, direct: research.directEvidence,
        summary: research.summary, confidence: research.confidence_level, infoSufficiency: research.infoSufficiency, searchRounds: research.searchRounds,
        sources: research.allSources.map(source => ({
          title: source.title, url: source.url, weak: Boolean(source.weak), publishedDate: source.publishedDate || '未知',
          snippet: String(source.snippet || '').slice(0, 200), pageContent: String(source.pageContent || '').slice(0, 300),
        })),
      }) };
    } catch (error) {
      const text = String((error as Error)?.message || error);
      return { ok: false, failureKind: text.includes('EGRESS_AUDIT_FINALIZE_UNKNOWN') ? 'unknown' as const
        : (error as Error)?.name === 'CloudApprovalError' ? 'cancelled' as const : 'blocked' as const, text };
    }
  }
  return executeTool(toolId, args, options);
}
