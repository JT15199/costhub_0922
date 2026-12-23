import { getProjects } from '../db';

export interface ProjectMatch {
  project: any;
  score: number;
  reason: string;
}

export function normalizeEntity(value: unknown): string {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[\s\u3000\-_\/\\.,，。:：()（）\[\]【】]/g, '');
}

export async function resolveProject(input: string): Promise<{ selected: any | null; candidates: ProjectMatch[] }> {
  const query = normalizeEntity(input);
  const projects = (await getProjects('', '', '')).filter((project: any) => !project.is_deleted);
  if (!query) return { selected: null, candidates: [] };
  const literal = (value: unknown) => String(value ?? '').normalize('NFKC').trim().toLowerCase();
  const raw = literal(input);
  // Exact codes win over names and punctuation folding; duplicated identities never select the first row.
  const exactMatches = [
    projects.filter(project => literal(project.code) === raw),
    projects.filter(project => literal(project.name) === raw),
    projects.filter(project => [`${project.code} · ${project.name}`, `${project.code}｜${project.name}`].some(label => literal(label) === raw)),
    projects.filter(project => normalizeEntity(project.code) === query),
    projects.filter(project => normalizeEntity(project.name) === query),
  ].find(matches => matches.length) || [];
  const candidates = projects.map(project => {
    const code = normalizeEntity(project.code);
    const name = normalizeEntity(project.name);
    const exact = exactMatches.includes(project);
    const contains = (code && (code.includes(query) || query.includes(code))) || (name && (name.includes(query) || query.includes(name)));
    const score = exact ? 1 : contains ? 0.7 : 0;
    return { project, score, reason: exact ? '项目代号/名称完全匹配' : contains ? '项目代号或名称包含查询词' : '' };
  }).filter(item => item.score > 0).sort((a, b) => b.score - a.score);
  // ponytail: 仅完全匹配自动选中；包含匹配即使只有一个候选也交给用户确认，避免错写错算。
  return { selected: exactMatches.length === 1 ? exactMatches[0] : null, candidates };
}
