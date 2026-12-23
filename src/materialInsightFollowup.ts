import { getTrendSnapshots, getTrendSources, saveTrendSource, saveTrendSnapshot, saveTrendInsightDimensions, saveTrendKeyEvent, deleteTrendSnapshot, localNow } from './db';
import { createStructuredInsight, getSkill, getActiveSkills, BUILTIN_SKILLS, type AgentSearchResult } from './trendService';
import { parseMaterialInsightResult, safeHttpUrl } from './materialInsight';
import { mergeSearchSources } from './ai/sourceQuality';

/** Both follow-up entries save the same Skill format as an initial insight. */
export async function syncMaterialInsightFollowup(trendItemId: number, material: string, question: string, answer: string, research: AgentSearchResult) {
  const snapshots = (await getTrendSnapshots(trendItemId)).filter(snapshot => snapshot.source_type !== 'aggregated');
  const latest = snapshots[0];
  const batch = latest ? snapshots.filter(snapshot => snapshot.query_time === latest.query_time) : [];
  const previousSkills = [...new Set(batch.map(snapshot => snapshot.skill_used).filter(Boolean))].map(id => getSkill(id)).filter(Boolean);
  const skills = previousSkills.length ? previousSkills : getActiveSkills();
  if (!skills.length) skills.push(BUILTIN_SKILLS[0]);
  const sources = mergeSearchSources([], research.allSources.filter(source => Boolean(safeHttpUrl(source.url))));
  const followupContext = JSON.stringify({
    previous: batch.map(snapshot => ({ skill: snapshot.skill_used, direction: snapshot.direction, summary: String(snapshot.summary || '').slice(0, 700) })),
    question: question.slice(0, 3000), answer: answer.slice(0, 3000),
  });
  // Finish all model calls before inserting a new batch; a failed model leaves the old result intact.
  const results = [];
  for (const skill of skills) {
    results.push({ skill, structured: await createStructuredInsight(material, skill, sources, research.summary, {
      cloudOnly: true, followupContext, sourceQuality: research.sourceQuality,
      directEvidence: research.directEvidence, researchSkillId:research.researchSkillId, infoSufficiency: research.infoSufficiency,
    }) });
  }
  const existingSources = await getTrendSources(trendItemId);
  const sourceIds: number[] = [];
  for (const source of sources) {
    const existing = existingSources.find(item => item.source_url === source.url && item.source_title === source.title && item.excerpt === source.snippet);
    sourceIds.push(existing ? existing.id : await saveTrendSource({ trend_item_id: trendItemId, source_url: source.url, source_title: source.title, excerpt: source.snippet }));
  }
  const queryTime = `${localNow()}.${String(new Date().getMilliseconds()).padStart(3, '0')}`;
  const savedIds: number[] = [];
  try {
    for (const { skill, structured } of results) {
      const citedUrls = new Set([...(structured.dimensions || []), ...(structured.key_events || [])].map(item => safeHttpUrl(item.source_url)).filter(Boolean));
      const result = parseMaterialInsightResult(structured, { mode: 'direct', asOf: queryTime, rawText: structured.summary,
        evidenceIds: sources.flatMap((source, index) => citedUrls.has(safeHttpUrl(source.url)) ? [sourceIds[index]] : []),
      });
      const id = await saveTrendSnapshot({
        trend_item_id: trendItemId, query_time: queryTime, source_type: 'followup_update', skill_used: skill.id,
        direction: structured.trend_direction, confidence_level: structured.confidence_level, summary: structured.summary,
        suggested_action: structured.suggested_action, magnitude_min: structured.magnitude_min, magnitude_max: structured.magnitude_max,
        magnitude_reference: structured.magnitude_reference, result: { ...result, search_sources: sources, search_rounds:research.searchRounds },
      });
      if (!id) throw new Error('追问结论保存未返回快照 ID');
      savedIds.push(id);
      await saveTrendInsightDimensions(id, structured.dimensions || []);
      for (const event of structured.key_events || []) {
        if (event.event_description) await saveTrendKeyEvent({ ...event, trend_snapshot_id: id });
      }
    }
  } catch (error) {
    // Existing snapshots and their evidence stay untouched if this new batch fails.
    for (const id of savedIds) await deleteTrendSnapshot(id);
    throw error;
  }
  return savedIds;
}
