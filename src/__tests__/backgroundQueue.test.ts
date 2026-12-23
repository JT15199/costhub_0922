import { beforeEach, expect, it, vi } from 'vitest';

beforeEach(() => vi.resetModules());

it('serializes background work and yields to a foreground conversation', async () => {
  const { scheduleBackgroundAi, setForegroundAiActive } = await import('../ai/backgroundQueue');
  const events: string[] = [];
  let releaseFirst!: () => void;
  scheduleBackgroundAi('first', signal => new Promise<void>(resolve => {
    events.push('first');
    releaseFirst = resolve;
    signal.addEventListener('abort', () => { events.push('aborted'); resolve(); }, { once: true });
  }));
  scheduleBackgroundAi('second', async () => { events.push('old-second'); });
  scheduleBackgroundAi('second', async () => { events.push('second'); });
  expect(events).toEqual(['first']);
  setForegroundAiActive(true);
  await vi.waitFor(() => expect(events).toEqual(['first', 'aborted']));
  setForegroundAiActive(false);
  await vi.waitFor(() => expect(events).toEqual(['first', 'aborted', 'second']));
  releaseFirst();
});
