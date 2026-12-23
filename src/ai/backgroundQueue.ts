type BackgroundJob = (signal: AbortSignal) => Promise<void>;

// ponytail: 全局单队列适合单个 llama-server；多后端并行时再按服务端地址分队列。
const pending = new Map<string, BackgroundJob>();
let active: AbortController | null = null;
let draining = false;
let foreground = false;

async function drain() {
  if (draining || foreground) return;
  draining = true;
  try {
    while (!foreground && pending.size) {
      const [key, job] = pending.entries().next().value as [string, BackgroundJob];
      pending.delete(key);
      const controller = new AbortController();
      active = controller;
      try { await job(controller.signal); }
      catch (error) { if (!controller.signal.aborted) console.warn('后台 AI 任务失败:', key, error); }
      finally { if (active === controller) active = null; }
    }
  } finally {
    draining = false;
    if (!foreground && pending.size) void drain();
  }
}

export function scheduleBackgroundAi(key: string, job: BackgroundJob) {
  pending.set(key, job);
  void drain();
}

export function setForegroundAiActive(value: boolean) {
  foreground = value;
  if (value) active?.abort();
  else void drain();
}
