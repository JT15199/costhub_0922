export type InsightTab = 'diff' | 'analysis' | 'auto';
export function insightTab(value: unknown): InsightTab {
  if (value === 'advice' || value === 'audit') return 'diff'; // 旧入口回到报价差异，巡查已取消。
  return value === 'diff' || value === 'analysis' ? value : 'auto';
}

// Persist before navigation: Projects may not have mounted its event listener yet.
export function openInsightCenter(navigate: ((page: string) => void) | undefined, tab: InsightTab = 'auto', recordId?:number) {
  localStorage.setItem('costhub-open-insights-pending', tab);
  if(recordId && Number.isSafeInteger(recordId))localStorage.setItem('costhub-focus-insight',String(recordId));else localStorage.removeItem('costhub-focus-insight');
  navigate?.('projects');
  window.dispatchEvent(new CustomEvent('costhub-open-insights', { detail: recordId ? { tab, recordId } : { tab } }));
}

export function consumeInsightTab(event?: Event): InsightTab {
  const requested = (event as CustomEvent | undefined)?.detail?.tab ?? localStorage.getItem('costhub-open-insights-pending');
  localStorage.removeItem('costhub-open-insights-pending');
  return insightTab(requested);
}
