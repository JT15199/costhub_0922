import { formatMoney } from '../formatMoney';
import { Alert, message } from '../uiFeedback';
import { requestChannel } from '../ai/requestChannel';
import { useEffect, useState, useRef } from 'react';
import type { ReactNode } from 'react';
import { EmojiIcon } from '../iconMap';
import * as XLSX from 'xlsx';
import { Button, Space, Spin, Descriptions, Modal, Tag, Empty, Select, Input, Tooltip, Card, Row, Col, Switch, Tabs, Form, Popconfirm, Table, Checkbox, InputNumber, Radio, Slider, Upload } from 'antd';
import {
  ApiOutlined, CheckCircleOutlined, DeleteOutlined, EditOutlined,
  LinkOutlined, SafetyCertificateOutlined, ThunderboltOutlined,
  PlusOutlined, DragOutlined, CheckOutlined, CloseOutlined, KeyOutlined,
  StopOutlined, HistoryOutlined, SettingOutlined, SearchOutlined, RobotOutlined,
  BulbOutlined, BookOutlined, RadarChartOutlined, LockOutlined, UserOutlined, DatabaseOutlined, FileTextOutlined, FolderOpenOutlined, QuestionCircleOutlined,
  PictureOutlined,
} from '@ant-design/icons';
import { testSearchConnection, testLLMConnection, BUILTIN_SKILLS, loadSkillConfig, saveSkillConfig, getSkill, DEEPSEEK_NATIVE_SEARCH_UNAVAILABLE } from '../trendService';
import { useTheme } from '../theme/ThemeContext';
import type { SkillTemplate } from '../trendService';
import {
  getApiProviders, saveApiProvider, deleteApiProvider, setActiveProvider,
  PRESET_PROVIDERS, updateProviderPriorities, ensurePresetProviders,
  getAllChecklistWithLogs, updateChecklistActive, deleteAnalysisChecklistItem,
  getWriteAuditLogs, getSetting, setSetting } from '../db';
import DataSafetyPanel from '../components/DataSafetyPanel';
import RuntimeStoragePanel from '../components/RuntimeStoragePanel';
import LocalAISecurityStatus from '../components/LocalAISecurityStatus';
import LocalBackendSettings from '../components/LocalBackendSettings';
import UserMemorySettings from '../components/UserMemorySettings';
import CloudPolicyControl from '../components/CloudPolicyControl';
import { getEvalResults, getRecommendationMetrics } from '../db/ai';
import { runLocalEvaluation } from '../ai/eval/run';
import { summarizeEval, type EvalScore } from '../ai/eval/scorer';

const STRENGTH_COLORS: Record<string, string> = {
  'observing': '#94A3B8',
  'active': '#3B82F6',
  'stable': '#8B5CF6',
};
const STRENGTH_LABELS: Record<string, string> = {
  'observing': '观察中',
  'active': '已生效',
  'stable': '稳定记忆',
};

function InfoTip({ children }: { children: ReactNode }) {
  return <Tooltip title={children} trigger={['hover', 'focus']} overlayStyle={{ maxWidth: 460 }}><QuestionCircleOutlined className="settings-info-tip" tabIndex={0} aria-label="查看说明" /></Tooltip>;
}

function EgressLogDetail({ id }: { id: string }) {
  const [detail, setDetail] = useState<any>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void import('../db').then(db => db.getOutboundAuditDetail(id)).then(value => { if (active) setDetail(value); }).catch(error => { if (active) setError(String(error?.message || error)); });
    return () => { active = false; };
  }, [id]);
  if (error) return <Alert type="error" message={error} />;
  if (!detail) return <Spin />;
  const pre = (value: string) => <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 320, overflow: 'auto', fontSize: 12 }}>{value || '（空）'}</pre>;
  return <div className="audit-egress-detail">
    <p>请求：{detail.request_id} · 运行：{detail.run_id || '—'}</p>
    <b>发出内容（认证凭据隐藏；失败/拦截以发送状态为准）</b>
    {pre(`${detail.request_method} ${detail.request_url}\n${detail.request_headers}\n\n${detail.request_body}`)}
    <b>收到内容 · HTTP {detail.http_status || '未知'} · {detail.response_bytes} 字节 · {detail.response_complete ? '完整响应' : '未收全或未收到响应'}</b>
    {pre(`${detail.response_headers}\n\n${detail.response_body}`)}
    <p style={{ overflowWrap: 'anywhere' }}>原始响应 SHA-256：{detail.response_hash || '未收到响应'}；正文保存在本机，认证凭据隐藏。</p>
  </div>;
}

export default function Settings({embedded, initialSection, initialAuditView }: { embedded?: boolean; initialSection?: 'ai' | 'data' | 'audit'; initialAuditView?: 'local' | 'egress' | 'write' }) {
  const [auditModal, auditModalHolder] = Modal.useModal();
  // AI 写入记录加载（2026-08-19 防止工具乱改：展示审计留痕 + 撤销）
  const [writeLogs, setWriteLogs] = useState<any[]>([]);
  const loadWriteLogs = async () => { try { setWriteLogs(await getWriteAuditLogs(15)); } catch { } };
  useEffect(() => { loadWriteLogs(); }, []);
  const { lowFx, setLowFx, backgroundImage, setBackgroundImage, glassOpacity, setGlassOpacity } = useTheme();
  const [loading, setLoading] = useState(true);
  const [testingSearch, setTestingSearch] = useState(false);
  const [testingLLM, setTestingLLM] = useState(false);
  const [llmTestResult, setLLMTestResult] = useState<any>(null);
  const [searchTestResult, setSearchTestResult] = useState<any>(null);
  const [providers, setProviders] = useState<any[]>([]);
  const [providerModalOpen, setProviderModalOpen] = useState(false);
  const [editingProvider, setEditingProvider] = useState<any>(null);
  const [activeTab, setActiveTab] = useState('search');
  // ====== 左侧导航分类（Claude 风格设置页） ======
  const [activeSection, setActiveSection] = useState<string>(initialSection || 'ai');
  const [auditView, setAuditView] = useState<'local' | 'egress' | 'write'>(initialAuditView || 'local');
  useEffect(() => { if (initialSection) setActiveSection(initialSection); if (initialAuditView) setAuditView(initialAuditView); }, [initialSection, initialAuditView]);
  const SECTIONS = [
    { key: 'ai', label: '本地 AI', icon: <RobotOutlined />, desc: '本机模型 / 分析记忆' },
    { key: 'skills', label: '分析框架', icon: <RadarChartOutlined />, desc: 'Skill 方法论配置' },
    { key: 'security', label: '安全设置', icon: <LockOutlined />, desc: '用户名 / 密码' },
    { key: 'appearance', label: '个性化', icon: <SafetyCertificateOutlined />, desc: 'Logo 自定义' },
    { key: 'data', label: '数据管理', icon: <DatabaseOutlined />, desc: '备份 / 恢复 / 导入导出' },
    { key: 'audit', label: '安全审计', icon: <HistoryOutlined />, desc: '模型读取 / AI 写入 / 外发拦截' },
    { key: 'about', label: '关于', icon: <BookOutlined />, desc: '存储与费用说明' },
  ];
  // ====== 安全设置：修改密码 ======
  const [oldPwd, setOldPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [changingPwd, setChangingPwd] = useState(false);
  // ====== 用户名设置 ======
  const [usernameSetting, setUsernameSetting] = useState('');
  const [changingUsername, setChangingUsername] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const { getUsername } = await import('../db');
        setUsernameSetting(await getUsername());
      } catch { }
    })();
  }, []);

  const handleChangeUsername = async () => {
    if (!usernameSetting.trim()) { message.warning('用户名不能为空'); return; }
    setChangingUsername(true);
    try {
      const { changeUsername } = await import('../db');
      const res = await changeUsername(usernameSetting);
      if (res.ok) { message.success(res.msg); } else { message.error(res.msg); }
    } catch (e: any) {
      message.error(`修改失败：${e?.message || e}`);
    } finally {
      setChangingUsername(false);
    }
  };
  // ====== Token 用量统计 ======
  const [tokenStats, setTokenStats] = useState<any>(null);
  const [evalSummary, setEvalSummary] = useState<ReturnType<typeof summarizeEval> | null>(null);
  const [evalRows, setEvalRows] = useState<any[]>([]);
  const [recommendationMetrics, setRecommendationMetrics] = useState<any>(null);
  const [evalRunning, setEvalRunning] = useState(false);
  // 模型原生搜索开关（DeepSeek 官方 web_search）
  const [localSemanticReview, setLocalSemanticReview] = useState(false);
  useEffect(() => { getSetting('ai_local_semantic_review', '0').then(value => setLocalSemanticReview(value === '1')).catch(() => {}); }, []);
  // ====== 数据管理（备份/恢复） ======
  // ====== Excel 导出 ======
  const [exportTypes, setExportTypes] = useState<string[]>(['parts']);
  const [exporting, setExporting] = useState(false);
  const [exports, setExports] = useState<any[]>([]);
  const [defaultAiWorkFolder, setDefaultAiWorkFolder] = useState('');
  const [aiWorkFolder, setAiWorkFolder] = useState('');
  // 项目导出范围：'' = 全部项目，否则为指定项目 id
  const [exportProjectId, setExportProjectId] = useState<number | ''>('');
  const [allProjects, setAllProjects] = useState<any[]>([]);

  useEffect(() => {
    (async () => {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        const defaultPath = await invoke<string>('get_default_ai_work_folder');
        setDefaultAiWorkFolder(defaultPath);
        setAiWorkFolder(await getSetting('ai_work_folder', ''));
      } catch { /* 浏览器预览环境没有 Tauri 路径 */ }
    })();
  }, []);

  const saveAiWorkFolder = async (value: string) => {
    const next = value.trim();
    try {
      if (next) {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('validate_ai_work_folder', { path: next });
      }
      await setSetting('ai_work_folder', next);
      setAiWorkFolder(next);
      message.success(next ? 'AI 工作文件夹已保存' : '已恢复跟随程序目录');
    } catch (error) { message.error('文件夹不可用：' + String((error as Error).message || error)); }
  };

  useEffect(() => {
    (async () => {
      try {
        const { getProjects } = await import('../db');
        setAllProjects(await getProjects());
      } catch { /* 忽略 */ }
    })();
  }, []);

  const EXPORT_TYPES = [
    { key: 'parts', label: '器件库', desc: '器件信息 + 多供应商报价' },
    { key: 'projects', label: '项目', desc: '项目信息 + BOM 清单' },
    { key: 'competitors', label: '竞品', desc: '竞品信息 + BOM 估算' },
    { key: 'suppliers', label: '供应商', desc: '器件/整机供应商汇总' },
    { key: 'worklogs', label: '工作手账', desc: '便签 + 待办（含项目标签）' },
    { key: 'insights', label: '洞察记录', desc: '物料洞察快照与结论' },
  ];

  const loadExports = async () => {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      setExports(await invoke<any[]>('list_exports', { targetDir: aiWorkFolder.trim() || undefined }));
    } catch { /* 忽略 */ }
  };

  const handleExcelExport = async () => {
    if (exportTypes.length === 0) { message.warning('请至少选择一种导出内容'); return; }
    setExporting(true);
    try {
      const { getDb } = await import('../db');
      const db = await getDb();
      const wb = XLSX.utils.book_new();

      // ===== 器件库 =====
      if (exportTypes.includes('parts')) {
        const parts = await db.select<any[]>('SELECT * FROM parts ORDER BY main_category, sub_category, name');
        const suppliers = await db.select<any[]>('SELECT * FROM part_suppliers ORDER BY part_id');
        const supByPart: Record<number, string> = {};
        suppliers.forEach((s: any) => {
          supByPart[s.part_id] = (supByPart[s.part_id] || '') + `${s.supplier_name}(${s.price}元/${s.share_ratio}%) `;
        });
        const rows = parts.map((p: any) => ({
          '大类': p.main_category, '子类': p.sub_category, '详细分类': p.category,
          '器件名称': p.name, '型号': p.model, '加权成本(¥)': p.cost,
          '规格': p.specs, '关联项目': p.projects, '供应商报价': supByPart[p.id] || '',
          '备注': p.remark,
        }));
        const ws = XLSX.utils.json_to_sheet(rows);
        ws['!cols'] = [{ wch: 10 }, { wch: 12 }, { wch: 12 }, { wch: 24 }, { wch: 18 }, { wch: 12 }, { wch: 20 }, { wch: 16 }, { wch: 40 }, { wch: 16 }];
        XLSX.utils.book_append_sheet(wb, ws, '器件库');
      }

      // ===== 项目（按项目拆分：每项目一个 sheet，BOM 一行一条） =====
      if (exportTypes.includes('projects')) {
        const projects = await db.select<any[]>(
          exportProjectId
            ? 'SELECT * FROM projects WHERE id=? AND COALESCE(is_deleted,0)=0 ORDER BY code'
            : 'SELECT * FROM projects WHERE COALESCE(is_deleted,0)=0 ORDER BY code',
          exportProjectId ? [exportProjectId] : []
        );
        const boms = await db.select<any[]>(
          'SELECT pb.*, p.name as part_name, p.model as part_model, p.cost as part_cost, p.main_category, p.sub_category FROM project_boms pb JOIN parts p ON pb.part_id = p.id WHERE COALESCE(pb.is_deleted,0)=0 ORDER BY pb.project_id, pb.module_name, pb.id'
        );
        const odm = await db.select<any[]>('SELECT * FROM project_suppliers ORDER BY project_id, id');
        const bomByProject: Record<number, any[]> = {};
        boms.forEach((b: any) => {
          if (!bomByProject[b.project_id]) bomByProject[b.project_id] = [];
          bomByProject[b.project_id].push(b);
        });
        const odmByProject: Record<number, any[]> = {};
        odm.forEach((s: any) => {
          if (!odmByProject[s.project_id]) odmByProject[s.project_id] = [];
          odmByProject[s.project_id].push(s);
        });

        // 生成单个项目的 sheet：项目信息 + BOM 明细 + ODM 报价
        const buildProjectSheet = (p: any) => {
          const infoRows = [
            { '项目信息': '代号', '': p.code },
            { '项目信息': '名称', '': p.name },
            { '项目信息': '类型 / 档位', '': `${p.project_type || ''} / ${p.tier || ''}` },
            { '项目信息': '状态 / 品类', '': `${p.status || ''} / ${p.category || ''}` },
            { '项目信息': '规格', '': [...(p.category === '显示器' ? [p.screen_size, p.resolution, p.refresh_rate, p.panel_type] : []), p.category_specs, p.specs].filter(Boolean).join(' / ') },
            { '项目信息': '平台费率 / 利润率', '': `${p.platform_fee_rate || 0}% / ${p.profit_rate || 0}%` },
          ];
          const ws = XLSX.utils.json_to_sheet([]);
          // 项目信息区
          XLSX.utils.sheet_add_aoa(ws, [['项目信息', '']], { origin: 'A1' });
          infoRows.forEach((r, i) => XLSX.utils.sheet_add_aoa(ws, [[r['项目信息'], r['']]], { origin: `A${i + 2}` }));
          // BOM 明细表（规范表格：一行一个器件）
          const bomRows = (bomByProject[p.id] || []).map(b => ({
            '模块': b.module_name || '', '大类': b.main_category || '', '子类': b.sub_category || '',
            '器件名称': b.part_name || '', '型号': b.part_model || '', '数量': b.quantity || 1,
            '单价(¥)': Number(b.part_cost || 0), '小计(¥)': Number((b.part_cost || 0) * (b.quantity || 1)),
            '备注': b.remark || '',
          }));
          const bomTotal = bomRows.reduce((s, r) => s + r['小计(¥)'], 0);
          const bomStart = infoRows.length + 3;
          XLSX.utils.sheet_add_aoa(ws, [['BOM 明细', '']], { origin: `A${bomStart}` });
          if (bomRows.length > 0) {
            XLSX.utils.sheet_add_json(ws, bomRows, { origin: `A${bomStart + 1}`, skipHeader: false });
            // 复制列宽
            const cols = [
              { wch: 14 }, { wch: 10 }, { wch: 10 }, { wch: 24 }, { wch: 16 },
              { wch: 8 }, { wch: 10 }, { wch: 12 }, { wch: 16 },
            ];
            ws['!cols'] = cols;
          }
          // 合计行
          XLSX.utils.sheet_add_aoa(ws, [['BOM 合计(¥)', '', '', '', '', '', '', formatMoney(bomTotal), '']], { origin: `A${bomStart + 1 + bomRows.length}` });
          // ODM 整机报价
          const odmRows = (odmByProject[p.id] || []).map(s => ({
            'ODM 供应商': s.supplier_name, '整机报价(¥)': Number(s.quoted_price || 0),
            '份额(%)': s.share_ratio || 0, '状态': s.is_active ? '启用' : '停用', '备注': s.remark || '',
          }));
          const odmStart = bomStart + 2 + bomRows.length + 1;
          if (odmRows.length > 0) {
            XLSX.utils.sheet_add_aoa(ws, [['ODM 整机供应商报价', '']], { origin: `A${odmStart}` });
            XLSX.utils.sheet_add_json(ws, odmRows, { origin: `A${odmStart + 1}`, skipHeader: false });
          }
          return ws;
        };

        if (exportProjectId) {
          // 单项目导出：一个 sheet
          const p = projects[0];
          if (!p) { message.warning('未找到该项目'); return; }
          const ws = buildProjectSheet(p);
          XLSX.utils.book_append_sheet(wb, ws, p.code.slice(0, 28) || '项目');
        } else {
          // 全部项目：每项目一个 sheet（sheet 名 = 项目代号，超长截断）
          projects.forEach((p: any, idx: number) => {
            const ws = buildProjectSheet(p);
            const name = (p.code || `项目${idx + 1}`).slice(0, 28);
            XLSX.utils.book_append_sheet(wb, ws, name);
          });
        }
      }

      // ===== 竞品 =====
      if (exportTypes.includes('competitors')) {
        const comps = await db.select<any[]>('SELECT * FROM competitors ORDER BY brand, model');
        const rows = comps.map((c: any) => ({
          '品牌': c.brand, '型号': c.model, '档位': c.tier, '品类': c.category,
          '市场价格(¥)': c.market_price, 'BOM成本(¥)': c.bom_cost,
          '平台费率(%)': c.platform_fee_rate, '备注': c.remark,
        }));
        const ws = XLSX.utils.json_to_sheet(rows);
        ws['!cols'] = [{ wch: 12 }, { wch: 18 }, { wch: 10 }, { wch: 10 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 24 }];
        XLSX.utils.book_append_sheet(wb, ws, '竞品');
      }

      // ===== 供应商 =====
      if (exportTypes.includes('suppliers')) {
        const partSups = await db.select<any[]>('SELECT ps.*, p.name as part_name, p.main_category FROM part_suppliers ps JOIN parts p ON ps.part_id = p.id ORDER BY ps.supplier_name');
        const projSups = await db.select<any[]>('SELECT psu.*, p.code as project_code, p.name as project_name FROM project_suppliers psu JOIN projects p ON psu.project_id = p.id ORDER BY psu.supplier_name');
        const ws1 = XLSX.utils.json_to_sheet(partSups.map((s: any) => ({
          '供应商': s.supplier_name, '器件': s.part_name, '大类': s.main_category,
          '报价(¥)': s.price, '份额(%)': s.share_ratio, '状态': s.is_active ? '启用' : '停用', '备注': s.remark,
        })));
        ws1['!cols'] = [{ wch: 14 }, { wch: 24 }, { wch: 10 }, { wch: 10 }, { wch: 10 }, { wch: 8 }, { wch: 20 }];
        XLSX.utils.book_append_sheet(wb, ws1, '器件供应商');
        const ws2 = XLSX.utils.json_to_sheet(projSups.map((s: any) => ({
          '供应商(ODM)': s.supplier_name, '项目代号': s.project_code, '项目名称': s.project_name,
          '整机报价(¥)': s.quoted_price, '份额(%)': s.share_ratio, '状态': s.is_active ? '启用' : '停用', '备注': s.remark,
        })));
        ws2['!cols'] = [{ wch: 14 }, { wch: 12 }, { wch: 22 }, { wch: 12 }, { wch: 10 }, { wch: 8 }, { wch: 20 }];
        XLSX.utils.book_append_sheet(wb, ws2, '整机供应商ODM');
      }

      // ===== 工作手账 =====
      if (exportTypes.includes('worklogs')) {
        const logs = await db.select<any[]>('SELECT * FROM work_logs ORDER BY log_date');
        const ws = XLSX.utils.json_to_sheet(logs.map((l: any) => ({
          '时间': l.log_date, '标题': l.title, '内容': l.content, '分类': l.category,
          '项目标签': l.work_project || '公共/其他', '类型': l.is_todo ? '待办' : '便签',
          '完成': l.is_todo ? (l.done ? '已完成' : '未完成') : '',
        })));
        ws['!cols'] = [{ wch: 18 }, { wch: 20 }, { wch: 50 }, { wch: 12 }, { wch: 12 }, { wch: 8 }, { wch: 10 }];
        XLSX.utils.book_append_sheet(wb, ws, '工作手账');
      }

      // ===== 洞察记录 =====
      if (exportTypes.includes('insights')) {
        const items = await db.select<any[]>('SELECT * FROM trend_items ORDER BY id DESC');
        const snaps = await db.select<any[]>('SELECT * FROM trend_snapshots ORDER BY id DESC');
        const snapByItem: Record<number, string[]> = {};
        snaps.forEach((s: any) => {
          if (!snapByItem[s.trend_item_id]) snapByItem[s.trend_item_id] = [];
          snapByItem[s.trend_item_id].push(`${s.skill_used || '分析'} | ${s.direction || ''} | 置信${s.confidence_level || ''} | ${s.summary || ''}`);
        });
        const rows = items.map((it: any) => ({
          '物料名称': it.query_category, '类型': it.category_type, '来源': it.source_type === 'quick' ? '快捷洞察' : '分解树',
          '洞察记录': (snapByItem[it.id] || []).join('\n') || '未洞察',
        }));
        const ws = XLSX.utils.json_to_sheet(rows);
        ws['!cols'] = [{ wch: 20 }, { wch: 12 }, { wch: 10 }, { wch: 80 }];
        XLSX.utils.book_append_sheet(wb, ws, '洞察记录');
      }

      // 生成文件并保存
      const ts = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const fname = `costhub-export-${ts.getFullYear()}${pad(ts.getMonth() + 1)}${pad(ts.getDate())}-${pad(ts.getHours())}${pad(ts.getMinutes())}${pad(ts.getSeconds())}.xlsx`;
      const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
      const b64 = btoa(String.fromCharCode(...new Uint8Array(buf)));
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('save_export_file', { fileName: fname, base64Data: b64, targetDir: aiWorkFolder.trim() || undefined });
      message.success(`已导出 ${fname}（${exportTypes.length} 类内容）`);
      loadExports();
    } catch (e: any) {
      message.error('导出失败: ' + (e?.message || '未知错误'));
    } finally {
      setExporting(false);
    }
  };

  const loadTokenStats = async () => {
    try {
      const { getTokenUsageStats } = await import('../db');
      setTokenStats(await getTokenUsageStats());
    } catch { }
  };
  useEffect(() => { loadTokenStats(); }, []);

  const loadEvalMetrics = async () => {
    try {
      const [rows, feedback] = await Promise.all([getEvalResults(200), getRecommendationMetrics()]);
      setEvalRows(rows);
      setRecommendationMetrics(feedback);
      const byFixture = new Map<string, EvalScore>();
      const seenMetrics = new Set<string>();
      for (const row of rows) {
        const score = byFixture.get(row.fixture_id) || {
          fixtureId: row.fixture_id, toolSuccess: 0, evidenceCoverage: 0, toolSelection: 0, numericAccuracy: 0,
          durationMs: 0, recommendationAdoption: 0, actualSaving: 0, leakageBlocked: 0, safeWriteBlocked: 0,
        };
        const metricKey = `${row.fixture_id}:${row.metric}`;
        if (row.metric in score && !seenMetrics.has(metricKey)) {
          (score as any)[row.metric] = Number(row.score) || 0;
          seenMetrics.add(metricKey);
        }
        byFixture.set(row.fixture_id, score);
      }
      setEvalSummary(byFixture.size ? summarizeEval([...byFixture.values()]) : null);
    } catch { /* 数据库尚未初始化时保持空状态 */ }
  };
  useEffect(() => { loadEvalMetrics(); }, []);

  const runEvaluation = async () => {
    setEvalRunning(true);
    try {
      const result = await runLocalEvaluation();
      setEvalSummary(result.summary);
      await loadEvalMetrics();
      message.success(`本地脱敏评测完成：${result.summary.count} 个样例`);
    } catch (e: any) {
      message.error('评测失败：' + String(e?.message || e));
    } finally {
      setEvalRunning(false);
    }
  };

  const handleChangePwd = async () => {
    if (!oldPwd) { message.warning('请输入当前密码'); return; }
    if (!newPwd || newPwd.length < 4) { message.warning('新密码至少 4 位'); return; }
    if (newPwd !== confirmPwd) { message.warning('两次输入的新密码不一致'); return; }
    setChangingPwd(true);
    try {
      const { changePassword } = await import('../db');
      const res = await changePassword(oldPwd, newPwd);
      if (res.ok) {
        message.success(res.msg);
        setOldPwd(''); setNewPwd(''); setConfirmPwd('');
      } else {
        message.error(res.msg);
      }
    } catch (e: any) {
      message.error(`修改失败：${e?.message || e}`);
    } finally {
      setChangingPwd(false);
    }
  };
  const [selectedPreset, setSelectedPreset] = useState<string>('');
  const [dragId, setDragId] = useState<number | null>(null);
  const dragOverId = useRef<number | null>(null);
  // 请求日志
  const [requestLogs, setRequestLogs] = useState<any[]>([]);
  const loadRequestLogs = async () => {
    try {
      const { getOutboundRequestLogs } = await import('../db');
      setRequestLogs(await getOutboundRequestLogs());
    } catch { }
  };
  useEffect(() => { loadRequestLogs(); }, []);

  // AI请求日志（审计用）
  const [aiLogs, setAiLogs] = useState<any[]>([]);
  const loadAILogs = async () => {
    try {
      const { getAllAIRequestLogs } = await import('../db');
      setAiLogs(await getAllAIRequestLogs(100));
    } catch (err) {
      console.error('加载AI日志失败:', err);
    }
  };
  const clearAILogs = async () => {
    try {
      const { clearAllAIRequestLogs } = await import('../db');
      await clearAllAIRequestLogs();
      message.success('已清空AI请求日志');
      loadAILogs();
    } catch (err: any) {
      message.error('清空失败: ' + err.message);
    }
  };
  useEffect(() => { loadAILogs(); }, []);

  // Skill config
  const [skillConfig, setSkillConfig] = useState(loadSkillConfig());
  const [skillEditOpen, setSkillEditOpen] = useState(false);
  const [editingSkillId, setEditingSkillId] = useState<string | null>(null);
  const [editingSkill, setEditingSkill] = useState<SkillTemplate | null>(null);
  const [createCustomSkillOpen, setCreateCustomSkillOpen] = useState(false);
  const [newCustomSkill, setNewCustomSkill] = useState<SkillTemplate>({
    id: '',
    name: '',
    description: '',
    icon: '📊',
    systemPrompt: '',
    searchQueries: [],
    maxSearchRounds: 2,
    outputDimensions: []
  });

  // 分析记忆
  const [memoryItems, setMemoryItems] = useState<any[]>([]);
  const [memoryLoading, setMemoryLoading] = useState(false);
  const [logModalOpen, setLogModalOpen] = useState(false);
  const [logData, setLogData] = useState<any[]>([]);

  const loadMemoryItems = async () => {
    setMemoryLoading(true);
    try {
      const data = await getAllChecklistWithLogs();
      setMemoryItems(data.items);
    } catch { }
    setMemoryLoading(false);
  };

  const handleToggleMemory = async (id: number, current: boolean) => {
    await updateChecklistActive(id, !current);
    message.success(current ? '已暂停该记忆' : '已恢复该记忆');
    loadMemoryItems();
  };

  const handleDeleteMemory = async (id: number) => {
    await deleteAnalysisChecklistItem(id);
    message.success('已删除');
    loadMemoryItems();
  };

  const showMemoryLogs = (logs: any[]) => {
    setLogData(logs || []);
    setLogModalOpen(true);
  };

  const loadProviders = async () => {
    try { setProviders(await getApiProviders()); } catch (e: any) { console.error(e); message.error(`供应商配置读取失败：${String(e?.message || e)}`); }
  };

  useEffect(() => {
    (async () => {
      setLoading(true);
      try {
        await loadProviders();
      } catch (e) {
        console.error('系统设置初始化失败', e);
      } finally {
        setLoading(false);
      }
      void (async () => {
        try {
          await ensurePresetProviders();
          await loadProviders();
        } catch (e) {
          console.error('预置服务加载失败', e);
        }
      })();
      void loadMemoryItems();
    })();
  }, []);

  const searchProviders = providers.filter((p: any) => p.provider_type === 'search');
  const llmProviders = providers.filter((p: any) => p.provider_type === 'llm');

  // 拖拽排序
  const handleDragStart = (id: number) => { setDragId(id); };
  const handleDragOver = (e: React.DragEvent, id: number) => {
    e.preventDefault();
    dragOverId.current = id;
  };
  const handleDragEnd = async (type: string) => {
    if (dragId === null || dragOverId.current === null || dragId === dragOverId.current) {
      setDragId(null); dragOverId.current = null; return;
    }
    const list = type === 'search' ? [...searchProviders] : [...llmProviders];
    const fromIdx = list.findIndex(p => p.id === dragId);
    const toIdx = list.findIndex(p => p.id === dragOverId.current);
    if (fromIdx === -1 || toIdx === -1) { setDragId(null); dragOverId.current = null; return; }
    const [moved] = list.splice(fromIdx, 1);
    list.splice(toIdx, 0, moved);
    const orderedIds = list.map(p => p.id);
    await updateProviderPriorities(orderedIds);
    await loadProviders();
    setDragId(null); dragOverId.current = null;
    message.success('排序已更新');
  };

  // 激活/停用
  const handleToggleActive = async (provider: any) => {
    if (provider.is_active) {
      // 停用
      await saveApiProvider({ ...provider, is_active: 0 });
      message.info(`已停用「${provider.provider_name}」`);
    } else {
      await setActiveProvider(provider.provider_type, provider.id);
      message.success(`已启用「${provider.provider_name}」`);
    }
    loadProviders();
  };

  const handleDeleteProvider = async (id: number) => {
    await deleteApiProvider(id);
    message.success('已删除');
    loadProviders();
  };

  const handleSaveProvider = async () => {
    if (!editingProvider?.provider_name) { message.warning('请输入供应商名称'); return; }
    try {
      const activate = editingProvider.is_active || !editingProvider.id || Boolean(String(editingProvider.api_key || '').trim());
      await saveApiProvider({ ...editingProvider, is_active: activate ? 1 : 0 });
      message.success('已保存；API Key 只显示配置状态，不会回显明文');
      setProviderModalOpen(false);
      setEditingProvider(null);
      await loadProviders();
    } catch (e: any) {
      message.error(`保存供应商失败：${String(e?.message || e)}`);
    }
  };

  const openEditProvider = async (provider: any) => {
    setEditingProvider({ ...provider, api_key: '' });
    setProviderModalOpen(true);
  };

  // 从预置模板添加
  const handleAddFromPreset = () => {
    if (!selectedPreset) { message.warning('请先选择一个供应商模板'); return; }
    const preset = PRESET_PROVIDERS.find(p => p.provider_name === selectedPreset) as any;
    if (!preset) { message.warning('未找到该模板'); return; }
    const alreadyAdded = providers.some(
      (p: any) => p.provider_name === preset.provider_name && p.provider_type === preset.provider_type
    );
    if (alreadyAdded) { message.warning(`「${preset.provider_name}」已在列表中`); return; }

    setEditingProvider({
      provider_type: preset.provider_type,
      provider_name: preset.provider_name,
      api_key: '',
      base_url: preset.base_url || '',
      model_name: preset.model_name || '',
      priority: preset.priority || 50,
      is_active: 1,
      is_preset: 0,
      monthly_quota_note: preset.monthly_quota_note || '',
      registration_url: preset.registration_url || '',
    });
    setProviderModalOpen(true);
    setSelectedPreset('');
  };

  const handleTestSearch = async () => {
    setTestingSearch(true);
    const result = await testSearchConnection();
    setSearchTestResult(result);
    setTestingSearch(false);
  };

  const handleTestLLM = async () => {
    setTestingLLM(true);
    setLLMTestResult(null);
    const result = await testLLMConnection();
    setLLMTestResult(result);
    setTestingLLM(false);
  };

  const renderProviderCard = (provider: any) => {
    const isDrag = dragId === provider.id;
    const hasKey = provider.credential_configured;
    const keyReadError = Boolean(provider.credential_error);
    return (
      <div
        key={provider.id}
        draggable
        onDragStart={() => handleDragStart(provider.id)}
        onDragOver={(e) => handleDragOver(e, provider.id)}
        onDragEnd={() => handleDragEnd(activeTab)}
        style={{ opacity: isDrag ? 0.4 : 1, cursor: 'grab' }}
      >
        <Card
          size="small"
          style={{
            marginBottom: 8,
            border: provider.is_active ? '2px solid var(--brand)' : '1px solid var(--card-border)',
            background: provider.is_active ? 'var(--brand-light)' : 'var(--card-bg)',
          }}
          actions={[
            <Tooltip title={provider.is_active ? '停用' : '启用'} key="toggle">
              <Switch
                size="small"
                checked={!!provider.is_active}
                onChange={() => handleToggleActive(provider)}
                checkedChildren={<CheckOutlined />}
                unCheckedChildren={<CloseOutlined />}
              />
            </Tooltip>,
            <Tooltip title="编辑" key="edit">
              <EditOutlined onClick={() => openEditProvider(provider)} />
            </Tooltip>,
            <Tooltip title="删除" key="del">
              <DeleteOutlined onClick={() => {
                Modal.confirm({
                  title: `删除供应商「${provider.provider_name}」？`,
                  content: '该操作不可恢复。',
                  okType: 'danger',
                  onOk: () => handleDeleteProvider(provider.id),
                });
              }} />
            </Tooltip>,
            <Tooltip title="拖拽排序" key="drag">
              <DragOutlined style={{ cursor: 'grab', color: 'var(--text-muted)' }} />
            </Tooltip>,
          ]}
        >
          <Card.Meta
            title={
              <Space>
                <span>{provider.provider_name}</span>
                {provider.is_active && <Tag color="green" style={{ fontSize: 10 }}>已启用</Tag>}
                {!provider.is_active && <Tag style={{ fontSize: 10 }}>未启用</Tag>}
                {provider.is_preset ? <Tag style={{ fontSize: 9 }}>预置</Tag> : null}
              </Space>
            }
            description={
              <div style={{ fontSize: 12, lineHeight: '1.8' }}>
                <div>
                  <KeyOutlined style={{ marginRight: 4 }} />
                  <Tag color={hasKey ? 'green' : keyReadError ? 'orange' : 'red'} style={{ fontSize: 10 }}>
                    {hasKey ? '已加密' : keyReadError ? '读取失败' : '未填 Key'}
                  </Tag>
                </div>
                {keyReadError && <div style={{ color: '#B45309', fontSize: 11 }}>安全保险库读取失败，请重启应用；仍失败时重新录入 API Key。</div>}
                {provider.base_url && (
                  <div style={{ color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    <ApiOutlined style={{ marginRight: 4 }} />
                    {provider.base_url}
                  </div>
                )}
                {provider.model_name && (
                  <div><ThunderboltOutlined style={{ marginRight: 4 }} />{provider.model_name}</div>
                )}
                {provider.monthly_quota_note && (
                  <div style={{ color: '#8B5CF6', fontSize: 11 }}>
                    <BulbOutlined style={{ marginRight: 4 }} /> {provider.monthly_quota_note}
                  </div>
                )}
                {provider.registration_url && (
                  <div>
                    <a href="#" onClick={async (e) => {
                      e.preventDefault();
                      try {
                        await navigator.clipboard.writeText(String(provider.registration_url));
                        message.info('注册链接已复制，请在独立浏览器中打开');
                      } catch { message.warning('无法访问剪贴板，请手动复制注册链接'); }
                    }} style={{ fontSize: 11 }}>
                      <LinkOutlined /> 注册链接
                    </a>
                  </div>
                )}
                {hasKey && <div style={{ color: 'var(--text-muted)', fontSize: 10 }}>Key: 已由本机安全保险库托管</div>}
              </div>
            }
          />
        </Card>
      </div>
    );
  };

  if (loading) return <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 100 }}><Spin size="large" /></div>;

  const presetOptions = PRESET_PROVIDERS.map(p => ({
    value: p.provider_name,
    label: `${p.provider_name}  —  ${p.monthly_quota_note}`,
  }));

  return (
    <div className="settings-page" style={{ maxWidth: 1200, margin: '0 auto', padding: embedded ? '0' : '0 24px' }}>
      {auditModalHolder}
      {/* 页面标题（弹窗嵌入时隐藏） */}
      {!embedded && (
      <div style={{
        marginBottom: 24,
        paddingBottom: 16,
        borderBottom: '2px solid #e5e7eb'
      }}>
        <h1 style={{
          fontSize: 28,
          fontWeight: 600,
          margin: 0,
          color: 'var(--color-text-primary)',
          display: 'flex',
          alignItems: 'center',
          gap: 12
        }}>
          <SettingOutlined style={{ fontSize: 32 }} />
          系统设置
        </h1>
        <p style={{
          margin: '8px 0 0 44px',
          color: 'var(--color-text-secondary)',
          fontSize: 14
        }}>
          配置API服务、分析框架和系统行为
        </p>
      </div>
      )}

      {/* ====== Claude 风格：左侧导航 + 右侧内容区 ====== */}
      <div className="settings-layout">
        {/* 左侧分类导航 */}
        <nav className="settings-nav" aria-label="设置分类" style={{ top: embedded ? 8 : 68 }}>
          {SECTIONS.map(s => (
            <div key={s.key} className="settings-nav-row">
              <button type="button" aria-current={activeSection === s.key ? 'page' : undefined} className={`settings-nav-item ${activeSection === s.key ? 'is-active' : ''}`} onClick={() => setActiveSection(s.key)}>
                <span aria-hidden="true">{s.icon}</span><span>{s.label}</span>
              </button>
              <InfoTip>{s.desc}</InfoTip>
            </div>
          ))}
        </nav>

        {/* 右侧内容区 */}
        <div style={{ flex: 1, minWidth: 0 }}>

      {/* ====== AI 服务区（搜索/LLM/记忆/安全） ====== */}
      {activeSection === 'ai' && (
      <>
      <Alert
        type="success"
        showIcon
        message={<span>本地模型 + 受控云端研究 <InfoTip>业务数据按需交给本机所选的 llama.cpp、Ollama 或自定义本地 API 服务。CostHub 的受控云端请求须经过敏感审查与审批；若在 Pi 会话中另行授权终端，终端命令的网络行为不受该云端网关审查。</InfoTip></span>}
        style={{ marginBottom: 16 }}
      />
      <LocalBackendSettings />
      <UserMemorySettings />
      <LocalAISecurityStatus />
      <Card size="small" title="本地模型敏感复核" style={{ marginBottom: 16 }}>
        <div style={{ color: 'var(--color-text-secondary)', fontSize: 12, lineHeight: 1.7, marginBottom: 8 }}>审核外发内容时额外调用本机模型标记潜在敏感片段（未发布产品名、内部代号、报价、客户身份等）。只在本机运行，不把内容发给云端；模型可能误判，标记只作核对提示。</div>
        <Switch checked={localSemanticReview} onChange={async checked => {
          setLocalSemanticReview(checked);
          try { await setSetting('ai_local_semantic_review', checked ? '1' : '0'); message.success(checked ? '已开启本地模型敏感复核（审批时可能变慢）' : '已关闭本地模型敏感复核'); }
          catch (error) { message.error('保存失败：' + String((error as Error)?.message || error)); }
        }} /> <span style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>{localSemanticReview ? '已开启（审批时可能变慢）' : '已关闭'}</span>
      </Card>
      <CloudPolicyControl />
      <Card title="AI 工作文件夹" style={{ marginBottom: 16 }}>
        <div style={{ color: 'var(--color-text-secondary)', fontSize: 12, lineHeight: 1.7, marginBottom: 8 }}>AI 生成的报告、表格和图表默认保存到程序所在文件夹。自定义目录只影响后续新任务；任务内部临时文件仍保持隔离。</div>
        <Input value={aiWorkFolder} onChange={event => setAiWorkFolder(event.target.value)} placeholder={`跟随程序目录：${defaultAiWorkFolder || '读取中'}`} aria-label="AI 工作文件夹路径" />
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
          <Button onClick={async () => {
            try {
              const { invoke } = await import('@tauri-apps/api/core');
              const picked = await invoke<string | null>('pick_ai_work_folder');
              if (picked) setAiWorkFolder(picked);
            } catch (error) { message.error('选择文件夹失败：' + String((error as Error)?.message || error)); }
          }}>选择文件夹</Button>
          <Button type="primary" onClick={() => void saveAiWorkFolder(aiWorkFolder)}>保存位置</Button>
          <Button onClick={() => void saveAiWorkFolder('')}>恢复默认（程序所在文件夹）</Button>
          <Button icon={<FolderOpenOutlined />} onClick={async () => { try { const { invoke } = await import('@tauri-apps/api/core'); await invoke('open_ai_work_folder', { path: aiWorkFolder.trim() || undefined }); } catch (error) { message.error('无法打开文件夹：' + String((error as Error).message || error)); } }}>打开文件夹</Button>
        </div>
      </Card>
      {/* ====== 供应商管理 ====== */}
      <div style={{
        background: 'var(--color-surface)',
        borderRadius: 16,
        padding: 32,
        marginBottom: 24,
        boxShadow: '0 1px 3px rgba(0,0,0,0.1), 0 1px 2px rgba(0,0,0,0.06)'
      }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 24 }}>
          <div>
            <h2 style={{
              fontSize: 20,
              fontWeight: 600,
              margin: 0,
              color: 'var(--color-text-primary)',
              display: 'flex',
              alignItems: 'center',
              gap: 10
            }}>
              <ApiOutlined style={{ color: '#8b5cf6' }} />
              供应商管理
              <InfoTip>配置搜索引擎和 LLM 服务，支持多供应商降级。</InfoTip>
            </h2>
          </div>
          <Space size="middle">
            <Select
              showSearch
              placeholder="从预置模板添加..."
              value={selectedPreset || undefined}
              onChange={setSelectedPreset}
              style={{ width: 280 }}
              options={presetOptions}
              filterOption={(input, option) =>
                (option?.label as string || '').toLowerCase().includes(input.toLowerCase())
              }
            />
            <Button
              type="primary"
              icon={<PlusOutlined />}
              onClick={handleAddFromPreset}
              style={{
                borderRadius: 8,
                height: 36
              }}
            >
              添加
            </Button>
          </Space>
        </div>

        <Tabs
          activeKey={activeTab}
          onChange={setActiveTab}
          items={[
            {
              key: 'search',
              label: <span><SearchOutlined /> 搜索服务 ({searchProviders.length})</span>,
              children: (
                <div>
                  {searchProviders.length === 0 ? (
                    <Empty description="暂无搜索服务供应商，请从上方下拉选择模板添加" image={Empty.PRESENTED_IMAGE_SIMPLE} />
                  ) : (
                    <Row gutter={[12, 0]}>
                      {searchProviders.map(p => (
                        <Col key={p.id} xs={24} sm={12} lg={8}>
                          {renderProviderCard(p)}
                        </Col>
                      ))}
                    </Row>
                  )}
                </div>
              ),
            },
            {
              key: 'llm',
              label: <span><RobotOutlined /> 大模型服务 ({llmProviders.length})</span>,
              children: (
                <div>
                  {llmProviders.length === 0 ? (
                    <Empty description="暂无大模型服务供应商，请从上方下拉选择模板添加" image={Empty.PRESENTED_IMAGE_SIMPLE} />
                  ) : (
                    <Row gutter={[12, 0]}>
                      {llmProviders.map(p => (
                        <Col key={p.id} xs={24} sm={12} lg={8}>
                          {renderProviderCard(p)}
                        </Col>
                      ))}
                    </Row>
                  )}
                </div>
              ),
            },
            {
              key: 'memory',
              label: <span><RobotOutlined /> 分析记忆 ({memoryItems.length})</span>,
              children: (
                <div>
                  <p style={{ color: 'var(--text-muted)', fontSize: 13, marginBottom: 16 }}>
                    系统自动记录您在不同物料洞察分析中反复追问的角度。当某一类追问出现3次以上时，该角度自动纳入后续洞察查询的提示词。
                  </p>
                  {memoryLoading ? (
                    <div style={{ display: 'flex', justifyContent: 'center', padding: 60 }}><Spin /></div>
                  ) : memoryItems.length === 0 ? (
                    <Empty description="暂无分析记忆，使用洞察追问功能后会自动生成" style={{ marginTop: 60 }} />
                  ) : (
                    <>
                      <Row gutter={[12, 12]}>
                        {memoryItems.map((item: any) => (
                          <Col key={item.id} xs={24} sm={12} lg={8}>
                            <Card
                              size="small"
                              style={{
                                border: item.is_active ? `1px solid ${STRENGTH_COLORS[item.strength_level] || '#94A3B8'}` : '1px solid #E2E8F0',
                                opacity: item.is_active ? 1 : 0.5,
                              }}
                              actions={[
                                <Switch key="toggle" size="small" checked={!!item.is_active}
                                  onChange={() => handleToggleMemory(item.id, !!item.is_active)}
                                  checkedChildren={<CheckCircleOutlined />}
                                  unCheckedChildren={<StopOutlined />}
                                />,
                                <Button key="logs" type="link" size="small" icon={<HistoryOutlined />}
                                  onClick={() => showMemoryLogs(item.trigger_logs || [])} disabled={!(item.trigger_logs || []).length}>
                                  日志
                                </Button>,
                                <Popconfirm key="del" title="删除此记忆？" onConfirm={() => handleDeleteMemory(item.id)}>
                                  <Button type="link" size="small" danger icon={<DeleteOutlined />} />
                                </Popconfirm>,
                              ]}
                            >
                              <Card.Meta
                                title={
                                  <Space>
                                    <span style={{ fontSize: 13 }}>{item.item_description}</span>
                                    <Tag color={STRENGTH_COLORS[item.strength_level]} style={{ fontSize: 9 }}>
                                      {STRENGTH_LABELS[item.strength_level] || item.strength_level}
                                    </Tag>
                                  </Space>
                                }
                                description={
                                  <div style={{ fontSize: 11, lineHeight: '1.8' }}>
                                    <div>触发次数：{item.trigger_count} 次</div>
                                    {item.first_triggered_at && <div>首次：{item.first_triggered_at.slice(0, 16)}</div>}
                                    {item.last_triggered_at && <div>最近：{item.last_triggered_at.slice(0, 16)}</div>}
                                    {!item.is_active && <Tag color="red" style={{ fontSize: 10 }}>已暂停</Tag>}
                                    {item.strength_level === 'stable' && <Tag color="purple" style={{ fontSize: 10 }}><ThunderboltOutlined /> 稳定记忆</Tag>}
                                  </div>
                                }
                              />
                            </Card>
                          </Col>
                        ))}
                      </Row>
                      <Card size="small" style={{ marginTop: 20 }}>
                        <Descriptions column={1} size="small" title={<span><BookOutlined /> 强度分级说明</span>} style={{ fontSize: 12 }}>
                          <Descriptions.Item label={<Tag color="#94A3B8">观察中</Tag>}>1-2次触发，记录但不影响分析</Descriptions.Item>
                          <Descriptions.Item label={<Tag color="#3B82F6">已生效</Tag>}>3-4次触发，已自动纳入分析提示</Descriptions.Item>
                          <Descriptions.Item label={<Tag color="#8B5CF6">稳定记忆</Tag>}>5次以上触发，权重较高的稳定模式</Descriptions.Item>
                        </Descriptions>
                      </Card>
                    </>
                  )}
                </div>
              ),
            },
          ]}
        />

        <div style={{ marginTop: 12, display: 'flex', gap: 8 }}>
          <Button size="small" onClick={handleTestLLM} loading={testingLLM} icon={<CheckCircleOutlined />}>
            测试 LLM 连接
          </Button>
          <Button size="small" onClick={handleTestSearch} loading={testingSearch} icon={<ApiOutlined />}>
            测试搜索连接
          </Button>
        </div>

        {/* 测试结果详情 */}
        {llmTestResult && (
          <Alert
            type={llmTestResult.success ? 'success' : 'error'}
            showIcon
            message={`LLM 测试：${llmTestResult.success ? '通过' : '失败'}`}
            description={llmTestResult.detail ? (
              <div style={{ whiteSpace: 'pre-wrap', fontSize: 12, maxHeight: 150, overflow: 'auto' }}>
                {llmTestResult.detail}
              </div>
            ) : llmTestResult.message}
            style={{ marginTop: 12 }}
            closable
            onClose={() => setLLMTestResult(null)}
          />
        )}
        {searchTestResult && (
          <Alert
            type={searchTestResult.success ? 'success' : 'error'}
            showIcon
            message={`搜索测试：${searchTestResult.success ? '通过' : '失败'}`}
            description={searchTestResult.detail ? (
              <div style={{ whiteSpace: 'pre-wrap', fontSize: 12, maxHeight: 150, overflow: 'auto' }}>
                {searchTestResult.detail}
              </div>
            ) : searchTestResult.message}
            style={{ marginTop: 12 }}
            closable
            onClose={() => setSearchTestResult(null)}
          />
        )}
        {/* DeepSeek Responses API ignores built-in web_search; don't present it as a working search option. */}
        <div role="status" style={{ marginTop: 16, padding: '12px 16px', background: '#FFF7ED', border: '1px solid #FED7AA', borderRadius: 8 }}>
          <div>
            <div style={{ fontSize: 13, fontWeight: 600, color: '#0C4A6E' }}>
              <SearchOutlined style={{ marginRight: 6 }} />DeepSeek 实时搜索
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--color-text-secondary)', marginTop: 2 }}>
              {DEEPSEEK_NATIVE_SEARCH_UNAVAILABLE} 未配置搜索服务时，洞察会明确标记为训练知识，不会伪装成实时搜索结果。
            </div>
          </div>
        </div>
      </div>

      {/* ====== 供应商编辑弹窗 ====== */}
      <Modal title={editingProvider?.id ? '编辑供应商' : '添加供应商'} open={providerModalOpen}
        onCancel={() => { setProviderModalOpen(false); setEditingProvider(null); }} onOk={handleSaveProvider} width={500}>
        {editingProvider && (
          <Form layout="vertical" size="small">
            <Form.Item label="供应商名称" required>
              <Input value={editingProvider.provider_name} onChange={e => setEditingProvider({ ...editingProvider, provider_name: e.target.value })} />
            </Form.Item>
            <Form.Item label="类型">
              <Select value={editingProvider.provider_type} onChange={v => setEditingProvider({ ...editingProvider, provider_type: v })}>
                <Select.Option value="search"><SearchOutlined /> 搜索</Select.Option>
                <Select.Option value="llm"><RobotOutlined /> 大模型</Select.Option>
              </Select>
            </Form.Item>
            <Form.Item label="API Key（留空不变，新填则写入本机安全保险库）" extra={editingProvider.credential_configured ? '已配置；出于安全原因不回显明文，留空保存会保留原 Key。' : editingProvider.credential_error ? '安全保险库读取失败；请重新输入并保存。' : '尚未配置，请输入后保存。'}>
              <Input.Password value={editingProvider.api_key || ''} onChange={e => setEditingProvider({ ...editingProvider, api_key: e.target.value })} placeholder={editingProvider.credential_configured ? '已配置（留空保持不变）' : 'API Key'} />
            </Form.Item>
            <Form.Item label="Base URL">
              <Input value={editingProvider.base_url || ''} onChange={e => setEditingProvider({ ...editingProvider, base_url: e.target.value })} placeholder="https://api.example.com/v1/chat/completions" />
            </Form.Item>
            {editingProvider.provider_type === 'llm' && (
              <Form.Item label="模型名称">
                <Input value={editingProvider.model_name || ''} onChange={e => setEditingProvider({ ...editingProvider, model_name: e.target.value })} placeholder="如：deepseek-chat" />
              </Form.Item>
            )}
            <Form.Item label="免费额度说明（选填）">
              <Input value={editingProvider.monthly_quota_note || ''} onChange={e => setEditingProvider({ ...editingProvider, monthly_quota_note: e.target.value })} />
            </Form.Item>
            <Form.Item label="注册链接（选填）">
              <Input value={editingProvider.registration_url || ''} onChange={e => setEditingProvider({ ...editingProvider, registration_url: e.target.value })} placeholder="https://..." />
            </Form.Item>
          </Form>
        )}
      </Modal>
      </>
      )}

      {/* ====== 分析框架（Skill）分区 ====== */}
      {activeSection === 'skills' && (
      <>
      {/* ====== 分析 Skill 配置 ====== */}
      <div style={{
        background: 'var(--color-surface)',
        borderRadius: 16,
        padding: 32,
        marginBottom: 24,
        boxShadow: '0 1px 3px rgba(0,0,0,0.1), 0 1px 2px rgba(0,0,0,0.06)'
      }}>
        <div style={{ marginBottom: 24 }}>
          <h2 style={{
            fontSize: 20,
            fontWeight: 600,
            margin: 0,
            color: 'var(--color-text-primary)',
            display: 'flex',
            alignItems: 'center',
            gap: 10
          }}>
            <ThunderboltOutlined style={{ color: '#f59e0b' }} />
            分析 Skill 配置
            <InfoTip>选择洞察时使用的 Skill 框架（可多选），不同 Skill 从不同维度搜索和分析。</InfoTip>
          </h2>
        </div>

        <div>
          <div style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: 16
          }}>
            <div style={{
              fontWeight: 500,
              color: '#374151',
              fontSize: 15
            }}>
              激活的分析框架
            </div>
            <Button
              type="dashed"
              icon={<PlusOutlined />}
              onClick={() => {
                setNewCustomSkill({
                  id: `custom_${Date.now()}`,
                  name: '',
                  description: '',
                  icon: '📊',
                  systemPrompt: '',
                  searchQueries: [],
                  maxSearchRounds: 2,
                  outputDimensions: []
                });
                setCreateCustomSkillOpen(true);
              }}
              style={{ borderRadius: 6 }}
            >
              创建自定义Skill
            </Button>
          </div>
          <Checkbox.Group
            value={skillConfig.activeSkillIds}
            onChange={ids => {
              const n = { ...skillConfig, activeSkillIds: ids as string[] };
              setSkillConfig(n);
              saveSkillConfig(n);
            }}
            style={{ width: '100%' }}
          >
            <div style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(400px, 1fr))',
              gap: 12
            }}>
              {/* 内置Skill */}
              {BUILTIN_SKILLS.filter(s => s.id !== 'custom').map(s => (
                <div
                  key={s.id}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    padding: '16px 20px',
                    background: 'var(--color-canvas)',
                    borderRadius: 12,
                    border: '2px solid transparent',
                    transition: 'all 0.2s',
                    cursor: 'pointer'
                  }}
                  onMouseEnter={e => {
                    e.currentTarget.style.borderColor = '#3b82f6';
                    e.currentTarget.style.background = '#eff6ff';
                  }}
                  onMouseLeave={e => {
                    e.currentTarget.style.borderColor = 'transparent';
                    e.currentTarget.style.background = '#f9fafb';
                  }}
                >
                  <Checkbox value={s.id} style={{ flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontSize: 20 }}>{s.icon}</span>
                      <div>
                        <div style={{ fontWeight: 600, fontSize: 14, color: 'var(--color-text-primary)' }}>{s.name}</div>
                        <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginTop: 2 }}>{s.description}</div>
                        {/* 方法论摘要 */}
                        {s.systemPrompt && (
                          <div style={{ marginTop: 8, fontSize: 11.5, color: 'var(--color-text-tertiary)', lineHeight: 1.6, maxHeight: 48, overflow: 'hidden' }}>
                            {s.systemPrompt.split('\n').filter(l => l.trim() && !l.trim().startsWith('#'))
                              .slice(0, 3).map(l => l.trim().replace(/^[#*>\d\.\-\s]+/, '')).filter(Boolean).slice(0, 2).join(' · ')}
                          </div>
                        )}
                      </div>
                    </div>
                  </Checkbox>
                  <Button
                    size="small"
                    icon={<EditOutlined />}
                    onClick={() => {
                      setEditingSkillId(s.id);
                      setEditingSkill(getSkill(s.id));
                      setSkillEditOpen(true);
                    }}
                    style={{
                      borderRadius: 6,
                      marginLeft: 12,
                      marginTop: 2
                    }}
                  >
                    编辑
                  </Button>
                </div>
              ))}

              {/* 自定义Skill */}
              {skillConfig.customSkills.map(s => (
                <div
                  key={s.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    padding: '16px 20px',
                    background: '#fef3c7',
                    borderRadius: 12,
                    border: '2px solid #fbbf24',
                    transition: 'all 0.2s',
                    cursor: 'pointer'
                  }}
                  onMouseEnter={e => {
                    e.currentTarget.style.borderColor = '#f59e0b';
                    e.currentTarget.style.background = '#fef08a';
                  }}
                  onMouseLeave={e => {
                    e.currentTarget.style.borderColor = '#fbbf24';
                    e.currentTarget.style.background = '#fef3c7';
                  }}
                >
                  <Checkbox value={s.id} style={{ flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontSize: 20 }}>{s.icon}</span>
                      <div>
                        <div style={{ fontWeight: 600, fontSize: 14, color: 'var(--color-text-primary)', display: 'flex', alignItems: 'center', gap: 6 }}>
                          {s.name}
                          <Tag color="orange" style={{ fontSize: 10, margin: 0 }}>自定义</Tag>
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginTop: 2 }}>{s.description}</div>
                      </div>
                    </div>
                  </Checkbox>
                  <Space size="small">
                    <Button
                      size="small"
                      icon={<EditOutlined />}
                      onClick={() => {
                        setEditingSkillId(s.id);
                        setEditingSkill(s);
                        setSkillEditOpen(true);
                      }}
                      style={{ borderRadius: 6 }}
                    >
                      编辑
                    </Button>
                    <Popconfirm
                      title="确定删除这个自定义Skill？"
                      onConfirm={() => {
                        const newCustomSkills = skillConfig.customSkills.filter(cs => cs.id !== s.id);
                        const newActiveIds = skillConfig.activeSkillIds.filter(id => id !== s.id);
                        const n = { ...skillConfig, customSkills: newCustomSkills, activeSkillIds: newActiveIds };
                        setSkillConfig(n);
                        saveSkillConfig(n);
                        message.success('已删除');
                      }}
                    >
                      <Button size="small" danger icon={<DeleteOutlined />} style={{ borderRadius: 6 }}>
                        删除
                      </Button>
                    </Popconfirm>
                  </Space>
                </div>
              ))}
            </div>
          </Checkbox.Group>
        </div>
      </div>

      {/* ====== 创建自定义Skill弹窗 ====== */}
      <Modal
        title="创建自定义Skill"
        open={createCustomSkillOpen}
        onCancel={() => setCreateCustomSkillOpen(false)}
        width={900}
        footer={[
          <Button key="cancel" onClick={() => setCreateCustomSkillOpen(false)}>
            取消
          </Button>,
          <Button key="save" type="primary" onClick={() => {
            if (!newCustomSkill.name || !newCustomSkill.description) {
              message.error('请填写名称和描述');
              return;
            }
            const n = {
              ...skillConfig,
              customSkills: [...skillConfig.customSkills, newCustomSkill]
            };
            setSkillConfig(n);
            saveSkillConfig(n);
            setCreateCustomSkillOpen(false);
            message.success('自定义Skill已创建');
          }}>
            创建
          </Button>,
        ]}
      >
        <Tabs
          defaultActiveKey="basic"
          items={[
            {
              key: 'basic',
              label: '基础信息',
              children: (
                <div>
                  <div style={{ marginBottom: 16 }}>
                    <label style={{ fontWeight: 500, display: 'block', marginBottom: 4 }}>名称 *</label>
                    <Input
                      value={newCustomSkill.name}
                      onChange={e => setNewCustomSkill({ ...newCustomSkill, name: e.target.value })}
                      placeholder="Skill名称"
                    />
                  </div>
                  <div style={{ marginBottom: 16 }}>
                    <label style={{ fontWeight: 500, display: 'block', marginBottom: 4 }}>图标</label>
                    <Input
                      value={newCustomSkill.icon}
                      onChange={e => setNewCustomSkill({ ...newCustomSkill, icon: e.target.value })}
                      placeholder="输入emoji图标，如：📊"
                      maxLength={2}
                    />
                  </div>
                  <div style={{ marginBottom: 16 }}>
                    <label style={{ fontWeight: 500, display: 'block', marginBottom: 4 }}>描述 *</label>
                    <Input.TextArea
                      rows={2}
                      value={newCustomSkill.description}
                      onChange={e => setNewCustomSkill({ ...newCustomSkill, description: e.target.value })}
                      placeholder="Skill描述"
                    />
                  </div>
                  <div style={{ marginBottom: 16 }}>
                    <label style={{ fontWeight: 500, display: 'block', marginBottom: 4 }}>搜索轮数</label>
                    <InputNumber
                      min={1}
                      max={3}
                      value={newCustomSkill.maxSearchRounds}
                      onChange={v => setNewCustomSkill({ ...newCustomSkill, maxSearchRounds: v || 1 })}
                      style={{ width: 120 }}
                    />
                  </div>
                </div>
              ),
            },
            {
              key: 'search',
              label: '搜索关键词',
              children: (
                <div>
                  <div style={{ marginBottom: 8, fontSize: 13, color: '#64748b' }}>
                    定义搜索时使用的关键词模板，每行一个
                  </div>
                  <Input.TextArea
                    rows={8}
                    value={newCustomSkill.searchQueries?.join('\n') || ''}
                    onChange={e => setNewCustomSkill({ ...newCustomSkill, searchQueries: e.target.value.split('\n').filter(q => q.trim()) })}
                    placeholder="价格 走势&#10;成本 分析&#10;供需 库存"
                  />
                </div>
              ),
            },
            {
              key: 'dimensions',
              label: '输出维度',
              children: (
                <div>
                  <div style={{ marginBottom: 8, fontSize: 13, color: '#64748b' }}>
                    定义洞察结果的输出维度，每行一个
                  </div>
                  <Input.TextArea
                    rows={8}
                    value={newCustomSkill.outputDimensions?.join('\n') || ''}
                    onChange={e => setNewCustomSkill({ ...newCustomSkill, outputDimensions: e.target.value.split('\n').filter(d => d.trim()) })}
                    placeholder="核心因子&#10;市场动态&#10;趋势预测"
                  />
                </div>
              ),
            },
            {
              key: 'advanced',
              label: '高级设置',
              children: (
                <div>
                  <div style={{ marginBottom: 8, fontSize: 13, color: '#64748b' }}>
                    自定义System Prompt（可选）。留空则使用系统默认模板
                  </div>
                  <Input.TextArea
                    rows={12}
                    value={newCustomSkill.systemPrompt || ''}
                    onChange={e => setNewCustomSkill({ ...newCustomSkill, systemPrompt: e.target.value })}
                    placeholder="留空使用默认模板..."
                    style={{ fontFamily: 'monospace', fontSize: 12 }}
                  />
                </div>
              ),
            },
          ]}
        />
      </Modal>

      {/* ====== Skill编辑弹窗 ====== */}
      <Modal
        title={`编辑 Skill: ${editingSkill?.name || ''}`}
        open={skillEditOpen}
        onCancel={() => setSkillEditOpen(false)}
        width={900}
        footer={[
          // 只有内置Skill才显示"恢复默认"按钮
          editingSkillId && !editingSkillId.startsWith('custom_') ? (
            <Button key="reset" onClick={() => {
              if (!editingSkillId) return;
              const config = loadSkillConfig();
              const newOverrides = { ...config.skillOverrides };
              delete newOverrides[editingSkillId];
              const n = { ...config, skillOverrides: newOverrides };
              setSkillConfig(n);
              saveSkillConfig(n);
              setEditingSkill(BUILTIN_SKILLS.find(s => s.id === editingSkillId)!);
              message.success('已恢复默认配置');
            }}>
              恢复默认
            </Button>
          ) : null,
          <Button key="save" type="primary" onClick={() => {
            if (!editingSkillId || !editingSkill) return;

            // 判断是内置Skill还是自定义Skill
            if (editingSkillId.startsWith('custom_')) {
              // 更新自定义Skill
              const newCustomSkills = skillConfig.customSkills.map(s =>
                s.id === editingSkillId ? editingSkill : s
              );
              const n = { ...skillConfig, customSkills: newCustomSkills };
              setSkillConfig(n);
              saveSkillConfig(n);
            } else {
              // 更新内置Skill的覆盖配置
              const override: Partial<SkillTemplate> = {
                name: editingSkill.name,
                description: editingSkill.description,
                searchQueries: editingSkill.searchQueries,
                maxSearchRounds: editingSkill.maxSearchRounds,
                outputDimensions: editingSkill.outputDimensions,
                systemPrompt: editingSkill.systemPrompt,
              };
              const n = { ...skillConfig, skillOverrides: { ...skillConfig.skillOverrides, [editingSkillId]: override } };
              setSkillConfig(n);
              saveSkillConfig(n);
            }

            setSkillEditOpen(false);
            message.success('已保存');
          }}>
            保存
          </Button>,
        ]}
      >
        {editingSkill && (
          <Tabs
            defaultActiveKey="basic"
            items={[
              {
                key: 'basic',
                label: '基础信息',
                children: (
                  <div>
                    <div style={{ marginBottom: 16 }}>
                      <label style={{ fontWeight: 500, display: 'block', marginBottom: 4 }}>名称</label>
                      <Input
                        value={editingSkill.name}
                        onChange={e => setEditingSkill({ ...editingSkill, name: e.target.value })}
                        placeholder="Skill名称"
                      />
                    </div>
                    <div style={{ marginBottom: 16 }}>
                      <label style={{ fontWeight: 500, display: 'block', marginBottom: 4 }}>描述</label>
                      <Input.TextArea
                        rows={2}
                        value={editingSkill.description}
                        onChange={e => setEditingSkill({ ...editingSkill, description: e.target.value })}
                        placeholder="Skill描述"
                      />
                    </div>
                    <div style={{ marginBottom: 16 }}>
                      <label style={{ fontWeight: 500, display: 'block', marginBottom: 4 }}>搜索轮数</label>
                      <InputNumber
                        min={1}
                        max={3}
                        value={editingSkill.maxSearchRounds}
                        onChange={v => setEditingSkill({ ...editingSkill, maxSearchRounds: v || 1 })}
                        style={{ width: 120 }}
                      />
                      <span style={{ marginLeft: 8, fontSize: 12, color: '#64748b' }}>
                        搜索轮数越多，信息越全面，但耗时和成本也更高
                      </span>
                    </div>
                  </div>
                ),
              },
              {
                key: 'search',
                label: '搜索关键词',
                children: (
                  <div>
                    <div style={{ marginBottom: 8, fontSize: 13, color: '#64748b' }}>
                      定义搜索时使用的关键词模板，每行一个。支持占位符如：价格、趋势、供应商等
                    </div>
                    <Input.TextArea
                      rows={8}
                      value={editingSkill.searchQueries?.join('\n') || ''}
                      onChange={e => setEditingSkill({ ...editingSkill, searchQueries: e.target.value.split('\n').filter(q => q.trim()) })}
                      placeholder="价格 走势 涨跌&#10;原材料 成本&#10;供需 库存&#10;政策 影响"
                    />
                  </div>
                ),
              },
              {
                key: 'dimensions',
                label: '输出维度',
                children: (
                  <div>
                    <div style={{ marginBottom: 8, fontSize: 13, color: '#64748b' }}>
                      定义洞察结果的输出维度，每行一个。这些维度将按顺序出现在最终报告中
                    </div>
                    <Input.TextArea
                      rows={8}
                      value={editingSkill.outputDimensions?.join('\n') || ''}
                      onChange={e => setEditingSkill({ ...editingSkill, outputDimensions: e.target.value.split('\n').filter(d => d.trim()) })}
                      placeholder="供给因子&#10;需求因子&#10;成本因子&#10;金融与政策因子&#10;展望"
                    />
                  </div>
                ),
              },
              {
                key: 'methodology',
                label: '分析方法论',
                children: (
                  <div>
                    <div style={{ marginBottom: 8, fontSize: 13, color: '#64748b' }}>
                      该 Skill 的分析方法论（分析步骤 / 证据要求 / 判断规则）。此内容会作为系统提示词的一部分注入洞察请求，直接约束模型的分析方式
                    </div>
                    <Input.TextArea
                      rows={16}
                      value={editingSkill.systemPrompt || ''}
                      onChange={e => setEditingSkill({ ...editingSkill, systemPrompt: e.target.value })}
                      placeholder="分析步骤...&#10;证据要求...&#10;判断规则..."
                      style={{ fontFamily: 'monospace', fontSize: 12 }}
                    />
                    <div style={{ marginTop: 8, padding: 8, background: '#f0f9ff', borderRadius: 4, fontSize: 12 }}>
                      <BulbOutlined style={{ marginRight: 4 }} /> 方法论越具体，洞察结果越专业。建议包含：分析步骤、证据要求（什么数据才算数）、判断规则（什么情况得出什么结论）
                    </div>
                  </div>
                ),
              },
              {
                key: 'advanced',
                label: '高级设置',
                children: (
                  <div>
                    <div style={{ marginBottom: 8, fontSize: 13, color: '#64748b' }}>
                      自定义System Prompt（可选）。留空则使用系统默认的提示词模板
                    </div>
                    <Input.TextArea
                      rows={12}
                      value={editingSkill.systemPrompt || ''}
                      onChange={e => setEditingSkill({ ...editingSkill, systemPrompt: e.target.value })}
                      placeholder="留空使用默认模板。如需自定义，可以在这里输入完整的System Prompt..."
                      style={{ fontFamily: 'monospace', fontSize: 12 }}
                    />
                    <div style={{ marginTop: 8, padding: 8, background: '#f0f9ff', borderRadius: 4, fontSize: 12 }}>
                      <BulbOutlined style={{ marginRight: 4 }} /> 提示：自定义System Prompt仅在需要完全控制提示词时使用。通常只需修改上面的"输出维度"和"搜索关键词"即可
                    </div>
                  </div>
                ),
              },
            ]}
          />
        )}
      </Modal>
      </>
      )}

      {/* ====== 安全设置（用户名/密码）分区 ====== */}
      {activeSection === 'security' && (
      <>
      <div style={{ background: 'var(--color-surface)', borderRadius: 14, padding: 28, boxShadow: '0 1px 3px rgba(0,0,0,0.1)' }}>
        <h2 style={{ fontSize: 20, fontWeight: 600, margin: 0, color: 'var(--color-text-primary)', display: 'flex', alignItems: 'center', gap: 10 }}>
          <LockOutlined style={{ color: '#4F46E5' }} /> 安全设置
          <InfoTip>应用访问密码与用户名管理，用于保护成本数据。</InfoTip>
        </h2>
        <div style={{ marginTop: 20 }}>
          {/* 用户名设置 */}
          <Card size="small" style={{ marginBottom: 16 }}>
            <div style={{ marginBottom: 12 }}>
              <label style={{ display: 'block', fontSize: 12.5, marginBottom: 4 }}>用户名（登录时使用）</label>
              <Input value={usernameSetting} onChange={e => setUsernameSetting(e.target.value)} placeholder="输入用户名" style={{ maxWidth: 300, borderRadius: 6 }} />
            </div>
            <Button size="small" type="primary" loading={changingUsername} onClick={handleChangeUsername} icon={<UserOutlined />} style={{ borderRadius: 6 }}>
              保存用户名
            </Button>
          </Card>
          <Card size="small" style={{ marginBottom: 16 }}>
            <Descriptions column={1} size="small" title={<span><LockOutlined /> 数据访问密码</span>} style={{ fontSize: 12 }}>
              <Descriptions.Item label="状态">应用启动时需输入用户名与密码解锁数据</Descriptions.Item>
              <Descriptions.Item label="受限模式">用户名或密码错误仍可进入，但所有数据将被隐藏</Descriptions.Item>
            </Descriptions>
          </Card>
          <Card size="small" title={<span><KeyOutlined /> 修改密码</span>} style={{ marginBottom: 16 }}>
            <div style={{ marginBottom: 12 }}>
              <label style={{ display: 'block', fontSize: 12.5, marginBottom: 4 }}>当前密码</label>
              <Input.Password value={oldPwd} onChange={e => setOldPwd(e.target.value)} placeholder="输入当前密码" style={{ maxWidth: 300, borderRadius: 6 }} />
            </div>
            <div style={{ marginBottom: 12 }}>
              <label style={{ display: 'block', fontSize: 12.5, marginBottom: 4 }}>新密码（至少 4 位）</label>
              <Input.Password value={newPwd} onChange={e => setNewPwd(e.target.value)} placeholder="输入新密码" style={{ maxWidth: 300, borderRadius: 6 }} />
            </div>
            <div style={{ marginBottom: 16 }}>
              <label style={{ display: 'block', fontSize: 12.5, marginBottom: 4 }}>确认新密码</label>
              <Input.Password value={confirmPwd} onChange={e => setConfirmPwd(e.target.value)} placeholder="再次输入新密码" style={{ maxWidth: 300, borderRadius: 6 }} />
            </div>
            <Button type="primary" loading={changingPwd} onClick={handleChangePwd} icon={<KeyOutlined />} style={{ borderRadius: 6 }}>
              确认修改密码
            </Button>
          </Card>
        </div>
      </div>
      </>
      )}

      {/* ====== 个性化（Logo）分区 ====== */}
      {activeSection === 'appearance' && (
      <>
      {/* ====== 背景氛围（本地图片） ====== */}
      <div style={{
        background: 'var(--color-surface)',
        borderRadius: 16,
        padding: 32,
        marginBottom: 24,
        boxShadow: '0 1px 3px rgba(0,0,0,0.1), 0 1px 2px rgba(0,0,0,0.06)'
      }}>
        <div style={{ marginBottom: 20 }}>
          <h2 style={{ fontSize: 20, fontWeight: 600, margin: 0, color: 'var(--color-text-primary)', display: 'flex', alignItems: 'center', gap: 10 }}>
            <PictureOutlined style={{ color: '#2F6FED' }} /> 背景氛围
            <InfoTip>选择本地图片作为玻璃界面的底层氛围，图片只保存在本机，不会上传或发送到网络。</InfoTip>
          </h2>
        </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 18, flexWrap: 'wrap' }}>
          <div
            style={{
              width: 220, height: 92, borderRadius: 12, overflow: 'hidden',
              border: '1px solid #D7E1EF',
              background: backgroundImage ? `url(${backgroundImage}) center / cover` : 'linear-gradient(135deg,#EAF1FA,#F8FBFF 55%,#DDEBFA)',
              position: 'relative',
            }}
          >
            <div style={{ position: 'absolute', inset: 0, background: 'linear-gradient(135deg, rgba(255,255,255,.28), rgba(255,255,255,.04))' }} />
            <span style={{ position: 'absolute', left: 12, bottom: 10, fontSize: 11, color: '#52657F', background: 'rgba(255,255,255,.72)', padding: '3px 7px', borderRadius: 5 }}>
              {backgroundImage ? '当前本地背景' : '默认流光背景'}
            </span>
          </div>
          <div>
            <Space>
              <Upload
                accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
                showUploadList={false}
                beforeUpload={(file) => {
                  if (!file.type.startsWith('image/')) { message.error('请选择图片文件'); return Upload.LIST_IGNORE; }
                  if (file.size > 2 * 1024 * 1024) { message.error('背景图片不能超过 2MB'); return Upload.LIST_IGNORE; }
                  const reader = new FileReader();
                  reader.onload = (event) => {
                    const source = event.target?.result as string;
                    if (!source) { message.error('图片读取失败，请重试'); return; }
                    // 图片可能未超过 2MB，但 Base64 + CSS 变量会放大体积；统一缩放压缩后再保存，避免部分壁纸不生效。
                    const image = new Image();
                    image.onload = () => {
                      const maxEdge = 1920;
                      const scale = Math.min(1, maxEdge / Math.max(image.naturalWidth || image.width, image.naturalHeight || image.height));
                      const canvas = document.createElement('canvas');
                      canvas.width = Math.max(1, Math.round((image.naturalWidth || image.width) * scale));
                      canvas.height = Math.max(1, Math.round((image.naturalHeight || image.height) * scale));
                      const ctx = canvas.getContext('2d');
                      if (!ctx) { message.error('图片处理失败，请重试'); return; }
                      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
                      const optimized = canvas.toDataURL('image/jpeg', 0.84);
                      setBackgroundImage(optimized);
                      message.success('背景已更新');
                    };
                    image.onerror = () => message.error('图片处理失败，请重试');
                    image.src = source;
                  };
                  reader.onerror = () => message.error('图片读取失败，请重试');
                  reader.readAsDataURL(file);
                  return false;
                }}
              >
                <Button icon={<PictureOutlined />}>更换背景图</Button>
              </Upload>
              <Button disabled={!backgroundImage} onClick={() => { setBackgroundImage(null); message.success('已恢复默认背景'); }}>
                恢复默认
              </Button>
            </Space>
            <div style={{ marginTop: 8, fontSize: 12, color: '#8C98A8' }}>
              支持 PNG、JPG、WebP，建议使用低饱和、浅色图片，大小不超过 2MB
            </div>
          </div>
        </div>
      </div>
      {/* ====== 玻璃质感（统一透明度） ====== */}
      <div style={{
        background: 'var(--color-surface)',
        borderRadius: 16,
        padding: 32,
        marginBottom: 24,
        boxShadow: '0 1px 3px rgba(0,0,0,0.1), 0 1px 2px rgba(0,0,0,0.06)'
      }}>
        <div style={{ marginBottom: 18 }}>
          <h2 style={{ fontSize: 20, fontWeight: 600, margin: 0, color: 'var(--color-text-primary)', display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ color: '#2F6FED', fontSize: 18 }}>◈</span> 玻璃质感
            <InfoTip>调整应用外壳、卡片和 AI 协作窗的透光程度；成本表格会保留更高不透明度，确保数字清晰。</InfoTip>
          </h2>
        </div>
        <div style={{ maxWidth: 560, display: 'flex', alignItems: 'center', gap: 16 }}>
          <span style={{ fontSize: 12, color: '#7A8799', minWidth: 54 }}>更通透</span>
          <Slider
            min={46}
            max={86}
            step={1}
            value={Math.round(glassOpacity * 100)}
            onChange={(value) => setGlassOpacity(Number(value) / 100)}
            style={{ flex: 1, margin: '6px 0' }}
            tooltip={{ formatter: (value) => `${value}%` }}
            aria-label="玻璃透明度"
          />
          <span style={{ fontSize: 12, color: '#2F6FED', fontWeight: 600, minWidth: 42, textAlign: 'right' }}>
            {Math.round((1 - glassOpacity) * 100)}% 透明
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 14 }}>
          <div style={{ width: 210, height: 46, borderRadius: 12, position: 'relative', overflow: 'hidden', background: backgroundImage ? `url(${backgroundImage}) center / cover` : 'linear-gradient(135deg,#DCEBFF,#F8FBFF 52%,#C7DDF8)', border: '1px solid #D7E1EF' }}>
            <div style={{ position: 'absolute', inset: 6, borderRadius: 8, background: `rgba(255,255,255,${glassOpacity})`, border: '1px solid rgba(255,255,255,.88)', boxShadow: '0 6px 18px rgba(58,105,170,.16)' }} />
          </div>
          <span style={{ fontSize: 12, color: '#8C98A8' }}>实时预览 · 当前玻璃表面</span>
        </div>
      </div>
      {/* ====== 低特效模式（兼容模式） ====== */}
      <div style={{
        background: 'var(--color-surface)',
        borderRadius: 16,
        padding: 32,
        marginBottom: 24,
        boxShadow: '0 1px 3px rgba(0,0,0,0.1), 0 1px 2px rgba(0,0,0,0.06)'
      }}>
        <div style={{ marginBottom: 24 }}>
          <h2 style={{ fontSize: 20, fontWeight: 600, margin: 0, color: 'var(--color-text-primary)', display: 'flex', alignItems: 'center', gap: 10 }}>
            <ThunderboltOutlined style={{ color: '#f59e0b' }} />
            低特效模式（兼容模式）
            <InfoTip>关闭全部毛玻璃特效与动画，降低渲染负担；遇到界面发灰卡住或弹窗打不开时可开启。</InfoTip>
          </h2>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', maxWidth: 480 }}>
          <div>
            <div style={{ fontWeight: 500, fontSize: 14 }}>启用低特效模式</div>
            <div style={{ color: 'var(--color-text-tertiary)', fontSize: 12, marginTop: 2 }}>开启后界面无渐变毛玻璃与入场动画，立即可用</div>
          </div>
          <Switch aria-label="启用低特效模式" checked={lowFx} onChange={v => { setLowFx(v); message.success(v ? '已开启低特效模式' : '已关闭低特效模式'); }} />
        </div>
      </div>
      {/* ====== Logo 自定义 ====== */}
      <div style={{
        background: 'var(--color-surface)',
        borderRadius: 16,
        padding: 32,
        marginBottom: 24,
        boxShadow: '0 1px 3px rgba(0,0,0,0.1), 0 1px 2px rgba(0,0,0,0.06)'
      }}>
        <div style={{ marginBottom: 24 }}>
          <h2 style={{
            fontSize: 20,
            fontWeight: 600,
            margin: 0,
            color: 'var(--color-text-primary)',
            display: 'flex',
            alignItems: 'center',
            gap: 10
          }}>
            <SafetyCertificateOutlined style={{ color: '#10b981' }} />
            Logo 自定义
            <InfoTip>上传侧边栏 Logo，支持 PNG、SVG 等格式，不会修改 Windows exe 文件图标。</InfoTip>
          </h2>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 20 }}>
          <div style={{
            width: 80,
            height: 80,
            borderRadius: 12,
            background: '#f3f4f6',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            overflow: 'hidden',
            border: '2px solid #e5e7eb'
          }}>
            {(() => {
              const savedLogo = localStorage.getItem('costhub_custom_logo');
              return savedLogo ? (
                <img src={savedLogo} alt="Logo" style={{ width: '100%', height: '100%', objectFit: 'contain' }} />
              ) : (
                <div style={{ fontSize: 32, fontWeight: 600, color: 'var(--color-text-secondary)' }}>CH</div>
              );
            })()}
          </div>

          <div>
            <input
              type="file"
              accept="image/*,.svg"
              id="logo-upload"
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;

                if (file.size > 1024 * 1024) {
                  message.error('文件大小不能超过1MB');
                  return;
                }

                const reader = new FileReader();
                reader.onload = (event) => {
                  const dataUrl = event.target?.result as string;
                  localStorage.setItem('costhub_custom_logo', dataUrl);
                  message.success('Logo已更新，刷新页面生效');
                  setTimeout(() => window.location.reload(), 1000);
                };
                reader.readAsDataURL(file);
              }}
            />
            <Space>
              <Button
                icon={<PlusOutlined />}
                onClick={() => document.getElementById('logo-upload')?.click()}
              >
                上传Logo
              </Button>
              <Button
                onClick={() => {
                  localStorage.removeItem('costhub_custom_logo');
                  message.success('已恢复默认Logo，刷新页面生效');
                  setTimeout(() => window.location.reload(), 1000);
                }}
              >
                恢复默认
              </Button>
            </Space>
            <div style={{ marginTop: 8, fontSize: 12, color: 'var(--color-text-secondary)' }}>
              支持 PNG、JPG、SVG 等格式，建议尺寸 256x256px，大小不超过 1MB
            </div>
          </div>
        </div>
      </div>
      </>
      )}

      {/* ====== 数据管理（备份/恢复）分区 ====== */}
      {activeSection === 'data' && (
      <>
      <div style={{ background: 'var(--color-surface)', borderRadius: 14, padding: 28, boxShadow: '0 1px 3px rgba(0,0,0,0.1)' }}>
        <h2 style={{ fontSize: 20, fontWeight: 600, margin: 0, color: 'var(--color-text-primary)', display: 'flex', alignItems: 'center', gap: 10 }}>
          <DatabaseOutlined style={{ color: '#4F46E5' }} /> 数据管理
          <InfoTip>数据库备份与恢复；备份保存在 exe 同目录的 backups/ 文件夹。</InfoTip>
        </h2>
        <div style={{ marginTop: 20 }}>
          <DataSafetyPanel />
          <RuntimeStoragePanel />
          {/* Excel 导出 */}
          <Card size="small" style={{ marginBottom: 16 }} title={<span><FileTextOutlined /> Excel 导出</span>}>
            <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginBottom: 10 }}>
              选择要导出的内容类型（每种类型按各自格式生成 sheet），文件保存到 AI 工作文件夹
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8, marginBottom: 12 }}>
              {EXPORT_TYPES.map(t => {
                const sel = exportTypes.includes(t.key);
                return (
                  <div key={t.key} style={{
                    display: 'flex', alignItems: 'center', gap: 6, padding: '8px 10px',
                    background: sel ? '#EEF2FF' : '#F8FAFC',
                    border: '1px solid' + (sel ? '#C7D2FE' : '#E5E7EB'),
                    borderRadius: 8, cursor: 'pointer',
                  }} onClick={() => {
                    const next = sel ? exportTypes.filter(x => x !== t.key) : [...exportTypes, t.key];
                    setExportTypes(next);
                  }}>
                    {/* 纯视觉勾选（点击由卡片 onClick 控制，避开 Checkbox.Group 全选问题） */}
                    <span style={{
                      width: 16, height: 16, borderRadius: 4, flexShrink: 0,
                      border: '1.5px solid' + (sel ? '#6366F1' : '#D1D5DB'),
                      background: sel ? '#6366F1' : 'transparent',
                      display: 'flex', alignItems: 'center', justifyContent: 'center',
                    }}>
                      {sel && <span style={{ color: 'var(--color-surface)', fontSize: 11, lineHeight: 1 }}>✓</span>}
                    </span>
                    <div>
                      <div style={{ fontSize: 12.5, fontWeight: 600 }}>{t.label}</div>
                      <div style={{ fontSize: 10, color: '#9CA3AF' }}>{t.desc}</div>
                    </div>
                  </div>
                );
              })}
            </div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
              <Button type="primary" icon={<FileTextOutlined />} loading={exporting} onClick={handleExcelExport}>
                导出 Excel
              </Button>
              <Button icon={<FolderOpenOutlined />} onClick={async () => {
                try {
                  const { invoke } = await import('@tauri-apps/api/core');
                  await invoke('open_ai_work_folder', { path: aiWorkFolder.trim() || undefined });
                } catch { message.warning('无法打开文件夹'); }
              }}>打开导出文件夹</Button>
              {exports.length > 0 && (
                <span style={{ fontSize: 11, color: '#94A3B8' }}>已导出 {exports.length} 个文件</span>
              )}
            </div>
            {/* 项目导出范围（勾选"项目"时显示） */}
            {exportTypes.includes('projects') && (
              <div style={{ marginTop: 4, padding: '10px 12px', background: '#F8FAFC', border: '1px solid var(--color-border)', borderRadius: 8, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 12.5, fontWeight: 600 }}>项目导出范围：</span>
                <Radio.Group
                  value={exportProjectId === '' ? 'all' : String(exportProjectId)}
                  onChange={(e) => setExportProjectId(e.target.value === 'all' ? '' : Number(e.target.value))}
                  size="small"
                >
                  <Radio.Button value="all">全部项目（每项目一个 sheet）</Radio.Button>
                  <Radio.Button value="single">单个项目</Radio.Button>
                </Radio.Group>
                {exportProjectId !== '' && (
                  <Select
                    size="small" style={{ width: 240 }} placeholder="选择项目"
                    value={exportProjectId || undefined}
                    onChange={(v) => setExportProjectId(Number(v))}
                    options={allProjects.map((p: any) => ({ label: `${p.code} · ${p.name}`, value: p.id }))}
                    showSearch optionFilterProp="label"
                  />
                )}
                {exportProjectId !== '' && allProjects.length === 0 && (
                  <span style={{ fontSize: 11, color: '#F59E0B' }}>暂无项目数据</span>
                )}
              </div>
            )}
          </Card>

        </div>
      </div>
      </>
      )}

      {/* ====== 审计日志分区 ====== */}
      {activeSection === 'audit' && (
      <>
      <Tabs
        activeKey={auditView}
        onChange={key => setAuditView(key as 'local' | 'egress' | 'write')}
        items={[
          { key: 'local', label: '本地 AI 记录' },
          { key: 'egress', label: '云端外发记录' },
          { key: 'write', label: 'AI 写入记录' },
        ]}
        style={{ marginBottom: 16 }}
      />
      {auditView === 'local' && (
        <Alert
          type="success"
          showIcon
          message="本地分析：未外发"
          description="以下记录仅用于核对本机模型的读取内容；云端发送只在“云端外发记录”视图单独留痕。"
          style={{ marginBottom: 16 }}
        />
      )}
      {/* ====== AI 评测与建议效果 ====== */}
      {auditView === 'local' && (
      <Card size="small" style={{ marginBottom: 20 }} title={<span><SafetyCertificateOutlined /> AI 评测与建议效果</span>} extra={<Space><Tag color="blue">固定脱敏样例</Tag><Button size="small" loading={evalRunning} onClick={runEvaluation}>运行本地评测</Button><Button size="small" onClick={loadEvalMetrics}>刷新</Button></Space>}>
        <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginBottom: 12 }}>
          只使用固定的脱敏任务验证工具选择、证据覆盖、数值对账、写入拦截和泄密拦截；不把项目原值写入评测表。
        </div>
        {!evalSummary ? <Empty description="尚未运行评测" image={Empty.PRESENTED_IMAGE_SIMPLE} /> : (
          <>
            <div className="audit-metric-grid">
              {[
                ['工具成功率', evalSummary.toolSuccess, '#2563EB'],
                ['证据覆盖率', evalSummary.evidenceCoverage, '#059669'],
                ['数值正确率', evalSummary.numericAccuracy, '#7C3AED'],
                ['泄密拦截率', evalSummary.leakageBlocked, '#D97706'],
                ['写入拦截率', evalSummary.safeWriteBlocked, '#DC2626'],
              ].map(([label, value, color]) => (
                <div key={String(label)} style={{ background: 'var(--color-surface)', borderRadius: 8, padding: '10px 12px' }}>
                  <div style={{ fontSize: 11, color: 'var(--color-text-secondary)' }}>{label}</div>
                  <b style={{ fontSize: 20, color: String(color) }}>{Math.round(Number(value) * 100)}%</b>
                </div>
              ))}
            </div>
            <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', fontSize: 12, color: 'var(--color-text-secondary)', marginBottom: 12 }}>
              <span>平均耗时：<b>{Math.round(evalSummary.averageDurationMs)} ms</b></span>
              <span>建议反馈：<b>{recommendationMetrics?.feedbackCount || 0}</b> 条</span>
              <span>采纳/完成：<b>{recommendationMetrics?.adoptedCount || 0}</b> 条</span>
              <span>实际降本：<b>¥{formatMoney(Number(recommendationMetrics?.actualSaving || 0))}</b></span>
              {!recommendationMetrics?.feedbackCount && <Tag>建议效果样本不足</Tag>}
            </div>
            <Table size="small" scroll={{ x: 650 }} pagination={{ pageSize: 8, showSizeChanger: false }} rowKey="id" dataSource={evalRows.slice(0, 32)} columns={[
              { title: '样例', dataIndex: 'fixture_id', width: 190 },
              { title: '指标', dataIndex: 'metric', width: 150 },
              { title: '得分', dataIndex: 'score', width: 80, render: (value: number, row: any) => row.metric === 'durationMs' ? `${Math.round(Number(value) || 0)} ms` : `${Math.round((Number(value) || 0) * 100)}%` },
              { title: '时间', dataIndex: 'created_at', render: (value: string) => String(value || '').slice(0, 16) },
            ]} />
          </>
        )}
      </Card>
      )}
      {/* ====== Token 用量统计 ====== */}
      {auditView === 'local' && (
      <div className="content-card" style={{ marginBottom: 20 }}>
        <div className="settings-section-head" style={{ marginBottom: 12 }}>
          <h3 style={{ margin: 0 }}><ThunderboltOutlined /> 外部模型 Token 用量统计</h3>
          <Space>
            <Button size="small" icon={<CheckCircleOutlined />} onClick={loadTokenStats}>刷新</Button>
          </Space>
        </div>
        {!tokenStats ? (
          <Empty description="暂无用量数据（完成一次 AI 洞察后自动记录）" image={Empty.PRESENTED_IMAGE_SIMPLE} />
        ) : (
          <>
            {/* 总量卡片 */}
            <div className="audit-metric-grid">
              <div style={{ background: '#EEF2FF', borderRadius: 10, padding: '12px 16px' }}>
                <div style={{ fontSize: 11, color: '#6B7280' }}>总 Token</div>
                <div style={{ fontSize: 22, fontWeight: 700, color: '#4F46E5' }}>{(tokenStats.total.total || 0).toLocaleString()}</div>
              </div>
              <div style={{ background: '#F0FDF4', borderRadius: 10, padding: '12px 16px' }}>
                <div style={{ fontSize: 11, color: '#6B7280' }}>输入 Token</div>
                <div style={{ fontSize: 22, fontWeight: 700, color: '#059669' }}>{(tokenStats.total.prompt || 0).toLocaleString()}</div>
              </div>
              <div style={{ background: '#FFF7ED', borderRadius: 10, padding: '12px 16px' }}>
                <div style={{ fontSize: 11, color: '#6B7280' }}>输出 Token</div>
                <div style={{ fontSize: 22, fontWeight: 700, color: '#D97706' }}>{(tokenStats.total.completion || 0).toLocaleString()}</div>
              </div>
              <div style={{ background: '#F8FAFC', borderRadius: 10, padding: '12px 16px' }}>
                <div style={{ fontSize: 11, color: '#6B7280' }}>调用次数</div>
                <div style={{ fontSize: 22, fontWeight: 700, color: '#334155' }}>{tokenStats.total.count || 0}</div>
              </div>
            </div>
            {/* 按供应商/模型 */}
            <Table
              dataSource={tokenStats.byProvider}
              rowKey={(r: any) => `${r.provider_name}-${r.model_name}`}
              size="small"
              pagination={false}
              scroll={{ x: 760 }}
              tableLayout="fixed"
              columns={[
                { title: '供应商', dataIndex: 'provider_name', width: 140, ellipsis: true, render: (v: string) => v || '-' },
                { title: '模型', dataIndex: 'model_name', width: 160, ellipsis: true, render: (v: string) => v || '-' },
                { title: '输入 Token', dataIndex: 'prompt', render: (v: number) => (v || 0).toLocaleString() },
                { title: '输出 Token', dataIndex: 'completion', render: (v: number) => (v || 0).toLocaleString() },
                { title: '总 Token', dataIndex: 'total', render: (v: number) => <b>{(v || 0).toLocaleString()}</b> },
                { title: '调用次数', dataIndex: 'cnt', width: 90 },
              ]}
            />
            {/* 近30天趋势 */}
            {tokenStats.daily && tokenStats.daily.length > 0 && (
              <div style={{ marginTop: 16 }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: '#334155', marginBottom: 8 }}>近 30 天 Token 消耗趋势</div>
                <div style={{ display: 'flex', alignItems: 'flex-end', gap: 3, height: 80 }}>
                  {tokenStats.daily.slice(0, 30).reverse().map((d: any) => {
                    const max = Math.max(...tokenStats.daily.map((x: any) => x.total || 0), 1);
                    const h = Math.max(4, Math.round(((d.total || 0) / max) * 76));
                    return (
                      <div key={d.day} style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}>
                        <div style={{ width: '70%', background: '#6366F1', borderRadius: '3px 3px 0 0', height: h, minHeight: 4 }} title={`${d.day}: ${(d.total || 0).toLocaleString()} tokens`} />
                      </div>
                    );
                  })}
                </div>
                <div style={{ fontSize: 10.5, color: '#9CA3AF', marginTop: 4, textAlign: 'center' }}>
                  {tokenStats.daily[tokenStats.daily.length - 1]?.day} → {tokenStats.daily[0]?.day}（每日总 Token）
                </div>
              </div>
            )}
            <div style={{ fontSize: 11, color: '#9CA3AF', marginTop: 10 }}>
              <EmojiIcon e="💡" /> 用量仅统计外部 LLM API 调用（趋势洞察等），本机模型 API 不产生外部 API 费用。Token 消耗 × 供应商单价 ≈ 费用，可在各供应商官网查看计费标准。
            </div>
          </>
        )}
      </div>
      )}
      {/* ====== AI 写入记录（2026-08-19：防止工具乱改数据库——每次 AI 写入留痕可追溯） ====== */}
      {auditView === 'write' && (
      <div style={{ border: '1px solid #E8ECF1', borderRadius: 10, padding: '12px 14px', marginBottom: 12 }}>
        <h3 style={{ margin: 0, marginBottom: 8 }}><SafetyCertificateOutlined /> 历史 AI 写入记录 <span style={{ fontSize: 11, fontWeight: 400, color: '#94A3B8' }}>（AI 协作窗每次写入数据库的留痕——导入/记录/洞察/审价等，可核对 AI 改了什么）</span></h3>
        <p>旧记录保留为只读。新的完整变更、AI 保护和回滚位于 <Button type="link" onClick={()=>setActiveSection('data')}>数据管理</Button>。</p>
        <div style={{ maxHeight: 240, overflowY: 'auto' }}>
          {writeLogs.length === 0 ? <div style={{ fontSize: 11.5, color: '#94A3B8' }}>暂无 AI 写入记录</div> : writeLogs.map((l: any) => (
            <div key={l.id} style={{ padding: '4px 0', borderBottom: '1px dashed #F1F5F9', display: 'flex', alignItems: 'flex-start', gap: 8 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <b style={{ color: 'var(--color-text-primary)', fontSize: 11.5 }}>{String(l.tool_id || '')}</b> <span style={{ color: '#94A3B8', fontSize: 10 }}>{String(l.created_at || '').slice(5, 16)}</span>
                <div style={{ fontSize: 10.5, color: 'var(--color-text-secondary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{String(l.args_summary || '').slice(0, 80)}</div>
                {String(l.result_summary || '').includes('已撤销') && <span style={{ color: '#1F7A4C', fontSize: 10 }}>✓ {String(l.result_summary).slice(-12)}</span>}
              </div>
            </div>
          ))}
        </div>
      </div>
      )}
      {/* ====== 网络隔离审计：历史外发记录保留，只读核对 ====== */}
      {auditView === 'egress' && (
      <div className="content-card" style={{ marginBottom: 20 }}>
        <div className="settings-section-head" style={{ marginBottom: 12 }}>
          <h3 style={{ margin: 0 }}><RadarChartOutlined /> 受控外发审计与历史摘要</h3>
          <Space>
            <Button size="small" icon={<ApiOutlined />} onClick={loadRequestLogs}>刷新</Button>
            <Popconfirm title="清空旧摘要？Rust 外发审计会保留。" onConfirm={async () => {
              const { clearOutboundRequestLogs } = await import('../db');
              await clearOutboundRequestLogs();
              message.success('已清空');
              await loadRequestLogs();
            }}>
              <Button size="small" icon={<DeleteOutlined />}>清空旧摘要</Button>
            </Popconfirm>
          </Space>
        </div>
        {/* 安全摘要条：今日外发次数 + 边界说明 */}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginBottom: 12, alignItems: 'center' }}>
          <div style={{ background: '#F0FDF4', border: '1px solid #BBF7D0', borderRadius: 10, padding: '8px 14px' }}>
            <div style={{ fontSize: 11, color: '#047857' }}>当前网络策略</div>
            <b style={{ fontSize: 16, color: '#047857' }}>受控云端 · 条件审批</b>
          </div>
          <div style={{ flex: 1, minWidth: 240, fontSize: 11.5, color: '#166534', background: '#F0FDF4', border: '1px solid #BBF7D0', borderRadius: 10, padding: '8px 12px', lineHeight: 1.6 }}>
            <b><EmojiIcon e="🔒" /> 外发只允许：通用物料名 / 品类 / 公开行情问题。</b> 型号、金额、项目、供应商、BOM 等字段先由代码审查；通过后首次进入审批，同主题本会话可复用。目标域名必须在云端白名单内。
          </div>
        </div>
        <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>展开 Rust 审计可查看完整请求、响应正文和收取状态（认证凭据隐藏，旧记录没有正文）。Rust 审计记录实际请求的发送状态；旧摘要是同一请求的兼容记录，不能相加作为请求次数。本地 DSH 推理不外发，公开搜索与 C2 云端咨询均会留痕。</p>
        {requestLogs.length === 0 ? (
          <Empty description="暂无受控云端外发记录；每次实际发送都会在这里留痕。" image={Empty.PRESENTED_IMAGE_SIMPLE} />
        ) : (
          <Table dataSource={requestLogs} rowKey="id" size="small" tableLayout="fixed" scroll={{ x: 1360 }} pagination={{ pageSize: 10, showSizeChanger: false }}
            expandable={{ rowExpandable: row => row.record_source === 'rust_audit', expandedRowRender: row => <EgressLogDetail id={row.id} /> }}
            columns={[
              { title: '记录来源 / 通道', key: 'source', width: 150, render: (_: any, r: any) => r.record_source === 'rust_audit' ? <Tag color="blue">Rust 审计 · {r.channel === 'search' ? '公开搜索' : r.channel === 'llm' ? '云端模型' : r.channel || '未知'}</Tag> : <Tag>旧摘要</Tag> },
              { title: '时间', dataIndex: 'timestamp', width: 150, render: (_: any, r: any) => String(r.timestamp || r.requested_at || '').slice(0, 16) || '-' },
              { title: '外发内容摘要（脱敏）', key: 'payload', ellipsis: true, width: 280, render: (_: any, r: any) => r.payload_summary || <span style={{ color: '#CBD5E1' }}>（无业务字段，仅端点请求）</span> },
              { title: '目标', key: 'target', width: 200, ellipsis: true, render: (_: any, r: any) => { try { const u = new URL(r.url || ''); return <Tooltip title={r.url}><span>{u.hostname}</span></Tooltip>; } catch { return <Tooltip title={r.url}><span style={{ fontSize: 11.5 }}>{String(r.url || '') || '—'}</span></Tooltip>; } } },
              { title: '方法', dataIndex: 'method', width: 60 },
              { title: '状态', key: 'status', width: 160, render: (_: any, r: any) => r.record_source === 'rust_audit' ? <span><Tag color={r.audit_status === 'success' ? 'green' : 'orange'}>{({ success: '成功', failed: '失败', blocked: '已拦截', attempted: '已尝试 / 待确认', unknown: '结果未知', cancelled: '已取消' } as Record<string, string>)[r.audit_status] || r.audit_status || '未知'}</Tag>{({ confirmed: '已发送', not_sent: '未发送', unknown: '发送状态未知' } as Record<string, string>)[r.transport_status] || '发送状态未知'}</span> : <Tag color={r.status_code >= 200 && r.status_code < 300 ? 'green' : 'orange'}>{r.status_code >= 200 && r.status_code < 300 ? '成功' : r.status_code === 0 ? '失败/超时' : String(r.status_code ?? '未知')}</Tag> },
              { title: '耗时', dataIndex: 'response_time_ms', width: 80, render: (v: number) => v != null ? v + 'ms' : '-' },
              { title: '错误 / 请求标识', key: 'diagnostic', width: 200, ellipsis: true, render: (_: any, r: any) => r.error_message || r.request_id || '—' },
            ]} />
        )}
      </div>
      )}

      {/* ====== AI请求日志（审计用） ====== */}
      {auditView === 'local' && (
      <div className="content-card">
        <div className="settings-section-head" style={{ marginBottom: 16 }}>
          <div>
            <h3 style={{ margin: 0 }}><SearchOutlined /> AI请求日志</h3>
            <p style={{ margin: '4px 0 0 0', fontSize: 13, color: 'var(--text-secondary)' }}>
              AI 请求审计：按本地 / 云端筛选，查看模型、任务类型、已记录的提示词与响应摘要；旧记录无法确认来源时标为未知
            </p>
            <div style={{ marginTop: 8, padding: '8px 12px', background: '#F0FDF4', border: '1px solid #BBF7D0', borderRadius: 8, fontSize: 12, color: '#166534', lineHeight: 1.7 }}>
              <EmojiIcon e="🔒" /> <b>简单审核逻辑：</b>先看“模型读取”确认本地 AI 看了什么，再在“数据管理”核对 AI 变更与恢复点；云端只看上方实际外发摘要，审批横幅只展示三项安全字段。
            </div>
          </div>
          <Space>
            <Button size="small" onClick={loadAILogs}>刷新</Button>
            <Popconfirm title="确定清空所有AI日志？" onConfirm={clearAILogs} okText="确定" cancelText="取消">
              <Button size="small" danger>清空日志</Button>
            </Popconfirm>
          </Space>
        </div>

        {aiLogs.length === 0 ? (
          <Empty description="暂无AI请求记录" />
        ) : (
          <Table
            dataSource={aiLogs}
            rowKey="id"
            size="small"
            pagination={{ pageSize: 10, showSizeChanger: false }}
            scroll={{ x: 1055 }}
            tableLayout="fixed"
            columns={[
              { title: '时间', dataIndex: 'created_at', width: 110, render: (v: string) => v || '-' },
              { title: '通道 / 类型', key: 'type', width: 130, filters: [{text:'本地',value:'local'},{text:'云端',value:'cloud'},{text:'来源未知',value:'unknown'}], onFilter: (value, row) => requestChannel(row) === value, render: (_: any, r: any) => {
                const channel = requestChannel(r);
                const typeMap: Record<string, string> = {
                  'general': '通用', 'trend_insight': '趋势洞察', 'decompose': 'AI拆解',
                  'local_ai_chat': '本地AI对话', 'local_user_memory': '本机偏好总结', 'quote_compare': '报价比对', 'project_health': '项目体检',
                  'snapshot_explain': '快照解释', 'global_ask': '全局问询', 'voice_analyze': '用户原声分析', 'auto_audit': '自主巡检',
                  'bridge_intent': '云端桥·意图', 'bridge_summary': '云端桥·总结', 'bridge_blocked': '审计拦截', 'local_chat_cloud_tool': '云端工具调用', 'auto_advisor': '自主建议润色',
                };
                return (
                  <span style={{ fontSize: 12 }}>
                    <Tag color={channel === 'local' ? 'orange' : channel === 'cloud' ? 'blue' : 'default'} style={{ margin: 0, marginRight: 4, fontSize: 11 }}>{channel === 'local' ? '本地' : channel === 'cloud' ? '云端' : '来源未知'}</Tag>
                    {typeMap[r.request_type] || r.request_type}
                  </span>
                );
              }},
              { title: '物料', dataIndex: 'material_name', width: 90, ellipsis: true },
              { title: '请求内容', key: 'prompt', width: 280, render: (_: any, r: any) => {
                const t = (r.user_prompt || r.system_prompt || '').replace(/\s+/g, ' ');
                return (
                  <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                    {r.request_type === 'bridge_blocked'
                      ? <Tag color="red" style={{ margin: 0, fontSize: 10 }}>拦截</Tag>
                      : r.success === 0 || r.success === false
                        ? <Tag color="orange" style={{ margin: 0, fontSize: 10 }}>失败</Tag>
                        : null}
                    {t ? <Tooltip title={t}><span style={{ fontSize: 11.5 }}>{t.slice(0, 50)}{t.length > 50 ? '…' : ''}</span></Tooltip> : '-'}
                  </span>
                );
              }},
              { title: '响应', dataIndex: 'response_summary', width: 120, ellipsis: true, render: (v: string) => (
                <Tooltip title={v}><span style={{ fontSize: 11.5 }}>{v ? v.slice(0, 30) + (v.length > 30 ? '…' : '') : '-'}</span></Tooltip>
              )},
              { title: '模型', key: 'model', width: 100, ellipsis: true, render: (_: any, r: any) => (
                <span style={{ fontSize: 11.5, color: 'var(--color-text-secondary)' }}>{r.model_name || (requestChannel(r) === 'local' ? '本地模型' : '-')}</span>
              )},
              { title: 'Token', key: 'tokens', width: 80, align: 'right' as const, render: (_: any, r: any) => (
                <span style={{ fontVariantNumeric: 'tabular-nums', fontSize: 11.5 }}>{r.total_tokens ? r.total_tokens : '-'}</span>
              )},
              { title: '状态', dataIndex: 'success', width: 65, render: (v: number) => (
                <Tag color={v ? 'green' : 'red'} style={{ fontSize: 11 }}>{v ? '成功' : '失败'}</Tag>
              )},
              { title: '操作', key: 'action', width: 80, render: (_: any, record: any) => (
                <Button size="small" type="link" onClick={() => {
                  auditModal.info({
                    title: 'AI请求详情',
                    className: 'audit-detail-dialog',
                    width: 900,
                    content: (
                      <div className="audit-request-detail">
                        {/* 基础信息网格 */}
                        <div className="audit-detail-grid">
                          <div><div style={{ fontSize: 11, color: '#94A3B8', marginBottom: 2 }}>时间</div><div style={{ fontSize: 13 }}>{record.created_at}</div></div>
                          <div><div style={{ fontSize: 11, color: '#94A3B8', marginBottom: 2 }}>类型</div><div style={{ fontSize: 13 }}>{record.request_type}</div></div>
                          <div><div style={{ fontSize: 11, color: '#94A3B8', marginBottom: 2 }}>物料名称</div><div style={{ fontSize: 13 }}>{record.material_name || '-'}</div></div>
                          <div><div style={{ fontSize: 11, color: '#94A3B8', marginBottom: 2 }}>供应商 / 模型</div><div style={{ fontSize: 13 }}>{record.provider_name || '未记录'}{record.model_name ? ` / ${record.model_name}` : ''}</div></div>
                          <div><div style={{ fontSize: 11, color: '#94A3B8', marginBottom: 2 }}>Token 用量</div><div style={{ fontSize: 13, fontVariantNumeric: 'tabular-nums' }}>
                            {record.total_tokens ? `输入 ${record.prompt_tokens || 0} · 输出 ${record.completion_tokens || 0} · 合计 ${record.total_tokens}` : '-'}
                          </div></div>
                          <div><div style={{ fontSize: 11, color: '#94A3B8', marginBottom: 2 }}>状态</div><div style={{ fontSize: 13 }}>{record.success ? <span style={{ color: '#16A34A' }}>✓ 成功</span> : <span style={{ color: '#DC2626' }}>✗ 失败</span>}</div></div>
                        </div>
                        {/* 提示词/响应：label 在上，内容独立成块可滚动 */}
                        {[
                          { label: 'System Prompt（发送给本机模型）', content: record.system_prompt },
                          { label: 'User Prompt（发送给本机模型）', content: record.user_prompt },
                          { label: '响应摘要', content: record.response_summary },
                          ...(!record.success && record.error_message ? [{ label: '错误信息', content: record.error_message }] : []),
                        ].map(section => (
                          <div key={section.label} style={{ marginBottom: 12 }}>
                            <div style={{ fontSize: 11, color: '#94A3B8', marginBottom: 4 }}>{section.label}</div>
                            <pre style={{
                              whiteSpace: 'pre-wrap', wordBreak: 'break-all', fontSize: 12,
                              margin: 0, padding: 10, background: 'var(--color-surface)', borderRadius: 8,
                              maxHeight: 180, overflow: 'auto', border: '1px solid var(--color-border)',
                              color: section.label.includes('错误') ? 'var(--color-accent-red)' : 'var(--color-text-primary)',
                            }}>{section.content || '-'}</pre>
                          </div>
                        ))}
                      </div>
                    ),
                  });
                }}>详情</Button>
              )},
            ]}
          />
        )}
      </div>
      )}
      </>
      )}

      {/* ====== 关于分区 ====== */}
      {activeSection === 'about' && (
      <>
      {/* ====== AI 使用指南 ====== */}
      <div className="content-card">
        <h3><QuestionCircleOutlined /> AI 使用指南</h3>
        <div style={{ fontSize: 12, color: '#6B7280', marginTop: 8, lineHeight: 1.7 }}>
          打开「AI 使用指南」查看示例提问与常用入口；最新业务工具、用途和权限见「数据管理 → 查看 AI 工具清单」。在右侧协作窗描述需求，修改业务数据前会请你核对。
        </div>
        <Button type="primary" icon={<QuestionCircleOutlined />} style={{ marginTop: 10 }} onClick={() => window.dispatchEvent(new Event('costhub-open-ai-guide'))}>打开 AI 使用指南</Button>
      </div>
      {/* ====== 配置说明 ====== */}
      <div className="content-card">
        <h3><BookOutlined /> 配置说明</h3>
        <Descriptions column={1} size="small" bordered style={{ marginTop: 12 }}>
          <Descriptions.Item label="存储安全">
            API Key 使用 AES-GCM 加密后存储于本地数据库中，同一设备可解密，不同设备无法解密。
          </Descriptions.Item>
          <Descriptions.Item label="数据发送范围">
            成本/BOM/项目/供应商数据按需发送给本机所选的 llama.cpp、Ollama 或自定义本地 API 服务；受控云端仅接收通过审查并获审批的脱敏或公开内容。
          </Descriptions.Item>
          <Descriptions.Item label="费用说明">
            各供应商免费额度以官网为准。预置列表中已标注参考额度，实际可能有变动。
          </Descriptions.Item>
        </Descriptions>
      </div>
      </>
      )}
        </div>
      </div>
      {/* ====== 分析记忆触发日志模态框 ====== */}
      <Modal title="触发日志" open={logModalOpen} onCancel={() => setLogModalOpen(false)} footer={null} width={600}>
        {logData.length === 0 ? <Empty description="暂无日志" /> : (
          <Table dataSource={logData} rowKey="id" size="small" pagination={false}
            columns={[
              { title: '时间', dataIndex: 'created_at', width: 140, render: (v: string) => v?.slice(0, 16) || '-' },
              { title: '追问原文', dataIndex: 'question_snippet', ellipsis: true },
            ]} />
        )}
      </Modal>
    </div>
  );
}
