import { formatMoney } from '../formatMoney';
import {PageActivity,usePageActivity} from '../pageActivity';
import {observeResize} from '../observeResize';
import {getProjectOverviews,watchProjectOverviews} from '../projectOverviewData';
import SkuComparisonTable from '../components/SkuComparisonTable';
import { message, Alert, validateForm, reportFormError } from '../uiFeedback';
import { SupplierNameInput } from '../components/SupplierResourcePool';
import { consumeInsightTab } from '../insightNavigation';
import { lazy, Suspense, useEffect, useState, useMemo, useRef, useCallback } from 'react';
import { EmojiIcon } from '../iconMap';
import { Table, Button, Input, Select, Space, Modal, Form, InputNumber, Segmented, Tag, notification, Popconfirm, Tabs, Row, Col, Tooltip, Card, Statistic, Upload, DatePicker, Checkbox, AutoComplete, Radio, Badge, Drawer, Dropdown, Empty } from 'antd';
import { PlusOutlined, PlusCircleOutlined, EditOutlined, DeleteOutlined, CopyOutlined, FileTextOutlined, InboxOutlined, DollarOutlined, TagOutlined, LineChartOutlined, BarChartOutlined, ToolOutlined, CheckCircleOutlined, CloseCircleOutlined, ThunderboltOutlined, AimOutlined, BuildOutlined, HistoryOutlined, EyeOutlined, RobotOutlined, BulbOutlined, FullscreenOutlined, FullscreenExitOutlined } from '@ant-design/icons';
import * as XLSX from 'xlsx';
import ReactECharts from '../components/InteractiveChart';
import echarts from '../echartsSetup';
import { getProjects, saveProject, copyProject, setProjectReference, getProjectBOMs, getDeletedBOMItems, restoreBOMItem, addBOMItem, updateBOMItem, deleteBOMItem, getParts, getPriceHistory, getCostReviews, saveCostReview, deleteCostReview, getMeasures, deleteMeasure, savePart, getModules, getModuleItems, saveModule, getTargets, saveTarget, updateBOMRefProject, getProjectCostSnapshots, recordProjectCostSnapshot, deleteProjectCostSnapshot, getSnapshotBOMDetail, getProjectSuppliers, saveProjectSupplier, deleteProjectSupplier, getProjectSupplierPriceHistory, saveProjectSupplierPriceHistory, getSkus, saveSku, deleteSku, getAllSkuDiffs, getPartAliases, savePartAlias, getCompareCache, saveCompareCache, upsertInsight, normalizePartName, getInsights, markInsightRead, markInsightUnread, appendHandledInsight, removeHandledInsight, deletePartAliasExact, cleanupInsightStatus, getProjectBOMCustomColumns, saveProjectBOMCustomColumn, deleteProjectBOMCustomColumn, updateBOMCustomData, getDataChangeHistory } from '../db';
import { TIERS, PROJECT_STATUSES, PROJECT_TYPES, SCREEN_SIZES, RESOLUTIONS, REFRESH_RATES, PANEL_TYPES, MAIN_CATEGORIES, SUB_CATEGORIES, getCategoryColor } from '../constants';
import { getMainCategories, getSetting } from '../db';
import { startOllamaStream, logLocalAICall } from '../ollama';
import { calcSkuCost as calcSkuCostFn, effectiveSkuBom } from '../skuCalc';
import { computeProjectStatuses } from '../projectStatus';

import DataTable, { ColumnSettingsButton } from '../components/DataTable';
const Reports = lazy(() => import('./Reports'));
import { chartTooltip, chartAxisStyle, chartTextMuted, barGradient } from '../chartTheme';
import { runAiIdentifyOnce, buildRuleGroups, moduleFingerprint, partKey, buildInsights, filterStoredInsightGroups } from '../autoCompare';
import { getRecommendations, recordRecommendationOutcome } from '../db/ai';
import type { AiRecommendation } from '../ai/contracts';
import { bomExtendedCostStrict, bomPriceState, bomQuantityState, sumBomCostStrict } from '../ai/contracts';
import TenderWorkspace from '../components/TenderWorkspace';
import RecommendationCard from '../components/ai/RecommendationCard';
import CostPlanningWorkspace from '../components/CostPlanningWorkspace';
import CostPackageButton from '../components/CostPackageButton';
import MeasureFollowUpModal from '../components/MeasureFollowUpModal';
import { savingAmounts, savingDetail, SAVING_PHASES } from '../savingConfirmation';
import { bidPriceBasisLabel, formatQuoteMoney } from '../tenderQuote';
import { PENDING_MODULE } from '../quoteImportReview';
import ProjectOverviewPanel from '../components/ProjectOverviewPanel';
import ProjectSkuOverview from '../components/ProjectSkuOverview';
import PlatformFeeManager from '../components/PlatformFeeManager';
import { costWithPlatformFee, skuWithPlatformFee, platformMoney } from '../platformFee';
import QuoteImportReviewButton from '../components/QuoteImportReviewButton';
import { openQuoteFileWorkspace } from '../quoteFileTask';
import SkuBomEditor from '../components/SkuBomEditor';
import SkuProjectMergeButton from '../components/SkuProjectMergeButton';
import QuoteImportHistoryButton from '../components/QuoteImportHistoryButton';
import CostWallPanel from '../components/CostWallPanel';
import { downloadProjectBomTemplate } from '../excelTemplates';
import { getAllSkus,getProjectBOMVersions,getProjectBOMVersionLines,getTenderAwardBinding } from '../db';
import { getCategorySpecFields, getProjectSpecProfile, PRODUCT_CATEGORY_SUGGESTIONS } from '../db/architecture';
import {getSkuBomBasis,getTenderQuoteBatches} from '../db';
import {classificationBasis,classificationExportRows} from '../bomClassification';
import {bomQuoteSource} from '../quoteProvenance';

const PROJECT_WORKSPACES = [
  { key: 'bom', label: '报价与 BOM' },
  { key: 'competitor', label: '竞品对标' },
  { key: 'measures', label: '降本跟进' },
];
const PROJECT_TOOL_LABELS: Record<string, string> = {
  analysis: '报价与成本', tender: '供应商比价', sku: '配置差异',
  odm: '整机供应商', 'cost-history': '成本历史', reviews: '阶段评审', 'project-records': '项目记录',
};

export function resolveProjectView(tab: string) {
  const view = ({ overview: 'bom', planning: 'analysis', quote: 'tender', 'cost-wall': 'competitor' } as Record<string, string>)[tab] || tab;
  return PROJECT_WORKSPACES.some(item => item.key === view) || PROJECT_TOOL_LABELS[view] ? view : 'bom';
}

export default function Projects() {
  const pageActive=usePageActivity();
  const contextHeaderRef=useRef<HTMLDivElement>(null);
  const [projects, setProjects] = useState<any[]>([]);
  const [projectNavSkus,setProjectNavSkus]=useState<any[]>([]);
  const [categoryFilter, setCategoryFilter] = useState('');
  const [categories, setCategories] = useState<any[]>([]);
  // 品类管理
  const [catModalOpen, setCatModalOpen] = useState(false);
  const [platformFeeOpen, setPlatformFeeOpen] = useState(false);
  const [newCatName, setNewCatName] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<any>(null);
  const [form] = Form.useForm();
  const watchCategory = Form.useWatch('category', form);
  const productCategory = String(watchCategory ?? editing?.category ?? '未分类').trim() || '未分类';
  const [specFields, setSpecFields] = useState<any[]>([]);
  const [specReadyCategory, setSpecReadyCategory] = useState('');
  const [specError, setSpecError] = useState('');
  const [projectSaving, setProjectSaving] = useState(false);
  const openProjectEditor = (project: any = null) => {
    setEditing(project);
    form.resetFields();
    form.setFieldsValue({ project_type: '在研', stage: 'Charter', tier: '主流级', status: '进行中', category: '未分类', specs: '', platform_fee_rate: 0, profit_rate: 0, ...project, _specValues: {}, _initialSkus:project?[]:[{sku_code:'基础版',sku_name:'基础版'}] });
    setSpecReadyCategory('');
    setModalOpen(true);
  };
  useEffect(() => {
    if (modalOpen) form.setFieldValue('platform_fee_rate', categories.find(c => c.name === productCategory)?.platform_fee_rate ?? (editing?.category === productCategory ? editing.platform_fee_rate : 0));
  }, [modalOpen, categories, productCategory, editing, form]);
  useEffect(() => {
    if (!modalOpen) return;
    let active = true;
    setSpecFields([]); setSpecReadyCategory(''); setSpecError('');
    const load = editing?.id ? getProjectSpecProfile(editing.id, productCategory) : getCategorySpecFields(productCategory);
    void load.then(fields => {
      if (!active) return;
      if (editing?.id && productCategory === '显示器' && editing.category !== '显示器') {
        fields.filter(field => ['screen_size', 'resolution', 'refresh_rate', 'panel_type'].includes(field.field_key)).forEach(field => {
          if (!form.isFieldTouched(field.field_key)) form.setFieldValue(field.field_key, field.value_text || undefined);
        });
      }
      const extraFields = fields.filter(field => productCategory !== '显示器' || !['screen_size', 'resolution', 'refresh_rate', 'panel_type'].includes(field.field_key));
      extraFields.forEach(field => {
        const name = ['_specValues', String(field.id)];
        if (form.getFieldValue(name) === undefined) form.setFieldValue(name, field.value_text ?? '');
      });
      setSpecFields(extraFields); setSpecReadyCategory(productCategory);
    }).catch(error => { if (active) setSpecError(`规格加载失败：${String(error?.message || error).slice(0, 120)}。请重新选择品类后重试。`); });
    return () => { active = false; };
  }, [modalOpen, editing?.id, editing?.category, productCategory, form]);
  const [selectedPid, setSelectedPid] = useState<number | null>(null);
  const [reportOpen, setReportOpen] = useState(false);
  const [packageRequest,setPackageRequest]=useState<{id:number;projectId:number;purpose:'review'|'negotiation';evidence?:import('../negotiationPackage').NegotiationEvidence}|null>(null);
  useEffect(() => setReportOpen(false), [selectedPid]);
  const [selectedSkuId,setSelectedSkuId]=useState<number | null>(null);
  const [skuLoadedPid,setSkuLoadedPid]=useState<number | null>(null);
  const skuLoadRequest=useRef(0);
  const bomLoadRequest=useRef(0);
  const [bomRead,setBomRead]=useState({pid:null as number|null,busy:false,error:''});
  const [skuRead,setSkuRead]=useState({busy:false,error:''});
  const selectedProjectIdRef = useRef<number | null>(null);
  const [boms, setBoms] = useState<any[]>([]);
  const [reviews, setReviews] = useState<any[]>([]);
  const [costSnapshots, setCostSnapshots] = useState<any[]>([]);
  const [snapshotSelKeys, setSnapshotSelKeys] = useState<React.Key[]>([]);
  const [measures, setMeasures] = useState<any[]>([]);
  const [targets, setTargets] = useState<any[]>([]);
  const [targetModal, setTargetModal] = useState(false);
  const [editTarget, setEditTarget] = useState<any>(null);
  const [targetForm] = Form.useForm();
  const [mainCats, setMainCats] = useState(MAIN_CATEGORIES);
  useEffect(() => { (async () => { try { setMainCats(await getMainCategories()); } catch(e) {} })(); }, []);
  const [modRefMap, setModRefMap] = useState<Record<string, { pid: number; items: any[] }>>({});
  // 参照项目（在研测算：整个项目作为参照，按模块名自动关联参考）
  const [refProjPid, setRefProjPid] = useState<number | null>(null);
  const [refProjBoms, setRefProjBoms] = useState<any[]>([]);
  const [bomSelKeys, setBomSelKeys] = useState<React.Key[]>([]);
  const [bomModal, setBomModal] = useState(false);
  const [bomEdit, setBomEdit] = useState<any>(null);
  const [bomForm] = Form.useForm();
  const [allParts, setAllParts] = useState<any[]>([]);
  const [reviewModal, setReviewModal] = useState(false);
  const [measureModal, setMeasureModal] = useState(false);
  const [copyModal, setCopyModal] = useState(false);
  const [copyForm] = Form.useForm();
  const [importModal, setImportModal] = useState(false);
  const [importData, setImportData] = useState<any[]>([]);
  const [importPreview, setImportPreview] = useState<any[]>([]);
  // Module import states
  const [modList, setModList] = useState<any[]>([]);
  const [previewModItems, setPreviewModItems] = useState<any[]>([]);
  const [activeTab, setActiveTab] = useState('bom');
  const selectProjectTab = (tab: string) => {
    if((window as any).__costhub_sku_editor_state?.flushDraft?.()===false)return;
    const view=resolveProjectView(tab);setActiveTab(view);if(!['sku','bom','competitor','measures','project-records'].includes(view))setSelectedSkuId(null);
  };
  const workspace = activeTab === 'competitor' || activeTab === 'measures' ? activeTab : 'bom';
  // 方案三：领域目标钻取；项目列表由 App 原有左侧栏承载，不再占用页面宽度。
  const [domainFocus, setDomainFocus] = useState<string | null>(null);
  const [negotiationOpen, setNegotiationOpen] = useState(false);
  const [legacyBaseOpen,setLegacyBaseOpen]=useState(false);
  const [bomSearch, setBomSearch] = useState('');
  const [bomTableMode, setBomTableMode] = useState<'module' | 'flat'>('flat');
  const inlineBomSaving=useRef(false);
  const inlineBomCancelled=useRef(false);
  const [inlineBomCell, setInlineBomCell] = useState<{ id: number; field: string; value: number | string; error?:string; busy?:boolean } | null>(null);
  const [bomCustomColumns, setBomCustomColumns] = useState<any[]>([]);
  const [customColumnModal, setCustomColumnModal] = useState(false);
  const [customColumnTitle, setCustomColumnTitle] = useState('');
  const [customColumnType, setCustomColumnType] = useState<'text' | 'number'>('text');
  const [spreadsheetCell, setSpreadsheetCell] = useState<{ id: number; field: string } | null>(null);
  const [bomFullscreen, setBomFullscreen] = useState(false);
  const [bomHistoryOpen, setBomHistoryOpen] = useState(false);
  const [bomHistoryRows, setBomHistoryRows] = useState<any[]>([]);
  const [bomHistoryTitle, setBomHistoryTitle] = useState('');
  const [recycleOpen, setRecycleOpen] = useState(false);
  const [deletedBoms, setDeletedBoms] = useState<any[]>([]);

  // ====== SKU 变体（基座项目 + 差异规则） ======
  const [skus, setSkus] = useState<any[]>([]);
  const [skuDiffsMap, setSkuDiffsMap] = useState<Record<number, any[]>>({});
  const [skuModal, setSkuModal] = useState(false);       // SKU 添加/编辑
  const [skuEdit, setSkuEdit] = useState<any>(null);
  const selectedSku=skus.find(s=>s.id===selectedSkuId);
  const comparisonBoms=selectedSku ? effectiveSkuBom(boms,skuDiffsMap[selectedSku.id] || [],selectedSku) : boms;
  const [awardBinding,setAwardBinding]=useState<any>(null);
  const [pendingTermsBatch,setPendingTermsBatch]=useState<{projectId:number;batchId:number}|null>(null);
  useEffect(()=>{let active=true;setAwardBinding(null);if(selectedPid)void getTenderAwardBinding(selectedPid).then(v=>{if(active)setAwardBinding(v);}).catch(()=>{});return()=>{active=false;};},[selectedPid,boms,skus]);
  const [skuHistory,setSkuHistory]=useState<any[]>([]);
  const [skuHistoryBusy,setSkuHistoryBusy]=useState(false);
  const skuHistoryRequest=useRef(0);
  useEffect(()=>{skuHistoryRequest.current++;setSkuHistory([]);setSkuHistoryBusy(false);},[selectedPid,selectedSkuId]);
  useEffect(()=>{if(skuLoadedPid===selectedPid && selectedSkuId && !skus.some(s=>s.id===selectedSkuId)){setSelectedSkuId(null);message.warning('该 SKU 已删除或不属于当前父项目');}},[skuLoadedPid,selectedPid,selectedSkuId,skus]);
  const [skuForm] = Form.useForm();
  const localEditRef=useRef(false);
  const [projectRefreshPending,setProjectRefreshPending]=useState(false);

  const projectListSequence=useRef(0);
  const loadProjects = useCallback(async () => { const seq=++projectListSequence.current;try { const [list,skuList]=await Promise.all([getProjects('', '', categoryFilter),getAllSkus()]);if(seq===projectListSequence.current){setProjects(list);setProjectNavSkus(skuList);} } catch (e) { if(seq===projectListSequence.current)message.error(`项目读取失败，请刷新后核对：${String(e)}`); } },[categoryFilter]);
  useEffect(() => { if(pageActive)void loadProjects();return()=>{projectListSequence.current++;}; }, [loadProjects,pageActive]);
  // AI 数据工程联动：切回页面自动刷新（BOM/报价/原声等写库后可见）
  useEffect(() => {
    const h = (e: Event) => { const d = (e as CustomEvent).detail; if (d?.page === 'projects') { loadProjects(); } else if (d?.page) { setBomFullscreen(false); } };
    window.addEventListener('app-page-active', h);
    return () => window.removeEventListener('app-page-active', h);
  }, [loadProjects]);
  useEffect(() => {
    if (!bomFullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) setBomFullscreen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [bomFullscreen]);
  useEffect(() => {
    if (!selectedPid || activeTab !== 'bom') setBomFullscreen(false);
  }, [selectedPid, activeTab]);
  useEffect(() => {
    document.body.classList.toggle('bom-fullscreen-mode', bomFullscreen && !!selectedPid && activeTab === 'bom');
    return () => document.body.classList.remove('bom-fullscreen-mode');
  }, [bomFullscreen, selectedPid, activeTab]);
  // ====== 项目状态点（目标超支/报价情报/成本异动 → 列表圆点，点击选中项目） ======
  const [projectStatuses, setProjectStatuses] = useState<Record<number, any>>({});
  useEffect(() => {
    if(!pageActive)return;
    let generation=0,abort:AbortController|undefined;
    const refresh=async()=>{
      const seq=++generation;abort?.abort();const current=new AbortController();abort=current;
      try{
        const [list,insights]=await Promise.all([getProjects('','',''),getInsights()]);
        const summaries=await getProjectOverviews(list,current.signal);
        if(seq!==generation)return;
        const insightStatuses=computeProjectStatuses(list,{},{},insights,{});
        setProjectStatuses(Object.fromEntries(summaries.map(row=>{
          const reasons=[...row.status.reasons,...(insightStatuses[row.projectId]?.reasons || [])];
          return [row.projectId,{level:row.status.level==='danger'?'danger':reasons.length?'warn':'none',reasons}];
        })));
      }catch(error){if(seq===generation){console.warn('状态读取失败:',error);setProjectStatuses(Object.fromEntries(projects.map(p=>[p.id,{level:'info',reasons:['状态读取失败，重新进入项目可重试']}])));}}
    };
    void refresh();
    if(selectedProjectIdRef.current)void refreshSelectedProject();
    const stop=watchProjectOverviews(ids=>{void refresh();const pid=selectedProjectIdRef.current;if(pid && (!ids || ids.includes(pid)))void refreshSelectedProject();});
    window.addEventListener('costhub-insights-changed',refresh);
    return()=>{generation++;abort?.abort();stop();window.removeEventListener('costhub-insights-changed',refresh);};
  },[pageActive,loadProjects]);
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('costhub-project-nav-data', {
      detail: { projects, statuses: projectStatuses, selectedPid,skus:projectNavSkus,selectedSkuId },
    }));
  }, [projects, projectStatuses, selectedPid,projectNavSkus,selectedSkuId]);
  // 加载品类列表
  useEffect(() => {
    import('../db').then(async (m) => {
      await m.ensureDefaultCategories();
      setCategories(await m.getProductCategories());
    });
  }, []);

  const loadBOM = async (pid: number) => {
    if(selectedProjectIdRef.current!==pid)return;
    const request=++bomLoadRequest.current;setBomRead({pid:null,busy:true,error:''});
    try{const rows=await getProjectBOMs(pid);if(selectedProjectIdRef.current===pid && request===bomLoadRequest.current){setBoms(rows);setBomRead({pid,busy:false,error:''});setProjectRefreshPending(false);}}
    catch(e){if(selectedProjectIdRef.current===pid && request===bomLoadRequest.current)setBomRead({pid:null,busy:false,error:String(e)});throw e;}
  }
  const openRecycle = async () => {
    if (!selectedPid) return;
    setDeletedBoms(await getDeletedBOMItems(selectedPid));
    setRecycleOpen(true);
  };
  const loadBOMCustomColumns = async (pid: number) => {
    try { const rows=await getProjectBOMCustomColumns(pid);if(selectedProjectIdRef.current===pid)setBomCustomColumns(rows); } catch { if(selectedProjectIdRef.current===pid)setBomCustomColumns([]); }
  };
  useEffect(() => { if (selectedPid) loadBOMCustomColumns(selectedPid); else setBomCustomColumns([]); }, [selectedPid]);
  const loadReviews = async (pid: number) => { const rows=await getCostReviews(pid);if(selectedProjectIdRef.current===pid)setReviews(rows); }
  const loadCostSnapshots = async (pid: number) => { const rows=await getProjectCostSnapshots(pid);if(selectedProjectIdRef.current===pid)setCostSnapshots(rows); }
  const loadMeasures = async (pid: number) => { const rows=await getMeasures(pid);if(selectedProjectIdRef.current===pid)setMeasures(rows); }
  // ====== SKU 变体 ======
  const loadSkus = async (pid: number) => {
    if(selectedProjectIdRef.current!==pid)return;
    const request=++skuLoadRequest.current;
    setSkuRead({busy:true,error:''});
    try{
      const list = await getSkus(pid);
      const diffs=await getAllSkuDiffs(list.map(s => s.id));
      if(selectedProjectIdRef.current!==pid || request!==skuLoadRequest.current)return;
      setSkus(list);setSkuDiffsMap(diffs);setSkuLoadedPid(pid);setProjectNavSkus(prior=>[...prior.filter(s=>s.project_id!==pid),...list]);setSkuRead({busy:false,error:''});
    }catch(e){if(selectedProjectIdRef.current===pid && request===skuLoadRequest.current)setSkuRead({busy:false,error:String(e)});throw e;}
  };
  // SKU 成本：基座 BOM 成本 + Σ差异（add 加 / remove 减基座小计 / replace 新旧差额），原始值计算
  // 纯逻辑在 src/skuCalc.ts（可单测）
  const calcSku = (sku: any) => {
    const diffs=skuDiffsMap[sku.id] || [],result=calcSkuCostFn(boms,diffs,bomTotal,sku);
    if(result.planned)return result;
    if(!bomComplete)result.issues.push('基础 BOM 价格或数量证据不完整');
    if(!boms.length && !diffs.some(d=>d.diff_type==='add'))result.issues.push('尚未录入 BOM');
    if(diffs.some(d=>d.diff_type!=='remove' && (d.unit_cost==null || !Number.isFinite(Number(d.unit_cost)) || Number(d.unit_cost)<0 || d.diff_type==='add' && d.quantity==null || d.quantity!=null && (!Number.isFinite(Number(d.quantity)) || Number(d.quantity)<0))))result.issues.push('SKU 差异价格或数量证据不完整');
    if(!Number.isFinite(result.cost) || !Number.isFinite(result.delta))result.issues.push('SKU 金额超出有效范围');
    return result;
  };
  // SKU 合并 BOM（基座 + 差异合成，含新增模块）：供详情展示——只展示不落库
  // 纯逻辑在 src/skuCalc.ts（可单测）
  // ====== 器件报价比对（跨项目同模块，AI 疑似识别 + 人工确认沉淀） ======
  const [cmpModal, setCmpModal] = useState(false);
  const [cmpModule, setCmpModule] = useState('');
  const [cmpRows, setCmpRows] = useState<any[]>([]);
  const [cmpRuleGroups, setCmpRuleGroups] = useState<any[]>([]);
  const [cmpAiGroups, setCmpAiGroups] = useState<any[]>([]);
  const [cmpAiBusy, setCmpAiBusy] = useState(false);
  const [cmpAiError, setCmpAiError] = useState('');
  const [cmpLastAt, setCmpLastAt] = useState('');
  const cmpModuleRef = useRef(''); // 防竞态：识别回调只更新当前模块的状态
  // 归一化/分组/指纹/解析/单次识别 已抽至 ../autoCompare（runAiIdentifyOnce, buildRuleGroups, moduleFingerprint, partKey, buildInsights）
  // AI 疑似识别（手动弹窗；后台自动识别由 App 级空闲/变更事件驱动 runAutoCompare）
  const runAiIdentify = async (modName: string, rows: any[], fp: string, aliases: any[]) => {
    setCmpAiBusy(true); setCmpAiError('');
    const stillCurrent = () => cmpModuleRef.current === modName;
    try {
      let groups: any[];
      try {
        groups = await runAiIdentifyOnce(rows, aliases);
      } catch (e) {
        // 自动重试一次（本地模型偶发输出异常）
        groups = await runAiIdentifyOnce(rows, aliases);
      }
      if (stillCurrent()) setCmpAiGroups(groups);
      await saveCompareCache(selectedProject?.category || '', modName, fp, JSON.stringify(groups));
      if (stillCurrent()) setCmpLastAt('刚刚');
    } catch (e: any) {
      if (stillCurrent()) setCmpAiError('AI 识别失败：' + String(e?.message || e).slice(0, 150));
    }
    if (stillCurrent()) setCmpAiBusy(false);
  };
  // 打开比对弹窗：指纹相同直接用缓存，变化才自动重识别
  const openModuleCompare = async (modName: string) => {
    setCmpModal(true); setCmpModule(modName); cmpModuleRef.current = modName; setCmpAiBusy(false); setCmpAiError(''); setCmpAiGroups([]); setCmpLastAt('');
    const cat = selectedProject?.category || '';
    const sameCat = projects.filter(p => (p.category || '') === cat && p.id !== selectedPid);
    const rows: any[] = [];
    for (const p of [selectedProject, ...sameCat]) {
      if (!p) continue;
      const boms = await getProjectBOMs(p.id);
      boms.filter((b: any) => b.module_name === modName).forEach((b: any) => {
        rows.push({ project: p.code || p.name, projectId: p.id, name: b.part_name, model: b.part_model || '', sub_category: b.sub_category || '', cost: b.part_cost || 0, quantity: b.quantity || 1, partId: b.part_id || 0 });
      });
    }
    try {
      const { getPartsSpecsMap } = await import('../db');
      const specsMap = await getPartsSpecsMap(rows.map((r: any) => r.partId));
      rows.forEach((r: any) => { r.specs = specsMap[r.partId] || ''; });
    } catch { /* 规格缺失不阻断 */ }
    setCmpRows(rows);
    const aliases = await getPartAliases(modName);
    setCmpRuleGroups(buildRuleGroups(rows, aliases));
    const fp = moduleFingerprint(rows);
    const cache = await getCompareCache(cat, modName);
    if (cache && cache.fingerprint === fp && cache.result_json) {
      try {
        const cached = JSON.parse(cache.result_json);
        // 已确认的行不再显示为疑似组（别名已沉淀，由规则层归组）
        const aliasSet = new Set<string>();
        aliases.filter((a: any) => a.source === 'user_confirmed').forEach((a: any) => aliasSet.add(`${normalizePartName(a.alias_name)}|${normalizePartName(a.alias_model)}`));
        setCmpAiGroups(cached.filter((g: any) => (g.rows || []).some((r: any) => !aliasSet.has(partKey(r)))));
      } catch { setCmpAiGroups([]); }
      setCmpLastAt(cache.identified_at);
    } else {
      runAiIdentify(modName, rows, fp, aliases);
    }
  };
  const confirmAiGroup = async (g: any) => {
    for (const r of g.rows) {
      await savePartAlias({ module_name: cmpModule, alias_name: r.name, alias_model: r.model, canonical_name: g.name, canonical_model: '', source: 'user_confirmed' });
    }
    const aliases = await getPartAliases(cmpModule);
    setCmpRuleGroups(buildRuleGroups(cmpRows, aliases));
    setCmpAiGroups(prev => prev.filter(x => x !== g));
    message.success(`已确认「${g.name}」，此后相同写法自动归组`);
  };
  const rejectAiGroup = async (g: any) => {
    const keys = g.rows.map((r: any) => partKey(r)).sort().join(';');
    await savePartAlias({ module_name: cmpModule, alias_name: `#NEG#${keys}`, alias_model: '', canonical_name: '', canonical_model: '', source: 'marked_different' });
    setCmpAiGroups(prev => prev.filter(x => x !== g));
    message.success('已标记不同，AI 不再建议该组合');
  };
  const rerunAiIdentify = async () => {
    const aliases = await getPartAliases(cmpModule);
    runAiIdentify(cmpModule, cmpRows, moduleFingerprint(cmpRows), aliases);
  };
  // ====== 报价情报（后台识别由 App 级驱动：空闲/导入/改价自动扫描，发现问题在此提醒） ======
  const [insightModal, setInsightModal] = useState(false);
  const insightOpenGeneration = useRef(0);
  // 报价差异与已保存的分析参考；自主巡查已取消。
  const [aiTab, setAiTab] = useState<'diff' | 'analysis'>('diff');
  const [recommendationList, setRecommendationList] = useState<AiRecommendation[]>([]);
  const [analysisShowAll, setAnalysisShowAll] = useState(true);
  const [insights, setInsights] = useState<any[]>([]);
  const [focusedInsight,setFocusedInsight]=useState<number>();
  const [insightView, setInsightView] = useState<'pending' | 'all' | 'done'>('pending'); // 待处理/全部/已处理
  const [insightSelected, setInsightSelected] = useState<Set<number>>(new Set()); // 批量选择（模块 id）
  const [insightBusyKey, setInsightBusyKey] = useState<string | null>(null); // 正在处理的 模块id|组index
  const [unreadMods, setUnreadMods] = useState<Set<string>>(new Set());
  // 2026-08-18 重写：逐行「不是同一器件」乐观排除集（标记后行保留原位变灰+可撤销，而不是立即消失无反馈）
  const [rowExcluded, setRowExcluded] = useState<Set<string>>(new Set());
  const loadInsights = async () => {
    try { await cleanupInsightStatus(); } catch { /* 清理失败不影响加载 */ } // 历史脏数据：已核对/已处理完的模块不再停在待处理
    const list = await getInsights();
    // 兼容旧库/手工导入的异常 JSON：情报正文必须是数组，否则渲染阶段的 map 会直接中断项目页。
    const normalized = await Promise.all(list.map(async (item: any) => {
      let data: any[] = [];
      try { const parsed = JSON.parse(item.insight_json || '[]'); data = Array.isArray(parsed) ? parsed : []; } catch { }
      try {
        const filtered = filterStoredInsightGroups(data, await getPartAliases(item.module_name));
        const insightJson = JSON.stringify(filtered);
        if (insightJson !== item.insight_json || (filtered.length === 0 && item.status === 'unread')) {
          await upsertInsight(item.category, item.module_name, insightJson);
        }
        return { ...item, insight_json: insightJson, status: filtered.length === 0 ? 'read' : item.status };
      } catch { return { ...item, insight_json: JSON.stringify(data) }; }
    }));
    setInsights(normalized);
    setUnreadMods(new Set(normalized.filter(i => i.status === 'unread').map(i => i.module_name)));
    setRowExcluded(new Set()); // 每次重载清空乐观排除标记（库中数据已是最新）
  };
  // 只在实际导入/编辑后识别此项目所在品类，不随页面打开扫描。
  const scheduleAutoCompare = (projectId=selectedPid) => { if (projectId) window.dispatchEvent(new CustomEvent('costhub-compare-request', {detail:{projectId}})); };
  const loadRecommendations = async () => {
    try { setRecommendationList(await getRecommendations()); } catch { setRecommendationList([]); }
  };
  const recommendationEvidenceProject = (recommendation: AiRecommendation) => recommendation.evidence.find(item => item.deepLink?.page === 'projects')?.deepLink?.params.projectId;
  const openRecommendation = (recommendation: AiRecommendation) => {
    const pid = recommendationEvidenceProject(recommendation);
    if (pid) window.dispatchEvent(new CustomEvent('costhub-open-project', { detail: { pid } }));
    else if (recommendation.action.type === 'todo' || recommendation.action.type === 'draft') {
      try { localStorage.setItem('costhub-ai-prompt-pending', JSON.stringify({ prompt: recommendation.conclusion })); } catch { }
      window.dispatchEvent(new Event('costhub-open-ai-prompt'));
    }
  };
  const recommendationTodo = (recommendation: AiRecommendation) => {
    try { localStorage.setItem('costhub-ai-prompt-pending', JSON.stringify({ prompt: `请把这条建议转成待办：${recommendation.title}。${recommendation.conclusion}` })); } catch { }
    window.dispatchEvent(new Event('costhub-open-ai-prompt'));
  };
  const recommendationFeedback = async (recommendation: AiRecommendation, input: Omit<Parameters<typeof recordRecommendationOutcome>[0], 'recommendationId'>) => {
    if (!recommendation.id) return;
    try { await recordRecommendationOutcome({ recommendationId: recommendation.id, ...input }); await loadRecommendations(); message.success('已记录'); }
    catch (e: any) { message.error('记录失败：' + String(e?.message || e)); }
  };
  useEffect(() => {
    loadInsights();
    const onOpen = (event?: Event) => {
      ++insightOpenGeneration.current;
      const requested = consumeInsightTab(event);
      const id=Number((event as CustomEvent)?.detail?.recordId || localStorage.getItem('costhub-focus-insight'));
      localStorage.removeItem('costhub-focus-insight');
      setFocusedInsight(Number.isSafeInteger(id) && id>0?id:undefined);
      if(id)setInsightView('all');
      setAiTab(requested === 'analysis' ? 'analysis' : 'diff');
      setInsightModal(true);
      loadInsights();
      void loadRecommendations();
    };
    if (localStorage.getItem('costhub-open-insights-pending')) onOpen();
    const onDone = () => loadInsights();
    window.addEventListener('costhub-compare-done', onDone);
    window.addEventListener('costhub-open-insights', onOpen);
    // 仪表盘驾驶舱「直达」→ 自动选中项目（costhub-open-project，detail: { pid }）
    const onOpenProject = (e: Event) => {
      const detail = (e as CustomEvent).detail || {};
      const pid = detail.pid;
      if (pid) {
        detail.__costhubHandled = true;
        try { sessionStorage.removeItem('costhub-open-project-pending'); } catch { }
        if(selectProject(pid)===false)return; if(detail.skuId){setSelectedSkuId(Number(detail.skuId));setActiveTab(detail.tab && detail.tab!=='sku'?resolveProjectView(String(detail.tab)):'bom');}else if (detail.tab) setActiveTab(resolveProjectView(String(detail.tab)));
        if(detail.negotiationEvidence)setPackageRequest({id:Date.now(),projectId:Number(pid),purpose:'negotiation',evidence:detail.negotiationEvidence});
        if(Number.isSafeInteger(detail.quoteBatchId) && detail.quoteBatchId>0)setPendingTermsBatch({projectId:Number(pid),batchId:detail.quoteBatchId});
        if(detail.targetDomain)void getTargets(Number(pid)).then(rows=>{
          if(selectedProjectIdRef.current!==Number(pid))return;
          const matches=rows.filter(row=>row.domain===detail.targetDomain);
          if(matches.length!==1){message.info('目标依据已变化，请在本项目核对');return;}
          setEditTarget(matches[0]);targetForm.setFieldsValue(matches[0]);setTargetModal(true);
        }).catch(e=>message.error(String(e)));
        if(detail.measureId)void getMeasures(Number(pid)).then(rows=>{if(selectedProjectIdRef.current!==Number(pid))return;const row=rows.find(m=>Number(m.id)===Number(detail.measureId));if(!row)throw Error('跟进记录不存在或不属于当前项目');setEditing(row);setMeasureModal(true);}).catch(e=>message.error(String(e)));
      }
    };
    window.addEventListener('costhub-open-project', onOpenProject);
    try {
      const pending = sessionStorage.getItem('costhub-open-project-pending');
      if (pending) {
        sessionStorage.removeItem('costhub-open-project-pending');
        const detail = JSON.parse(pending);
        if (detail?.pid) onOpenProject(new CustomEvent('costhub-open-project', { detail }));
      }
    } catch { }
    return () => {
      window.removeEventListener('costhub-compare-done', onDone);
      window.removeEventListener('costhub-open-insights', onOpen);
      window.removeEventListener('costhub-open-project', onOpenProject);
    };
  }, []);
  // 情报操作后重算该模块情报（已确认/否定的组被规则层吸收，不再算疑似；内容变化即刷新）
  const rebuildModuleInsight = async (ins: any) => {
    try {
      const projs = await getProjects('', '', '');
      const sameCat = projs.filter((p: any) => (p.category || '未分类') === (ins.category || '未分类'));
      const rows: any[] = [];
      for (const p of sameCat) {
        const boms = await getProjectBOMs(p.id);
        boms.filter((b: any) => b.module_name === ins.module_name).forEach((b: any) => {
          rows.push({ project: p.code || p.name, projectId: p.id, name: b.part_name, model: b.part_model || '', cost: b.part_cost || 0, quantity: b.quantity || 1 });
        });
      }
      const aliases = await getPartAliases(ins.module_name);
      const cache = await getCompareCache(ins.category, ins.module_name);
      let groups: any[] = [];
      if (cache && cache.result_json) { try { groups = JSON.parse(cache.result_json); } catch { groups = []; } }
      // 已确认别名集合：组内所有行都已被用户确认归组 → 该组已处理，不再提醒（新行/数据变化会自然重新出现）
      const confirmedSet = new Set<string>();
      aliases.filter((a: any) => a.source === 'user_confirmed').forEach((a: any) => confirmedSet.add(`${normalizePartName(a.alias_name)}|${normalizePartName(a.alias_model)}`));
      const rebuilt = buildInsights(groups, rows, aliases).filter((g: any) => (g.rows || []).some((r: any) => !confirmedSet.has(partKey(r))));
      await upsertInsight(ins.category, ins.module_name, JSON.stringify(rebuilt));
      return rebuilt.length === 0; // true = 该模块已全部处理完
    } catch (e) {
      console.error('重算情报失败', e);
      return false;
    }
  };
  // 情报操作：确认同一 / 标记不同（沉淀别名，作用域=情报所属模块；处理后该组从情报消失）
  // 乐观移除指定模块的指定组（立即反馈，不等后台）
  const optimisticRemoveGroup = (insId: number, gi: number) => {
    setInsights(prev => prev.map(x => {
      if (x.id !== insId) return x;
      let d: any[] = [];
      try { d = JSON.parse(x.insight_json); } catch { d = []; }
      d = d.filter((_: any, idx: number) => idx !== gi);
      return { ...x, insight_json: JSON.stringify(d) };
    }));
  };
  // 确认同一：乐观移除（立即消失）→ 后台沉淀别名/重算 → 校正
  const confirmInsightGroup = async (ins: any, g: any, gi: number) => {
    const key = ins.id + '|' + gi;
    setInsightBusyKey(key);
    optimisticRemoveGroup(ins.id, gi);
    try {
      for (const r of g.rows) {
        await savePartAlias({ module_name: ins.module_name, alias_name: r.name, alias_model: r.model, canonical_name: g.name, canonical_model: '', source: 'user_confirmed' });
      }
      const allDone = await rebuildModuleInsight(ins);
      if (allDone) await markInsightRead(ins.category, ins.module_name); // 全部处理完才归档已读；还有其他组则保持待处理
      const handledIdx = await appendHandledInsight(ins.category, ins.module_name, {
        name: g.name, type: g.type || 'rule', action: 'confirmed', rows: g.rows, diff: g.diff || 0,
        handled_at: new Date().toLocaleString('zh-CN', { hour12: false }),
      });
      window.dispatchEvent(new CustomEvent('costhub-insights-changed'));
      // 潜在节省 = 组内最高单价 - 最低单价（每台），提示下一步动作
      const prices = g.rows.map((r: any) => r.cost || 0);
      const maxP = Math.max(...prices), minP = Math.min(...prices);
      const save = (maxP - minP) * Math.max(...g.rows.map((r: any) => r.quantity || 1));
      await loadInsights(); // 后台校正
      const remGroups = (() => { try { const d = JSON.parse(ins.insight_json || '[]'); return d.length - 1; } catch { return 0; } })();
      notification.success({
        message: '已确认「' + g.name + '」为同一物料',
        description: (save > 0.01 ? '若按最低价 ¥' + formatMoney(minP) + ' 谈，每台最多可省 ¥' + formatMoney(save) + '；' : '别名已沉淀，下次自动归组；') + (remGroups > 0 ? '本模块还剩 ' + remGroups + ' 组待处理，处理完自动归档' : '本模块情报已处理完，自动归档'),
        placement: 'bottomRight', duration: 5,
        btn: <Button size="small" type="link" onClick={() => undoHandledInsight(ins, handledIdx)}>撤销</Button>,
      });
    } catch (e: any) {
      console.error('确认同一失败:', e);
      message.error('确认失败：' + (e?.message || e));
      await loadInsights(); // 失败恢复真实状态
    }
    setInsightBusyKey(null);
  };
  const rejectInsightGroup = async (ins: any, g: any, gi: number) => {
    const key = ins.id + '|' + gi;
    setInsightBusyKey(key);
    optimisticRemoveGroup(ins.id, gi); // 立即消失
    try {
      const keys = g.rows.map((r: any) => partKey(r)).sort().join(';');
      await savePartAlias({ module_name: ins.module_name, alias_name: `#NEG#${keys}`, alias_model: '', canonical_name: '', canonical_model: '', source: 'marked_different' });
      const allDone = await rebuildModuleInsight(ins);
      if (allDone) await markInsightRead(ins.category, ins.module_name); // 全部处理完才归档；还有其他组则保持待处理
      const handledIdx = await appendHandledInsight(ins.category, ins.module_name, {
        name: g.name, type: g.type || 'rule', action: 'rejected', rows: g.rows, diff: g.diff || 0,
        handled_at: new Date().toLocaleString('zh-CN', { hour12: false }),
      });
      window.dispatchEvent(new CustomEvent('costhub-insights-changed'));
      await loadInsights(); // 后台校正
      const remGroups2 = (() => { try { const d = JSON.parse(ins.insight_json || '[]'); return d.length - 1; } catch { return 0; } })();
      notification.success({
        message: '已标记不同，AI 不再建议该组合',
        description: remGroups2 > 0 ? '本模块还剩 ' + remGroups2 + ' 组待处理（误标记可在「已处理」撤销恢复）' : '本模块情报已处理完，自动归档（误标记可在「已处理」撤销恢复）',
        placement: 'bottomRight', duration: 5,
        btn: <Button size="small" type="link" onClick={() => undoHandledInsight(ins, handledIdx)}>撤销</Button>,
      });
    } catch (e: any) {
      console.error('标记不同失败:', e);
      message.error('操作失败：' + (e?.message || e));
      await loadInsights();
    }
    setInsightBusyKey(null);
  };
  // 逐行标记「不是同一器件」（2026-08-18 重写）：#ROWDIFF# 别名沉淀 + 乐观行级反馈——
  // 行不消失，原位变灰+「已排除」Tag（可立即撤销），剩余行继续可操作；后台照常重建识别
  const markRowDifferent = async (ins: any, g: any, gi: number, ri: number) => {
    const r = (g.rows || [])[ri];
    if (!r) return;
    const key = ins.id + '|' + gi + '|' + ri;
    setInsightBusyKey(key);
    setRowExcluded(prev => new Set(prev).add(key)); // ① 立即行级反馈
    try {
      await savePartAlias({ module_name: ins.module_name, alias_name: '#ROWDIFF#' + partKey(r), alias_model: '', canonical_name: '', canonical_model: '', source: 'marked_different' });
      const allDone = await rebuildModuleInsight(ins); // 后台照常重建（下次识别/重开不再建议该行）
      if (allDone) await markInsightRead(ins.category, ins.module_name);
      const handledIdx = await appendHandledInsight(ins.category, ins.module_name, {
        name: r.name, type: 'row', action: 'row_different', rows: [r], diff: 0,
        handled_at: new Date().toLocaleString('zh-CN', { hour12: false }),
      });
      window.dispatchEvent(new CustomEvent('costhub-insights-changed'));
      const remain = (g.rows || []).length - 1;
      notification.success({
        message: '已排除「' + r.name + '」',
        description: remain > 0
          ? '该行不参与识别与价差；本组剩余 ' + remain + ' 行可继续确认/标记'
          : '该行不参与识别与价差；本组已无对比行，将不再提醒（已处理可撤销）',
        placement: 'bottomRight', duration: 5,
        btn: <Button size="small" type="link" onClick={() => undoRowExclude(ins, handledIdx, key, r)}>撤销</Button>,
      });
    } catch (e: any) {
      console.error('标记行不同失败:', e);
      setRowExcluded(prev => { const n = new Set(prev); n.delete(key); return n; }); // 失败回滚行级标记
      message.error('操作失败：' + (e?.message || e));
    }
    setInsightBusyKey(null);
  };
  // 撤销行排除：删别名 → 删已处理记录 → 重建 → 重载（行恢复参与识别）
  const undoRowExclude = async (ins: any, hi: number, key: string, r: any) => {
    try {
      await deletePartAliasExact(ins.module_name, '#ROWDIFF#' + partKey(r), '', 'marked_different');
      await removeHandledInsight(ins.category, ins.module_name, hi);
      await rebuildModuleInsight(ins);
      setRowExcluded(prev => { const n = new Set(prev); n.delete(key); return n; });
      await loadInsights();
      message.success('已撤销，该行恢复参与识别');
    } catch (e: any) {
      console.error('撤销行标记失败:', e);
      message.error('撤销失败：' + (e?.message || e));
    }
  };
  // 知道了 = 归档（已读）：从「待处理」消失，留在「全部」可查看可恢复；不重算，数据变化后新情报自动重新出现
  const markKnownInsight = async (ins: any) => {
    setInsights(prev => prev.map(x => x.id === ins.id ? { ...x, status: 'read' } : x));
    try {
      await markInsightRead(ins.category, ins.module_name);
      window.dispatchEvent(new CustomEvent('costhub-insights-changed'));
      notification.success({
        message: '已归档（已读）',
        placement: 'bottomRight', duration: 4,
        btn: <Button size="small" type="link" onClick={() => restoreInsight(ins)}>撤销</Button>,
      });
    } catch (e: any) {
      console.error('标记已读失败:', e);
      await loadInsights();
    }
  };

  // ===== 批量操作（ui-ux-pro-max 准则：多选 + 操作条） =====
  const toggleInsightSelect = (id: number) => {
    setInsightSelected(prev => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id); else n.add(id);
      return n;
    });
  };
  const clearInsightSelect = () => setInsightSelected(new Set());
  // 批量归档（已读）：选中模块全部标记已读（带撤销）
  const batchArchiveInsights = async () => {
    const ids = [...insightSelected];
    if (ids.length === 0) return;
    const targets = insights.filter(i => ids.includes(i.id));
    for (const ins of targets) {
      try {
        await markInsightRead(ins.category, ins.module_name);
      } catch { /* 单项失败继续 */ }
    }
    setInsightSelected(new Set());
    await loadInsights();
    notification.success({
      message: `已归档 ${ids.length} 个模块（已读）`,
      placement: 'bottomRight', duration: 4,
      btn: <Button size="small" type="link" onClick={async () => {
        for (const ins of targets) {
          try { await markInsightUnread(ins.category, ins.module_name); } catch { /* 忽略 */ }
        }
        await loadInsights();
        notification.success({ message: '已恢复 ${ids.length} 个模块为待处理', placement: 'bottomRight', duration: 3 });
      }}>撤销</Button>,
    });
  };
  // 批量确认同一：选中模块内所有待处理组逐组确认（汇总结果）
  const batchConfirmInsights = async () => {
    const ids = [...insightSelected];
    if (ids.length === 0) return;
    const targets = insights.filter(i => ids.includes(i.id));
    let confirmed = 0, groups = 0;
    for (const ins of targets) {
      let data: any[] = [];
      try { data = JSON.parse(ins.insight_json || '[]'); } catch { data = []; }
      for (const g of data) {
        try {
          for (const r of g.rows || []) {
            await savePartAlias({ module_name: ins.module_name, alias_name: r.name, alias_model: r.model, canonical_name: g.name, canonical_model: '', source: 'user_confirmed' });
          }
          await appendHandledInsight(ins.category, ins.module_name, {
            name: g.name, type: g.type || 'rule', action: 'confirmed', rows: g.rows, diff: g.diff || 0,
            handled_at: new Date().toLocaleString('zh-CN', { hour12: false }),
          });
          groups++;
        } catch { /* 单项失败继续 */ }
      }
      try {
        const rebuildDone = await rebuildModuleInsight(ins);
        if (rebuildDone) await markInsightRead(ins.category, ins.module_name);
      } catch { /* 忽略 */ }
      confirmed++;
    }
    setInsightSelected(new Set());
    await loadInsights();
    message.success(`批量确认完成：${confirmed} 个模块、${groups} 组已沉淀别名并消除情报（如需撤销可在「已处理」中逐组恢复）`);
  };
  // 撤销已处理：删别名 → 重算 → 组回到待处理
  const undoHandledInsight = async (ins: any, hi: number) => {
    let item: any = null;
    try {
      const arr = JSON.parse(ins.handled_json || '[]');
      item = arr[hi];
      if (!item) return;
      if (item.action === 'confirmed') {
        for (const r of item.rows || []) {
          await deletePartAliasExact(ins.module_name, r.name, r.model || '', 'user_confirmed');
        }
      } else if (item.action === 'row_different') {
        const r = (item.rows || [])[0];
        if (r) await deletePartAliasExact(ins.module_name, '#ROWDIFF#' + partKey(r), '', 'marked_different');
      } else {
        const keys = (item.rows || []).map((r: any) => partKey(r)).sort().join(';');
        await deletePartAliasExact(ins.module_name, '#NEG#' + keys, '', 'marked_different');
      }
      await removeHandledInsight(ins.category, ins.module_name, hi);
      await rebuildModuleInsight(ins);
      await loadInsights();
      message.success(item.action === 'confirmed' ? '已撤销确认，该组已恢复（回到待处理重新识别）' : item.action === 'row_different' ? '已撤销行标记，该行恢复参与识别' : '已撤销标记，该组已恢复（AI 可重新建议）');
    } catch (e: any) {
      console.error('撤销失败:', e);
      message.error('撤销失败：' + (e?.message || e));
    }
  };
  // 恢复待处理：从「全部」拉回「待处理」
  const restoreInsight = async (ins: any) => {
    setInsights(prev => prev.map(x => x.id === ins.id ? { ...x, status: 'unread' } : x));
    try {
      await markInsightUnread(ins.category, ins.module_name);
      window.dispatchEvent(new CustomEvent('costhub-insights-changed'));
      message.success('已恢复为待处理');
    } catch (e: any) {
      console.error('恢复失败:', e);
      await loadInsights();
    }
  };
  // 新增差异器件（add 到指定 SKU，弹窗保留作批量/复杂场景）
  // ====== 整机供应商（ODM） ======
  const [projectSuppliers, setProjectSuppliers] = useState<any[]>([]);
  const [psModalOpen, setPsModalOpen] = useState(false);
  const [psEditing, setPsEditing] = useState<any>(null);
  const [psForm] = Form.useForm();
  const loadProjectSuppliers = async (pid: number) => { const rows=await getProjectSuppliers(pid);if(selectedProjectIdRef.current===pid)setProjectSuppliers(rows); }
  // ODM 加权报价：Σ(启用供应商报价 × 份额) / Σ(份额)
  const odmWeightedPrice = projectSuppliers.filter(s => s.is_active).reduce((sum, s) => sum + (s.quoted_price || 0) * (s.share_ratio || 0) / 100, 0);
  const odmActiveCount = projectSuppliers.filter(s => s.is_active).length;

  const selectProject = (pid: number) => {
    pid=Number(pid);if(!Number.isSafeInteger(pid) || pid<=0)return false;
    if((window as any).__costhub_sku_editor_state?.flushDraft?.()===false)return false;
    setLegacyBaseOpen(false);
    setPackageRequest(null);
    if(selectedProjectIdRef.current!==pid){setBoms([]);setReviews([]);setCostSnapshots([]);setMeasures([]);setTargets([]);setProjectSuppliers([]);setSkus([]);setSkuDiffsMap({});setBomCustomColumns([]);setBomSelKeys([]);}
    selectedProjectIdRef.current=pid;
    setSkuLoadedPid(null);setBomRead({pid:null,busy:false,error:''});setSkuRead({busy:false,error:''});
    setSelectedPid(pid);setSelectedSkuId(null);setSkuModal(false); setDomainFocus(null); setActiveTab('bom');
    void loadBOM(pid).catch(()=>{}); loadReviews(pid); loadCostSnapshots(pid); loadMeasures(pid); loadTargets(pid); loadProjectSuppliers(pid); void loadSkus(pid).catch(()=>{});
    // 切换项目时自动退出参照对比模式（要对比再重新选择参照项目）
    const referenceId = Number(projects.find((project: any) => project.id === pid)?.reference_project_id || 0);
    setRefProjPid(referenceId || null); setModRefMap({});
    if (referenceId) getProjectBOMs(referenceId).then(rows=>{if(selectedProjectIdRef.current===pid)setRefProjBoms(rows);}).catch(()=>{if(selectedProjectIdRef.current===pid)setRefProjBoms([]);}); else setRefProjBoms([]);
  };
  const loadTargets = async (pid: number) => { const rows=await getTargets(pid);if(selectedProjectIdRef.current===pid)setTargets(rows); }
  // 模块级参照保留为高级入口：默认跟随顶部全局参照，也可对单个模块指定其他项目。
  const loadModRef = async (modName: string, pid: number) => {
    if (!pid) {
      setModRefMap(prev => { const next = { ...prev }; delete next[modName]; return next; });
      if (selectedPid) await updateBOMRefProject(modName, selectedPid, 0);
      return;
    }
    const refBoms = await getProjectBOMs(pid);
    const modItems = refBoms.filter((b: any) => b.module_name === modName);
    setModRefMap(prev => ({ ...prev, [modName]: { pid, items: modItems } }));
    if (selectedPid) await updateBOMRefProject(modName, selectedPid, pid);
  };
  // 参照项目：整个项目作为参照，自动按模块名关联各模块的参考
  const loadRefProj = async (pid: number | null) => {
    setRefProjPid(pid);
    if (!pid) {
      setRefProjBoms([]);
      setModRefMap({});
      if (selectedPid) await setProjectReference(selectedPid, 0);
      return;
    }
    if (selectedPid) await setProjectReference(selectedPid, pid);
    const refBoms = await getProjectBOMs(pid);
    setRefProjBoms(refBoms);
    // 按模块名自动关联参考（每个模块匹配参照项目同名模块）
    const mods = [...new Set(refBoms.map((b: any) => b.module_name))];
    const map: Record<string, { pid: number; items: any[] }> = {};
    mods.forEach(m => { map[m] = { pid, items: refBoms.filter((b: any) => b.module_name === m) }; });
    setModRefMap(map);
    // 记录参照关系到 BOM 行（is_reference 标记）
    if (selectedPid) {
      for (const m of mods) await updateBOMRefProject(m, selectedPid!, pid);
    }
  };

  // 把参照项目的某模块器件复制进当前项目（做加减法：加模块）
  const importRefModule = async (modName: string) => {
    if (!selectedPid || !refProjPid) return;
    const refItems = refProjBoms.filter((b: any) => b.module_name === modName);
    if (refItems.length === 0) { message.info(`参照项目没有「${modName}」模块`); return; }
    // 已有同名模块则跳过已存在的器件（按名称+型号），只补缺失的
    const existing = (groupedBOMs[modName] || []).map((b: any) => `${b.part_name}|${b.part_model}`);
    let added = 0;
    for (const item of refItems) {
      const key = `${item.part_name || ''}|${item.part_model || ''}`;
      if (existing.includes(key)) continue;
      let partId = item.part_id;
      if (!partId) {
        const allParts = await getParts(item.part_name || '', '', '');
        const match = allParts.find((p: any) => p.name === item.part_name && (p.model || '') === (item.part_model || ''));
        partId = match?.id || await savePart({ main_category: item.main_category, sub_category: item.sub_category, category: item.main_category, name: item.part_name, model: item.part_model, cost: item.part_cost, specs: '', projects: '', remark: '' }, false);
      }
      // 传入参照项目的快照值（不用 parts 实时价），保证导入后与参照项目完全一致
      await addBOMItem(selectedPid!, partId!, item.quantity, modName, item.remark || '', refProjPid!, false, {
        name: item.part_name, model: item.part_model, cost: item.part_cost,
        mainCategory: item.main_category, subCategory: item.sub_category,
      });
      added++;
    }
    await recordProjectCostSnapshot(selectedPid!, 'module_imported', `从参照项目导入模块「${modName}」 ${added} 件`); window.dispatchEvent(new CustomEvent('costhub-project-summary-updated',{detail:{projectId:selectedPid!}}));
    setModRefMap(prev => ({ ...prev, [modName]: { pid: refProjPid, items: refItems } }));
    loadBOM(selectedPid!); loadCostSnapshots(selectedPid!);
    scheduleAutoCompare(); // 参照导入也触发后台识别
    message.success(`已从参照项目导入「${modName}」${added} 个器件`);
  };

  const handleSaveProject = async () => {
    if (projectSaving || specReadyCategory !== productCategory || specError) return;
    setProjectSaving(true);
    let projectCommitted=false;
    try {
      const vals = await validateForm(form); if (!vals) return;
      const { _specValues, _initialSkus, ...projectValues } = vals;
      const clean = productCategory === '显示器' ? projectValues : { ...projectValues, screen_size: '', resolution: '', refresh_rate: '', panel_type: '' };
      const saved = await saveProject({ ...editing, ...clean, category: productCategory }, specFields.map(field => ({ fieldId: Number(field.id), value: _specValues?.[String(field.id)] ?? '' })),editing?.id?undefined:{skus:_initialSkus || []});
      projectCommitted=true;
      // ⚠️ 新项目驱动 AI 分析（2026-08-18 用户方向：成本数据不常变，新项目才是分析动力）——保存后通知 App 调度
      if (!editing?.id) window.dispatchEvent(new CustomEvent('costhub-project-saved', { detail: { projectId: saved, code: vals.code || '' } }));
      // 新品类自动入库（保证品类筛选下拉能选到）
      if (productCategory !== '未分类') {
        try {
          const m = await import('../db');
          const cats = await m.getProductCategories();
          if (!cats.some((c: any) => c.name === productCategory)) {
            await m.saveProductCategory({ name: productCategory });
            setCategories(await m.getProductCategories());
          }
        } catch { /* 品类入库失败不阻塞保存 */ }
      }
      if (editing?.id && selectedPid === editing.id) {
        await recordProjectCostSnapshot(editing.id, 'rate_changed', '项目费率或基础信息调整'); window.dispatchEvent(new CustomEvent('costhub-project-summary-updated',{detail:{projectId:editing.id}}));
        await loadCostSnapshots(editing.id);
      }
      setModalOpen(false);
      setEditing(null);
      form.resetFields();
      await loadProjects();
      if(!projectValues.id && !editing?.id){setSelectedSkuId(null);setSelectedPid(saved);setActiveTab('bom');}
      message.success('保存成功');
    } catch (e) {
      if(projectCommitted)message.error(`项目资料已保存，后续快照或刷新失败，请核对当前项目：${String(e)}`);
      else reportFormError(e,form);
    } finally { setProjectSaving(false); }
  };

  // ===== BOM Import with module classification =====
  const handleImportFile = (file: File) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const wb = XLSX.read(e.target?.result, { type: 'binary' });
      const rows = XLSX.utils.sheet_to_json<any>(wb.Sheets[wb.SheetNames[0]]);
      // Expected columns: 模块名, 大类, 子类, 器件名称, 型号, 单价, 数量, 备注
      const nameKeys = ['器件名称', 'name', '名称', 'part_name', 'Description'];
      const modelKeys = ['型号', 'model', 'part_model', 'MPN', '料号'];
      const moduleKeys = ['模块', 'module', '模块名', 'module_name', '功能模块'];
      const moduleCategoryKeys = ['模块分类', '模块类别', 'module_category', 'moduleCategory', '分类'];
      const mainKeys = ['大类', 'main_category', '主类'];
      const subKeys = ['子类', 'sub_category', '小类', '类型'];
      const costKeys = ['单价', 'cost', '价格', 'price', '成本'];
      const qtyKeys = ['数量', 'quantity', 'qty', '用量'];
      const remarkKeys = ['备注', 'remark', 'note'];

      const getVal = (r: any, keys: string[]) => { for (const k of keys) { if (r[k] !== undefined && r[k] !== '') return String(r[k]).trim(); } return ''; };

      const parsed = rows.map(r => {
        const name = getVal(r, nameKeys);
        const costRaw = getVal(r, costKeys);
        const qtyRaw = getVal(r, qtyKeys);
        const cost = parseFloat(costRaw) || 0;
        // 数量允许小数（分摊用量常见，如 0.000123），用 parseFloat 不截断
        const quantity = qtyRaw ? parseFloat(qtyRaw) : 1;
        // ===== 异常数据检测 =====
        const issues: string[] = [];
        const warns: string[] = [];
        if (!name) issues.push('缺少器件名称');
        if (costRaw && isNaN(parseFloat(costRaw))) issues.push(`单价"${costRaw}"非数字`);
        if (qtyRaw && isNaN(parseFloat(qtyRaw))) issues.push(`数量"${qtyRaw}"非数字`);
        if (cost <= 0 && name) issues.push('单价为0或缺失');
        // 数量为0：允许导入（作为占位/待定项），但黄色提示
        if (quantity <= 0 && name) warns.push('数量为0，小计为0，请确认是否占位');
        if (cost > 100000) issues.push('单价异常偏高(>10万)');
        if (quantity > 10000) issues.push('数量异常偏高(>1万)');
        if (quantity > 0 && quantity < 0.000001 && name) warns.push('数量异常偏小(<0.000001)');
        return {
          project_code: getVal(r, ['项目代号', 'project_code', 'code']),
          project_name: getVal(r, ['项目名称', 'project_name']),
          module_name: getVal(r, moduleKeys) || '未归类',
          module_category: getVal(r, moduleCategoryKeys),
          main_category: getVal(r, mainKeys) || '硬件类',
          sub_category: getVal(r, subKeys) || getVal(r, subKeys.includes('类型') ? subKeys : []),
          name,
          model: getVal(r, modelKeys),
          cost,
          quantity,
          remark: getVal(r, remarkKeys),
          // 行内异常提示
          _issues: issues,
          _warns: warns,
        };
      }).filter(r => r.name);
      setImportData(parsed);
      setImportPreview(parsed);
      setImportModal(true);
    };
    reader.readAsBinaryString(file);
    return false;
  };

  const doImport = async () => {
    const total = importData.length;
    const msgKey = 'bom_importing';
    // 实时进度提示：性能慢时用户明确知道"还在导入中"（每 10 条刷新一次）
    message.open({ key: msgKey, type: 'loading', content: `正在导入 0/${total} 条…`, duration: 0 });
    try {
      // Auto-create project if importing a new project code
      const projCode = importData[0]?.project_code;
      let targetPid = selectedPid;
      if (projCode && !targetPid) {
        const existing = projects.find(p => p.code === projCode);
        if (!existing) {
          const newId = await saveProject({ code: projCode, name: importData[0]?.project_name || projCode, project_type: '在研', tier: '主流级', status: '进行中', platform_fee_rate: 0, profit_rate: 0 });
          targetPid = newId;
          setSelectedPid(newId);
          loadProjects();
          message.success(`已自动创建项目: ${projCode}`);
        } else {
          targetPid = existing.id;
          setSelectedPid(existing.id);
        }
      }
      if (!targetPid) { message.destroy(msgKey); message.warning('请先选择一个项目'); return; }

      // Auto-create modules that don't exist yet
      const modNames = [...new Set(importData.map(r => r.module_name).filter(Boolean))].filter(m => m !== '未归类');
      const existingMods = await getModules(targetPid!);
      const allExistingModules = (await Promise.all(projects.map(async (p: any) => getModules(p.id)))).flat();
      const categoryByModuleName: Record<string, string> = {};
      for (const m of allExistingModules) {
        if (m.name && m.module_category && m.module_category !== '未分类') categoryByModuleName[m.name] = m.module_category;
      }
      for (const row of importData) {
        if (row.module_name && row.module_category) categoryByModuleName[row.module_name] = row.module_category;
      }
    for (const mn of modNames) {
      const exists = existingMods.find((m: any) => m.name === mn);
      const moduleCategory = categoryByModuleName[mn] || exists?.module_category || '未分类';
      if (exists) {
        if ((exists.module_category || '未分类') !== moduleCategory) {
          await saveModule({ ...exists, module_category: moduleCategory });
        }
        continue;
      }
      await saveModule({ project_id: targetPid!, name: mn, module_category: moduleCategory, description: `从BOM导入自动创建` });
    }
    // For each row: match/create the identity, then write the supplier quote as a BOM snapshot.
    const targetProjCode = projects.find(p => p.id === targetPid)?.code || '';
    // 器件匹配缓存：同名同型号只查一次库（行数多时避免 N 次串行查询卡住）
    const partCache = new Map<string, any>();
    let done = 0;
    for (const row of importData) {
      if (!row.name) continue;
      done++;
      if (done % 10 === 0 || done === total) {
        message.open({ key: msgKey, type: 'loading', content: `正在导入 ${done}/${total} 条…`, duration: 0 });
      }
      // 器件匹配：名称 + 型号必须完全一致才复用已有器件
      // （getParts 是 LIKE %name% 模糊搜索，若只按型号匹配会把"说明书"误命中"说明书 中文"等
      //   其他模块的器件，导致同一模块内一个物料取代另一个物料、金额错位）
      const cacheKey = `${row.name}|${row.model || ''}`;
      let match = partCache.get(cacheKey);
      if (match === undefined) {
        const existing = await getParts(row.name, '', '');
        match = existing.find((p: any) => p.name === row.name && (p.model || '') === (row.model || ''));
        partCache.set(cacheKey, match);
      }
      let partId: number;
      if (match) {
        partId = match.id!;
        // 供应商报价属于项目 BOM 行事实；导入不能用新报价覆盖器件主档最近参考价。
      } else {
        partId = await savePart({ main_category: row.main_category, sub_category: row.sub_category, category: row.main_category, name: row.name, model: row.model, cost: row.cost, specs: '', projects: targetProjCode, remark: row.remark }, false);
      }
      await addBOMItem(targetPid!, partId, row.quantity, row.module_name, row.remark, 0, false, {
        name: row.name, model: row.model, cost: row.cost,
        mainCategory: row.main_category, subCategory: row.sub_category,
      });
    }
    await recordProjectCostSnapshot(targetPid!, 'bom_import', `BOM批量导入 ${total} 条`); window.dispatchEvent(new CustomEvent('costhub-project-summary-updated',{detail:{projectId:targetPid!}}));
    await loadCostSnapshots(targetPid!);
    setImportModal(false); loadBOM(targetPid!); loadProjects();
    message.destroy(msgKey);
    message.success(`导入完成: ${total} 条`);
    scheduleAutoCompare(targetPid); // 导入目标可能不是当前选中的项目。
    } catch (e: any) {
      message.destroy(msgKey);
      console.error('BOM 导入失败', e);
      message.error(`导入失败：${String(e?.message || e)}`);
    }
  };

  const bomCostState = sumBomCostStrict(boms);
  const bomComplete = bomCostState.missing.length === 0;
  const bomTotal = bomCostState.total;
  const selectedProject = projects.find(p => p.id === selectedPid);
  const baseWholeCost = costWithPlatformFee(bomComplete && boms.length ? bomTotal : null, selectedProject?.platform_fee_rate);
  const wholeMachineCost = baseWholeCost.total ?? 0;
  const bomTotalLabel = bomComplete ? `¥${formatMoney(bomTotal)}` : '待补证据';
  const wholeMachineCostLabel = baseWholeCost.total == null ? '待核对' : `¥${platformMoney(wholeMachineCost)}`;
  const readingCostState=sumBomCostStrict(comparisonBoms),readingSkuIssues=selectedSku?calcSku(selectedSku).issues:[];
  const readingCost=readingCostState.missing.length || readingSkuIssues.length || !comparisonBoms.length?null:readingCostState.total;
  const readingWholeCost=costWithPlatformFee(readingCost,selectedProject?.platform_fee_rate);
  const calcSkuWhole=(sku:any)=>skuWithPlatformFee(calcSku(sku),selectedProject?.platform_fee_rate);
  const awardedConfigMatches=awardBinding?.valid && (selectedSku?awardBinding.config===selectedSku.sku_code:awardBinding.isBaseConfig);
  const currentFormal=selectedSkuId?selectedSku?.current_quote:selectedProject?.current_quote;
  const configReady=skuLoadedPid===selectedPid && bomRead.pid===selectedPid && !skuRead.busy && !bomRead.busy;
  const configName=selectedSku?.sku_code || selectedProject?.base_config || '基础配置';
  const configurationBasis=selectedSku?.bom_state==='planned' ? `${configName} · 待导入 BOM`
    : bomRead.error || skuRead.error ? `${configName} · 依据待核对`
    : !configReady ? '正在读取配置'
    : (selectedSkuId && !selectedSku) || readingSkuIssues.length ? `${configName} · 依据待核对`
    : comparisonBoms.length ? `${configName} · 当前 BOM（${comparisonBoms.length} 行）` : `${configName} · 待导入 BOM`;
  const pendingModules=configReady && selectedSku?.bom_state!=='planned' ? comparisonBoms.filter(row=>!row.module_name?.trim() || row.module_name===PENDING_MODULE).length : 0;

  const groupedBOMs: Record<string, any[]> = {};
  const visibleBoms = boms.filter(b => {
    const matchesDomain = !domainFocus || (b.main_category || '其他') === domainFocus;
    const q = bomSearch.trim().toLowerCase();
    const matchesSearch = !q || `${b.module_name || ''} ${b.part_name || ''} ${b.part_model || ''} ${b.part_specs || ''}`.toLowerCase().includes(q);
    return matchesDomain && matchesSearch;
  });
  visibleBoms.forEach(b => { const m = b.module_name || '未归类'; if (!groupedBOMs[m]) groupedBOMs[m] = []; groupedBOMs[m].push(b); });
  // BOM 模块排序：与模块库一致（分类顺序优先 + 分类内按名称）
  // 模块分类从 modules 表取，分类顺序从 settings 取（模块库排序同一套）
  const [modCatMap, setModCatMap] = useState<Record<string, string>>({});
  const [bomCatOrder, setBomCatOrder] = useState<string[]>([]);
  useEffect(() => {
    (async () => {
      try {
        const m = await import('../db');
        setBomCatOrder(await m.getModuleCategoryOrder());
        if (selectedPid) {
          const mods = await m.getModules(selectedPid);
          const map: Record<string, string> = {};
          mods.forEach((x: any) => { map[x.name] = x.module_category || '未分类'; });
          setModCatMap(map);
        }
      } catch { /* 失败不阻塞 */ }
    })();
  }, [selectedPid]);
  // 排序后的模块名列表（渲染用）
  const sortedModNames = useMemo(() => {
    const mods = Object.keys(groupedBOMs);
    if (mods.length <= 1) return mods;
    const orderIdx: Record<string, number> = {};
    bomCatOrder.forEach((c, i) => { orderIdx[c] = i; });
    return [...mods].sort((a, b) => {
      const ca = modCatMap[a] || '未分类';
      const cb = modCatMap[b] || '未分类';
      const ai = orderIdx[ca] ?? 999;
      const bi = orderIdx[cb] ?? 999;
      if (ai !== bi) return ai - bi;
      if (ca !== cb) return ca.localeCompare(cb);
      return a.localeCompare(b);
    });
  }, [groupedBOMs, modCatMap, bomCatOrder]);

  const showBOMHistory = async (row: any) => {
    if (!row?.id) return;
    try {
      const [bomChanges, partChanges, legacyPrices] = await Promise.all([
        getDataChangeHistory('bom', row.id),
        row.part_id ? getDataChangeHistory('part', row.part_id) : Promise.resolve([]),
        row.part_id ? getPriceHistory(row.part_id) : Promise.resolve([]),
      ]);
      // 项目 BOM 与器件库是同一颗器件的两个视角：BOM 记录优先，器件库记录补充，
      // 同一时间/字段/原值/新值的双写只保留一条，避免用户看到重复历史。
      const fieldMap: Record<string, string> = { name: 'part_name', model: 'part_model', cost: 'part_cost' };
      const fieldLabelMap: Record<string, string> = { name: '器件名称', model: '型号', cost: '单价' };
      const normalizedField = (item: any) => item.entity_type === 'part' ? (fieldMap[item.field_key] || item.field_key) : item.field_key;
      const sameChange = (left: any, right: any) => normalizedField(left) === normalizedField(right)
        && String(left.old_value ?? '') === String(right.old_value ?? '')
        && String(left.new_value ?? '') === String(right.new_value ?? '')
        && String(left.changed_at || '').slice(0, 19) === String(right.changed_at || '').slice(0, 19);
      const merged: any[] = [...bomChanges];
      for (const item of partChanges as any[]) {
        if (merged.some(existing => sameChange(existing, item))) continue;
        merged.push({ ...item, id: `part-${item.id}`, field_key: normalizedField(item), field_label: fieldLabelMap[item.field_key] || item.field_label });
      }
      for (const item of legacyPrices as any[]) {
        const legacy = { ...item, entity_type: 'part', field_key: 'cost', field_label: '单价', old_value: item.old_cost, new_value: item.new_cost, changed_at: item.changed_at, source: '价格历史' };
        if (merged.some(existing => sameChange(existing, legacy))) continue;
        merged.push({ ...legacy, id: `price-${item.id}` });
      }
      setBomHistoryRows(merged.sort((a: any, b: any) => String(b.changed_at || '').localeCompare(String(a.changed_at || ''))));
      setBomHistoryTitle(`${row.part_name || 'BOM器件'} · ${row.part_model || '无型号'}`);
      setBomHistoryOpen(true);
    } catch (e: any) {
      message.error(`加载修改历史失败：${e?.message || '请重试'}`);
    }
  };

  const bomCols = [
    { title: '模块', dataIndex: 'module_name', width: 85, render: (v: string) => v ? <Tag>{v}</Tag> : <Tag color="#ddd">未归类</Tag> },
    { title: '大类', dataIndex: 'main_category', width: 70, render: (v: string) => <Tag color={getCategoryColor(v)}>{v}</Tag> },
    { title: '子类', dataIndex: 'sub_category', width: 80 },
    { title: '成本层', dataIndex: 'cost_layer', width: 90, render: (v: string) => <Tag color={v === 'packaging' ? 'gold' : v === 'odm_processing' ? 'purple' : 'blue'}>{v === 'packaging' ? '包装' : v === 'odm_processing' ? 'ODM加工' : '物料'}</Tag> },
    { title: '名称', dataIndex: 'part_name', width: 180, ellipsis: true, render: (v: string, r: any) => r.is_module_item ? <span><Tag color="orange" style={{ marginRight: 4, fontSize: 10 }}>虚</Tag>{v}</span> : v },
    { title: '型号', dataIndex: 'part_model', width: 150, ellipsis: true },
    { title: '单价', dataIndex: 'part_cost', width: 85, align: 'right' as const, render: (v: number, r: any) => bomPriceState(r) === 'unknown' ? <Tag color="orange">待补证据</Tag> : bomPriceState(r) === 'invalid' ? <Tag color="red">数据错误</Tag> : Number(v).toFixed(4) },
    { title: '数量', dataIndex: 'quantity', width: 60, align: 'center' as const, render: (v: number) => v != null ? (Number.isInteger(v) ? v : v.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')) : '-' },
    { title: '小计', key: 'sub', width: 90, align: 'right' as const, render: (_: any, r: any) => bomPriceState(r) === 'confirmed' && bomQuantityState(r) === 'confirmed' ? <b>{(Number(r.part_cost) * Number(r.quantity)).toFixed(4)}</b> : <Tag color="orange">待补证据</Tag> },
    // 占整机 %：降本地图（迷你条 + 热力色 + 排序）——大头一眼可见
    { title: '占整机 %', key: 'pct', width: 96, align: 'right' as const, sorter: (a: any, b: any) => ((a.part_cost || 0) * a.quantity) - ((b.part_cost || 0) * b.quantity), render: (_: any, r: any) => {
      if (bomPriceState(r) !== 'confirmed' || bomQuantityState(r) !== 'confirmed') return <Tag color="orange">—</Tag>;
      const sub = Number(r.part_cost) * Number(r.quantity);
      const pct = bomTotal > 0 ? (sub / bomTotal) * 100 : 0;
      const color = pct >= 10 ? '#FF9500' : pct >= 5 ? '#FFD60A' : '#34C759';
      return (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, justifyContent: 'flex-end' }}>
          <div style={{ width: 40, height: 4, borderRadius: 2, background: '#F0F1F3', overflow: 'hidden', flexShrink: 0 }}>
            <div style={{ width: Math.min(100, pct * 2.2) + '%', height: '100%', background: color, borderRadius: 2, transition: 'width 200ms cubic-bezier(.32,.72,0,1)' }} />
          </div>
          <b style={{ fontSize: 12, color: pct >= 10 ? '#B93400' : '#1D1D1F', fontVariantNumeric: 'tabular-nums' }}>{pct.toFixed(1)}%</b>
        </div>
      );
    } },
    { title: '操作', width: 120, render: (_: any, r: any) => (
      <Space size="small">
        <Tooltip title="修改历史"><Button type="link" size="small" icon={<HistoryOutlined />} aria-label="查看修改历史" onClick={() => showBOMHistory(r)} /></Tooltip>
        <Popconfirm title="移除？" onConfirm={async () => { await deleteBOMItem(r.id); loadBOM(selectedPid!); loadCostSnapshots(selectedPid!); scheduleAutoCompare(); }}><Button type="link" size="small" danger>删除</Button></Popconfirm>
      </Space>
    )},
  ];

  const bomInlineFields = ['module_name', 'main_category', 'sub_category', 'cost_layer', 'part_name', 'part_model', 'part_cost', 'quantity', 'remark'];
  const commitInlineBomCell = async (row: any, field: string, value: number | string | null) => {
    if (!selectedPid || inlineBomSaving.current || inlineBomCancelled.current) return;
    const fail=(text:string)=>{setInlineBomCell(cell=>cell && cell.id===row.id && cell.field===field?{...cell,busy:false,error:text}:cell);message.error(text);};
    if(value==null){fail('此字段尚未填写，请按原资料补齐后再保存。');return;}
    const numeric=field==='part_cost' || field==='quantity' || bomCustomColumns.some(column=>field==='custom:'+column.field_key && column.data_type==='number');
    if(numeric && (!Number.isFinite(Number(value)) || field==='part_cost' && Number(value)<0 || field==='quantity' && Number(value)<=0)){fail(field==='quantity'?'单台用量须大于零；移除器件请用删除操作。':'请填写有效数字；单价不能为负数。');return;}
    if((field==='part_name' || field==='part_model') && !String(value).trim()){fail('器件名称或型号不能为空，请填写原资料中的值。');return;}
    if(field==='cost_layer' && !['material','packaging','odm_processing'].includes(String(value))){fail('成本层只能选择物料、包装或 ODM 加工。');return;}
    inlineBomSaving.current=true;setInlineBomCell(cell=>cell && cell.id===row.id && cell.field===field?{...cell,busy:true,error:''}:cell);let saved=false;
    try {
      if(field.startsWith('custom:')){
        const key=field.slice(7);let data:Record<string,unknown>={};try{data=JSON.parse(row.custom_data || '{}');}catch{/* existing empty custom fields */}
        data[key]=numeric?Number(value):String(value);await updateBOMCustomData(row.id,data);saved=true;
        await recordProjectCostSnapshot(selectedPid,'bom_custom_field_changed','调整BOM自定义列'); window.dispatchEvent(new CustomEvent('costhub-project-summary-updated',{detail:{projectId:selectedPid}}));
      } else {
        await updateBOMItem(row.id,field==='quantity'?Number(value):Number(row.quantity || 0),field==='module_name'?String(value):row.module_name || '',field==='remark'?String(value):row.remark || '',true,{
          partName:field==='part_name'?String(value):row.part_name || '',partModel:field==='part_model'?String(value):row.part_model || '',cost:field==='part_cost'?Number(value):Number(row.part_cost || 0),
          mainCategory:field==='main_category'?String(value):row.main_category || '',subCategory:field==='sub_category'?String(value):row.sub_category || '',costLayer:field==='cost_layer'?String(value):row.cost_layer || 'material',
        });saved=true;
      }
      setInlineBomCell(cell=>cell && cell.id===row.id && cell.field===field?null:cell);
      await Promise.all([loadBOM(selectedPid),loadCostSnapshots(selectedPid)]);scheduleAutoCompare();message.success('已自动保存');
    } catch(error) {if(saved){setInlineBomCell(cell=>cell && cell.id===row.id && cell.field===field?null:cell);message.error('BOM 字段已保存，后续快照或刷新失败：'+String(error));}else fail('字段保存遇到问题：'+String(error)+'；内容已保留，请核对后重试。');}
    finally{inlineBomSaving.current=false;}
  };

  const spreadsheetEditableFields = [...bomInlineFields, ...bomCustomColumns.map((column: any) => `custom:${column.field_key}`)];
  const focusSpreadsheetCell = (row: any, field: string) => {
    setSpreadsheetCell({ id: row.id, field });
    window.setTimeout(() => document.querySelector<HTMLElement>(`[data-bom-cell="${row.id}:${CSS.escape(field)}"]`)?.focus(), 0);
  };
  const beginSpreadsheetEdit = (row: any, field: string) => {
    if(inlineBomSaving.current)return;
    inlineBomCancelled.current=false;
    setSpreadsheetCell({ id: row.id, field });
    if (bomInlineFields.includes(field)) {
      setInlineBomCell({ id: row.id, field, value: Number(row[field] || 0) });
      if (field !== 'part_cost' && field !== 'quantity') setInlineBomCell({ id: row.id, field, value: String(row[field] || '') });
    } else if (field.startsWith('custom:')) {
      const key = field.slice('custom:'.length);
      let data: Record<string, unknown> = {};
      try { data = JSON.parse(row.custom_data || '{}'); } catch { data = {}; }
      setInlineBomCell({ id: row.id, field, value: data[key] == null ? '' : String(data[key]) });
    }
  };
  const moveSpreadsheetCell = (row: any, field: string, direction: -1 | 0 | 1, rowDirection = 0) => {
    const fields = spreadsheetEditableFields;
    const currentField = fields.indexOf(field);
    if (currentField < 0 && rowDirection === 0) return;
    const currentRow = visibleBoms.findIndex((item: any) => item.id === row.id);
    let nextRowIndex = currentRow + rowDirection;
    let nextFieldIndex = currentField < 0 ? 0 : currentField;
    if (rowDirection === 0) {
      nextFieldIndex += direction;
      if (nextFieldIndex >= fields.length) { nextRowIndex += 1; nextFieldIndex = 0; }
      if (nextFieldIndex < 0) { nextRowIndex -= 1; nextFieldIndex = fields.length - 1; }
    }
    nextRowIndex = Math.max(0, Math.min(visibleBoms.length - 1, nextRowIndex));
    nextFieldIndex = Math.max(0, Math.min(fields.length - 1, nextFieldIndex));
    const nextRow = visibleBoms[nextRowIndex];
    const nextField = fields[nextFieldIndex];
    if (nextRow && nextField) focusSpreadsheetCell(nextRow, nextField);
  };
  const handleSpreadsheetCellKeyDown = (event: React.KeyboardEvent, row: any, field: string) => {
    if ((event.key === 'Enter' || event.key === 'F2') && event.target === event.currentTarget) { event.preventDefault(); beginSpreadsheetEdit(row, field); return; }
    if (event.key === 'ArrowUp') { event.preventDefault(); moveSpreadsheetCell(row, field, 0, -1); return; }
    if (event.key === 'ArrowDown') { event.preventDefault(); moveSpreadsheetCell(row, field, 0, 1); return; }
    if (event.key === 'Tab') { event.preventDefault(); moveSpreadsheetCell(row, field, event.shiftKey ? -1 : 1); }
  };
  const handleSpreadsheetPaste = async (event: React.ClipboardEvent, row: any, field: string) => {
    const raw = event.clipboardData.getData('text/plain');
    if (!raw || (!raw.includes('\t') && !raw.includes('\n'))) return;
    event.preventDefault();
    if (!selectedPid) return;
    const fields = spreadsheetEditableFields;
    const startField = fields.indexOf(field);
    if (startField < 0) return;
    const rowStart = visibleBoms.findIndex((item: any) => item.id === row.id);
    const lines = raw.replace(/\r/g, '').split('\n').filter((line: string) => line.length > 0).map((line: string) => line.split('\t'));
    let touched = 0;
    for (let rowOffset = 0; rowOffset < lines.length; rowOffset++) {
      const target = visibleBoms[rowStart + rowOffset];
      if (!target) break;
      let customData: Record<string, unknown> | null = null;
      try { customData = JSON.parse(target.custom_data || '{}'); } catch { customData = {}; }
      let changed = false;
      let bomChanged = false;
      let customChanged = false;
      let nextCost = Number(target.part_cost || 0);
      let nextQuantity = Number(target.quantity || 0);
      let nextModule = target.module_name || '';
      let nextRemark = target.remark || '';
      let nextName = target.part_name || '';
      let nextModel = target.part_model || '';
      let nextMainCategory = target.main_category || '';
      let nextSubCategory = target.sub_category || '';
      let nextCostLayer = target.cost_layer || 'material';
      for (let columnOffset = 0; columnOffset < lines[rowOffset].length; columnOffset++) {
        const targetField = fields[startField + columnOffset];
        if (!targetField) break;
        const text = lines[rowOffset][columnOffset].trim();
        if (targetField === 'part_cost' || targetField === 'quantity') {
          const numeric = Number(text.replace(/,/g, ''));
          if (!Number.isFinite(numeric)) continue;
          if (targetField === 'quantity') nextQuantity = numeric;
          else nextCost = numeric;
          bomChanged = true;
          changed = true;
        } else if (bomInlineFields.includes(targetField)) {
          if (targetField === 'module_name') nextModule = text;
          else if (targetField === 'remark') nextRemark = text;
          else if (targetField === 'part_name') nextName = text;
          else if (targetField === 'part_model') nextModel = text;
          else if (targetField === 'main_category') nextMainCategory = text;
          else if (targetField === 'sub_category') nextSubCategory = text;
          else if (targetField === 'cost_layer') { if (!['material', 'packaging', 'odm_processing'].includes(text)) continue; nextCostLayer = text; }
          bomChanged = true;
          changed = true;
        } else if (targetField.startsWith('custom:') && customData) {
          const key = targetField.slice('custom:'.length);
          const definition = bomCustomColumns.find((column: any) => column.field_key === key);
          if (definition?.data_type === 'number') {
            const numeric = Number(text.replace(/,/g, ''));
            if (!Number.isFinite(numeric)) continue;
            customData[key] = numeric;
          } else customData[key] = text;
          customChanged = true;
          changed = true;
        }
      }
      if (bomChanged) await updateBOMItem(target.id, nextQuantity, nextModule, nextRemark, false, {
        partName: nextName, partModel: nextModel, cost: nextCost,
        mainCategory: nextMainCategory, subCategory: nextSubCategory, costLayer: nextCostLayer,
      });
      if (customData && customChanged) await updateBOMCustomData(target.id, customData);
      if (changed) touched++;
    }
    if (touched > 0) {
      await recordProjectCostSnapshot(selectedPid, 'bom_paste', `从剪贴板粘贴 ${touched} 行 BOM`); window.dispatchEvent(new CustomEvent('costhub-project-summary-updated',{detail:{projectId:selectedPid}}));
      await Promise.all([loadBOM(selectedPid), loadCostSnapshots(selectedPid)]);
      message.success(`已粘贴 ${touched} 行`);
    }
  };

  const getSpreadsheetCellProps = (row: any, field: string, editable = false) => {
    const active = spreadsheetCell?.id === row.id && spreadsheetCell?.field === field;
    return {
      className: `bom-grid-cell${inlineBomCell && inlineBomCell.id===row.id && inlineBomCell.field===field && inlineBomCell.error?' costhub-field-error':''}${editable ? ' bom-editable-cell' : ''}${active ? ' bom-cell-active' : ''}`,
      tabIndex: editable ? 0 : -1,
      'data-bom-cell': `${row.id}:${field}`,
      onClick: () => setSpreadsheetCell({ id: row.id, field }),
      ...(editable ? {
        onDoubleClick: () => beginSpreadsheetEdit(row, field),
        onKeyDown: (event: React.KeyboardEvent) => handleSpreadsheetCellKeyDown(event, row, field),
        onPaste: (event: React.ClipboardEvent) => handleSpreadsheetPaste(event, row, field),
      } : {}),
    };
  };

  // 模块分组和全量表格共用同一套行内编辑器：双击即可编辑，失焦自动写库。
  const renderInlineBomEditor = (row: any, field: string, value: unknown, fallback?: React.ReactNode) => {
    const editor = inlineBomCell;
    if (!editor || editor.id !== row.id || editor.field !== field) {
      const display=fallback ?? (value == null || value === '' ? <span className="bom-inline-empty">—</span> : String(value)),origin=field==='part_cost'?bomQuoteSource(row):null;
      return origin?.batchId && selectedPid?<Space size={2}>{display}<QuoteImportHistoryButton projectId={selectedPid} batchId={origin.batchId} locate={{current:row,origin}} label={<FileTextOutlined />} ariaLabel={`查看 ${row.part_name} 单价来源`} /></Space>:display;
    }
    if (field === 'cost_layer') {
      return <div><Select status={editor.error?'error':undefined} aria-invalid={!!editor.error} disabled={editor.busy} autoFocus size="small" value={String(editor.value || 'material')} options={[['material', '物料'], ['packaging', '包装'], ['odm_processing', 'ODM加工']].map(([optionValue, label]) => ({ value: optionValue, label }))} onChange={next => commitInlineBomCell(row, field, next)} onBlur={() => {if(!inlineBomSaving.current && !editor.error)setInlineBomCell(null);}} style={{ width: '100%' }} />{editor.error && <small className="costhub-field-help">{editor.error}</small>}</div>;
    }
    const numeric = field === 'part_cost' || field === 'quantity' || bomCustomColumns.some(column=>field==='custom:'+column.field_key && column.data_type==='number');
    if (numeric) {
      return <div><InputNumber status={editor.error?'error':undefined} aria-invalid={!!editor.error} disabled={editor.busy} autoFocus size="small" min={field.startsWith('custom:')?undefined:0} precision={field === 'quantity' ? 6 : 4} controls={false} value={Number(editor.value || 0)}
        onChange={next => setInlineBomCell(cell => cell ? { ...cell, error:'', value: Number(next ?? 0) } : cell)}
        onPressEnter={event => (event.target as HTMLInputElement).blur()}
        onKeyDown={event => { if (event.key === 'Escape') {inlineBomCancelled.current=true;setInlineBomCell(null);} }}
        onBlur={() => commitInlineBomCell(row, field, editor.value)} />{editor.error && <small className="costhub-field-help">{editor.error}</small>}</div>;
    }
    return <div><Input status={editor.error?'error':undefined} aria-invalid={!!editor.error} disabled={editor.busy} autoFocus size="small" value={String(editor.value ?? '')}
      onChange={event => setInlineBomCell(cell => cell ? { ...cell, error:'', value: event.target.value } : cell)}
      onPressEnter={event => event.currentTarget.blur()}
      onKeyDown={event => { if (event.key === 'Escape') {inlineBomCancelled.current=true;setInlineBomCell(null);} }}
      onBlur={() => commitInlineBomCell(row, field, editor.value)} />{editor.error && <small className="costhub-field-help">{editor.error}</small>}</div>;
  };
  const editableBomCols: any[] = bomCols.map((column: any) => {
    const field = String(column.dataIndex || '');
    if (!bomInlineFields.includes(field)) return column;
    const originalRender = column.render;
    return {
      ...column,
      onCell: (row: any) => getSpreadsheetCellProps(row, field, true),
      render: (value: unknown, row: any, index: number) => renderInlineBomEditor(row, field, value, originalRender ? originalRender(value, row, index) : undefined),
    };
  });

  const spreadsheetBaseCols: any[] = [
    { title: '#', key: 'row_no', width: 46, align: 'center' as const, render: (_: any, __: any, index: number) => <span className="bom-row-number">{index + 1}</span> },
    ...editableBomCols,
  ];
  const spreadsheetCustomCols: any[] = bomCustomColumns.map((column: any) => {
    const field = `custom:${column.field_key}`;
    return {
      title: column.title,
      key: `custom_${column.id}`,
      width: 150,
      ellipsis: true,
      onCell: (row: any) => getSpreadsheetCellProps(row, field, true),
      render: (_value: unknown, row: any) => {
        let data: Record<string, unknown> = {};
        try { data = JSON.parse(row.custom_data || '{}'); } catch { data = {}; }
        const current = data[column.field_key] == null ? '' : String(data[column.field_key]);
        return renderInlineBomEditor(row,field,current,current || <span className="bom-custom-empty">—</span>);
      },
    };
  });
  const spreadsheetBomCols: any[] = [...spreadsheetBaseCols.slice(0, -1), ...spreadsheetCustomCols, spreadsheetBaseCols[spreadsheetBaseCols.length - 1]];
  // 领域列是全量表格的核心上下文，不能被旧版列设置隐藏，否则表头会出现“模块/子类”错位感。
  const spreadsheetLockedColumns = ['main_category'];
  const selectedReferenceProject = refProjPid ? projects.find((p: any) => p.id === refProjPid) : null;
  const referenceCostState = sumBomCostStrict(refProjBoms);
  const referenceBomTotal = referenceCostState.total;
  const referenceDelta = bomComplete && referenceCostState.missing.length === 0 ? bomTotal - referenceBomTotal : null;
  const selectedBomCost = sumBomCostStrict(boms.filter(row => bomSelKeys.includes(row.id)));
  const visibleBomCost = sumBomCostStrict(visibleBoms);

  const negotiationRows = boms.map((row: any) => {
    const refs = modRefMap[row.module_name || '未归类']?.items || [];
    const ref = refs.find((item: any) => item.part_name === row.part_name && (item.part_model || '') === (row.part_model || ''));
    const saving = ref ? Math.max(0, (row.part_cost || 0) - (ref.part_cost || 0)) * (row.quantity || 1) : 0;
    return { row, ref, saving };
  }).sort((a: any, b: any) => b.saving - a.saving || ((b.row.part_cost || 0) * (b.row.quantity || 1)) - ((a.row.part_cost || 0) * (a.row.quantity || 1))).slice(0, 8);

  const copySelectedBomRows = async () => {
    const rows = visibleBoms.filter((row: any) => bomSelKeys.includes(row.id));
    if (rows.length === 0) { message.info('请先选择要复制的行'); return; }
    const header = ['模块', '大类', '子类', '名称', '型号', '单价', '数量', '小计', ...bomCustomColumns.map((column: any) => column.title), '备注'];
    const body = rows.map((row: any) => [
      row.module_name || '未归类', row.main_category || '', row.sub_category || '', row.part_name || '', row.part_model || '',
      Number(row.part_cost || 0).toFixed(4), row.quantity ?? '', ((row.part_cost || 0) * (row.quantity || 0)).toFixed(4),
      ...bomCustomColumns.map((column: any) => { try { return JSON.parse(row.custom_data || '{}')[column.field_key] ?? ''; } catch { return ''; } }), row.remark || '',
    ]);
    try {
      await navigator.clipboard.writeText([header, ...body].map(line => line.join('\t')).join('\n'));
      message.success(`已复制 ${rows.length} 行，可直接粘贴到 Excel`);
    } catch { message.warning('当前环境不允许访问剪贴板，请使用导出 Excel'); }
  };

  const duplicateSelectedBomRows = async () => {
    if (!selectedPid) return;
    const rows = visibleBoms.filter((row: any) => bomSelKeys.includes(row.id) && row.part_id);
    if (rows.length === 0) { message.info('请选择已有器件行（虚拟器件请用“添加器件”新增）'); return; }
    for (const row of rows) {
      await addBOMItem(selectedPid, row.part_id, row.quantity || 1, row.module_name || '', row.remark || '', 0, false, {
        name: row.part_name, model: row.part_model, cost: row.part_cost, mainCategory: row.main_category, subCategory: row.sub_category,
        customData: (() => { try { return JSON.parse(row.custom_data || '{}'); } catch { return {}; } })(),
      });
    }
    await recordProjectCostSnapshot(selectedPid, 'parts_duplicated', `复制 ${rows.length} 行 BOM`); window.dispatchEvent(new CustomEvent('costhub-project-summary-updated',{detail:{projectId:selectedPid}}));
    setBomSelKeys([]);
    await loadBOM(selectedPid);
    await loadCostSnapshots(selectedPid);
    message.success(`已复制 ${rows.length} 行`);
  };

  const createCustomBomColumn = async () => {
    if (!selectedPid) return;
    const title = customColumnTitle.trim();
    if (!title) { message.warning('请输入列名称'); return; }
    const baseKey = title.toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_\u4e00-\u9fff-]/g, '_').slice(0, 40) || 'custom';
    const fieldKey = `${baseKey}_${Date.now().toString(36)}`;
    try {
      await saveProjectBOMCustomColumn(selectedPid, { title, fieldKey, dataType: customColumnType, sortOrder: bomCustomColumns.length });
      await loadBOMCustomColumns(selectedPid);
      setCustomColumnTitle(''); setCustomColumnType('text'); setCustomColumnModal(false);
      message.success(`已添加列「${title}」`);
    } catch (e: any) { message.error(String(e?.message || e)); }
  };

  const removeCustomBomColumn = async (column: any) => {
    await deleteProjectBOMCustomColumn(column.id);
    await loadBOMCustomColumns(selectedPid!);
    message.success(`已删除列「${column.title}」`);
  };

  const exportProjectBOM = () => { const data = boms.map(b => ({ 模块: b.module_name, 大类: b.main_category, 子类: b.sub_category, 器件名称: b.part_name, 型号: b.part_model, 规格:b.part_specs, 单价: b.part_cost, 数量: b.quantity, 小计: bomExtendedCostStrict(b), ...(() => { try { const d = JSON.parse(b.custom_data || '{}'); return Object.fromEntries(bomCustomColumns.map((column: any) => [column.title, d[column.field_key] ?? ''])); } catch { return {}; } })(), 备注: b.remark })); const ws = XLSX.utils.json_to_sheet(data); const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'BOM'); XLSX.writeFile(wb, `BOM_${projects.find(p => p.id === selectedPid)?.code || 'export'}.xlsx`); message.success('已导出'); };
  const exportClassification=async()=>{
    if(!selectedPid)return;const pid=selectedPid,skuId=selectedSkuId || undefined,code=selectedProject?.code || String(pid),config=selectedSku?.sku_code || selectedProject?.base_config || '基础配置';
    try{const [basis,quotes]=await Promise.all([getSkuBomBasis(pid,skuId),getTenderQuoteBatches(pid)]);if(basis.sku?.bom_state==='planned' || !basis.boms.length)throw new Error('该配置尚未录入 BOM，请先导入后再交给研发补分类');const wb=XLSX.utils.book_new();XLSX.utils.book_append_sheet(wb,XLSX.utils.json_to_sheet(classificationExportRows(classificationBasis(basis.boms,quotes),config)),'分类补充');XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet([['填写说明'],['只填写大类、子类、模块；可只返回部分行，保留器件信息和原稿标识。'],['通过项目导入报价入口导回，将自动选择仅补分类／模块；空格不清空已有分类。'],['原稿标识缺失的同料多行仍需人工对应，不按顺序猜归属。']]),'填写说明');XLSX.writeFile(wb,`分类补充_${code}_${config}.xlsx`.replace(/[<>:"/\\|?*]/g,'_'));message.success('已导出当前配置分类表；研发可只填写和返回部分行');}catch(e){message.error(`分类补充表未生成：${String(e)}`);}
  };
  const refreshProject = async () => {
    if (!selectedPid) return;
    await Promise.all([loadProjects(), loadBOM(selectedPid), loadReviews(selectedPid), loadCostSnapshots(selectedPid), loadMeasures(selectedPid), loadTargets(selectedPid), loadProjectSuppliers(selectedPid), loadSkus(selectedPid)]);
  };
  const openProjectAI = () => {
    const task = workspace === 'competitor' ? '核对本项目与竞品的规格、模块投入、拆机事实及成本估算依据' : workspace === 'measures' ? '梳理本项目已有谈价跟进、供应商反馈、价格生效及采购收益依据' : '读取本项目的报价与成本决策摘要，解释报价变化并列出最多三项优先核对的问题';
    localStorage.setItem('costhub-ai-prompt-pending', JSON.stringify({ prompt:`请在本机${task}。项目代号：${selectedProject?.code || ''}，项目 ID：${selectedPid}。${selectedSku ? `当前子项目 SKU：${selectedSku.sku_code}，读取 query_project_bom 时传 sku_code，不要用基础 BOM 代替该配置，也不要把父项目行写工具用于修改 SKU。` : ''}先调用本地工具读取真实数据；区分 BOM 核算、供应商报价和定点记录，缺失保持未知，金额用工具复算。只读分析并给出下一步建议，引用原稿或版本依据。内部报价、供应商、BOM 和附件不得上传云端；不要直接修改业务记录。`, auto:false }));
    window.dispatchEvent(new CustomEvent('costhub-ai-ctx', { detail:{label:`项目 · ${selectedProject?.code || selectedPid}${selectedSku ? ' / '+selectedSku.sku_code:''}`} }));
    window.dispatchEvent(new Event('costhub-ai-focus'));
    window.dispatchEvent(new Event('costhub-open-ai-prompt'));
  };

  const skuChartData = [
    { name: `基座 ${projects.find(p => p.id === selectedPid)?.code || ''}`, value: baseWholeCost.total },
    ...skus.map(s => { const c=calcSkuWhole(s);return {name:s.sku_code,value:c.issues.length ? null : c.cost}; }),
  ];
  const readSkuHistory=async()=>{
    if(!selectedSku || !selectedPid)return;
    const requestId=++skuHistoryRequest.current,sku=selectedSku,pid=selectedPid;setSkuHistoryBusy(true);
    try{
      const versions=(await getProjectBOMVersions(pid)).filter(v=>{try{return JSON.parse(v.sku_snapshot_json || '[]').some((s:any)=>s.id===sku.id);}catch{return false;}});
      const rows=await Promise.all(versions.map(async v=>{
        const saved=JSON.parse(v.sku_snapshot_json).find((s:any)=>s.id===sku.id);
        const base=(await getProjectBOMVersionLines(v.id)).map(b=>({...b,part_cost:b.unit_cost,part_specs:b.specs}));
        const cost=calcSkuCostFn(base,saved.diffs || [],v.total_cost || 0);
        const whole=costWithPlatformFee(v.total_cost==null || cost.issues.length ? null : cost.cost,v.platform_fee_rate);
        return {id:v.id,version:v.version_name,quoteDate:saved.quote_date || '',source:saved.source_file_name || '',sourceBatchId:saved.source_batch_id,cost:whole.total,bomCost:cost.cost,feeRate:v.platform_fee_rate,diffs:saved.diffs.length};
      }));
      if(requestId===skuHistoryRequest.current)setSkuHistory(rows);
    }catch(e){if(requestId===skuHistoryRequest.current)message.error(`读取 SKU 历史失败：${String(e)}`);}
    finally{if(requestId===skuHistoryRequest.current)setSkuHistoryBusy(false);}
  };
  const skuOption = skus.length === 0 ? null : {
    tooltip: { ...chartTooltip('axis'), valueFormatter: (v: number) => `¥${formatMoney(Number(v))}` },
    grid: { left: 60, right: 20, top: 24, bottom: 5, containLabel: true },
    xAxis: { type: 'category', data: skuChartData.map(d => d.name), axisLabel: { color: chartTextMuted(), fontSize: 11 }, axisTick: { show: false } },
    yAxis: { type: 'value', name: '成本(¥)', axisLabel: { color: chartTextMuted(), fontSize: 10.5 }, splitLine: { lineStyle: { color: 'rgba(0,0,0,0.06)' } } },
    series: [{
      name: '整机成本（含平台分摊费）', type: 'bar', barWidth: '38%',
      // 系列级颜色（图例铁律）：基座蓝、SKU 紫
      itemStyle: { color: barGradient('#0A84FF'), borderRadius: [6, 6, 0, 0] },
      data: skuChartData.map(d => ({
        value: d.value,
        itemStyle: { color: barGradient(d.name.startsWith('基座') ? '#0A84FF' : '#5E5CE6'), borderRadius: [6, 6, 0, 0] },
      })),
      label: { show: true, position: 'top', formatter: (p: any) => `¥${formatMoney(Number(p.value))}`, fontSize: 10, color: chartTextMuted() },
    }],
  };

  useEffect(()=>{const el=contextHeaderRef.current;if(!el || !pageActive)return;return observeResize([el],()=>el.parentElement?.style.setProperty('--project-context-height',`${el.offsetHeight}px`));},[selectedPid,pageActive]);
  const selectConfiguration=(id:number)=>{
    if((window as any).__costhub_sku_editor_state?.flushDraft?.()===false)return false;
    setSelectedSkuId(id || null);setLegacyBaseOpen(false);
    if(workspace==='bom')setActiveTab('bom');
  };
  const configurationEditor=<section className="project-config-bom" aria-label="当前配置 BOM">
    <div className="project-config-bom-heading"><h2>BOM · {selectedSku?selectedSku.sku_code:selectedProject?.base_config || '基础配置'}</h2><Space wrap><Button size="small" onClick={()=>{if(selectedSku){setSkuEdit(selectedSku);skuForm.setFieldsValue(selectedSku);setSkuModal(true);}else openProjectEditor(selectedProject);}}>编辑配置信息</Button>{selectedSku && <Button size="small" loading={skuHistoryBusy} onClick={()=>void readSkuHistory()}>配置成本历史</Button>}</Space></div>
    {selectedSkuId && !selectedSku?<p role="status">正在读取所选配置…</p>:<SkuBomEditor key={`${selectedPid}:${selectedSkuId || 0}`} projectId={selectedPid!} sku={selectedSku} platformFeeRate={selectedProject?.platform_fee_rate} showImport={false} onSaved={async()=>{await Promise.all([loadSkus(selectedPid!),loadBOM(selectedPid!),loadCostSnapshots(selectedPid!)]);}} />}
    {!!selectedSku && !!skuHistory.length && <Table aria-label="SKU 成本历史" size="small" rowKey="id" dataSource={skuHistory} pagination={{pageSize:10}} columns={[{title:'历史版本',dataIndex:'version'},{title:'报价日期',dataIndex:'quoteDate'},{title:'整机成本（含平台费）',render:(_,row:any)=>row.cost==null?'待核对':`¥${platformMoney(row.cost)}`}]} />}
  </section>;

  const hasLocalEdits=modalOpen || bomModal || skuModal || targetModal || importModal || !!inlineBomCell;
  useEffect(()=>{
    localEditRef.current=hasLocalEdits;
    if(pageActive && !hasLocalEdits && projectRefreshPending)void refreshSelectedProject();
  },[hasLocalEdits,pageActive,projectRefreshPending]);
  async function refreshSelectedProject(){
    const pid=selectedProjectIdRef.current;if(!pid)return;
    const editor=(window as any).__costhub_sku_editor_state;
    if(localEditRef.current || editor?.projectId===pid && editor.dirty){setProjectRefreshPending(true);return;}
    try{await Promise.all([loadProjects(),loadBOM(pid),loadSkus(pid),loadTargets(pid),loadCostSnapshots(pid)]);if(selectedProjectIdRef.current===pid)setProjectRefreshPending(false);}
    catch(error){if(selectedProjectIdRef.current===pid){setProjectRefreshPending(true);message.warning(`项目数据尚未完整刷新，原编辑保留：${String(error)}`);}}
  }

  return (
    <div className="projects-page">
      <div className="page-title projects-page-title"><FileTextOutlined /> 项目管理 <span className="projects-page-actions"><Button size="small" type="primary" icon={<PlusOutlined />} onClick={() => openProjectEditor()}>新建项目</Button><Button size="small" icon={<DollarOutlined />} onClick={() => setPlatformFeeOpen(true)}>平台分摊费</Button><Button size="small" icon={<TagOutlined />} onClick={() => { setCatModalOpen(true); setNewCatName(''); }}>品类管理</Button></span></div>
        <main className="projects-main projects-main-full">
          {!selectedPid && (
            <div className="project-empty-state content-card"><FileTextOutlined /><h2>选择一个项目开始</h2><p>从左侧选择项目，上传 ODM 报价；审核、竞品对标和谈价跟进都在项目里完成。</p></div>
          )}
          {selectedPid && (
        <div className="content-card projects-detail-card">
          <div className="project-detail-scroll">
          {projectRefreshPending && <Alert type="info" showIcon message="项目数据有更新，当前编辑已保留" description="请先完成或取消当前编辑，再重新读取；未保存内容不会被自动覆盖。" action={<Button size="small" onClick={()=>void refreshSelectedProject()}>重新读取</Button>} />}
          <div className="project-context-header" ref={contextHeaderRef}><div className="project-sticky-header">
            <div className="project-detail-title"><span className="eyebrow">当前项目</span><h1>{selectedProject?.code} {selectedProject?.name}</h1><span className="project-detail-spec">{[selectedProject?.category || '未分类', ...((selectedProject?.category || '未分类') === '显示器' ? [selectedProject?.screen_size, selectedProject?.resolution, selectedProject?.refresh_rate, selectedProject?.panel_type] : []), selectedProject?.category_specs, selectedProject?.specs].filter(value => String(value || '').trim()).join(' · ')}</span></div>
            <div className="project-detail-actions">
              <QuoteImportReviewButton key={`${selectedPid}:${selectedSkuId || 0}`} compact listenForAiRequests returnTab={activeTab==='tender'?'tender':'bom'} projectId={selectedPid} initialSku={activeTab!=='tender' && selectedSku?{skuId:selectedSku.id,code:selectedSku.sku_code,name:selectedSku.sku_name || selectedSku.sku_code}:undefined} onImported={refreshProject} />
              {activeTab!=='tender' && <Button onClick={() => selectProjectTab('tender')}>供应商比价</Button>}
              <Button aria-label="AI 协助" icon={<RobotOutlined />} onClick={openProjectAI}>AI 协助</Button>
              <Dropdown trigger={['click']} menu={{ items:[
                {key:'file-compare',label:'原表比价／估价'}, {key:'odm',label:'整机供应商'}, {key:'cost-history',label:'成本历史'}, {key:'reports',label:'成本报告'}, {key:'negotiation-package',label:'生成谈价 Excel／PPT'}, {key:'classification-export',label:'导出当前配置分类表'}, {key:'reviews',label:'阶段评审'}, {key:'project-records',label:'项目记录与阶段冻结'},
                {type:'divider'}, {key:'edit',label:'编辑项目'},
              ], onClick:({key}) => { if(key==='file-compare'){openQuoteFileWorkspace({projectId:selectedPid});}else if(key==='edit'){openProjectEditor(selectedProject);}else if(key==='reports'){setReportOpen(true);}else if(key==='negotiation-package'){setPackageRequest(prior=>({id:(prior?.id || 0)+1,projectId:selectedPid!,purpose:'negotiation'}));}else if(key==='classification-export'){void exportClassification();}else selectProjectTab(key); } }}><Button>更多项目操作</Button></Dropdown>
            </div>
          </div>
          <CostPackageButton key={selectedPid} hideTrigger request={packageRequest} skuId={selectedSkuId || undefined} project={selectedProject} boms={boms} targets={targets} measures={measures} reviews={reviews} snapshots={costSnapshots} /><div className={`project-current-baseline${activeTab==='bom'?' has-config-table':''}`} aria-label="当前配置与报价基准"><Select aria-label="当前项目配置" value={selectedSkuId || 0} options={[{value:0,label:`基础配置 · ${selectedProject?.base_config || '当前 BOM'}`},...skus.map(s=>({value:s.id,label:`SKU · ${s.sku_code}${s.bom_state==='planned'?' · 待录入':''}`}))]} onChange={selectConfiguration} /><span>整机核算 <strong>{readingWholeCost.total==null?selectedSku?.bom_state==='planned' || !comparisonBoms.length?'待录入':'待核对':`¥${platformMoney(readingWholeCost.total)}`}</strong><small>BOM {formatQuoteMoney(readingCost)} · 平台 {readingWholeCost.fee==null?'待录入':`¥${platformMoney(readingWholeCost.fee)}`}（{selectedProject?.platform_fee_rate ?? 0}%）</small></span>{(selectedSku?.target_cost!=null || !selectedSku && selectedProject?.financial_target_cost>0) && <span>目标 <strong>¥{platformMoney(selectedSku?selectedSku.target_cost:selectedProject.financial_target_cost)}</strong></span>}<span>当前招标价 <strong>{currentFormal?formatQuoteMoney(currentFormal.price,currentFormal.currency):awardedConfigMatches?formatQuoteMoney(awardBinding.finalQuote,awardBinding.currency):'尚未导入'}</strong><small>{currentFormal?`${currentFormal.supplier} · ${currentFormal.date} · ${bidPriceBasisLabel(currentFormal.priceBasis)}`:awardedConfigMatches?`${awardBinding.supplierName} · ${awardBinding.quoteDate || '日期待补'} · 原已确认记录`:'导入时选择招标报价即可更新'}</small></span>{currentFormal && <QuoteImportHistoryButton projectId={selectedPid} batchId={currentFormal.batchId} skuId={selectedSku?.id} sourceConfig={currentFormal.config} />}</div></div>
          {selectedProject && activeTab==='bom' && <ProjectOverviewPanel key={`overview:${selectedPid}`} configurationBasis={configurationBasis} onOpen={tab=>{if(tab==='analysis' && !boms.length)document.querySelector<HTMLInputElement>('.project-detail-actions input[type=file]')?.click();else selectProjectTab(tab);}} compact project={selectedProject} boms={boms} targets={targets} measures={measures} reviews={reviews} snapshots={costSnapshots} suppliers={projectSuppliers} referenceProject={selectedReferenceProject} referenceBoms={refProjBoms} />}
          {(activeTab==='bom' || activeTab==='sku') && <ProjectSkuOverview key={`skus:${selectedPid}`} project={selectedProject} selectedSkuId={selectedSkuId} onAdd={()=>{setSkuEdit(null);skuForm.resetFields();setSkuModal(true);}} platformFeeRate={selectedProject?.platform_fee_rate} projectId={selectedPid} skus={skus} boms={boms} diffs={skuDiffsMap} loading={skuRead.busy || bomRead.busy || skuLoadedPid!==selectedPid || bomRead.pid!==selectedPid} error={skuRead.error || bomRead.error} costFor={calcSku} onOpen={id=>{if(selectConfiguration(id)!==false)setActiveTab('bom');}} onRefresh={async()=>{await Promise.all([loadSkus(selectedPid),loadBOM(selectedPid)]);}} />}
          <div className="project-workspace-nav" aria-label="项目工作区">
            <Tabs activeKey={workspace} onChange={selectProjectTab} items={PROJECT_WORKSPACES} />
          </div>
          {workspace === 'bom' && <nav className="project-quote-actions" aria-label="报价与 BOM 操作">
            <Button type={activeTab === 'analysis' ? 'primary' : 'default'} onClick={() => selectProjectTab('analysis')}>报价与成本</Button>
            <Button type={activeTab === 'sku' ? 'primary' : 'default'} onClick={() => selectProjectTab('sku')}>配置差异{skus.length > 0 ? ` · ${skus.length}` : ''}</Button>
          </nav>}
          {PROJECT_TOOL_LABELS[activeTab] && <div className="project-tool-heading"><Button type="text" onClick={() => setActiveTab('bom')}>← 返回 BOM</Button><h2>{PROJECT_TOOL_LABELS[activeTab]}</h2></div>}
          {activeTab==='bom' && pendingModules>0 && <Button size="small" onClick={()=>void exportClassification()}>导出无价格分类表 · {pendingModules} 行待研发</Button>}
          {activeTab==='bom' && !legacyBaseOpen && configurationEditor}
          <Tabs activeKey={activeTab} onChange={selectProjectTab} tabBarStyle={{ display: 'none' }} items={[
            {
              key: 'project-records', label: <span><BarChartOutlined /> 项目总览</span>, children: <><Button size="small" onClick={()=>setPackageRequest(prior=>({id:(prior?.id || 0)+1,projectId:selectedPid!,purpose:'review'}))}>生成成本包</Button><ProjectSkuOverview key={`overview-skus:${selectedPid}`} project={selectedProject} selectedSkuId={selectedSkuId} onAdd={()=>{setSkuEdit(null);skuForm.resetFields();setSkuModal(true);}} platformFeeRate={selectedProject?.platform_fee_rate} projectId={selectedPid} skus={skus} boms={boms} diffs={skuDiffsMap} loading={skuRead.busy || bomRead.busy || skuLoadedPid!==selectedPid || bomRead.pid!==selectedPid} error={skuRead.error || bomRead.error} costFor={calcSku} onOpen={id=>{if(selectConfiguration(id)!==false)setActiveTab('bom');}} onRefresh={async()=>{await Promise.all([loadSkus(selectedPid),loadBOM(selectedPid)]);}} /><ProjectOverviewPanel key={selectedPid} project={selectedProject} boms={boms} targets={targets} measures={measures} reviews={reviews} snapshots={costSnapshots} suppliers={projectSuppliers} referenceProject={selectedReferenceProject} referenceBoms={refProjBoms} /></>,
            },
            {
              key: 'tender', label: <span><AimOutlined /> 招标工作台</span>, children: <TenderWorkspace key={selectedPid} showImport={false} onChanged={refreshProject} projectId={selectedPid!} project={selectedProject} isActive={pageActive && activeTab==='tender'} requestedTermsBatchId={pendingTermsBatch?.projectId===selectedPid?pendingTermsBatch.batchId:undefined} onTermsRequestHandled={()=>setPendingTermsBatch(null)} />,
            },
            {
              key: 'bom', label: <span><InboxOutlined /> BOM清单 ({boms.length}件)</span>, children: (
                !selectedSku && <details className="project-base-advanced" open={legacyBaseOpen} onToggle={event=>{const opened=event.currentTarget.open;if(opened && (window as any).__costhub_sku_editor_state?.dirty){event.currentTarget.open=false;message.info('请先保存或撤销当前 BOM 编辑，再使用高级工具');return;}setLegacyBaseOpen(opened);}}><summary>基础 BOM 高级工具 · 器件库、参照与自定义列</summary>{legacyBaseOpen && <div className="bom-tab-layout">
                  <div className="bom-workspace-main">
                  <div className="bom-command-bar">
                    <Space wrap>
                      <Input size="small" allowClear value={bomSearch} onChange={e => setBomSearch(e.target.value)} placeholder="搜索器件 / 型号 / 规格" aria-label="搜索项目 BOM" style={{width:210,maxWidth:'100%'}} />
                      <Select size="small" allowClear aria-label="BOM 品类筛选" placeholder="全部品类" value={domainFocus || undefined} onChange={value=>setDomainFocus(value || null)} options={[...new Set(boms.map(row=>row.main_category || '其他'))].map(value=>({value,label:value}))} style={{width:120}} />
                      <Segmented size="small" value={bomTableMode} onChange={v=>{const mode=v as 'module' | 'flat';setBomTableMode(mode);if(mode!=='flat')setBomFullscreen(false);}} options={[{label:'模块分组',value:'module'},{label:'全量表格',value:'flat'}]} />
                      {bomTableMode==='flat' && <Button size="small" icon={bomFullscreen ? <FullscreenExitOutlined /> : <FullscreenOutlined />} onClick={()=>setBomFullscreen(value=>!value)}>{bomFullscreen ? '退出全屏' : '全屏'}</Button>}
                      <Button size="small" icon={<PlusOutlined />} onClick={async () => { setAllParts(await getParts('', '', '')); setBomEdit(null); setPreviewModItems([]); bomForm.resetFields(); bomForm.setFieldsValue({ _addMode: 'module', quantity: 1, _quantity: 1, _cost: 0 }); setBomModal(true); }}>添加器件</Button>
                      <Dropdown trigger={['click']} menu={{items:[
                        {key:'export',label:'导出当前 BOM',onClick:exportProjectBOM},
                        {key:'copy',label:'复制选中行到 Excel',disabled:!bomSelKeys.length,onClick:()=>void copySelectedBomRows()},
                        {key:'column',label:'添加自定义列',onClick:()=>setCustomColumnModal(true)},
                        {key:'reference',label:'参照价差线索',onClick:()=>setNegotiationOpen(true)},
                        {key:'recycle',label:'BOM 回收站',onClick:()=>void openRecycle()},
                        {type:'divider'},
                        {key:'template',label:'下载旧格式 BOM 模板',onClick:downloadProjectBomTemplate},
                        {key:'import',label:<Upload beforeUpload={handleImportFile} showUploadList={false} accept=".xlsx,.xls"><span>旧格式 BOM 导入</span></Upload>},
                      ]}}><Button size="small">更多 BOM 操作</Button></Dropdown>
                    </Space>
                    {bomSelKeys.length > 0 && (
                      <Space>
                        <Tag color="blue">{bomSelKeys.length} 项选中</Tag>
                        <Tag color="red">合计: {selectedBomCost.missing.length ? '待补证据' : `¥${formatMoney(selectedBomCost.total)}`}</Tag>
                        <Popconfirm title={`删除选中 ${bomSelKeys.length} 项？`} onConfirm={async () => { for (const id of bomSelKeys) await deleteBOMItem(Number(id), false); await recordProjectCostSnapshot(selectedPid!, 'parts_deleted', `批量删除 ${bomSelKeys.length} 个BOM项`); window.dispatchEvent(new CustomEvent('costhub-project-summary-updated',{detail:{projectId:selectedPid!}})); setBomSelKeys([]); loadBOM(selectedPid!); loadCostSnapshots(selectedPid!); scheduleAutoCompare(); message.success('已删除'); }}>
                          <Button size="small" danger icon={<DeleteOutlined />}>批量删除</Button>
                        </Popconfirm>
                        {bomTableMode === 'flat' && <Button size="small" icon={<CopyOutlined />} onClick={duplicateSelectedBomRows}>复制行</Button>}
                      </Space>
                    )}
                    <ColumnSettingsButton tableId={bomTableMode === 'flat' ? 'bom_spreadsheet_v2' : 'bom_module_detail'} columns={bomTableMode === 'flat' ? spreadsheetBomCols : bomCols} lockKeys={bomTableMode === 'flat' ? spreadsheetLockedColumns : undefined} />
                    {/* 参照项目：全局选择一次，模块卡内展示当前/参照/差异，避免每个模块重复放下拉框 */}
                    <div className={`bom-reference-picker ${refProjPid ? 'has-reference' : ''}`}>
                      <span className="bom-reference-picker-label">参照项目</span>
                      <Select
                        size="small"
                        allowClear
                        aria-label="选择参照项目"
                        placeholder="选择项目进行对比"
                        style={{ width: 190 }}
                        value={refProjPid || undefined}
                        onChange={v => loadRefProj(v || null)}
                        options={projects.filter((p: any) => p.id !== selectedPid).map((p: any) => ({ label: `[${p.code}] ${p.name}${p.project_type === '已完成' ? ' · 已完成' : ''}`, value: p.id }))}
                      />
                      {selectedReferenceProject && <div className="bom-reference-overview"><span>{selectedReferenceProject.code || selectedReferenceProject.name}</span><b>{referenceCostState.missing.length ? '待补证据' : `¥${formatMoney(referenceBomTotal)}`}</b><em className={referenceDelta !== null && referenceDelta > 0 ? 'is-over' : referenceDelta !== null && referenceDelta < 0 ? 'is-under' : ''}>{referenceDelta === null ? '待补证据' : `${referenceDelta > 0 ? '+' : ''}¥${formatMoney(referenceDelta)}`}</em></div>}
                    </div>
                  </div>
                  {bomTableMode === 'module' && sortedModNames.length > 0 && <nav className="bom-module-navigation" aria-label="模块快速定位">
                    <strong>模块快速定位</strong>
                    <Select
                      aria-label="搜索并定位模块"
                      showSearch
                      value={null}
                      placeholder="输入模块名搜索或选择"
                      optionFilterProp="label"
                      options={sortedModNames.map(name => ({ value: name, label: `${name}（${groupedBOMs[name].length} 件）` }))}
                      onChange={name => {
                        const target = document.getElementById(`module-${name}`);
                        target?.scrollIntoView({ block: 'start', behavior: 'instant' });
                        target?.focus({ preventScroll: true });
                      }}
                    />
                    <span>{sortedModNames.length} 个模块</span>
                  </nav>}
                  {bomTableMode === 'flat' && <div className="bom-spreadsheet-hint">连续表格模式 · 双击或 Enter/F2 编辑 · Tab/方向键移动 · 可从 Excel 粘贴多行 · 横向滚动查看完整字段</div>}
                  {bomTableMode === 'flat' ? (
                    <>
                      <DataTable
                        tableId="bom_spreadsheet_v2"
                        hideToolbar
                        dataSource={visibleBoms}
                        columns={spreadsheetBomCols}
                        lockKeys={spreadsheetLockedColumns}
                        rowKey="id"
                        size="small"
                        pagination={false}
                        scroll={bomFullscreen ? { x: 1240, y: 'calc(100vh - 160px)' } : { x: 1240 }}
                        rowSelection={{ fixed: false, selectedRowKeys: bomSelKeys, onChange: keys => setBomSelKeys(keys) }}
                      />
                      <div className="bom-spreadsheet-statusbar"><span>显示 {visibleBoms.length} / {boms.length} 行</span><span>当前合计 <b>{visibleBomCost.missing.length ? '待补证据' : `¥${visibleBomCost.total.toFixed(4)}`}</b></span><span>已选 {bomSelKeys.filter(id => visibleBoms.some((row: any) => row.id === id)).length} 行</span><span className="bom-spreadsheet-status-note">双击或 Enter/F2 编辑 · Tab/方向键移动 · 可粘贴 Excel 数据</span></div>
                    </>
                  ) : sortedModNames.map((modName: string) => {
                    const items = groupedBOMs[modName];
                    const modCostState = sumBomCostStrict(items);
                    const modTotal = modCostState.missing.length ? null : modCostState.total;
                    const ref = modRefMap[modName];
                    const refItems = ref?.items || [];
                    const refCostState = sumBomCostStrict(refItems);
                    const refTotal = refCostState.missing.length ? null : refCostState.total;
                    // Compute extended columns
                    const hasRef = ref && refItems.length > 0;
                    // 参考匹配：同模块 + 名称完全相等 + 型号完全相等（避免跨模块/模糊匹配错位，
                    // 与导入复用的匹配口径一致，确保参考数据与参照项目页面显示完全同一套数）
                    const findRef = (r: any) => refItems.find((rb: any) =>
                      (rb.module_name || '未归类') === (r.module_name || '未归类')
                      && rb.part_name === r.part_name
                      && (rb.part_model || '') === (r.part_model || ''));
                    const refProject = ref?.pid ? projects.find((p: any) => p.id === ref.pid) : null;
                    const refDelta = modTotal !== null && refTotal !== null ? modTotal - refTotal : null;
                    const extCols = hasRef ? [
                      ...editableBomCols.slice(0, -1),
                      { title: '参考单价', width: 85, align: 'right' as const, render: (_: any, r: any) => {
                        const rref = findRef(r);
                        return rref ? <span style={{ color: '#2563EB', fontSize: 12, fontFamily: 'monospace' }}>¥{Number(rref.part_cost).toFixed(4)}</span> : <span style={{ color: '#DDD', fontSize: 12 }}>—</span>;
                      }},
                      { title: '参考小计', width: 90, align: 'right' as const, render: (_: any, r: any) => {
                        const rref = findRef(r);
                        const refSub = rref ? bomExtendedCostStrict(rref) : null;
                        const ourSub = bomExtendedCostStrict(r);
                        return rref && refSub !== null && ourSub !== null ? <span style={{ color: refSub > ourSub ? '#EF4444' : '#10B981', fontSize: 12, fontWeight: 600 }}>¥{refSub.toFixed(4)}</span> : <span style={{ color: '#DDD', fontSize: 12 }}>{rref ? '待补证据' : '—'}</span>;
                      }},
                      { title: '差异', width: 80, align: 'right' as const, render: (_: any, r: any) => {
                        const rref = findRef(r);
                        if (!rref) return <span style={{ color: '#DDD', fontSize: 12 }}>—</span>;
                        const refSub = bomExtendedCostStrict(rref);
                        const ourSub = bomExtendedCostStrict(r);
                        if (refSub === null || ourSub === null) return <span style={{ color: '#D97706', fontSize: 12 }}>待补证据</span>;
                        const diff = refSub - ourSub;
                        return <span style={{ color: diff > 0 ? '#EF4444' : diff < 0 ? '#10B981' : '#666', fontWeight: 600, fontSize: 12 }}>{diff >= 0 ? '+' : ''}¥{diff.toFixed(4)}</span>;
                      }},
                      editableBomCols[editableBomCols.length - 1],
                    ] : editableBomCols;
                    return (
                      <div key={modName} id={`module-${modName}`} className="bom-module-card" tabIndex={-1} style={{ scrollMarginTop: 64 }}>
                        <div className="bom-module-header">
                          <div className="bom-module-heading">
                            <div className="bom-module-name"><b>{modName}</b><span>{items.length} 件</span></div>
                            <div className="bom-module-metrics">
                              <span><small>当前小计</small><strong>{modTotal === null ? '待补证据' : `¥${modTotal.toFixed(4)}`}</strong></span>
                              {hasRef ? <>
                                <i />
                                <span><small>参照小计 · {refProject?.code || '参照项目'}</small><strong className="is-reference">{refTotal === null ? '待补证据' : `¥${refTotal.toFixed(4)}`}</strong></span>
                                <span className={`bom-module-delta ${refDelta !== null && refDelta > 0 ? 'is-over' : refDelta !== null && refDelta < 0 ? 'is-under' : ''}`}><small>{refDelta === null ? '待补证据' : refDelta > 0 ? '高于参照' : refDelta < 0 ? '低于参照' : '与参照一致'}</small><strong>{refDelta === null ? '待补证据' : `${refDelta > 0 ? '+' : ''}¥${refDelta.toFixed(4)}`}</strong></span>
                              </> : refProjPid ? <span className="bom-module-no-reference"><small>{projects.find((p: any) => p.id === refProjPid)?.code || '参照项目'}</small><strong>暂无此模块</strong></span> : null}
                            </div>
                          </div>
                          <Space size={4}>
                            {/* 跨项目报价比对（AI 疑似同物料识别 + 人工确认沉淀） */}
                            <Tooltip title="跨项目对比该模块报价（AI 识别疑似同物料，需配置本地模型）">
                              <Badge count={unreadMods.has(modName) ? 1 : 0} size="small" offset={[-4, 2]}>
                                <Button size="small" icon={<BarChartOutlined />} onClick={() => openModuleCompare(modName)}>跨项目比对</Button>
                              </Badge>
                            </Tooltip>
                            {/* 从参照项目导入该模块器件（做加减法：加模块） */}
                            {refProjPid && (
                              <Tooltip title={`从参照项目导入「${modName}」器件（已存在的不重复添加）`}>
                                <Button size="small" icon={<CopyOutlined />} onClick={() => importRefModule(modName)}>导入参考</Button>
                              </Tooltip>
                            )}
                            <Dropdown
                              trigger={['click']}
                              menu={{
                                items: [
                                  { key: 'global', label: refProjPid ? `跟随全局参照${selectedReferenceProject?.code ? ` · ${selectedReferenceProject.code}` : ''}` : '跟随全局参照（未选择）', disabled: !refProjPid },
                                  { key: 'clear', label: '清除本模块参照' },
                                  { type: 'divider' as const },
                                  ...projects.filter((p: any) => p.id !== selectedPid).map((p: any) => ({ key: `project:${p.id}`, label: `指定：${p.code || p.name}` })),
                                ],
                                onClick: ({ key }: { key: string }) => {
                                  if (key === 'global') loadModRef(modName, refProjPid || 0);
                                  else if (key === 'clear') loadModRef(modName, 0);
                                  else if (key.startsWith('project:')) loadModRef(modName, Number(key.slice('project:'.length)));
                                },
                              }}
                            >
                              <Button size="small" aria-label={`设置${modName}的参照项目`}>参照设置</Button>
                            </Dropdown>
                          </Space>
                        </div>
                        <DataTable tableId="bom_module_detail" hideToolbar dataSource={items} columns={extCols} rowKey="id" size="small" pagination={false} scroll={{ x: 1100 }}
                          rowSelection={{ selectedRowKeys: bomSelKeys.filter(k => items.some(i => i.id === k)), onChange: (keys) => { const others = bomSelKeys.filter(k => !items.some(i => i.id === k)); setBomSelKeys([...others, ...keys]); } }}
                          summary={() => (
                            <Table.Summary.Row>
                              <Table.Summary.Cell index={0} colSpan={extCols.length + 1}>
                                <div className="bom-module-summary">
                                  <b>{modName} 合计</b>
                                  <span>当前 <strong>{modTotal === null ? '待补证据' : `¥${modTotal.toFixed(4)}`}</strong></span>
                                  {hasRef && <><span>参照 <strong className="is-reference">{refTotal === null ? '待补证据' : `¥${refTotal.toFixed(4)}`}</strong></span><span className={refDelta !== null && refDelta > 0 ? 'is-over' : 'is-under'}>差异 <strong>{refDelta === null ? '待补证据' : `${refDelta > 0 ? '+' : ''}¥${refDelta.toFixed(4)}`}</strong></span></>}
                                </div>
                              </Table.Summary.Cell>
                            </Table.Summary.Row>
                          )} />
                      </div>
                    );
                  })}
                  {boms.length === 0 && <div style={{ textAlign: 'center', padding: 40, color: '#999' }}>暂无BOM数据</div>}
                  </div>
                </div>}</details>
              ),
            },
            {
              key: 'analysis', label: <span><DollarOutlined /> 报价审核</span>, children: <CostPlanningWorkspace key={selectedPid} showImport={false} showFollowUp={false} projectId={selectedPid!} project={selectedProject} projects={projects} onTargetsChanged={() => loadTargets(selectedPid!)} onProjectChanged={refreshProject} />,
            },
            {
              key: 'cost-history', label: <span><LineChartOutlined /> 整机成本历史 ({costSnapshots.length})</span>, children: (() => {
                const sortedSnapshots = [...costSnapshots].sort((a: any, b: any) => String(b.created_at || '').localeCompare(String(a.created_at || '')) || (b.id || 0) - (a.id || 0));
                return (
                  <div>
                    <div style={{ marginBottom: 12, display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <Space>
                        <Tag color="red">当前BOM: {bomTotalLabel}</Tag>
                        <Tag color="blue">当前标准成本: {wholeMachineCostLabel}</Tag>
                        <Tag>公式: 可分解成本 × (1 + 平台费率 {selectedProject?.platform_fee_rate || 0}%)；利润不计入标准成本</Tag>
                      </Space>
                      <Space>
                        {snapshotSelKeys.length > 0 && (
                          <>
                            <Tag color="blue">{snapshotSelKeys.length} 项选中</Tag>
                            {(snapshotSelKeys.length === 2 || snapshotSelKeys.length === 3) && (
                              <Button
                                size="small"
                                type="primary"
                                onClick={async () => {
                                  const selectedSnaps = costSnapshots.filter(s => snapshotSelKeys.includes(s.id))
                                    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));

                                  if (selectedSnaps.length === 2) {
                                    // 详细BOM对比
                                    const [snap1, snap2] = selectedSnaps;
                                    const bom1 = await getSnapshotBOMDetail(selectedPid!, snap1.created_at);
                                    const bom2 = await getSnapshotBOMDetail(selectedPid!, snap2.created_at);

                                    // 建立器件映射
                                    const map1: Record<string, any> = {};
                                    const map2: Record<string, any> = {};
                                    bom1.forEach((item: any) => {
                                      const key = `${item.part_name}_${item.part_model}`;
                                      map1[key] = item;
                                    });
                                    bom2.forEach((item: any) => {
                                      const key = `${item.part_name}_${item.part_model}`;
                                      map2[key] = item;
                                    });

                                    const allKeys = new Set([...Object.keys(map1), ...Object.keys(map2)]);
                                    const changes: any[] = [];

                                    allKeys.forEach(key => {
                                      const item1 = map1[key];
                                      const item2 = map2[key];

                                      if (item1 && !item2) {
                                        // 新增的器件
                                        changes.push({
                                          type: 'added',
                                          name: item1.part_name,
                                          model: item1.part_model,
                                          module: item1.module_name || '未归类',
                                          cost1: item1.cost,
                                          qty1: item1.quantity,
                                          total1: item1.cost * item1.quantity,
                                        });
                                      } else if (!item1 && item2) {
                                        // 删除的器件
                                        changes.push({
                                          type: 'removed',
                                          name: item2.part_name,
                                          model: item2.part_model,
                                          module: item2.module_name || '未归类',
                                          cost2: item2.cost,
                                          qty2: item2.quantity,
                                          total2: item2.cost * item2.quantity,
                                        });
                                      } else if (item1 && item2) {
                                        const costDiff = item1.cost - item2.cost;
                                        const qtyDiff = item1.quantity - item2.quantity;
                                        const totalDiff = (item1.cost * item1.quantity) - (item2.cost * item2.quantity);

                                        if (Math.abs(costDiff) > 0.0001 || qtyDiff !== 0) {
                                          changes.push({
                                            type: 'changed',
                                            name: item1.part_name,
                                            model: item1.part_model,
                                            module: item1.module_name || '未归类',
                                            cost1: item1.cost,
                                            cost2: item2.cost,
                                            costDiff,
                                            qty1: item1.quantity,
                                            qty2: item2.quantity,
                                            qtyDiff,
                                            total1: item1.cost * item1.quantity,
                                            total2: item2.cost * item2.quantity,
                                            totalDiff,
                                          });
                                        }
                                      }
                                    });

                                    // 构建对比内容（含 AI 变化解释，本地模型可选）
                                    let aiText = '';
                                    let aiLoading = false;
                                    const renderContent = () => (
                                      <div style={{ maxHeight: 500, overflowY: 'auto' }}>
                                        {/* AI 变化解释 */}
                                        <div style={{ marginBottom: 14, padding: '10px 12px', background: '#F0F7FF', border: '1px solid #BFDBFE', borderRadius: 8 }}>
                                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                                            <RobotOutlined style={{ color: '#0A84FF' }} />
                                            <b style={{ fontSize: 12.5 }}>AI 变化解释</b>
                                            <Button size="small" loading={aiLoading} onClick={runExplain} style={{ marginLeft: 'auto' }}>{aiText ? '重新生成' : '生成解释'}</Button>
                                          </div>
                                          {aiText
                                            ? <div style={{ fontSize: 12.5, color: '#1E40AF', lineHeight: 1.7 }}>{aiText}</div>
                                            : <div style={{ fontSize: 11.5, color: '#94A3B8' }}>由本地模型分析下方 BOM 差异（全程本地无云端调用）；未配置 Ollama 可跳过，规则对比已完整展示</div>}
                                        </div>
                                        <div style={{ marginBottom: 16 }}>
                                          <div><b>快照1:</b> {snap1.created_at}</div>
                                          <div><b>快照2:</b> {snap2.created_at}</div>
                                          <div style={{ marginTop: 8 }}>
                                            <b>整体变化:</b>
                                            <div>BOM成本: ¥{formatMoney(Number(snap2.bom_cost || 0))} → ¥{formatMoney(Number(snap1.bom_cost || 0))}
                                              <span style={{ color: (Number(snap1.bom_cost || 0) - Number(snap2.bom_cost || 0)) > 0 ? '#EF4444' : '#10B981', marginLeft: 8 }}>
                                                {(Number(snap1.bom_cost || 0) - Number(snap2.bom_cost || 0)) > 0 ? '+' : ''}
                                                ¥{formatMoney((Number(snap1.bom_cost || 0) - Number(snap2.bom_cost || 0)))}
                                              </span>
                                            </div>
                                          </div>
                                        </div>

                                        {changes.length === 0 ? (
                                          <div style={{ textAlign: 'center', padding: 20, color: '#999' }}>无BOM变化</div>
                                        ) : (
                                          <div>
                                            {changes.filter(c => c.type === 'added').length > 0 && (
                                              <div style={{ marginBottom: 16 }}>
                                                <h4 style={{ color: '#10B981' }}><CheckCircleOutlined /> 新增器件 ({changes.filter(c => c.type === 'added').length})</h4>
                                                {changes.filter(c => c.type === 'added').map((c, i) => (
                                                  <div key={i} style={{ padding: '8px', background: '#F0FDF4', borderLeft: '3px solid #10B981', marginBottom: 6, fontSize: 12 }}>
                                                    <div><b>{c.name}</b> ({c.model}) - {c.module}</div>
                                                    <div>单价: ¥{formatMoney(c.cost1)} × 数量: {c.qty1} = <b>¥{formatMoney(c.total1)}</b></div>
                                                  </div>
                                                ))}
                                              </div>
                                            )}

                                            {changes.filter(c => c.type === 'removed').length > 0 && (
                                              <div style={{ marginBottom: 16 }}>
                                                <h4 style={{ color: '#EF4444' }}><CloseCircleOutlined /> 删除器件 ({changes.filter(c => c.type === 'removed').length})</h4>
                                                {changes.filter(c => c.type === 'removed').map((c, i) => (
                                                  <div key={i} style={{ padding: '8px', background: '#FEF2F2', borderLeft: '3px solid #EF4444', marginBottom: 6, fontSize: 12 }}>
                                                    <div><b>{c.name}</b> ({c.model}) - {c.module}</div>
                                                    <div>单价: ¥{formatMoney(c.cost2)} × 数量: {c.qty2} = <b>¥{formatMoney(c.total2)}</b></div>
                                                  </div>
                                                ))}
                                              </div>
                                            )}

                                            {changes.filter(c => c.type === 'changed').length > 0 && (
                                              <div style={{ marginBottom: 16 }}>
                                                <h4 style={{ color: '#F59E0B' }}><ThunderboltOutlined /> 变化器件 ({changes.filter(c => c.type === 'changed').length})</h4>
                                                {changes.filter(c => c.type === 'changed').map((c, i) => (
                                                  <div key={i} style={{ padding: '8px', background: '#FFFBEB', borderLeft: '3px solid #F59E0B', marginBottom: 6, fontSize: 12 }}>
                                                    <div><b>{c.name}</b> ({c.model}) - {c.module}</div>
                                                    {Math.abs(c.costDiff) > 0.0001 && (
                                                      <div>
                                                        单价: ¥{formatMoney(c.cost2)} → ¥{formatMoney(c.cost1)}
                                                        <span style={{ color: c.costDiff > 0 ? '#EF4444' : '#10B981', marginLeft: 8 }}>
                                                          ({c.costDiff > 0 ? '+' : ''}¥{formatMoney(c.costDiff)})
                                                        </span>
                                                      </div>
                                                    )}
                                                    {c.qtyDiff !== 0 && (
                                                      <div>
                                                        数量: {c.qty2} → {c.qty1}
                                                        <span style={{ color: c.qtyDiff > 0 ? '#EF4444' : '#10B981', marginLeft: 8 }}>
                                                          ({c.qtyDiff > 0 ? '+' : ''}{c.qtyDiff})
                                                        </span>
                                                      </div>
                                                    )}
                                                    <div>
                                                      小计: ¥{formatMoney(c.total2)} → ¥{formatMoney(c.total1)}
                                                      <span style={{ color: c.totalDiff > 0 ? '#EF4444' : '#10B981', marginLeft: 8, fontWeight: 'bold' }}>
                                                        ({c.totalDiff > 0 ? '+' : ''}¥{formatMoney(c.totalDiff)})
                                                      </span>
                                                    </div>
                                                  </div>
                                                ))}
                                              </div>
                                            )}
                                          </div>
                                        )}
                                      </div>
                                    );

                                    const modal = Modal.info({
                                      title: 'BOM详细对比',
                                      width: 700,
                                      content: renderContent(),
                                    });
                                    // AI 解释：把差异清单发给本地模型，流式更新弹窗
                                    const runExplain = async () => {
                                      if (aiLoading) return;
                                      aiLoading = true;
                                      aiText = '';
                                      modal.update({ content: renderContent() });
                                      try {
                                        const url = await getSetting('local_ai_base_url', 'http://localhost:11434');
                                        const model = await getSetting('local_ai_model', '');
                                        if (!model) throw new Error('未配置本地模型');
                                        const lines: string[] = [];
                                        [...changes].sort((a: any, b: any) => Math.abs(b.totalDiff ?? b.total1 ?? -(b.total2 || 0)) - Math.abs(a.totalDiff ?? a.total1 ?? -(a.total2 || 0))).slice(0, 8).forEach((c: any) => {
                                          if (c.type === 'added') lines.push(`新增 ${c.name}(${c.model}) ${c.module}：¥${c.cost1}×${c.qty1}=¥${formatMoney(c.total1)}`);
                                          else if (c.type === 'removed') lines.push(`删除 ${c.name}(${c.model}) ${c.module}：减少 ¥${formatMoney(c.total2)}`);
                                          else lines.push(`变化 ${c.name}(${c.model}) ${c.module}：小计 ¥${formatMoney(c.total2)}→¥${formatMoney(c.total1)}（${c.totalDiff > 0 ? '+' : ''}¥${formatMoney(c.totalDiff)}）`);
                                        });
                                        const userPrompt = `项目 ${selectedProject?.code || ''} 成本快照对比（${snap2.created_at} → ${snap1.created_at}）：BOM ¥${formatMoney(Number(snap2.bom_cost || 0))} → ¥${formatMoney(Number(snap1.bom_cost || 0))}\n主要变化清单：\n${lines.join('\n')}`;
                                        let full = '';
                                        await new Promise<void>((resolve, reject) => {
                                          startOllamaStream(url, model,
                                            [{ role: 'system', content: '你是成本管理助手。根据 BOM 快照对比的变化清单，用 2-3 句话说明这次成本变化的主要原因（哪些器件/模块驱动了变化、金额多少），语气客观，不要列举。' },
                                             { role: 'user', content: userPrompt }],
                                            t => { full += t; aiText = full; modal.update({ content: renderContent() }); },
                                            () => {}, () => resolve(), e => reject(new Error(e)),
                                            { endpoint: 'native', json: false, think: false, num_predict: 4096, temperature: 0.3 },
                                          );
                                        });
                                        logLocalAICall({
                                          request_type: 'snapshot_explain',
                                          material_name: selectedProject?.code || '',
                                          system_prompt: '你是成本管理助手。根据 BOM 快照对比的变化清单，用 2-3 句话说明这次成本变化的主要原因（哪些器件/模块驱动了变化、金额多少），语气客观，不要列举。',
                                          user_prompt: '项目 ' + (selectedProject?.code || '') + ' 成本快照对比',
                                          response_summary: full.slice(0, 200),
                                          success: true,
                                          model_name: model,
                                        });
                                      } catch (e: any) {
                                        aiText = '本地模型不可用，无法生成解释（规则对比已完整展示上方）。';
                                      }
                                      aiLoading = false;
                                      modal.update({ content: renderContent() });
                                    };
                                  } else {
                                    // 3个快照简单对比
                                    let compareText = '快照对比:\n\n';
                                    selectedSnaps.forEach((snap, idx) => {
                                      compareText += `【${idx + 1}】${snap.created_at || ''}\n`;
                                      compareText += `  BOM: ¥${formatMoney(Number(snap.bom_cost || 0))}\n`;
                                      compareText += `  整机: ¥${formatMoney(Number(snap.total_cost || 0))}\n`;
                                      compareText += `  平台费率: ${snap.platform_fee_rate || 0}%（利润率 ${snap.profit_rate || 0}% 仅作历史兼容记录）\n`;
                                      compareText += `  模块/器件: ${snap.module_count || 0} / ${snap.item_count || 0}\n\n`;
                                    });

                                    Modal.info({
                                      title: '快照对比',
                                      width: 600,
                                      content: <pre style={{ fontSize: 12, lineHeight: 1.6 }}>{compareText}</pre>,
                                    });
                                  }
                                }}
                              >
                                对比快照
                              </Button>
                            )}
                            <Popconfirm
                              title={`确定删除选中的 ${snapshotSelKeys.length} 条快照？`}
                              onConfirm={async () => {
                                for (const id of snapshotSelKeys) {
                                  await deleteProjectCostSnapshot(Number(id));
                                }
                                setSnapshotSelKeys([]);
                                await loadCostSnapshots(selectedPid!);
                                message.success('已删除');
                              }}
                            >
                              <Button size="small" danger icon={<DeleteOutlined />}>批量删除</Button>
                            </Popconfirm>
                          </>
                        )}
                        <Button size="small" onClick={async () => { await recordProjectCostSnapshot(selectedPid!, 'manual_snapshot', '手动记录当前整机成本'); window.dispatchEvent(new CustomEvent('costhub-project-summary-updated',{detail:{projectId:selectedPid}})); await loadCostSnapshots(selectedPid!); message.success('已生成当前快照'); }}>生成当前快照</Button>
                      </Space>
                    </div>
                    {costSnapshots.length > 0 ? (
                      <div style={{ maxHeight: 560, overflowY: 'auto', paddingRight: 6 }}>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                          {sortedSnapshots.map((snap: any, index: number) => {
                            const prevSnap = sortedSnapshots[index + 1];
                            const bomDiff = prevSnap ? Number(snap.bom_cost || 0) - Number(prevSnap.bom_cost || 0) : 0;
                            const totalDiff = prevSnap ? Number(snap.total_cost || 0) - Number(prevSnap.total_cost || 0) : 0;
                            return (
                            <div key={snap.id} style={{ display: 'flex', gap: 12, alignItems: 'stretch' }}>
                              <Checkbox
                                checked={snapshotSelKeys.includes(snap.id)}
                                onChange={(e) => {
                                  if (e.target.checked) {
                                    setSnapshotSelKeys([...snapshotSelKeys, snap.id]);
                                  } else {
                                    setSnapshotSelKeys(snapshotSelKeys.filter(k => k !== snap.id));
                                  }
                                }}
                                style={{ marginTop: 10 }}
                              />
                              <div style={{ width: 90, flexShrink: 0, textAlign: 'right', paddingTop: 6 }}>
                                <div style={{ fontSize: 12, fontWeight: 700, color: '#1E293B' }}>{(snap.created_at || '').slice(0, 10)}</div>
                                <div style={{ fontSize: 11, color: '#64748B' }}>{(snap.created_at || '').slice(11, 19)}</div>
                              </div>
                              <div style={{ position: 'relative', width: 16, flexShrink: 0, display: 'flex', justifyContent: 'center' }}>
                                <div style={{ width: 2, background: '#CBD5E1', borderRadius: 999, flex: 1 }} />
                                <div style={{ position: 'absolute', top: 10, width: 10, height: 10, borderRadius: 999, background: '#CF0A2C', border: '2px solid #FFF', boxShadow: '0 0 0 2px rgba(207,10,44,0.18)' }} />
                              </div>
                              <div style={{ flex: 1, minWidth: 0 }}>
                                <div style={{ padding: 14, border: '1px solid #E2E8F0', borderRadius: 10, background: '#FFF' }}>
                                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
                                    <Space size={6} wrap>
                                      <Tag color={snap.snapshot_type === 'manual_snapshot' ? 'blue' : 'red'}>{snap.snapshot_type}</Tag>
                                      <span style={{ fontWeight: 600 }}>{snap.change_reason || '自动记录'}</span>
                                    </Space>
                                    <Space>
                                      <Tag color="blue" style={{ margin: 0 }}>{index + 1}</Tag>
                                      <Popconfirm
                                        title="确定删除此快照？"
                                        onConfirm={async () => {
                                          await deleteProjectCostSnapshot(snap.id);
                                          setSnapshotSelKeys(snapshotSelKeys.filter(k => k !== snap.id));
                                          await loadCostSnapshots(selectedPid!);
                                          message.success('已删除');
                                        }}
                                      >
                                        <Button type="text" size="small" danger icon={<DeleteOutlined />} />
                                      </Popconfirm>
                                    </Space>
                                  </div>
                                  {snap.change_details && (
                                    <div style={{
                                      padding: '6px 10px',
                                      background: '#F1F5F9',
                                      borderRadius: 6,
                                      fontSize: 11,
                                      color: '#475569',
                                      marginBottom: 8,
                                      fontFamily: 'monospace'
                                    }}>
                                      {snap.change_details}
                                    </div>
                                  )}
                                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 10 }}>
                                    <div>
                                      <div style={{ fontSize: 11, color: '#64748B' }}>BOM总成本</div>
                                      <div style={{ fontWeight: 700, color: '#CF0A2C' }}>¥{formatMoney(Number(snap.bom_cost || 0))}</div>
                                      {prevSnap && bomDiff !== 0 && (
                                        <div style={{ fontSize: 10, color: bomDiff > 0 ? '#EF4444' : '#10B981', marginTop: 2 }}>
                                          {bomDiff > 0 ? '+' : ''}¥{formatMoney(bomDiff)}
                                        </div>
                                      )}
                                    </div>
                                    <div>
                                      <div style={{ fontSize: 11, color: '#64748B' }}>整机成本</div>
                                      <div style={{ fontWeight: 700, color: '#2563EB' }}>¥{formatMoney(Number(snap.total_cost || 0))}</div>
                                      {prevSnap && totalDiff !== 0 && (
                                        <div style={{ fontSize: 10, color: totalDiff > 0 ? '#EF4444' : '#10B981', marginTop: 2 }}>
                                          {totalDiff > 0 ? '+' : ''}¥{formatMoney(totalDiff)}
                                        </div>
                                      )}
                                    </div>
                                    <div>
                                      <div style={{ fontSize: 11, color: '#64748B' }}>费率</div>
                                      <div style={{ fontWeight: 600 }}>{Number(snap.platform_fee_rate || 0)}% + {Number(snap.profit_rate || 0)}%</div>
                                    </div>
                                    <div>
                                      <div style={{ fontSize: 11, color: '#64748B' }}>模块 / 器件</div>
                                      <div style={{ fontWeight: 600 }}>{snap.module_count || 0} / {snap.item_count || 0}</div>
                                    </div>
                                  </div>
                                </div>
                              </div>
                            </div>
                          );
                          })}
                        </div>
                      </div>
                    ) : (
                      <Alert
                        type="info"
                        showIcon
                        message="还没有自动快照"
                        description="后续添加、删除、编辑BOM项或导入模块时会自动记录。也可以先点击右侧按钮生成当前快照。"
                      />
                    )}
                  </div>
                );
              })(),
            },
            {
              key: 'reviews', label: <span><BarChartOutlined /> 阶段评审</span>, children: (
                <div>
                  <Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => { setEditing(null); form.resetFields(); setReviewModal(true); }} style={{ marginBottom: 12 }}>添加测算</Button>
                  {/* Trend chart */}
                  {reviews.length > 0 && (() => {
                    const sorted = [...reviews].sort((a: any, b: any) => {
                      const order = ['Charter','CDCP','PDCP','ADCP','量产后降本'];
                      return order.indexOf(a.stage) - order.indexOf(b.stage);
                    });
                    const trendOption = {
                      tooltip: chartTooltip('axis'),
                      grid: { left: 60, right: 30, top: 20, bottom: 30 },
                      xAxis: { type: 'category', data: sorted.map((r: any) => r.stage), ...chartAxisStyle(11) },
                      yAxis: { type: 'value', name: '¥', ...chartAxisStyle() },
                      series: [{ type: 'line', smooth: true, symbol: 'circle', symbolSize: 8, data: sorted.map((r: any) => r.reviewed_cost), itemStyle: { color: '#0A84FF' }, lineStyle: { width: 2.5 }, areaStyle: { color: { type: 'linear', x: 0, y: 0, x2: 0, y2: 1, colorStops: [{ offset: 0, color: 'rgba(10,132,255,0.25)' }, { offset: 1, color: 'rgba(10,132,255,0)' }] } }, label: { show: true, formatter: (p: any) => `¥${p.value.toFixed(0)}`, fontSize: 11, color: chartTextMuted() } }],
                    };
                    return <div className="content-card" style={{ margin: '0 0 12px 0', padding: 12 }}><div className="card-header"><h3>成本趋势</h3></div><ReactECharts echarts={echarts} option={trendOption} style={{ height: 250 }} /></div>;
                  })()}
                  <DataTable tableId="proj_reviews" dataSource={reviews} rowKey="id" size="small" pagination={false}
                    columns={[
                      { title: '阶段', dataIndex: 'stage', width: 100 },
                      { title: '成本(¥)', dataIndex: 'reviewed_cost', width: 110, align: 'right' as const, render: (v: number) => formatMoney(v) },
                      { title: '测算人', dataIndex: 'reviewer', width: 80 },
                      { title: '时间', dataIndex: 'reviewed_at', width: 150 },
                      { title: '备注', dataIndex: 'remark', ellipsis: true },
                      { title: '', width: 60, render: (_: any, r: any) => <Popconfirm title="删除？" onConfirm={async () => { await deleteCostReview(r.id); loadReviews(selectedPid!); }}><Button type="link" size="small" danger>删除</Button></Popconfirm> },
                    ]} />
                </div>
              ),
            },
            {
              key: 'competitor', label: '竞品对标', children: <div className="project-competitor-workspace"><div className="project-section-intro"><h2>和竞品相比，成本花在了哪里</h2><p>选择已有竞品，核对拆机事实、报价依据和估算区间。</p></div><CostWallPanel key={selectedPid} projectId={selectedPid!} project={selectedProject} boms={comparisonBoms} skuId={selectedSku?.id} skuCode={selectedSku?.sku_code} isActive={pageActive && activeTab === 'competitor'} /></div>,
            },
            {
              key: 'measures', label: <span><AimOutlined /> 降本措施</span>, children: (
                <div>
                  <Button type="primary" size="small" aria-label="新增谈价跟进" icon={<PlusOutlined />} onClick={() => { setEditing({ project_id:selectedPid }); setMeasureModal(true); }} style={{ marginBottom: 12 }}>新增谈价跟进</Button>
                  <DataTable tableId="proj_measures" dataSource={measures} rowKey="id" size="small" pagination={false}
                    columns={[
                      { title: '领域', dataIndex: 'main_category', width: 80, render: (v: string) => <Tag color={getCategoryColor(v)}>{v}</Tag> },
                      { title: '跟进事项', dataIndex: 'measure', width: 240, ellipsis: true },
                      { title: '单位价差 / 原预计金额', dataIndex: 'forecast_saving', width: 135, align: 'right' as const, render: (v: number) => v ? `¥${Number(v).toFixed(6)}` : '—' },
                      { title: '成果阶段 / 实际采购收益', width: 180, render: (_:unknown,r:any) => { const detail=savingDetail(r.saving_detail_json);return detail ? <div>{SAVING_PHASES[detail.phase]}<div>{savingAmounts(detail).actual == null ? '实际采购未确认' : `¥${formatMoney(savingAmounts(detail).actual!)}`}</div></div> : `原已确认 ¥${formatMoney(Number(r.realized_saving || 0))}（口径待核对）`; } },
                      { title: '状态', dataIndex: 'status', width: 80, render: (v: string) => <Tag color={['已完成', '已实现'].includes(v) ? 'green' : v === '执行中' ? 'blue' : 'default'}>{v}</Tag> },
                      { title: '负责人', dataIndex: 'owner', width: 70 }, { title: '截止', dataIndex: 'due_date', width: 100 },
                      { title: '操作', width: 100, render: (_: any, r: any) => (
                        <Space size="small">
                          <Button type="link" size="small" aria-label="编辑措施" icon={<EditOutlined />} onClick={() => { setEditing(r); setMeasureModal(true); }} />
                          <Popconfirm title="删除？" onConfirm={async () => { await deleteMeasure(r.id); loadMeasures(selectedPid!); }}><Button type="link" size="small" danger>删除</Button></Popconfirm>
                        </Space>
                      )},
                    ]} />
                </div>
              ),
            },
            {
              key: 'odm', label: <span><BuildOutlined /> 整机供应商（ODM）</span>, children: (
                <div>
                  {/* ODM 说明 + 加权报价统计 */}
                  <div style={{ display: 'flex', gap: 12, marginBottom: 12, flexWrap: 'wrap' }}>
                    <Card size="small" style={{ flex: 1, minWidth: 180, background: '#F0F9FF', borderColor: '#BAE6FD' }}>
                      <Statistic title="ODM 加权报价" value={odmWeightedPrice} precision={2} prefix="¥"
                        valueStyle={{ fontSize: 20, color: '#0C4A6E' }} />
                      <div style={{ fontSize: 11, color: '#475569', marginTop: 4 }}>
                        {odmActiveCount > 0 ? `基于 ${odmActiveCount} 家启用供应商 · Σ(报价×份额)` : '无启用供应商'}
                      </div>
                    </Card>
                    <Card size="small" style={{ flex: 1, minWidth: 180 }}>
                      <Statistic title="启用/总 ODM" value={`${odmActiveCount}/${projectSuppliers.length}`} valueStyle={{ fontSize: 20 }} />
                      <div style={{ fontSize: 11, color: '#94A3B8', marginTop: 4 }}>ODM 提供部分或全部物料</div>
                    </Card>
                  </div>
                  <Button type="primary" size="small" icon={<PlusOutlined />} style={{ marginBottom: 12 }}
                    onClick={() => { setPsEditing(null); psForm.resetFields(); setPsModalOpen(true); }}>
                    添加 ODM 供应商
                  </Button>
                  <DataTable tableId="proj_odm_suppliers" dataSource={projectSuppliers} rowKey="id" size="small" pagination={false}
                    columns={[
                      { title: '供应商', dataIndex: 'supplier_name', render: (v: string) => <><BuildOutlined style={{ marginRight: 4, color: '#0369A1' }} />{v}</> },
                      { title: '整机报价(¥)', dataIndex: 'quoted_price', width: 110, align: 'right', render: (v: number) => <span style={{ fontFamily: 'monospace' }}>¥{formatMoney(Number(v || 0))}</span> },
                      { title: '份额', dataIndex: 'share_ratio', width: 80, render: (v: number) => `${v || 0}%` },
                      { title: '状态', dataIndex: 'is_active', width: 80, render: (v: number) => v ? <Tag color="green">启用</Tag> : <Tag>停用</Tag> },
                      { title: '备注', dataIndex: 'remark', ellipsis: true },
                      { title: '操作', width: 140, render: (_: any, r: any) => (
                        <Space size="small">
                          <Tooltip title="报价历史">
                            <Button type="link" size="small" icon={<HistoryOutlined />} onClick={async () => {
                              const history = await getProjectSupplierPriceHistory(r.id);
                              Modal.info({
                                title: `「${r.supplier_name}」报价历史`,
                                width: 560,
                                content: history.length === 0 ? <div style={{ padding: 20, textAlign: 'center', color: '#94A3B8' }}>暂无报价变动记录</div> : (
                                  <DataTable tableId="odm_price_hist" dataSource={history} rowKey="id" size="small" pagination={false}
                                    columns={[
                                      { title: '时间', dataIndex: 'changed_at', width: 140, render: (v: string) => v?.slice(0, 16) || '-' },
                                      { title: '旧报价', dataIndex: 'old_price', width: 90, align: 'right', render: (v: number) => `¥${formatMoney(Number(v || 0))}` },
                                      { title: '新报价', dataIndex: 'new_price', width: 90, align: 'right', render: (v: number) => <b>¥{formatMoney(Number(v || 0))}</b> },
                                      { title: '变动原因', dataIndex: 'change_reason', ellipsis: true },
                                    ]} />
                                ),
                              });
                            }} />
                          </Tooltip>
                          <Button type="link" size="small" icon={<EditOutlined />} onClick={() => { setPsEditing(r); psForm.setFieldsValue(r); setPsModalOpen(true); }} />
                          <Popconfirm title="删除该 ODM 供应商？" onConfirm={async () => { await deleteProjectSupplier(r.id); loadProjectSuppliers(selectedPid!); message.success('已删除'); }}>
                            <Button type="link" size="small" danger icon={<DeleteOutlined />} />
                          </Popconfirm>
                        </Space>
                      )},
                    ]} />
                  <div style={{ marginTop: 8, fontSize: 11, color: '#94A3B8' }}>
                    <EmojiIcon e="💡" /> ODM 供应商报价在「供应商管理 → 整机供应商（ODM）」中自动汇总展示；修改报价会记录变动原因与历史
                  </div>
                </div>
              ),
            },
            {
              key: 'sku', label: <span><TagOutlined /> SKU 变体 ({skus.length})</span>, children: (
                  <div>
                    <div style={{ marginBottom: 10, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                      {!selectedSku && <Space wrap>
                        <Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => { setSkuEdit(null); skuForm.resetFields(); setSkuModal(true); }}>添加 SKU</Button>
                        <QuoteImportReviewButton projectId={selectedPid!} onImported={()=>loadSkus(selectedPid!)} returnTab="sku" listenForAiRequests={false} initialSku={{code:'',name:''}} />
                        <span style={{ fontSize: 11.5, color: '#94A3B8' }}>
                          点击 SKU 代号进入模块与器件管理，或导入完整 BOM 直接生成差异。
                        </span>
                      </Space>}
                    </div>
                    {!selectedSku && <SkuProjectMergeButton projectId={selectedPid!} onSaved={async()=>{await loadSkus(selectedPid!);await loadProjects();}} />}
                    <>
                    <details className="sku-comparison-advanced"><summary>配置横向对照（只读）</summary>
                      {skuOption && <ReactECharts echarts={echarts} option={skuOption} style={{height:180}} />}
                      <SkuComparisonTable key={selectedPid} projectId={selectedPid!} platformFeeRate={selectedProject?.platform_fee_rate} boms={boms} skus={skus} diffs={skuDiffsMap} onOpen={selectConfiguration} />
                    </details>
                    {/* SKU 列表（编辑/删除/成本汇总） */}
                    {skus.length > 0 && (
                      <DataTable tableId="proj_skus" dataSource={skus} rowKey="id" size="small" pagination={false} style={{ marginTop: 10 }}
                        columns={[
                          { title: 'SKU 代号', dataIndex: 'sku_code', width: 110, render: (v: string,r:any) => <Button type="link" onClick={()=>setSelectedSkuId(r.id)}>{v}</Button> },
                          { title: '名称', dataIndex: 'sku_name', width: 130, ellipsis: true },
                          { title: '差异摘要', dataIndex: 'spec_desc', width: 210, ellipsis: true },
                          { title: '整机成本（含平台分摊费）', key: 'cost', width: 150, align: 'right' as const, render: (_: any, r: any) => { const c = calcSkuWhole(r); return <b style={{ color: '#CF0A2C', fontVariantNumeric: 'tabular-nums' }}>{c.issues.length?'待核对':`¥${platformMoney(c.cost)}`}</b>; } },
                          { title: '较基座', key: 'delta', width: 95, align: 'right' as const, render: (_: any, r: any) => { const c=calcSkuWhole(r),v=c.delta; return <span style={{ color: v > 0 ? '#D97706' : v < 0 ? '#10B981' : '#94A3B8', fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{c.issues.length ? '待核对':`${v>0?'+':''}${platformMoney(v)}`}</span>; } },
                          { title: '差异数', key: 'dc', width: 65, align: 'center' as const, render: (_: any, r: any) => (skuDiffsMap[r.id] || []).length },
                          {
                            title: '操作', width: 240,
                            render: (_: any, r: any) => (
                              <Space size={4} wrap>
                                <Button type="link" size="small" icon={<EyeOutlined />} onClick={() => selectConfiguration(r.id)}>管理 BOM</Button>
                                <Button type="link" size="small" icon={<EditOutlined />} onClick={() => { setSkuEdit(r); skuForm.setFieldsValue(r); setSkuModal(true); }}>编辑</Button>
                                <Popconfirm title="删除 SKU？（差异一并删除）" onConfirm={async () => { try{await deleteSku(r.id);}catch(e){message.error(`删除未完成，SKU 与差异已保留：${String(e)}`);return;}try{await loadSkus(selectedPid!);message.success('SKU 已删除，历史原稿与恢复点保留');}catch(e){message.warning(`SKU 已删除，但刷新失败，请重新打开项目：${String(e)}`);} }}><Button type="link" size="small" danger icon={<DeleteOutlined />}>删除</Button></Popconfirm>
                              </Space>
                            ),
                          },
                        ]} />
                    )}
                    </>
                  </div>
                ),
            },
          ].map(tab=>({...tab,children:<PageActivity.Provider value={pageActive && tab.key===activeTab}>{tab.children}</PageActivity.Provider>}))} />
          </div>
        </div>
      )}
        </main>

      <Drawer
        title="参照价差线索"
        open={negotiationOpen}
        onClose={() => setNegotiationOpen(false)}
        width={380}
        className="negotiation-drawer"
      >
        <div className="negotiation-summary">
          <span>参照价差 · 待核实</span>
          <strong>¥{formatMoney(negotiationRows.reduce((sum: number, item: any) => sum + item.saving, 0))}</strong>
          <small>{refProjPid ? '基于参照项目，需核对规格与报价条件' : '选择参照项目后显示价差线索'}</small>
        </div>
        <div className="negotiation-list">
          {negotiationRows.map(({ row, ref, saving }: any, index: number) => (
            <div className="negotiation-item" key={row.id || index}>
              <div className="negotiation-item-top"><b>{row.part_name || '未命名器件'}</b><span className={saving > 0 ? 'is-saving' : ''}>{saving > 0 ? `可降 ¥${formatMoney(saving)}` : '待核价'}</span></div>
              <div className="negotiation-item-meta">{row.part_model || '无型号'} · {row.module_name || '未归类'}</div>
              <div className="negotiation-item-evidence">当前 ¥{formatMoney(Number(row.part_cost || 0))} {ref ? `· 参考 ¥${formatMoney(Number(ref.part_cost || 0))}` : '· 暂无参照证据'}</div>
            </div>
          ))}
          {negotiationRows.length === 0 && <div className="project-rail-empty">当前 BOM 暂无可分析器件。</div>}
        </div>
        <Button type="primary" block onClick={() => { setNegotiationOpen(false); selectProjectTab('tender'); }}>进入招标工作台查看报价证据</Button>
      </Drawer>

      <Modal
        title="管理 BOM 自定义列"
        open={customColumnModal}
        onOk={createCustomBomColumn}
        onCancel={() => { setCustomColumnModal(false); setCustomColumnTitle(''); }}
        okText="添加列"
        cancelText="取消"
        width={460}
      >
        <div className="bom-custom-column-form">
          <div className="bom-custom-column-row"><label htmlFor="bom-custom-column-title">列名称</label><Input id="bom-custom-column-title" autoFocus value={customColumnTitle} onChange={event => setCustomColumnTitle(event.target.value)} placeholder="例如：A供应商报价、目标价、议价状态" maxLength={40} /></div>
          <div className="bom-custom-column-row"><span>数据类型</span><Segmented value={customColumnType} onChange={value => setCustomColumnType(value as 'text' | 'number')} options={[{ label: '文字', value: 'text' }, { label: '数字', value: 'number' }]} /></div>
          <div className="bom-custom-column-tip">自定义列会保存到当前项目的本地数据库；在全量表格中双击单元格即可填写，删除列不会删除 BOM 行。</div>
          {bomCustomColumns.length > 0 && <div className="bom-custom-column-existing"><b>当前自定义列</b>{bomCustomColumns.map((column: any) => <div key={column.id}><span>{column.title}</span><small>{column.data_type === 'number' ? '数字' : '文字'}</small><Popconfirm title={`删除「${column.title}」？`} description="只删除列定义及显示，不会删除 BOM 行。" onConfirm={() => removeCustomBomColumn(column)}><Button type="link" danger size="small">删除</Button></Popconfirm></div>)}</div>}
        </div>
      </Modal>

      <Modal className="cost-report-modal" title="成本报告" open={reportOpen} onCancel={() => setReportOpen(false)} footer={null} width={1100} destroyOnHidden styles={{ body: { maxHeight: '76vh', overflowY: 'auto' } }}>
        {selectedPid && <Suspense fallback="正在读取报告…"><Reports key={selectedPid} initialProjectId={selectedPid} /></Suspense>}
      </Modal>
      <Modal title="BOM 回收站" open={recycleOpen} footer={null} onCancel={() => setRecycleOpen(false)} width={760}>
        <Alert type="info" showIcon message="软删除的 BOM 行会保留原始报价和修改记录；恢复后回到当前 BOM 草稿，不会改写已冻结版本。" style={{ marginBottom: 12 }} />
        {deletedBoms.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="回收站为空" /> : <Table size="small" rowKey="id" pagination={false} dataSource={deletedBoms} columns={[
          { title: '模块', dataIndex: 'module_name', width: 120 },
          { title: '器件', dataIndex: 'part_name', ellipsis: true },
          { title: '型号', dataIndex: 'part_model', ellipsis: true },
          { title: '删除时间', dataIndex: 'deleted_at', width: 160 },
          { title: '操作', width: 90, render: (_: any, row: any) => <Button type="link" size="small" onClick={async () => { await restoreBOMItem(row.id); setDeletedBoms(await getDeletedBOMItems(selectedPid!)); await loadBOM(selectedPid!); await loadCostSnapshots(selectedPid!); message.success('BOM 项已恢复'); }}>恢复</Button> },
        ]} />}
      </Modal>

      {/* Project edit modal */}
      <Modal className="project-edit-modal" title={editing?.id ? '编辑项目' : '新建项目'} open={modalOpen} onOk={handleSaveProject} onCancel={() => { if (!projectSaving) { setModalOpen(false); setEditing(null); } }} confirmLoading={projectSaving} okButtonProps={{ disabled: !!specError || specReadyCategory !== productCategory }} cancelButtonProps={{ disabled: projectSaving }} closable={!projectSaving} maskClosable={!projectSaving} width={720} destroyOnClose>
        <Form form={form} layout="vertical" disabled={projectSaving} initialValues={{ project_type: '在研', stage: 'Charter', tier: '主流级', status: '进行中', category: '未分类', specs: '', platform_fee_rate: 0, profit_rate: 0 }}>
          <Form.Item label="产品品类" name="category" extra="先选产品，再填写适用规格；可直接输入任意品类，规格均可选填。">
            <AutoComplete options={[...new Set([...PRODUCT_CATEGORY_SUGGESTIONS, ...categories.map(c => c.name)])].map(value => ({ value }))} filterOption={(input, option) => String(option?.value || '').toLowerCase().includes(input.toLowerCase())} placeholder="选择或输入产品品类" allowClear maxLength={80} />
          </Form.Item>
          <Row gutter={16}>
            <Col span={8}><Form.Item label="项目代号*" name="code" rules={[{ required: true }]}><Input /></Form.Item></Col>
            <Col span={8}><Form.Item label="项目名称*" name="name" rules={[{ required: true }]}><Input /></Form.Item></Col>
            <Col span={8}><Form.Item label="类型" name="project_type"><Select options={PROJECT_TYPES.map(t => ({ label: t, value: t }))} /></Form.Item></Col>
          </Row>
          <Row gutter={16}>
            <Col span={8}><Form.Item label="档位" name="tier"><Select options={TIERS.map(t => ({ label: t, value: t }))} /></Form.Item></Col>
            <Col span={8}><Form.Item label="阶段" name="stage"><Select options={['Charter', 'CDCP', 'PDCP', 'ADCP', '量产后降本'].map(stage => ({ label: stage, value: stage }))} /></Form.Item></Col>
            <Col span={8}><Form.Item label="状态" name="status"><Select options={PROJECT_STATUSES.map(s => ({ label: s, value: s }))} /></Form.Item></Col>
          </Row>
          {productCategory === '显示器' && (
            <Row gutter={16}>
              <Col span={8}><Form.Item label="屏幕尺寸" name="screen_size"><Select options={SCREEN_SIZES.map(s => ({ label: s, value: s }))} allowClear /></Form.Item></Col>
              <Col span={8}><Form.Item label="分辨率" name="resolution"><Select options={RESOLUTIONS.map(r => ({ label: r, value: r }))} allowClear /></Form.Item></Col>
              <Col span={4}><Form.Item label="刷新率" name="refresh_rate"><Select options={REFRESH_RATES.map(r => ({ label: r, value: r }))} allowClear /></Form.Item></Col>
              <Col span={4}><Form.Item label="面板" name="panel_type"><Select options={PANEL_TYPES.map(p => ({ label: p, value: p }))} allowClear /></Form.Item></Col>
            </Row>
          )}
          {specError ? <Alert type="error" message={specError} /> : specReadyCategory !== productCategory ? <div role="status">正在加载适用规格…</div> : null}
          <Row gutter={16}>{specFields.map(field => <Col xs={24} sm={8} key={field.id}><Form.Item label={`${field.field_label}${field.unit ? `（${field.unit}）` : ''}`} name={['_specValues', String(field.id)]}>
            {field.data_type === 'number' && (!field.value_text || Number.isFinite(Number(field.value_text))) ? <InputNumber stringMode min="0" placeholder="未知可留空" style={{ width: '100%' }} /> : <Input placeholder="填写报价或选型依据，未知可留空" maxLength={2000} />}
          </Form.Item></Col>)}</Row>
          <Form.Item label={specFields.length || productCategory === '显示器' ? '补充规格' : '关键规格'} name="specs" extra="填写影响报价和选型的指标。已有规格文字会保留，不自动猜测或拆分。">
            <Input.TextArea autoSize={{ minRows: 1, maxRows: 3 }} placeholder="例如：接口、功能、材料、工艺或配置差异；没有模板也可以直接填写" maxLength={2000} />
          </Form.Item>
          {!editing?.id && <section className="project-sku-plan" aria-label="建立 SKU 配置"><h3>先建立配置，BOM 可稍后录入</h3><p>填写各 SKU 的规格和整机目标成本（含平台分摊费）。暂未报价时保持空 BOM。</p>
            <Form.List name="_initialSkus" rules={[{validator:async(_,rows)=>{const codes=(rows || []).map((row:any)=>String(row?.sku_code || '').trim().toLowerCase());if(new Set(codes).size!==codes.length)throw new Error('SKU 代号重复，请区分配置');}}]}>{(fields,{add,remove},{errors})=><>
              {fields.map(field=><div className="project-sku-plan-row" key={field.key}>
                <Form.Item label="SKU 代号" name={[field.name,'sku_code']} rules={[{required:true,whitespace:true,message:'填写配置代号'},{max:160},{validator:async(_,value)=>{if(value && (form.getFieldValue('_initialSkus') || []).some((row:any,index:number)=>index!==field.name && String(row?.sku_code || '').trim().toLowerCase()===String(value).trim().toLowerCase()))throw new Error('代号已被另一个 SKU 使用');}}]}><Input aria-label={`SKU ${field.name+1} 代号`} placeholder="如：标准版 / Pro" /></Form.Item>
                <Form.Item label="名称（可选）" name={[field.name,'sku_name']} rules={[{max:160}]}><Input aria-label={`SKU ${field.name+1} 名称`} /></Form.Item>
                <Form.Item label="整机目标成本（¥）" name={[field.name,'target_cost']}><InputNumber aria-label={`SKU ${field.name+1} 目标成本`} min={0} placeholder="未知留空" style={{width:'100%'}} /></Form.Item>
                <Button type="text" icon={<DeleteOutlined />} aria-label={`移除待建 SKU ${field.name+1}`} onClick={()=>remove(field.name)} />
                <Form.Item className="project-sku-plan-specs" label="配置规格" name={[field.name,'spec_desc']} rules={[{max:2000}]}><Input aria-label={`SKU ${field.name+1} 规格`} placeholder="如：尺寸、接口、内存、外壳或包装差异" /></Form.Item>
              </div>)}<Form.ErrorList errors={errors} /><Button type="dashed" icon={<PlusOutlined />} disabled={fields.length>=100} onClick={()=>add({})}>增加 SKU 配置</Button>
            </>}</Form.List>
          </section>}
          <Row gutter={16}>
            <Col span={8}><Form.Item label="目标售价(¥)" name="target_price" extra="Charter 输入，不反推成本"><InputNumber min={0} style={{ width: '100%' }} /></Form.Item></Col>
            <Col span={8}><Form.Item label="财务整机目标成本(¥)" name="financial_target_cost" extra="由财务录入，不自动推导"><InputNumber min={0} style={{ width: '100%' }} /></Form.Item></Col>
            <Col span={8}><Form.Item label="Charter 假设" name="charter_assumptions"><Input placeholder="主要假设与风险" /></Form.Item></Col>
          </Row>
          <Row gutter={16}>
            <Col span={8}><Form.Item label="平台分摊费率(%)" name="platform_fee_rate" extra="在项目顶部「平台分摊费」按品类统一设置"><InputNumber readOnly controls={false} style={{ width: '100%' }} /></Form.Item></Col>
            <Col span={8}><Form.Item label="利润/管销研费率(%)" name="profit_rate"><InputNumber min={0} max={100} style={{ width: '100%' }} /></Form.Item></Col>
            {productCategory === '显示器' && (
              <Col span={8}>
                <div style={{ fontSize: 11.5, color: '#94A3B8', paddingTop: 30 }}>显示器规格参与「规格级项目预估」成本估算</div>
              </Col>
            )}
          </Row>
        </Form>
      </Modal>

      <PlatformFeeManager open={platformFeeOpen} onClose={() => setPlatformFeeOpen(false)} onChanged={async () => {
        const m=await import('../db');
        const [cats,list,nav]=await Promise.all([m.getProductCategories(),getProjects('','',categoryFilter),getAllSkus()]);
        setCategories(cats);setProjects(list);setProjectNavSkus(nav);
        const pid=selectedProjectIdRef.current;
        if(pid){const snapshots=await getProjectCostSnapshots(pid);if(selectedProjectIdRef.current===pid)setCostSnapshots(snapshots);}
      }} />

      {/* Import preview modal */}
      <Modal title={`BOM 导入预览 (${importPreview.length} 条)`} open={importModal} onOk={doImport} onCancel={() => setImportModal(false)} width={900} okText="确认导入">
        <Alert message="系统将自动：1) 按模块名归类 2) 匹配已有器件/创建新器件到器件库 3) 标记所属项目" type="info" style={{ marginBottom: 12 }} />
        {(() => {
          // ===== 总价统计（便于与原 Excel 核对） =====
          const total = importPreview.reduce((s, r) => s + (r.cost || 0) * (r.quantity || 1), 0);
          const issueCount = importPreview.filter((r: any) => (r._issues || []).length > 0).length;
          const warnCount = importPreview.filter((r: any) => (r._warns || []).length > 0).length;
          // 各模块小计
          const byModule: Record<string, number> = {};
          importPreview.forEach((r: any) => {
            const k = r.module_name || '未归类';
            byModule[k] = (byModule[k] || 0) + (r.cost || 0) * (r.quantity || 1);
          });
          return (
            <div style={{ marginBottom: 12 }}>
              {/* 总价 + 异常提示条 */}
              <div style={{
                display: 'flex', alignItems: 'center', gap: 16, padding: '10px 14px',
                background: issueCount > 0 ? '#FFF7ED' : '#F0FDF4',
                border: '1px solid' + (issueCount > 0 ? '#FED7AA' : '#BBF7D0'),
                borderRadius: 8, marginBottom: 10, flexWrap: 'wrap',
              }}>
                <div>
                  <div style={{ fontSize: 11, color: '#6B7280' }}>BOM 总价</div>
                  <div style={{ fontSize: 20, fontWeight: 800, color: issueCount > 0 ? '#B45309' : '#047857' }}>
                    ¥{total.toFixed(4)}
                  </div>
                </div>
                <div style={{ fontSize: 11, color: '#6B7280', lineHeight: 1.6 }}>
                  合计 {importPreview.length} 条 · {Object.keys(byModule).length} 个模块
                  {issueCount > 0 && (
                    <div style={{ color: '#B45309', fontWeight: 700, marginTop: 2 }}>
                      <EmojiIcon e="⚠" /> {issueCount} 条数据异常（见下方红色标注），建议核对后再导入
                    </div>
                  )}
                  {warnCount > 0 && (
                    <div style={{ color: '#B45309', fontWeight: 600, marginTop: 2 }}>
                      ℹ️ {warnCount} 条数量为0（黄色提示，可正常导入）
                    </div>
                  )}
                </div>
              </div>
              {/* 模块小计（便于与原 Excel 逐模块核对） */}
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {Object.entries(byModule).map(([m, v]) => (
                  <span key={m} style={{
                    fontSize: 11, background: '#F8FAFC', border: '1px solid #E5E7EB',
                    borderRadius: 6, padding: '3px 10px', color: '#374151',
                  }}>
                    {m}: <b style={{ color: '#1E3A6E' }}>¥{v.toFixed(4)}</b>
                  </span>
                ))}
              </div>
            </div>
          );
        })()}
        <DataTable tableId="bom_import_preview" dataSource={importPreview} rowKey={(_, i) => String(i)} size="small" scroll={{ y: 320 }}
          columns={[
            { title: '模块', dataIndex: 'module_name', width: 90 },
            { title: '大类', dataIndex: 'main_category', width: 70, render: (v: string) => <Tag>{v}</Tag> },
            { title: '子类', dataIndex: 'sub_category', width: 80 },
            { title: '名称', dataIndex: 'name' }, { title: '型号', dataIndex: 'model' },
            { title: '单价', dataIndex: 'cost', width: 85, render: (v: number) => v?.toFixed(4) },
            { title: '数量', dataIndex: 'quantity', width: 75, render: (v: number) => v != null ? (Number.isInteger(v) ? v : v.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')) : '-' },
            { title: '小计', width: 95, align: 'right' as const, render: (_: any, r: any) => <b>¥{((r.cost || 0) * (r.quantity || 1)).toFixed(4)}</b> },
            {
              title: '异常', width: 160,
              render: (_: any, r: any) => {
                const issues: string[] = r._issues || [];
                const warns: string[] = r._warns || [];
                if (issues.length === 0 && warns.length === 0) return <span style={{ color: '#94A3B8', fontSize: 11 }}>正常</span>;
                return (
                  <span style={{ fontSize: 10.5, lineHeight: 1.5, display: 'block' }}>
                    {issues.map((s: string, i: number) => <div key={`e${i}`} style={{ color: '#DC2626', display: 'inline-flex', alignItems: 'center', gap: 4 }}><EmojiIcon e="⚠" /> {s}</div>)}
                    {warns.map((s: string, i: number) => <div key={`w${i}`} style={{ color: '#D97706' }}><EmojiIcon e="⚠️" /> {s}</div>)}
                  </span>
                );
              },
            },
          ]} pagination={false}
          rowClassName={(r: any) => (r._issues || []).length > 0 ? 'ant-table-row-danger' : ''}
        />
      </Modal>

      {/* BOM add modal — 3 ways: from module library, from parts, manual */}
      <Modal title={bomEdit ? '编辑BOM项' : '添加器件到BOM'} open={bomModal} onOk={async () => {
        try {
          const v = await validateForm(bomForm); if (!v) return;
          const mode = v._addMode || 'manual';
          if (bomEdit) {
            // 同步更新 BOM 快照列（名称/型号/单价/分类），保证快照优先显示读到新值
            await updateBOMItem(bomEdit.id, v.quantity, v.module_name || '', v.remark || '', true, {
              partName: v._part_name ?? bomEdit.part_name,
              partModel: v._part_model ?? bomEdit.part_model,
              cost: v._cost ?? bomEdit.part_cost,
              mainCategory: v._main_category ?? bomEdit.main_category,
              subCategory: v._sub_category ?? bomEdit.sub_category,
            });
            // BOM 编辑只更新项目快照，不反向改写器件主档或其他项目的价格事实。
          } else if (mode === 'module') {
            // Import all items from selected module
            if (!v._moduleId) { message.warning('请选择模块'); return; }
            const items = await getModuleItems(v._moduleId);
            // Get the source project id from the module
            const srcMod = modList.find((m: any) => m.id === v._moduleId);
            const srcPid = srcMod?.project_id || 0;
            for (const item of items) {
              let partId = item.part_id;
              if (!partId) {
                // 名称 + 型号完全相等才复用（与 BOM 导入口径一致，避免跨器件错配）
                const existing = await getParts(item.part_name || '', '', '');
                const match = existing.find((p: any) => p.name === item.part_name && (p.model || '') === (item.part_model || ''));
                partId = match?.id || await savePart({ main_category: item.main_category, sub_category: item.sub_category, category: item.main_category, name: item.part_name, model: item.part_model, cost: item.cost, specs: '', projects: '', remark: '' }, false);
              }
              await addBOMItem(selectedPid!, partId, item.quantity, item._modName || v._moduleName || '', item.remark || '', srcPid, false);
            }
            await recordProjectCostSnapshot(selectedPid!, 'module_imported', `从模块库导入「${v._moduleName}」 ${items.length} 件`); window.dispatchEvent(new CustomEvent('costhub-project-summary-updated',{detail:{projectId:selectedPid!}}));
            message.success(`已导入模块 [${v._moduleName}]: ${items.length} 件`);
          } else if (mode === 'parts') {
            await addBOMItem(selectedPid!, v.part_id, v.quantity, v.module_name || '', v.remark || '');
          } else if (mode === 'virtual') {
            // 虚拟器件：不建 parts、仅成本占位
            const { addVirtualBOMItem } = await import('../db');
            await addVirtualBOMItem(selectedPid!, {
              name: v._part_name || '虚拟器件', model: v._part_model || '',
              cost: v._cost || 0, quantity: v._quantity || 1,
              moduleName: v._module_name || '', mainCategory: v._main_category || '硬件类',
              subCategory: v._sub_category || '', remark: v._remark || '',
            });
            message.success('已添加虚拟器件（成本占位）');
          } else {
            // Manual: create part first, then add to BOM
            const partId = await savePart({ main_category: v._main_category || '硬件类', sub_category: v._sub_category || '', category: v._main_category || '硬件类', name: v._part_name, model: v._part_model || '', cost: v._cost || 0, specs: '', projects: '', remark: '' }, false);
            await addBOMItem(selectedPid!, partId, v._quantity || 1, v._module_name || '', v._remark || '');
          }
          setBomModal(false); setBomEdit(null); loadBOM(selectedPid!); loadCostSnapshots(selectedPid!);
          scheduleAutoCompare(); // BOM 变化 → 后台自动识别物料差异
        } catch (e) {
          reportFormError(e,bomForm);
        }
      }} onCancel={() => { setBomModal(false); setBomEdit(null); }} width={680} destroyOnClose>
        <Form form={bomForm} layout="vertical" initialValues={{ _addMode: 'module', quantity: 1, _quantity: 1, _cost: 0 }}>
          {!bomEdit && (
            <Form.Item label="添加方式" name="_addMode">
              <Select options={[
                { label: <span><InboxOutlined /> 从模块库导入（推荐）</span>, value: 'module' },
                { label: <span><ToolOutlined /> 从器件库选择已有器件</span>, value: 'parts' },
                { label: <span><EditOutlined /> 手动录入新器件</span>, value: 'manual' },
                { label: <span><PlusCircleOutlined /> 虚拟器件（成本占位）</span>, value: 'virtual' },
              ]} />
            </Form.Item>
          )}

          <Form.Item shouldUpdate noStyle>
            {({ getFieldValue }: any) => {
              const mode = getFieldValue('_addMode') || 'module';
              if (bomEdit) {
                return (
                  <>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0 12px' }}>
                      <Form.Item label="器件名称" name="_part_name" initialValue={bomEdit.part_name}><Input placeholder="器件名称" /></Form.Item>
                      <Form.Item label="型号" name="_part_model" initialValue={bomEdit.part_model}><Input placeholder="型号" /></Form.Item>
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '0 12px' }}>
                      <Form.Item label="大类" name="_main_category" initialValue={bomEdit.main_category}><Select options={mainCats.map(c=>({label:c,value:c}))} onChange={v => bomForm.setFieldValue('_sub_category', (SUB_CATEGORIES[v]||[])[0]||'')} /></Form.Item>
                      <Form.Item label="子类" name="_sub_category" initialValue={bomEdit.sub_category}><Select options={(SUB_CATEGORIES[bomForm.getFieldValue('_main_category')]||[]).map(c=>({label:c,value:c}))} showSearch /></Form.Item>
                      <Form.Item label="单价(¥)" name="_cost" initialValue={bomEdit.part_cost}><InputNumber min={0} precision={4} style={{ width: '100%' }} prefix="¥" /></Form.Item>
                    </div>
                    <Row gutter={16}>
                      <Col span={12}><Form.Item label="模块名" name="module_name"><Input placeholder="如: 主板模块" /></Form.Item></Col>
                      <Col span={12}><Form.Item label="数量" name="quantity" rules={[{required:true},{type:'number',min:Number.MIN_VALUE,message:'单台用量须大于零；移除器件请用删除操作。'}]}><InputNumber min={0} step={0.000001} style={{ width: '100%' }} /></Form.Item></Col>
                    </Row>
                    <Form.Item label="备注" name="remark"><Input /></Form.Item>
                    <Alert message="编辑仅更新本项目 BOM，不改变器件库或其他项目的价格。" type="info" showIcon style={{ marginTop: 8, fontSize: 12 }} />
                  </>
                );
              }
              if (mode === 'module') {
                return (
                  <>
                    <Form.Item label="选择模块" name="_moduleId" rules={[{ required: true, message: '请选择模块' }]}>
                      <Select
                        showSearch placeholder="搜索模块..."
                        filterOption={(input, option) => (option?.label as string)?.toLowerCase().includes(input.toLowerCase())}
                        onChange={async (mid: number) => {
                          if (!mid) return;
                          const items = await getModuleItems(mid);
                          setPreviewModItems(items);
                          // Find module name and source project
                          const allMods = await Promise.all((await getProjects()).map(async (p: any) => {
                            const mods = await getModules(p.id);
                            return mods.map((m: any) => ({ ...m, project_code: p.code, project_name: p.name }));
                          }));
                          const flat = allMods.flat();
                          const mod = flat.find((m: any) => m.id === mid);
                          bomForm.setFieldsValue({ _moduleName: mod?.name || '', _modSource: mod ? `[${mod.project_code}] ${mod.project_name}` : '' });
                        }}
                        options={(() => {
                          // Load modules from all projects
                          return (modList || []).map((m: any) => ({
                            label: `[${m.module_category || '未分类'}] ${m.name} — [${m.project_code}] ${m.project_name}${m.description ? ' | ' + m.description : ''}`,
                            value: m.id,
                          }));
                        })()}
                        onDropdownVisibleChange={async (open) => {
                          if (open) {
                            const allMods = await Promise.all((await getProjects()).map(async (p: any) => {
                              const mods = await getModules(p.id);
                              return mods.map((m: any) => ({ ...m, project_code: p.code, project_name: p.name, project_type: p.project_type }));
                            }));
                            setModList(allMods.flat());
                          }
                        }}
                      />
                    </Form.Item>
                    <Form.Item name="_moduleName" hidden><Input /></Form.Item>
                    <Form.Item name="_modSource" hidden><Input /></Form.Item>
                    {previewModItems.length > 0 && (
                      <div style={{ background: '#F8FAFC', borderRadius: 8, padding: 12, marginBottom: 12 }}>
                        <div style={{ fontWeight: 600, marginBottom: 8 }}>
                          模块包含 <Tag color="blue">{previewModItems.length} 件</Tag> 器件，确认后将全部导入：
                        </div>
                        <DataTable tableId="bom_preview_moditems" dataSource={previewModItems} rowKey="id" size="small" pagination={false} scroll={{ y: 200 }}
                          columns={[
                            { title: '名称', dataIndex: 'part_name', ellipsis: true },
                            { title: '型号', dataIndex: 'part_model', width: 140, ellipsis: true },
                            { title: '大类', dataIndex: 'main_category', width: 70, render: (v: string) => <Tag color={getCategoryColor(v)}>{v}</Tag> },
                            { title: '单价', dataIndex: 'cost', width: 80, align: 'right' as const, render: (v: number) => formatMoney(v) },
                            { title: '数量', dataIndex: 'quantity', width: 60, align: 'center' as const, render: (v: number) => v != null ? (Number.isInteger(v) ? v : v.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')) : '-' },
                          ]} />
                      </div>
                    )}
                  </>
                );
              }
              if (mode === 'parts') {
                return (
                  <>
                    <Form.Item label="选择器件" name="part_id" rules={[{ required: true, message: '请选择器件' }]}>
                      <Select showSearch placeholder="搜索器件库..." filterOption={(input, option) => (option?.label as string)?.toLowerCase().includes(input.toLowerCase())}
                        options={allParts.map((p: any) => ({ label: `[${p.main_category}/${p.sub_category}] ${p.name} - ${p.model} (¥${p.cost})`, value: p.id }))}
                        onClick={async () => { if (allParts.length === 0) setAllParts(await getParts('', '', '')); }} />
                    </Form.Item>
                    <Row gutter={16}>
                      <Col span={12}><Form.Item label="归类到模块" name="module_name"><Input placeholder="如: 主板模块" /></Form.Item></Col>
                      <Col span={12}><Form.Item label="数量" name="quantity"><InputNumber min={0} step={0.000001} style={{ width: '100%' }} /></Form.Item></Col>
                    </Row>
                    <Form.Item label="备注" name="remark"><Input /></Form.Item>
                  </>
                );
              }
              // Manual 或 Virtual：手动录入（虚拟器件不建 parts，仅成本占位）
              return (
                <>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '0 12px' }}>
                    <Form.Item label="大类" name="_main_category" rules={[{ required: true }]}>
                      <Select options={mainCats.map(c => ({ label: c, value: c }))}
                        onChange={(v) => bomForm.setFieldValue('_sub_category', (SUB_CATEGORIES[v] || [])[0] || '')} />
                    </Form.Item>
                    <Form.Item label="子类" name="_sub_category"><Select options={(SUB_CATEGORIES[bomForm.getFieldValue('_main_category')] || []).map(c => ({ label: c, value: c }))} showSearch /></Form.Item>
                    <Form.Item label="数量" name="_quantity" extra="支持小数（分摊用量）"><InputNumber min={0} step={0.000001} style={{ width: '100%' }} /></Form.Item>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0 12px' }}>
                    <Form.Item label={mode === 'virtual' ? '占位名称' : '器件名称'} name="_part_name" rules={[{ required: true }]}>
                      <Input placeholder={mode === 'virtual' ? '如: 预留电源IC' : '器件名称'} />
                    </Form.Item>
                    <Form.Item label="型号" name="_part_model"><Input placeholder="型号/料号" /></Form.Item>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '0 12px' }}>
                    <Form.Item label={mode === 'virtual' ? '预估成本' : '单价'} name="_cost"><InputNumber min={0} precision={4} style={{ width: '100%' }} prefix="¥" /></Form.Item>
                    <Form.Item label="模块" name="_module_name"><Input placeholder="归入模块" /></Form.Item>
                    <Form.Item label="备注" name="_remark"><Input placeholder="备注" /></Form.Item>
                  </div>
                  {mode === 'virtual' && (
                    <Alert message="虚拟器件仅作成本占位，不进入器件库；定型或确认选型后可在编辑中替换为真实器件" type="warning" showIcon style={{ marginTop: 4, fontSize: 12 }} />
                  )}
                </>
              );
            }}
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={`修改历史 - ${bomHistoryTitle}`}
        open={bomHistoryOpen}
        onCancel={() => setBomHistoryOpen(false)}
        footer={null}
        width={760}
      >
        {bomHistoryRows.length === 0 ? (
          <div className="history-empty-state">暂无字段级修改记录</div>
        ) : (
          <DataTable
            tableId="project_bom_change_history"
            dataSource={bomHistoryRows}
            rowKey="id"
            size="small"
            pagination={false}
            columns={[
              { title: '时间', dataIndex: 'changed_at', width: 150 },
              { title: '字段', dataIndex: 'field_label', width: 110 },
              { title: '原值', dataIndex: 'old_value', ellipsis: true },
              { title: '新值', dataIndex: 'new_value', ellipsis: true },
              { title: '来源', dataIndex: 'source', width: 140, render: (v: string) => v === 'project_bom_inline' ? '项目 BOM 双击' : v === 'module_library_edit' ? '模块库编辑' : v === 'parts_inline' ? '器件库行内' : v === 'parts_form' ? '器件库表单' : v || '手动' },
            ]}
          />
        )}
      </Modal>

      {/* Copy/Review/Measure modals - same */}
      <Modal title="复制项目" open={copyModal} onOk={async () => {
        const v = await validateForm(copyForm); if (!v) return;
        await copyProject(selectedPid!, v.code, v.name);
        setCopyModal(false); loadProjects(); message.success('已复制');
      }} onCancel={() => setCopyModal(false)}>
        <Form form={copyForm} layout="vertical">
          <Form.Item label="新代号" name="code" rules={[{ required: true }]}><Input /></Form.Item>
          <Form.Item label="新名称" name="name" rules={[{ required: true }]}><Input /></Form.Item>
        </Form>
      </Modal>
      <Modal title="阶段评审" open={reviewModal} onOk={async () => { const v = await validateForm(form); if (!v) return; const date = v._review_date; await saveCostReview({ project_id: selectedPid, stage: v.stage, reviewed_cost: v.reviewed_cost, reviewer: v.reviewer, remark: v.remark, reviewed_at: date ? date.format('YYYY-MM-DD HH:mm:ss') : undefined }); setReviewModal(false); loadReviews(selectedPid!); }} onCancel={() => setReviewModal(false)} width={420}>
        <Form form={form} layout="vertical">
          <Form.Item label="阶段" name="stage" rules={[{ required: true }]}><Select options={['Charter','CDCP','PDCP','ADCP','量产后降本'].map(s=>({label:s,value:s}))} /></Form.Item>
          <Form.Item label="成本(¥)" name="reviewed_cost" rules={[{ required: true }]}><InputNumber min={0} style={{ width:'100%' }} prefix="¥" /></Form.Item>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0 12px' }}>
            <Form.Item label="测算人" name="reviewer"><Input /></Form.Item>
            <Form.Item label="日期（可补录）" name="_review_date"><DatePicker style={{ width: '100%' }} placeholder="选日期，默认今天" /></Form.Item>
          </div>
          <Form.Item label="备注" name="remark"><Input /></Form.Item>
        </Form>
      </Modal>
      <MeasureFollowUpModal key={selectedPid} projectId={selectedPid!} value={measureModal ? editing : null} onClose={() => { setMeasureModal(false); setEditing(null); }} onSaved={() => loadMeasures(selectedPid!)} />
      {/* ODM 整机供应商编辑弹窗 */}
      {(() => {
        const odmIsNew = !psEditing?.id;
        return (
      <Modal title={psEditing?.id ? '编辑 ODM 供应商' : '添加 ODM 供应商'} open={psModalOpen}
        onOk={async () => {
          const v = await validateForm(psForm); if (!v) return;
          const oldPrice = psEditing?.quoted_price ?? 0;
          const newPrice = v.quoted_price ?? 0;
          // 报价变动强制输入原因
          if (!odmIsNew && Math.abs(Number(newPrice) - Number(oldPrice)) > 0.001) {
            if (!v.change_reason) { message.warning('报价有变动，请填写变动原因'); return; }
            await saveProjectSupplierPriceHistory({ supplier_id: psEditing.id, old_price: oldPrice, new_price: newPrice, change_reason: v.change_reason });
          }
          await saveProjectSupplier({ project_id: selectedPid, id: psEditing?.id, supplier_name: v.supplier_name, quoted_price: newPrice, share_ratio: v.share_ratio, is_active: v.is_active ?? 1, remark: v.remark });
          setPsModalOpen(false); setPsEditing(null); psForm.resetFields();
          loadProjectSuppliers(selectedPid!);
          message.success(odmIsNew ? '已添加 ODM 供应商' : '已保存');
        }}
        onCancel={() => { setPsModalOpen(false); setPsEditing(null); psForm.resetFields(); }} width={440}
      >
        <Form form={psForm} layout="vertical" initialValues={{ is_active: 1 }}>
          <Form.Item label="ODM 供应商名称" name="supplier_name" rules={[{ required: true, message: '请输入供应商名称' }]}>
            <SupplierNameInput />
          </Form.Item>
          <Form.Item label="整机报价(¥)" name="quoted_price" rules={[{ required: true, message: '请输入整机报价' }]}>
            <InputNumber min={0} style={{ width: '100%' }} prefix="¥" placeholder="整机含税报价" />
          </Form.Item>
          <Form.Item label="份额比例(%)" name="share_ratio" extra="0-100%，多家份额自动归一化">
            <InputNumber min={0} max={100} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item label="状态" name="is_active">
            <Select options={[{ label: '启用', value: 1 }, { label: '停用', value: 0 }]} />
          </Form.Item>
          {!odmIsNew && (
            <Form.Item label="报价变动原因（改价必填）" name="change_reason">
              <Input placeholder="如：面板降价传导、谈判让价 2%" />
            </Form.Item>
          )}
          <Form.Item label="备注" name="remark">
            <Input placeholder="如：提供部分物料（面板+结构件）" />
          </Form.Item>
        </Form>
      </Modal>
        );
      })()}
      {/* Target setting modal */}
      <Modal title={editTarget?.id ? '编辑目标' : '设定领域成本目标'} open={targetModal} onOk={async () => { const v = await validateForm(targetForm); if (!v) return; await saveTarget({ ...editTarget, project_id: selectedPid, ...v }); setTargetModal(false); setEditTarget(null); loadTargets(selectedPid!); message.success('已保存'); }} onCancel={() => { setTargetModal(false); setEditTarget(null); }} width={400} destroyOnClose>
        <Form form={targetForm} layout="vertical">
          <Form.Item label="领域" name="domain" rules={[{ required: true }]}><Select options={mainCats.map(c=>({label:c,value:c}))} /></Form.Item>
          <Form.Item label="目标成本(¥)" name="target_cost" rules={[{ required: true }]}><InputNumber min={0} style={{ width: '100%' }} prefix="¥" /></Form.Item>
          <Form.Item label="备注" name="remark"><Input /></Form.Item>
        </Form>
      </Modal>

      {/* 品类管理 */}
      <Modal title="品类管理" open={catModalOpen} onCancel={() => setCatModalOpen(false)} footer={null} width={420}>
        <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginBottom: 12 }}>
          品类用于区分不同类型的产品项目（如显示器、手写笔、鼠标）。新建项目时选择品类，项目管理按品类筛选。
        </div>
        <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
          <Input placeholder="新品类名称" value={newCatName} onChange={e => setNewCatName(e.target.value)}
            onPressEnter={async () => {
              if (!newCatName.trim()) return;
              const m = await import('../db');
              try {
                await m.saveProductCategory({ name: newCatName.trim(), sort_order: 0 });
                setNewCatName(''); setCategories(await m.getProductCategories()); message.success('已添加');
              } catch (e: any) { message.error(e?.message || '添加失败（可能已存在）'); }
            }} />
          <Button type="primary" onClick={async () => {
            if (!newCatName.trim()) return;
            const m = await import('../db');
            try {
              await m.saveProductCategory({ name: newCatName.trim(), sort_order: 0 });
              setNewCatName(''); setCategories(await m.getProductCategories()); message.success('已添加');
            } catch (e: any) { message.error(e?.message || '添加失败（可能已存在）'); }
          }}>添加</Button>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {categories.map((c: any) => (
            <div key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', background: 'var(--color-surface)', border: '1px solid var(--color-border)', borderRadius: 8 }}>
              <span style={{ flex: 1, fontSize: 13 }}>{c.name}</span>
              <span style={{ fontSize: 11, color: 'var(--color-text-tertiary)' }}>
                {c.name === '未分类' ? '（兜底品类，删除其他品类时项目归入此处，不可删）' : ''}
              </span>
              {c.name !== '未分类' && (
                <Popconfirm title={`删除品类「${c.name}」？其项目/竞品将归入「未分类」`} onConfirm={async () => {
                  const m = await import('../db');
                  await m.deleteProductCategory(c.id);
                  setCategories(await m.getProductCategories());
                  setCategoryFilter(''); loadProjects();
                  message.success('已删除');
                }}>
                  <Button size="small" type="text" danger icon={<DeleteOutlined />} />
                </Popconfirm>
              )}
            </div>
          ))}
        </div>
      </Modal>

      {/* ====== SKU 添加/编辑弹窗 ====== */}
      <Modal title={skuEdit ? '编辑 SKU' : '添加 SKU'} open={skuModal}
        onOk={async () => {
          const v = await validateForm(skuForm); if (!v) return;
          let saved=false;
          try {
          await saveSku({ ...skuEdit, ...v, supplier_name:String(v.supplier_name ?? '').trim(),expectedSupplierName:skuEdit?String(skuEdit.supplier_name || '').trim():undefined,expectedInfo:skuEdit?JSON.stringify([skuEdit.sku_code,skuEdit.sku_name || '',skuEdit.spec_desc || '',skuEdit.remark || '']):undefined,expectedPlan:skuEdit?JSON.stringify([skuEdit.target_cost ?? null,skuEdit.bom_state]):undefined,project_id: selectedPid });saved=true;
          setSkuModal(false);
          await loadSkus(selectedPid!);
          message.success('SKU 已保存');
          }catch(e){message.error(saved?`SKU 已保存，刷新失败，请重新打开项目：${String(e)}`:`保存 SKU 失败：${String(e)}`);}
        }} onCancel={() => setSkuModal(false)} width={540} destroyOnClose>
        <Form form={skuForm} layout="vertical" initialValues={{bom_state:'planned'}}>
          <Form.Item label="SKU 代号*" name="sku_code" rules={[{ required: true }]}><Input placeholder="如：M270-2K / M270-4K / M270-Pro" /></Form.Item>
          <Form.Item label="名称" name="sku_name"><Input placeholder="可选，如：27寸2K 标准版" /></Form.Item>
          <Form.Item label="当前供应商" name="supplier_name" extra="按实际报价核对；可修正误填值，原报价记录保留。"><Input aria-label="SKU 当前供应商" placeholder="未知可留空" maxLength={160} /></Form.Item>
          <Form.Item label="规格 / 差异摘要" name="spec_desc"><Input.TextArea rows={2} placeholder="如：存储 64G→128G / 面板换 4K / 包装换彩盒" maxLength={2000} /></Form.Item>
          <Form.Item label="整机目标成本（¥，含平台分摊费）" name="target_cost"><InputNumber min={0} placeholder="未知留空" style={{width:'100%'}} /></Form.Item>
          {!skuEdit && <Form.Item label="BOM" name="bom_state"><Radio.Group options={[{value:'planned',label:'先留空，稍后导入'},{value:'ready',label:'沿用当前基础 BOM',disabled:!boms.length}]} /></Form.Item>}
          <Form.Item label="备注" name="remark"><Input /></Form.Item>
        </Form>
      </Modal>

      {/* ====== 跨项目报价比对弹窗（同模块；规则分组实时 + AI 疑似后台识别 + 人工确认沉淀） ====== */}
      <Modal title={<span><BarChartOutlined /> 跨项目报价比对 · {cmpModule}</span>} open={cmpModal} onCancel={() => setCmpModal(false)} footer={null} width={860}
        styles={{ body: { maxHeight: '72vh', overflow: 'auto' } }}>
        {/* 状态条：AI 识别中 → 机器人呼吸闪烁 */}
        <div style={{ marginBottom: 10, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', minHeight: 28 }}>
          {cmpAiBusy ? (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: '#0A84FF', fontSize: 12.5, fontWeight: 500 }}>
              <RobotOutlined className="ai-breathe" style={{ fontSize: 17 }} />
              AI 正在识别疑似物料…（{cmpRows.length} 行）
            </span>
          ) : (
            <>
              {cmpLastAt && <span style={{ fontSize: 11.5, color: '#94A3B8' }}>上次识别：{cmpLastAt}</span>}
              {cmpRows.length > 0 && <Button size="small" onClick={rerunAiIdentify}>重新识别</Button>}
            </>
          )}
          {cmpAiError && <span style={{ fontSize: 11.5, color: '#DC2626' }}>{cmpAiError}</span>}
          <span style={{ marginLeft: 'auto', fontSize: 11, color: '#94A3B8' }}>
            {cmpRows.length} 行 · {projects.filter(p => (p.category || '') === (selectedProject?.category || '')).length} 个项目（同品类）
          </span>
        </div>
        {/* 规则组：同名同型号 / 已确认别名，实时免费 */}
        <div style={{ marginBottom: 12 }}>
          <div style={{ fontSize: 12, color: '#64748B', marginBottom: 6 }}>▍已归组（同名同型号 / 已确认别名）</div>
          {cmpRuleGroups.length === 0 && <div style={{ fontSize: 12, color: '#CBD5E1', padding: '8px 4px' }}>该模块暂无跨项目报价数据</div>}
          {cmpRuleGroups.map(g => {
            const prices = g.rows.map((r: any) => r.cost);
            const min = Math.min(...prices); const max = Math.max(...prices);
            const diff = max - min;
            return (
              <div key={g.key} style={{ border: '1px solid #E8ECF1', borderRadius: 8, marginBottom: 6, padding: '8px 12px', background: '#FAFBFC' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                  <b style={{ fontSize: 12.5 }}>{g.canonical}</b>
                  {g.rows.length > 1 && <Tag color={diff > 0 ? 'orange' : 'green'} style={{ margin: 0 }}>{diff > 0 ? `价差 ¥${formatMoney(diff)}` : '价格一致'}</Tag>}
                  {g.rows.length > 1 && <Tag style={{ margin: 0 }}>{g.rows.length} 项目</Tag>}
                </div>
                {g.rows.map((r: any, i: number) => (
                  <div key={i} style={{ fontSize: 12, display: 'flex', gap: 10, alignItems: 'center', padding: '1px 0' }}>
                    <b style={{ width: 70 }}>{r.project}</b>
                    <span style={{ width: 180, color: '#64748B', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.name} {r.model}</span>
                    <span style={{ fontVariantNumeric: 'tabular-nums' }}>¥{formatMoney(r.cost)} × {r.quantity}</span>
                    {diff > 0 && r.cost === max && <Tag color="red" style={{ margin: 0, fontSize: 10 }}>最高</Tag>}
                    {diff > 0 && r.cost === min && <Tag color="green" style={{ margin: 0, fontSize: 10 }}>最低</Tag>}
                  </div>
                ))}
              </div>
            );
          })}
        </div>
        {/* AI 疑似组：人工确认后沉淀别名 */}
        <div>
          <div style={{ fontSize: 12, color: '#64748B', marginBottom: 6 }}>▍AI 疑似同一物料（人工确认后永久归组）</div>
          {!cmpAiBusy && cmpAiGroups.length === 0 && !cmpAiError && <div style={{ fontSize: 12, color: '#CBD5E1', padding: '8px 4px' }}>暂无疑似组——已全部归组或无需识别</div>}
          {cmpAiGroups.map((g, gi) => {
            const prices = g.rows.map((r: any) => r.cost);
            const diff = Math.max(...prices) - Math.min(...prices);
            return (
              <div key={gi} style={{ border: '1px dashed #C7D2FE', borderRadius: 8, marginBottom: 6, padding: '8px 12px', background: '#F5F7FF' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                  <b style={{ fontSize: 12.5, color: '#4F46E5' }}><EmojiIcon e="❓" /> {g.name}</b>
                  <Tag color="purple" style={{ margin: 0 }}>疑似同一物料</Tag>
                  {diff > 0 && <Tag color="orange" style={{ margin: 0 }}>价差 ¥{formatMoney(diff)}</Tag>}
                </div>
                {g.reason && <div style={{ fontSize: 11.5, color: '#64748B', marginBottom: 4 }}>AI 判断：{g.reason}</div>}
                {g.rows.map((r: any, i: number) => (
                  <div key={i} style={{ fontSize: 12, display: 'flex', gap: 10, padding: '1px 0' }}>
                    <b style={{ width: 70 }}>{r.project}</b>
                    <span style={{ width: 180, color: '#64748B', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.name} {r.model}</span>
                    <span style={{ fontVariantNumeric: 'tabular-nums' }}>¥{formatMoney(r.cost)} × {r.quantity}</span>
                  </div>
                ))}
                <div style={{ marginTop: 6, display: 'flex', gap: 8 }}>
                  <Button size="small" type="primary" onClick={() => confirmAiGroup(g)}>✓ 确认同一器件</Button>
                  <Button size="small" onClick={() => rejectAiGroup(g)}>标记不同</Button>
                </div>
              </div>
            );
          })}
        </div>
      </Modal>

      {/* ====== 报价情报弹窗（后台自动识别发现的问题） ====== */}
      <Modal title={<span><BulbOutlined /> AI 情报中心（报价差异 · 分析记录）</span>} open={insightModal} onCancel={() => { insightOpenGeneration.current++; setInsightModal(false); }} footer={null} width={820}
        styles={{ body: { maxHeight: '72vh', overflow: 'auto' } }}>
        <div style={{ marginBottom: 10, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <Segmented size="small" value={aiTab} onChange={(v: any) => { insightOpenGeneration.current++; setAiTab(v); }}
            options={[{ label: `报价差异 ${insights.filter((x: any) => x.status === 'unread').length}`, value: 'diff' }, { label: '分析记录', value: 'analysis' }]} />
          <span style={{ fontSize: 11.5, color: '#94A3B8' }}>{aiTab === 'diff' ? '跨项目同物料报价差异（确认/标记/归档）' : '已保存的分析参考，使用前请核对当前数据'}</span>
        </div>
        {aiTab === 'analysis' && <div>
          <Button size="small" onClick={() => setAnalysisShowAll(!analysisShowAll)}>{analysisShowAll ? '仅看未处理记录' : '显示全部记录'}</Button>
          {(() => {
            const list = analysisShowAll ? recommendationList : recommendationList.filter(item => item.status === 'open');
            if (!list.length) return <Empty description="暂无分析记录" />;
            return list.map(recommendation => <RecommendationCard key={recommendation.id} recommendation={recommendation}
              onOpen={() => openRecommendation(recommendation)} onTodo={() => recommendationTodo(recommendation)}
              onAdopt={() => recommendationFeedback(recommendation, { adoptionStatus: 'adopted' })}
              onResult={input => recommendationFeedback(recommendation, { adoptionStatus: 'done', ...input })}
              onUseful={() => recommendationFeedback(recommendation, { usefulness: 'useful' })}
              onNotUseful={() => recommendationFeedback(recommendation, { usefulness: 'not_useful' })} />);
          })()}
        </div>}
        {aiTab === 'diff' && (
        <>
        {focusedInsight && <Button type="link" onClick={()=>setFocusedInsight(undefined)}>查看全部报价差异</Button>}
        <div style={{ marginBottom: 10, fontSize: 12, color: '#94A3B8' }}>
          导入 BOM 或报价变动后自动后台识别；发现"疑似同物料但报价差异明显"时在此提醒。
          确认同一 → 沉淀别名自动归组（组即消除，不再重现）；标记不同 → 沉淀否定组合，AI/规则均不再建议；归档（已读）→ 移出待处理，可在「全部」查看或恢复。
        </div>
        <div style={{ marginBottom: 10, display: 'flex', alignItems: 'center', gap: 10 }}>
          <Segmented size="small" value={insightView} options={[{ label: '待处理', value: 'pending' }, { label: '全部', value: 'all' }, { label: '已处理', value: 'done' }]}
            onChange={(v: any) => { setInsightView(v); setInsightSelected(new Set()); }} />
          <span style={{ fontSize: 11.5, color: '#94A3B8' }}>待处理 = 未读；「已处理」保留确认/标记记录，可撤销恢复</span>
          {insightSelected.size > 0 && (
            <span style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 12, color: '#475569' }}>已选 <b>{insightSelected.size}</b> 个模块</span>
              <Button size="small" type="primary" onClick={batchConfirmInsights}>✓ 批量确认同一</Button>
              <Button size="small" onClick={batchArchiveInsights}>归档（已读）</Button>
              <Button size="small" type="text" onClick={clearInsightSelect}>取消</Button>
            </span>
          )}
        </div>
        {(() => {
          if (insightView === 'done') {
            const doneList = insights.filter(ins => {
              try { return (JSON.parse(ins.handled_json || '[]') || []).length > 0; } catch { return false; }
            });
            if (doneList.length === 0) {
              return <div style={{ textAlign: 'center', padding: 40, color: '#94A3B8', fontSize: 12 }}>暂无已处理记录——确认同一/标记不同后会记录在这里，可随时撤销</div>;
            }
            return doneList.map((ins: any, idx: number) => {
              let handled: any[] = [];
              try { handled = JSON.parse(ins.handled_json || '[]'); } catch { handled = []; }
              return (
                <div key={idx} style={{ marginBottom: 12 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 6 }}>
                    <EmojiIcon e="📦" /> {ins.module_name} <Tag color="green" style={{ marginLeft: 8 }}>已处理 {handled.length} 组</Tag>
                  </div>
                  {handled.map((h: any, hi: number) => (
                    <div key={hi} style={{ border: '1px solid #E8ECF1', borderRadius: 8, marginBottom: 6, padding: '8px 12px', background: '#FAFBFC' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4, flexWrap: 'wrap' }}>
                        <b style={{ fontSize: 12.5, color: h.action === 'confirmed' ? '#16A34A' : '#DC2626' }}><EmojiIcon e={h.action === 'confirmed' ? '✓' : '✗'} /> {h.name}</b>
                        <Tag color={h.action === 'confirmed' ? 'green' : 'red'} style={{ margin: 0 }}>{h.action === 'confirmed' ? '已确认同一' : h.action === 'row_different' ? '已标记不是同一器件' : '已标记不同'}</Tag>
                        <span style={{ fontSize: 10.5, color: '#94A3B8' }}>{h.handled_at}</span>
                      </div>
                      {(h.rows || []).map((r: any, ri: number) => (
                        <div key={ri} style={{ fontSize: 12, display: 'flex', gap: 8, padding: '2px 0', alignItems: 'center' }}>
                          <b style={{ width: 60, flexShrink: 0 }}>{r.project}</b>
                          {r.sub_category && <Tag color="geekblue" style={{ margin: 0, fontSize: 10.5, flexShrink: 0 }}>{r.sub_category}</Tag>}
                          <span style={{ flex: 1, minWidth: 0, color: '#64748B', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: 'default' }}
                            title={`${r.name} ${r.model}${r.specs ? '\n规格：' + r.specs : ''}`}>{r.name} {r.model}</span>
                          <span style={{ fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>¥{r.cost.toFixed(4)} × {r.quantity}</span>
                        </div>
                      ))}
                      <div style={{ marginTop: 6 }}>
                        <Button size="small" onClick={() => undoHandledInsight(ins, hi)}>↩ 撤销（恢复该组重新识别）</Button>
                      </div>
                    </div>
                  ))}
                </div>
              );
            });
          }
          const list = insights.filter(ins => (!focusedInsight || ins.id===focusedInsight) && (insightView !== 'pending' || ins.status === 'unread'));
          return list.length === 0
            ? <div style={{ textAlign: 'center', padding: 40, color: '#94A3B8', fontSize: 12 }}>
                {insightView === 'pending' ? '没有待处理的情报（未读）——导入 BOM 或修改报价后会自动后台识别' : '暂无情报——导入 BOM 或修改报价后会自动后台识别'}
              </div>
            : list.map((ins, idx) => {
                let data: any[] = [];
                try { data = JSON.parse(ins.insight_json); } catch { data = []; }
                return (
                  <div key={idx} style={{ marginBottom: 12 }}>
                    <div style={{ fontSize: 12.5, fontWeight: 600, marginBottom: 6, display: 'flex', alignItems: 'center', gap: 8 }}>
                      <Checkbox checked={insightSelected.has(ins.id)} onChange={() => toggleInsightSelect(ins.id)} />
                      <span><EmojiIcon e="📦" /> {ins.module_name}</span>
                      {ins.status === 'unread' && <Tag color="red" style={{ margin: 0 }}>未读</Tag>}
                      {ins.status === 'read' && data.length > 0 && <Tag color="default" style={{ margin: 0 }}>已归档</Tag>}
                      {data.length === 0 && <Tag color="green" style={{ margin: 0 }}>已核对 ✓</Tag>}
                    </div>
                    {data.length === 0 && <div style={{ fontSize: 12, color: '#CBD5E1', padding: '4px 8px' }}>无异常（报价均在正常范围）</div>}
              {data.map((g: any, gi: number) => (
                <div key={gi} style={{ border: g.type === 'ai' ? '1px dashed #C7D2FE' : '1px solid #E8ECF1', borderRadius: 8, marginBottom: 6, padding: '8px 12px', background: g.type === 'ai' ? '#F5F7FF' : '#FAFBFC' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4, flexWrap: 'wrap' }}>
                    <b style={{ fontSize: 12.5, color: g.type === 'ai' ? '#4F46E5' : '#334155' }}><EmojiIcon e={g.type === 'ai' ? '❓' : '📌'} /> {g.name}</b>
                    <Tag color={g.type === 'ai' ? 'purple' : 'orange'} style={{ margin: 0 }}>{g.type === 'ai' ? '疑似同一物料' : '报价差异明显'}</Tag>
                    <Tag color="red" style={{ margin: 0 }}>价差 ¥{formatMoney((g.diff || 0))}</Tag>
                    {(() => { let exCnt = 0; (g.rows || []).forEach((_: any, rri: number) => { if (rowExcluded.has(ins.id + '|' + gi + '|' + rri)) exCnt++; }); return exCnt > 0 ? <Tag color="volcano" style={{ margin: 0, fontSize: 10.5 }}>已排除 {exCnt} 行</Tag> : null; })()}
                  </div>
                  {g.reason && <div style={{ fontSize: 11.5, color: '#64748B', marginBottom: 4 }}>{g.reason}</div>}
                  {g.dimension && <div style={{ fontSize: 11.5, marginBottom: 4, color: '#1D4ED8', background: '#EFF6FF', border: '1px solid #BFDBFE', borderRadius: 6, padding: '3px 8px', whiteSpace: 'pre-wrap' }}>{g.dimension}</div>}
                  {(() => {
                    const prices = g.rows.map((r: any) => r.cost || 0);
                    const maxP = Math.max(...prices), minP = Math.min(...prices);
                    const save = (maxP - minP) * Math.max(...g.rows.map((r: any) => r.quantity || 1));
                    return save > 0.01 ? (
                      <div style={{ fontSize: 11.5, marginBottom: 4, color: '#16A34A', background: '#F0FDF4', border: '1px solid #BBF7D0', borderRadius: 6, padding: '3px 8px' }}>
                        <EmojiIcon e="💰" /> 若按最低价 ¥{formatMoney(minP)} 谈，每台最多可省 <b>¥{formatMoney(save)}</b>
                      </div>
                    ) : null;
                  })()}
                  {g.rows.map((r: any, ri: number) => {
                    const exKey = ins.id + '|' + gi + '|' + ri;
                    const isEx = rowExcluded.has(exKey);
                    return (
                      <div key={ri} style={{ fontSize: 12, display: 'flex', gap: 8, padding: '2px 0', alignItems: 'center', opacity: isEx ? 0.55 : 1 }}>
                        <b style={{ width: 60, flexShrink: 0, textDecoration: isEx ? 'line-through' : undefined }}>{r.project}</b>
                        {r.sub_category && <Tag color="geekblue" style={{ margin: 0, fontSize: 10.5, flexShrink: 0 }}>{r.sub_category}</Tag>}
                        <span style={{ flex: 1, minWidth: 0, color: '#64748B', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: 'default', textDecoration: isEx ? 'line-through' : undefined }}
                          title={`${r.name} ${r.model}${r.specs ? '\n规格：' + r.specs : ''}`}>{r.name} {r.model}</span>
                        <span style={{ fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>¥{r.cost.toFixed(4)} × {r.quantity}</span>
                        {isEx ? (
                          <Tag color="red" style={{ margin: 0, fontSize: 10.5, flexShrink: 0 }}>已排除</Tag>
                        ) : (
                          <Button size="small" type="text" danger style={{ fontSize: 11, padding: '0 4px', flexShrink: 0 }} loading={insightBusyKey === exKey} onClick={() => markRowDifferent(ins, g, gi, ri)}>✗ 不是同一器件</Button>
                        )}
                      </div>
                    );
                  })}
                  <div style={{ marginTop: 6, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <Button size="small" type="primary" loading={insightBusyKey === (ins.id + '|' + gi)} onClick={() => confirmInsightGroup(ins, g, gi)}>✓ 确认同一器件</Button>
                    <Button size="small" loading={insightBusyKey === (ins.id + '|' + gi)} onClick={() => rejectInsightGroup(ins, g, gi)}>标记不同</Button>
                    <Button size="small" onClick={() => markKnownInsight(ins)}>{ins.status === 'read' ? '归档（已读）' : '知道了（归档）'}</Button>
                    {ins.status === 'read' && <Button size="small" onClick={() => restoreInsight(ins)}>↩ 恢复待处理</Button>}
                  </div>
                </div>
              ))}
                </div>
                );
              });
        })()}
        </>
        )}
      </Modal>

    </div>
  );
}

