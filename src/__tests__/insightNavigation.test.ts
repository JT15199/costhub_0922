import { afterEach, expect, it, vi } from 'vitest';
import { consumeInsightTab, openInsightCenter } from '../insightNavigation';

afterEach(() => vi.unstubAllGlobals());

it('keeps analysis and quote tabs across lazy mount, and retired patrol links return to quotes', () => {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  });
  const target = new EventTarget();
  vi.stubGlobal('window', target);
  const navigate = vi.fn(() => expect(store.has('costhub-open-insights-pending')).toBe(true));
  openInsightCenter(navigate, 'analysis'); // Receiver is not mounted yet.
  expect(navigate).toHaveBeenCalledWith('projects');
  expect(consumeInsightTab()).toBe('analysis');
  expect(store.size).toBe(0);
  const received: string[] = [];
  target.addEventListener('costhub-open-insights', event => received.push(consumeInsightTab(event)));
  openInsightCenter(navigate, 'analysis');
  openInsightCenter(navigate, 'diff');
  openInsightCenter(navigate);
  expect(received).toEqual(['analysis', 'diff', 'auto']);
  store.set('costhub-open-insights-pending', 'audit');
  expect(consumeInsightTab()).toBe('diff');
  store.set('costhub-open-insights-pending', 'advice');
  expect(consumeInsightTab()).toBe('diff');
  expect(store.size).toBe(0);
});
