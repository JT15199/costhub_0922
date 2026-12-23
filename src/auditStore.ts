// AI 自主巡检发现存储（v2.3.19）
// 独立模块：自己确保 audit_findings 表存在（幂等），不依赖 db 拆分生成文件
import { getDb } from './db/core';

export interface AuditFinding {
  id?: number;
  type: string;        // rule_xxx / ai_xxx
  level: 'danger' | 'warn' | 'info';
  title: string;
  detail: string;
  objects: string;     // 涉及对象（JSON 数组字符串：项目代号/器件名等）
  suggestion?: string; // 建议/思路（AI 或规则给出，机会点导向）
  status: 'unread' | 'read' | 'dismissed';
  source: 'rule' | 'ai';
  created_at?: string;
}

async function ensureAuditTable() {
  const d = await getDb();
  try {
    await d.execute(`CREATE TABLE IF NOT EXISTS audit_findings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT DEFAULT '',
      level TEXT DEFAULT 'info',
      title TEXT NOT NULL,
      detail TEXT DEFAULT '',
      objects TEXT DEFAULT '',
      status TEXT DEFAULT 'unread',
      source TEXT DEFAULT 'rule',
      suggestion TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now','localtime'))
    )`);
  } catch { /* 已存在则忽略 */ }
    // 旧表补列（幂等）
    try { await d.execute("ALTER TABLE audit_findings ADD COLUMN suggestion TEXT DEFAULT ''"); } catch { /* 已有 */ }
}

export async function getAuditFindings(includeDismissed = false): Promise<AuditFinding[]> {
  await ensureAuditTable();
  return (await getDb()).select<AuditFinding[]>(
    includeDismissed ? 'SELECT * FROM audit_findings ORDER BY id DESC' : 'SELECT * FROM audit_findings WHERE status != ? ORDER BY id DESC',
    includeDismissed ? [] : ['dismissed']);
}

export async function getUnreadAuditCount(): Promise<number> {
  await ensureAuditTable();
  const r = await (await getDb()).select<{ c: number }[]>('SELECT COUNT(*) as c FROM audit_findings WHERE status = ?', ['unread']);
  return r[0]?.c || 0;
}

// 项目代号保留数字；只消除金额、比例等展示数字，避免 P1/P2 被合并。
export function normalizeFindingTitle(title: string): string {
  return String(title || '').normalize('NFKC')
    .replace(/[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*|\d+(?:\.\d+)?/gi, token => /^\d/.test(token) ? '' : token)
    .replace(/[¥￥%％·×xX()（）:：,，。.、+±\-[\]"'「」\s]/g, '').toLowerCase();
}

const scopePattern = /\b[a-z][a-z0-9_-]*\d[a-z0-9_-]*\b|\bpart:\d+\b/gi;
const findingScopes = (text: string) => [...new Set((text.normalize('NFKC').match(scopePattern) || []).map(code => code.toLowerCase()))].sort();

// ponytail: 复用标题规则覆盖常见换说法；实际误报增多时按业务类型固化问题键。
export function isDuplicateFinding(title: string, existing: { title: string; detail?: string; objects?: string }[], objects = ''): boolean {
  const normalized = normalizeFindingTitle(title.normalize('NFKC').replace(scopePattern, ''));
  if (normalized.length < 4) return false;
  const subject = findingScopes(title + ' ' + objects);
  for (const prior of existing) {
    const priorSubject = findingScopes(prior.title + ' ' + (prior.objects || ''));
    if (subject.length && priorSubject.length && !subject.some(code => priorSubject.includes(code))) continue;
    const other = normalizeFindingTitle(prior.title.normalize('NFKC').replace(scopePattern, ''));
    if (other.length < 4) continue;
    if (normalized === other || normalized.includes(other) || other.includes(normalized)) return true;
    for (let i = 0; other.length >= 6 && i + 4 <= other.length; i++) {
      if (normalized.includes(other.slice(i, i + 4))) return true;
    }
    for (const quoted of prior.title.match(/「([^」]+)」/g) || []) {
      const entity = quoted.slice(1, -1);
      // 同一模块可同时有价格和供应问题；仅提到模块名称不足以证明重复。
      if (entity.length >= 2 && title.includes(entity) && /价格|成本|均值|报价/.test(title) && /价格|成本|均值|报价/.test(prior.title)) return true;
    }
  }
  return false;
}

// 全量替换巡检结果：人工处理状态不被后台旧快照覆盖，忽略历史仍用于去重。
export async function replaceAuditFindings(findings: Omit<AuditFinding, 'id' | 'created_at'>[]): Promise<number> {
  await ensureAuditTable();
  const d = await getDb();
  // 陈旧已读自动归档（2026-08-18 用户反馈：反复是那几条）：已读超 7 天的发现不再长期挂着，自动隐藏
  try {
    await d.execute("UPDATE audit_findings SET status='dismissed' WHERE status='read' AND created_at < datetime('now','localtime','-7 days')");
  } catch { /* 忽略 */ }
  const old = await d.select<(AuditFinding & { id: number })[]>('SELECT * FROM audit_findings ORDER BY id');
  const stableKey = (f: any) => {
    const t = String(f.type || '');
    return t === 'ai_insight'
      ? t + '|' + JSON.stringify(findingScopes(f.title + ' ' + (f.objects || ''))) + '|' + normalizeFindingTitle(String(f.title || ''))
      : t + '|' + String(f.objects || '[]');
  };
  const newKeys = new Set(findings.map(stableKey));
  const handled = [...old.filter(f => f.status !== 'unread'), ...findings.filter(f => f.source === 'rule')];
  for (const o of old) {
    const redundant = o.source === 'ai' && o.status === 'unread' && isDuplicateFinding(o.title, handled, o.objects);
    if (redundant || (o.source !== 'ai' && !newKeys.has(stableKey(o)))) {
      await d.execute("UPDATE audit_findings SET status = 'dismissed' WHERE id = ? AND status = ?", [o.id, o.status]);
    }
  }
  // 同源但内容变化 → 更新 title/detail（状态保持，不打扰）
  for (const f of findings) {
    const match = old.find(o => stableKey(o) === stableKey(f));
    if (match && (match.title !== f.title || match.detail !== f.detail)) {
      await d.execute('UPDATE audit_findings SET title = ?, detail = ?, suggestion = ? WHERE id = ?',
        [f.title, f.detail, f.suggestion || '', match.id]);
    }
  }
  // 新增（稳定键不存在的）
  let added = 0;
  const known = [...old, ...findings.filter(f => f.source === 'rule')];
  const insertedKeys = new Set(old.map(stableKey));
  for (const f of findings) {
    if (insertedKeys.has(stableKey(f)) || (f.source === 'ai' && isDuplicateFinding(f.title, known, f.objects))) continue;
    await d.execute("INSERT INTO audit_findings (type, level, title, detail, objects, status, source, suggestion, created_at) VALUES (?,?,?,?,?,?,?,?,datetime('now','localtime'))",
      [f.type, f.level, f.title, f.detail, f.objects || '[]', f.status || 'unread', f.source || 'rule', f.suggestion || '']);
    added++;
    insertedKeys.add(stableKey(f));
    known.push(f);
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('costhub-audit-changed'));
    window.dispatchEvent(new Event('costhub-insights-changed'));
  }
  return added;
}

export async function markAuditRead(id: number) {
  await ensureAuditTable();
  await (await getDb()).execute('UPDATE audit_findings SET status = ? WHERE id = ?', ['read', id]);
}

export async function dismissAuditFinding(id: number) {
  await ensureAuditTable();
  await (await getDb()).execute('UPDATE audit_findings SET status = ? WHERE id = ?', ['dismissed', id]);
}

// 最近器件价格变动（驾驶舱"最近成本变动"汇总：用户自己输入的事实，不叫 AI）
export async function getRecentPartPriceChanges(limit = 8) {
  await ensureAuditTable();
  try {
    const rows = await (await getDb()).select<any[]>(
      `SELECT ph.id, ph.part_id, p.name, p.model, ph.old_cost, ph.new_cost, ph.changed_at
       FROM part_price_history ph JOIN parts p ON ph.part_id = p.id
       ORDER BY ph.changed_at DESC, ph.id DESC LIMIT ?`, [limit]);
    return rows;
  } catch { return []; }
}
