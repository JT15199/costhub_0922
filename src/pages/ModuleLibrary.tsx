import { formatMoney } from '../formatMoney';
import { Alert, message } from '../uiFeedback';
import { useEffect, useState, useMemo, useRef } from 'react';
import { EmojiIcon } from '../iconMap';
import { Table, Button, Select, Space, Modal, AutoComplete, Tag, Tooltip, Checkbox,Input } from 'antd';
import { EyeOutlined, AppstoreOutlined, TagOutlined, InboxOutlined, BarChartOutlined, SortAscendingOutlined, ArrowUpOutlined, ArrowDownOutlined, FileAddOutlined } from '@ant-design/icons';
import ReactECharts from '../components/InteractiveChart';
import echarts from '../echartsSetup';
import { createChangePackage, getProjectBOMVersionLines, getProjectBOMVersions, getProjects, getLibraryModules, getLibraryModuleItems, getModuleCategories } from '../db';
import { getCategoryColor } from '../constants';
import DataTable from '../components/DataTable';
import { chartTooltip, chartTextMuted, barGradient } from '../chartTheme';
import { sumBomCostStrict, bomExtendedCostStrict, groupBomCostStrict } from '../ai/contracts';

const configurationLabel=(p:any)=>p.sku_id ? `${p.sku_code}${p.sku_name && p.sku_name!==p.sku_code ? ` · ${p.sku_name}` : ''}` : '基础配置';
const moduleStates:Record<string,string>={unchanged:'与基础一致',modified:'调整',added:'新增',removed:'移除'};
const moduleMoney=(v:number|null)=>v==null?'待核对':`¥${v.toFixed(4)}`;

export default function ModuleLibrary() {
  const pageActive=usePageActivity();
  const [modGroups, setModGroups] = useState<any[]>([]);    // grouped by name: {name, projects: [{project, module, cost, count}]}
  const [moduleCategories, setModuleCategories] = useState<string[]>([]);
  // 分类顺序（用户可自定义，存 settings 表）
  const [catOrder, setCatOrder] = useState<string[]>([]);
  const [catOrderModal, setCatOrderModal] = useState(false);
  const [categoryFilter, setCategoryFilter] = useState('');
  // 项目品类筛选（品类维度：显示器/手写笔/鼠标…）
  const [prodCategoryFilter, setProdCategoryFilter] = useState('');
  // 项目筛选（选某项目只显示该项目下的模块）
  const [projectFilter, setProjectFilter] = useState<number | null>(null);
  const [configurationFilter,setConfigurationFilter]=useState('');
  const [differenceFilter,setDifferenceFilter]=useState('');
  const [loadError,setLoadError]=useState('');
  const loadSequence=useRef(0),detailSequence=useRef(0);
  const [expandedConfiguration,setExpandedConfiguration]=useState<any>(null);
  const [detailError,setDetailError]=useState('');
  const [detailBusy,setDetailBusy]=useState(false);
  const [activeModName, setActiveModName] = useState<string | null>(null);
  const [activeGroup, setActiveGroup] = useState<any>(null);
  const [expandedPid, setExpandedPid] = useState<number | null>(null);
  const [expandedItems, setExpandedItems] = useState<any[]>([]);
  const [expandedModName, setExpandedModName] = useState<string | null>(null);
  // 对比视图：参与对比的项目筛选（默认全部）——useMemo 保持引用稳定，避免筛选时 Select 重挂载导致下拉频闪
  const [cmpProjFilter, setCmpProjFilter] = useState<string[]>([]);
  const [selectedModuleKeys, setSelectedModuleKeys] = useState<string[]>([]);

  // 参与器件级对比的项目（勾选列：勾选 = 参与对比，默认不勾 = 不对比，点哪个比哪个）
  const cmpProjects = useMemo(() => {
    if (!activeGroup) return [];
    return activeGroup.projects.filter((p: any) => cmpProjFilter.includes(p.configuration_key));
  }, [activeGroup, cmpProjFilter]);

  const [categoryModal, setCategoryModal] = useState(false);
  const [categoryTarget, setCategoryTarget] = useState<any>(null);
  const [categoryValue, setCategoryValue] = useState('');
  const [categorySaving,setCategorySaving]=useState(false),[categoryError,setCategoryError]=useState('');
  const [targetPid, setTargetPid] = useState<number | null>(null);
  const [projects, setProjects] = useState<any[]>([]);

  useEffect(() => { if(pageActive)void loadAll();return()=>{loadSequence.current++;}; }, [pageActive]);

  // 页面激活时重新加载（项目管理等页面改了数据后切过来要同步）
  useEffect(() => {
    if(!pageActive)return;
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if (!detail || detail.page !== 'modules') return;
      loadAll();
    };
    window.addEventListener('app-page-active', handler);
    return () => window.removeEventListener('app-page-active', handler);
  }, [pageActive]);

  async function loadAll() {
    const seq=++loadSequence.current;setLoadError('');
    try {
    const projs = await getProjects(); setProjects(projs);
    try {
      // 分类筛选：只显示实际用到的模块分类（从数据库取，不硬编码默认值）
      const cats = await getModuleCategories();
      setModuleCategories(cats.filter(Boolean).length > 0 ? cats.filter(Boolean) : ['未分类']);
    } catch {}
    // 分类顺序（用户可自定义）——用局部变量，避免 setState 异步导致排序读到旧值
    let order: string[] = [];
    try {
      const { getModuleCategoryOrder } = await import('../db');
      order = await getModuleCategoryOrder();
      setCatOrder(order);
    } catch {}
    // 单一数据源：模块库直接读 project_boms（与项目管理页同一份数据，任何一边改动另一边自动反映）
    const all = await getLibraryModules(true);
    // Group by name
    const groups: Record<string, any> = {};
    for (const m of all) {
      const moduleCategory = m.module_category || '未分类';
      if (!groups[m.name]) groups[m.name] = { name: m.name, module_category: moduleCategory, projects: [] };
      if (groups[m.name].module_category === '未分类' && moduleCategory !== '未分类') groups[m.name].module_category = moduleCategory;
      groups[m.name].projects.push({ project_id: m.project_id, project_code: m.project_code, project_name: m.project_name, project_type: m.project_type, prod_category: m.prod_category, module_id: m.id, module_name: m.module_name || m.name, module_category: moduleCategory, cost: m.totalCost, count: m.itemCount, description: m.description, items: m.items || [], sku_id:m.sku_id,sku_code:m.sku_code,sku_name:m.sku_name,configuration_key:m.configuration_key,status:m.status,delta:m.delta,issues:m.issues });
    }
    // 按分类顺序排序（用户自定义顺序优先，未设置的分类排后面按字母序）
    const groupsArr = Object.values(groups);
    const orderIdx: Record<string, number> = {};
    order.forEach((c, i) => { orderIdx[c] = i; });
    groupsArr.sort((a: any, b: any) => {
      const ai = orderIdx[a.module_category] ?? 999;
      const bi = orderIdx[b.module_category] ?? 999;
      if (ai !== bi) return ai - bi;
      if (a.module_category !== b.module_category) return a.module_category.localeCompare(b.module_category);
      return a.name.localeCompare(b.name);
    });
    if(seq===loadSequence.current){setModGroups(groupsArr);clearSelection();}
    }catch(e){if(seq===loadSequence.current){setModGroups([]);clearSelection();setLoadError(`模块读取失败，请重新读取：${String(e)}`);}}
  }

  const clearSelection=()=>{detailSequence.current++;setActiveModName(null);setActiveGroup(null);setExpandedPid(null);setExpandedConfiguration(null);setExpandedItems([]);setDetailError('');setDetailBusy(false);setCmpProjFilter([]);setSelectedModuleKeys([]);};
  const selectModGroup = (group: any) => {clearSelection();setActiveModName(group.name);setActiveGroup(group);};
  const expandProject = async (configuration:any) => {
    const seq=++detailSequence.current;setExpandedPid(configuration.project_id);setExpandedModName(configuration.module_name);setExpandedConfiguration(configuration);setExpandedItems([]);setDetailError('');setDetailBusy(true);
    try{const items=await getLibraryModuleItems(configuration.project_id,configuration.module_name,configuration.sku_id);if(seq===detailSequence.current)setExpandedItems(items);}catch(e){if(seq===detailSequence.current)setDetailError(`此配置模块明细未读取：${String(e)}；请打开对应 SKU 核对。`);}finally{if(seq===detailSequence.current)setDetailBusy(false);}
  };

  const handleSaveCategory = async () => {
    if (!categoryTarget || categorySaving) return;
    setCategorySaving(true);setCategoryError('');
    try{
    const { updateModuleCategoryByName } = await import('../db');
    await updateModuleCategoryByName(categoryTarget.name, categoryValue);
    setCategoryFilter(current=>current ? categoryValue.trim() || '未分类' : '');
    message.success('分类已更新');
    setCategoryModal(false);
    setCategoryTarget(null);
    await loadAll();
    }catch(error){setCategoryError(`分类尚未保存：${String(error)}；请保留当前分类，重新读取模块后重试。`);}
    finally{setCategorySaving(false);}
  };

  const openProjectBOM = (pid: number,skuId?:number|null) => window.dispatchEvent(new CustomEvent('costhub-open-project', { detail: { pid,skuId, tab: skuId ? 'sku' : 'bom' } }));

  const createReferenceChangePackage = async () => {
    if(expandedConfiguration?.sku_id){message.warning('此模块来自 SKU，请通过完整 SKU BOM 审核导入，不能冒用基础配置冻结版本');return;}
    if (!expandedPid || !expandedModName || !targetPid) { message.warning('请先选择目标项目'); return; }
    const sourceVersion = (await getProjectBOMVersions(expandedPid)).find(row => row.status === 'frozen');
    if (!sourceVersion) { message.warning('源项目还没有冻结 BOM，先在项目页冻结后再创建参考变更包'); return; }
    const lines = await getProjectBOMVersionLines(sourceVersion.id);
    const sourceItems = await getLibraryModuleItems(expandedPid, expandedModName);
    const packageId = await createChangePackage({
      projectId: targetPid,
      title: `参考模块：${expandedModName}`,
      triggerType: 'architecture',
      sourceVersionId: sourceVersion.id,
      rationale: `来源于模块基准 ${sourceVersion.version_name || `BOM v${sourceVersion.version_no}`}；仅创建变更包草稿，不直接写入目标项目 BOM。`,
      lines: sourceItems.map(item => {
        const sourceLine = lines.find(line => line.source_bom_id === item.id || (line.part_name === item.part_name && line.part_model === item.part_model && line.module_name === expandedModName));
        return { action: 'add', afterPartId: item.part_id, moduleName: expandedModName, quantityAfter: item.quantity, costAfter: item.part_cost ?? item.cost ?? 0, dependencyRole: 'required', evidence: { sourceVersionId: sourceVersion.id, sourceLineId: sourceLine?.id || 0 } };
      }),
    });
    message.success(`已创建变更包草稿 #${packageId}`);
    setTargetPid(null);
    window.dispatchEvent(new CustomEvent('costhub-open-project', { detail: { pid: targetPid, tab: 'analysis' } }));
  };

  const expandedCost=sumBomCostStrict(expandedItems);
  const expTotal=detailBusy || detailError || expandedCost.missing.length ? null : expandedCost.total;
  // 品类筛选选项：只显示实际模块用到的品类（动态统计，不用品类表全量）
  const usedProdCategories = useMemo(() => {
    const set = new Set<string>();
    modGroups.forEach((g: any) => g.projects.forEach((p: any) => { if (p.prod_category && p.prod_category !== '未分类') set.add(p.prod_category); }));
    return Array.from(set);
  }, [modGroups]);
  // 筛选：
  // - 未选项目：按模块名分组（组内列出各项目实例，便于跨项目对比）
  // - 选了项目：按"项目+模块名"精确过滤，只显示该项目专属的模块实例，同名模块也分开
  const configurationOptions=[...new Map<string,any>(modGroups.flatMap(g=>g.projects).filter((p:any)=>(!projectFilter || p.project_id===projectFilter) && (!prodCategoryFilter || p.prod_category===prodCategoryFilter)).map((p:any)=>[p.configuration_key,{value:p.configuration_key,label:`${p.project_code} · ${configurationLabel(p)}`}])).values()];
  const filteredGroups=modGroups.filter(g=>!categoryFilter || (g.module_category || '未分类')===categoryFilter).map(g=>({...g,projects:g.projects.filter((p:any)=>(!prodCategoryFilter || p.prod_category===prodCategoryFilter) && (!projectFilter || p.project_id===projectFilter) && (!configurationFilter || p.configuration_key===configurationFilter) && (!differenceFilter || (differenceFilter==='changed' ? p.status!=='unchanged' : p.status===differenceFilter)))})).filter(g=>g.projects.length);
  const selectedModuleRows = useMemo(() => filteredGroups.flatMap((group: any) => group.projects.filter((project: any) => selectedModuleKeys.includes(`${project.project_id}:${project.module_id}`))), [filteredGroups, selectedModuleKeys]);
  const selectedModuleTotal=selectedModuleRows.some((p:any)=>p.cost==null)?null:selectedModuleRows.reduce((sum:number,p:any)=>sum+p.cost,0);
  const bySubCat=expTotal==null?{}:Object.fromEntries(groupBomCostStrict(expandedItems,'sub_category'));
  const barData = Object.entries(bySubCat).map(([k, v]) => ({ name: k, value: Number(v) })).sort((a, b) => b.value - a.value);

  // 子类成本分布图（单模块展开）：单色渐变，简洁高级
  const barTotal = barData.reduce((s, d) => s + d.value, 0) || 1;
  const barOption = {
    tooltip: {
      ...chartTooltip('axis'),
      formatter: (ps: any) => {
        const p = Array.isArray(ps) ? ps[0] : ps;
        return `${p.name}<br/><b style="color:#4F46E5">¥${Number(p.value).toFixed(4)}</b> · ${(Number(p.value) / barTotal * 100).toFixed(1)}%`;
      },
    },
    grid: { left: 110, right: 70, top: 5, bottom: 5 },
    xAxis: { type: 'value', name: '¥', axisLabel: { color: chartTextMuted(), fontSize: 11 }, splitLine: { lineStyle: { color: 'rgba(0,0,0,0.06)' } } },
    yAxis: { type: 'category', data: barData.map(d => d.name), axisLabel: { fontSize: 11, color: chartTextMuted() }, inverse: true, axisLine: { show: false }, axisTick: { show: false } },
    series: [{
      type: 'bar', barWidth: '50%',
      data: barData.map(d => ({
        value: d.value,
        itemStyle: {
          // 单色渐变：按占比从深到浅（最大的最深，简洁不花哨）
          color: barGradient(`rgba(79, 70, 229, ${0.45 + 0.5 * (d.value / (barData[0].value || 1))})`),
          borderRadius: [0, 6, 6, 0],
        },
      })),
      label: {
        show: true, position: 'right',
        formatter: (p: any) => `¥${formatMoney(Number(p.value))} · ${(Number(p.value) / barTotal * 100).toFixed(1)}%`,
        fontSize: 10.5, color: chartTextMuted(),
      },
    }],
  };

  const itemCols = [
    { title: '大类', dataIndex: 'main_category', width: 70, render: (v: string) => <Tag color={getCategoryColor(v)} style={{ margin: 0 }}>{v}</Tag> },
    { title: '子类', dataIndex: 'sub_category', width: 90, ellipsis: true },
    { title: '名称', dataIndex: 'part_name', width: 170, ellipsis: true },
    { title: '型号', dataIndex: 'part_model', width: 140, ellipsis: true },
    { title: '单价', dataIndex: 'part_cost', width: 90, align: 'right' as const, render: (v: number,r:any) => bomExtendedCostStrict(r)==null ? '待核对' : v.toFixed(4) },
    { title: '数量', dataIndex: 'quantity', width: 55, align: 'center' as const },
    { title: '小计', key: 'sub', width: 95, align: 'right' as const, render: (_: any, r: any) => <b>{moduleMoney(bomExtendedCostStrict(r))}</b> },
    { title: '备注', dataIndex: 'remark', width: 100, ellipsis: true },
    {
      title: '入口', width: 110,
      render: () => <Button type="link" size="small" icon={<EyeOutlined />} onClick={() => openProjectBOM(expandedPid!,expandedConfiguration?.sku_id)}>打开项目 BOM</Button>,
    },
  ];

  return (
    <div>
      <div className="page-title"><InboxOutlined /> 模块成本基线</div>
      {loadError && <Alert type="error" showIcon message={loadError} action={<Button onClick={()=>void loadAll()}>重新读取</Button>} />}

      {/* Module cards - all modules grouped by name */}
      <div className="content-card" style={{ marginBottom: 14, padding: '14px 18px' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 12 }}>
          <Space wrap>
            <AppstoreOutlined style={{ color: '#CF0A2C', fontSize: 16 }} />
            <b style={{ fontSize: 14 }}>模块成本基线（由项目 BOM 派生）</b>
            <Select
              size="small"
              allowClear
              placeholder="分类"
              value={categoryFilter || undefined}
              onChange={v => {clearSelection();setCategoryFilter(v || '');}}
              style={{ width: 140 }}
              options={moduleCategories.map(c => ({ label: c, value: c }))}
            />
            {/* 项目品类筛选（只显示实际模块用到的品类） */}
            <Select
              size="small"
              allowClear
              placeholder="品类"
              value={prodCategoryFilter || undefined}
              onChange={v => {clearSelection();setConfigurationFilter('');setProdCategoryFilter(v || '');}}
              style={{ width: 130 }}
              options={usedProdCategories.map(c => ({ label: c, value: c }))}
            />
            {/* 项目筛选：选某项目只显示该项目下的模块 */}
            <Select
              size="small"
              allowClear
              showSearch
              placeholder="项目"
              value={projectFilter || undefined}
              onChange={v => {clearSelection();setProjectFilter(v || null);setConfigurationFilter('');}}
              style={{ width: 180 }}
              optionFilterProp="label"
              options={projects.map((p: any) => ({ label: `${p.code} · ${p.name}`, value: p.id }))}
            />
            <Select aria-label="模块配置筛选" size="small" allowClear showSearch optionFilterProp="label" placeholder="基础配置 / SKU" value={configurationFilter || undefined} onChange={v=>{clearSelection();setConfigurationFilter(v || '');}} options={configurationOptions} style={{width:240}} />
            <Select aria-label="模块差异筛选" size="small" allowClear placeholder="模块差异" value={differenceFilter || undefined} onChange={v=>{clearSelection();setDifferenceFilter(v || '');}} options={[{value:'changed',label:'仅有差异'},...Object.entries(moduleStates).map(([value,label])=>({value,label}))]} style={{width:140}} />
          </Space>
          {configurationFilter && (
            <div style={{ marginTop: 10, padding: '8px 10px', borderRadius: 8, background: selectedModuleRows.length ? 'rgba(207,10,44,0.06)' : '#F8FAFC', color: selectedModuleRows.length ? '#9F1239' : '#64748B', fontSize: 12, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <b>模块多选汇总</b><span>已选 {selectedModuleRows.length} 个模块</span><strong style={{ fontSize: 15 }}>{moduleMoney(selectedModuleTotal)}</strong><span style={{ color: '#94A3B8' }}>当前配置的模块合计，不含整机平台分摊费</span>
              {selectedModuleRows.length > 0 && <Button type="link" size="small" onClick={() => setSelectedModuleKeys([])}>清空选择</Button>}
            </div>
          )}
          <Space>
            {/* 分类排序：自定义分类显示顺序 */}
            <Button size="small" icon={<SortAscendingOutlined />} onClick={() => setCatOrderModal(true)}>分类排序</Button>
          </Space>
          <Tag color="blue">项目 BOM 派生，只读对标</Tag>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))', gap: 10 }}>
          {filteredGroups.map(group => {
            const costs = group.projects.map((p: any) => p.cost).filter((v:any)=>v!=null);
            const minC = Math.min(...costs), maxC = Math.max(...costs);
            const active = activeModName === group.name;
            const project = group.projects[0];
            const moduleKey = configurationFilter && project ? `${project.project_id}:${project.module_id}` : '';
            const selected = Boolean(moduleKey && selectedModuleKeys.includes(moduleKey));
            return (
              <div key={group.name} role="button" tabIndex={0} aria-label={`查看 ${group.name} 配置对比`} onKeyDown={e=>{if(e.target===e.currentTarget && (e.key==='Enter' || e.key===' ')){e.preventDefault();selectModGroup(group);}}}
                onClick={() => selectModGroup(group)}
                style={{
                  padding: '14px 16px', borderRadius: 10, cursor: 'pointer',
                  border: active ? '2px solid #CF0A2C' : '1px solid #E8ECF1',
                  background: active ? 'linear-gradient(135deg, #FFF1F0 0%, #FFF5F5 100%)' : '#FFF',
                  boxShadow: active ? '0 4px 16px rgba(207,10,44,0.12)' : '0 1px 3px rgba(0,0,0,0.04)',
                  transition: 'all 0.2s',
                  position: 'relative',
                }}
                onMouseEnter={e => { if (!active) { e.currentTarget.style.borderColor = '#CF0A2C'; e.currentTarget.style.transform = 'translateY(-2px)'; } }}
                onMouseLeave={e => { if (!active) { e.currentTarget.style.borderColor = '#E8ECF1'; e.currentTarget.style.transform = 'none'; } }}
              >
                {configurationFilter && project && <Checkbox aria-label={`选择模块 ${group.name}`} checked={selected} onClick={e => e.stopPropagation()} onChange={e => setSelectedModuleKeys(prev => e.target.checked ? [...prev, moduleKey] : prev.filter(key => key !== moduleKey))} style={{ position: 'absolute', top: 8, left: 8 }} />}
                <Tooltip title="设置分类">
                  <Button
                    type="text"
                    size="small"
                    icon={<TagOutlined />}
                    aria-label={`设置${group.name}模块分类`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setCategoryTarget(group);
                      setCategoryValue(group.module_category || '未分类');
                      setCategoryError('');
                      setCategoryModal(true);
                    }}
                    style={{
                      position: 'absolute',
                      top: 8,
                      right: 8,
                      color: '#8B5CF6',
                      opacity: 0.7,
                    }}
                  />
                </Tooltip>
                <div style={{ fontWeight: 600, fontSize: 14, color: active ? '#CF0A2C' : '#1E293B', marginBottom: 6, paddingLeft: 18 }}>
                  {group.name}
                  {group._projCode && <Tag color="blue" style={{ marginLeft: 6, fontSize: 10 }}>{group._projCode}</Tag>}
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <Tag color={getCategoryColor(group.module_category || '未分类')} style={{ margin: 0, fontSize: 11 }}>{group.module_category || '未分类'}</Tag>
                  <Tag style={{ margin: 0, fontSize: 11 }}>{group.projects.length} 个配置</Tag>
                  <span style={{ fontSize: 13, color: '#CF0A2C', fontWeight: 600 }}>
                    {costs.length===group.projects.length ? (minC===maxC?moduleMoney(minC):`¥${formatMoney(minC)}~${formatMoney(maxC)}`) : '含待核对价格'}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Module comparison view */}
      {activeGroup && (
        <div className="content-card" style={{ padding: '16px 20px', marginBottom: 14 }}>
          <h3 style={{ margin: '0 0 14px 0', fontSize: 16, color: '#CF0A2C' }}>{activeGroup.name} — 各配置成本对比 <Tag color={getCategoryColor(activeGroup.module_category || '未分类')}>{activeGroup.module_category || '未分类'}</Tag></h3>
          {/* 项目成本对比表：始终显示全量项目，勾选列控制参与器件级对比的项目 */}
          <DataTable tableId="mod_group_compare"
            dataSource={activeGroup.projects}
            rowKey="module_id"
            size="small"
            pagination={false}
            columns={[
              {
                title: '对比', key: 'cmp', width: 56, align: 'center' as const,
                render: (_: any, r: any) => (
                  <Checkbox
                    checked={cmpProjFilter.includes(r.configuration_key)}
                    onChange={e => {
                      const checked = e.target.checked;
                      setCmpProjFilter(prev =>
                        checked
                          ? [...prev, r.configuration_key]
                          : prev.filter(id => id !== r.configuration_key)
                      );
                    }}
                  />
                ),
              },
              { title: '项目代号', dataIndex: 'project_code', width: 100, render: (v: string) => <b>{v}</b> },
              { title: '配置', key: 'configuration', width: 160, render:(_:any,r:any)=>configurationLabel(r) },
              {title:'模块差异',dataIndex:'status',width:100,render:(v:string)=><Tag color={v==='unchanged'?undefined:v==='removed'?'red':'blue'}>{moduleStates[v]}</Tag>},
              {title:'较基础',dataIndex:'delta',width:110,align:'right' as const,render:(v:number|null)=>v==null?'待核对':`${v>0?'+':''}${moduleMoney(v)}`},
              { title: '分类', dataIndex: 'module_category', width: 95, render: (v: string) => <Tag color={getCategoryColor(v || '未分类')}>{v || '未分类'}</Tag> },
              { title: '类型', dataIndex: 'project_type', width: 75, render: (v: string) => <Tag color={v === '已完成' ? 'green' : 'blue'}>{v}</Tag> },
              { title: '模块成本', dataIndex: 'cost', width: 130, align: 'right' as const, render: (v: number) => (
                <b style={{ color: '#CF0A2C', fontSize: 15 }}>{moduleMoney(v)}</b>
              ) },
              { title: '器件数', dataIndex: 'count', width: 70, align: 'center' as const },
              {
                title: '操作', width: 120,
                render: (_: any, r: any) => (
                  <Space size={0} wrap>
                    <Button type="link" size="small" aria-label={`查看 ${r.sku_code || '基础配置'} ${r.module_name} 模块`} icon={<EyeOutlined />}
                      onClick={() => expandProject(r)}
                      style={{ color: expandedConfiguration?.module_id === r.module_id ? '#CF0A2C' : undefined }}>
                      查看
                    </Button>
                    <Button type="link" size="small" aria-label={`打开 ${r.sku_code || '基础配置'} BOM`} icon={<EyeOutlined />} onClick={() => openProjectBOM(r.project_id,r.sku_id)}>打开 BOM</Button>
                  </Space>
                ),
              },
            ]}
          />
          {/* 器件级对比：同一模块在不同项目的器件明细并排对比（单价/数量/小计，绿色=该项目该器件最低价） */}
          {/* 参与对比的项目 = 上方表格勾选列勾中的（默认不勾不对比，点哪个比哪个） */}
          {cmpProjects.length >= 1 && (() => {
            const identity=(i:any)=>JSON.stringify([i.part_name || '',i.part_model || '',i.part_specs || '',i.unit || '']);
            const itemKeys=new Set<string>();cmpProjects.forEach((p:any)=>p.items.forEach((i:any)=>itemKeys.add(identity(i))));
            const rows=[...itemKeys].map(key=>{
              const [name,model,specs]=JSON.parse(key),cells:Record<string,any>={};
              for(const p of cmpProjects){const matches=p.items.filter((i:any)=>identity(i)===key);if(!matches.length){cells[p.configuration_key]=null;continue;}
                const costing=sumBomCostStrict(matches),prices=[...new Set(matches.map((i:any)=>i.part_cost))];
                cells[p.configuration_key]={cost:prices.length===1?prices[0]:null,qty:matches.some((i:any)=>i.quantity==null)?null:matches.reduce((sum:number,i:any)=>sum+Number(i.quantity),0),sub:costing.missing.length?null:costing.total,count:matches.length};
              }
              return {name,model,specs,key,cells};
            });
            const itemCmpCols: any[] = [
              { title: '器件', dataIndex: 'name', width: 140, ellipsis: true, render: (v: string) => <b style={{ fontSize: 12 }}>{v}</b> },
              { title: '型号', dataIndex: 'model', width: 110, ellipsis: true },
              {title:'规格',dataIndex:'specs',width:110,ellipsis:true},
            ];
            cmpProjects.forEach((p: any) => {
              itemCmpCols.push({
                title: `${p.project_code} · ${configurationLabel(p)}`, dataIndex: p.configuration_key, width: 130, align: 'center' as const,
                render: (_: any, r: any) => {
                  const c = r.cells[p.configuration_key];
                  if (!c) return <span style={{ color: '#CBD5E1' }}>—</span>;
                  return (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, lineHeight: 1.35 }}>
                      <span style={{ fontSize: 11, color: '#64748B', fontVariantNumeric: 'tabular-nums' }}>{c.sub==null?'待核对':c.cost==null?'多个单价':moduleMoney(c.cost)} × {c.qty ?? '待核对'}{c.count>1?`（${c.count} 行）`:''}</span>
                      <span style={{ color: '#1E293B', fontWeight: 600, fontSize: 13 }}>
                        {moduleMoney(c.sub)}
                      </span>
                    </div>
                  );
                },
              });
            });
            // 子类分布对比图：行=子类，每项目一组条形（统一色调，深浅区分项目）
            const subByProj:Record<string,Record<string,number|null>>={};
            for(const p of cmpProjects)for(const [name,value] of groupBomCostStrict(p.items,'sub_category')){(subByProj[name] ||= {})[p.configuration_key]=value;}
            const subNames = Object.keys(subByProj).sort((a, b) => {
              const ta = Object.values(subByProj[a]).reduce<number>((s, v) => s + (v ?? 0), 0);
              const tb = Object.values(subByProj[b]).reduce<number>((s, v) => s + (v ?? 0), 0);
              return tb - ta;
            });
            // 颜色以图例为准：系列级设置颜色（图例自动匹配），图例 data 显式同色双保险
            const cmpSeriesColors = ['#5470C6', '#91CC75', '#FAC858', '#EE6666', '#73C0DE', '#3BA272', '#FC8452', '#9A60B4', '#EA7CCC'];
            const cmpBarOption = {
              tooltip: {
                ...chartTooltip('axis'),
                valueFormatter: (v: number) => `¥${Number(v).toFixed(4)}`,
              },
              legend: {
                data: cmpProjects.map((p: any, idx: number) => ({ name: `${p.project_code} · ${configurationLabel(p)}`, itemStyle: { color: cmpSeriesColors[idx % cmpSeriesColors.length] } })),
                top: 0, right: 0, textStyle: { color: chartTextMuted(), fontSize: 11 },
              },
              grid: { left: 90, right: 50, top: 30, bottom: 5, containLabel: true },
              xAxis: { type: 'value', name: '¥', axisLabel: { color: chartTextMuted(), fontSize: 10.5 }, splitLine: { lineStyle: { color: 'rgba(0,0,0,0.06)' } } },
              yAxis: { type: 'category', data: subNames, axisLabel: { fontSize: 11, color: chartTextMuted() }, inverse: true, axisLine: { show: false }, axisTick: { show: false } },
              series: cmpProjects.map((p: any, idx: number) => ({
                name: `${p.project_code} · ${configurationLabel(p)}`, type: 'bar' as const, barGap: '8%',
                itemStyle: { color: barGradient(cmpSeriesColors[idx % cmpSeriesColors.length]), borderRadius: [0, 4, 4, 0] },
                data: subNames.map(k => ({
                  value: Object.hasOwn(subByProj[k],p.configuration_key) ? subByProj[k][p.configuration_key] : 0,
                })),
              })),
            };
            return (
              <div style={{ marginTop: 16, border: '1px solid #E2E8F0', borderRadius: 10, padding: '12px 14px', background: '#FAFBFC' }}>
                <div style={{ marginBottom: 8 }}><b style={{ fontSize: 13, color: '#1E3A6E' }}><EmojiIcon e="📋" /> 器件级对比（{cmpProjects.map((p: any) => `${p.project_code} · ${configurationLabel(p)}`).join(' vs ')}）</b>
                  <span style={{ fontSize: 11, color: '#94A3B8', marginLeft: 8 }}>上方表格勾选列选择参与对比的项目（勾选 = 参与）</span>
                </div>
                {/* 子类成本分布对比图 */}
                {subNames.length > 0 && (
                  <div style={{ marginBottom: 12 }}>
                    <div style={{ textAlign: 'center', marginBottom: 4 }}><b style={{ fontSize: 12, color: '#64748B' }}>子类成本分布对比</b></div>
                    <ReactECharts echarts={echarts} option={cmpBarOption} style={{ height: Math.max(180, subNames.length * 40 + 40) }} />
                  </div>
                )}
                <DataTable tableId="mod_item_cmp" dataSource={rows} rowKey="key" size="small" pagination={false} virtual scroll={{ x: 1200, y: 520 }}
                  columns={itemCmpCols}
                />
              </div>
            );
          })()}
          {expandedPid && (
            <div style={{ marginTop: 16, border: '1px solid #E8ECF1', borderRadius: 8, padding: 14, background: '#FAFBFC' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
                <Space>
                  <b>{activeGroup.name} · {configurationLabel(expandedConfiguration)} 明细</b>
                  <Tag color="blue">{expandedItems.length} 件</Tag>
                  <Tag color="red">{moduleMoney(expTotal)}</Tag>
                  <span style={{ fontSize: 11, color: '#999' }}>
                    {projects.find(p => p.id === expandedPid)?.code} {projects.find(p => p.id === expandedPid)?.name}
                  </span>
                </Space>
                <Space wrap>
                  <Select disabled={!!expandedConfiguration?.sku_id || expTotal==null} placeholder="目标项目" value={targetPid || undefined} onChange={v => setTargetPid(v)} style={{ width: 200 }} size="small"
                    options={projects.filter(p => p.id !== expandedPid).map(p => ({ label: `[${p.code}] ${p.name}`, value: p.id }))} />
                  <Button size="small" type="primary" icon={<FileAddOutlined />} disabled={!!expandedConfiguration?.sku_id || expTotal==null} onClick={() => void createReferenceChangePackage()}>创建参考变更包</Button>
                  <Button size="small" icon={<EyeOutlined />} onClick={() => openProjectBOM(expandedPid,expandedConfiguration?.sku_id)}>打开项目 BOM</Button>
                </Space>
              </div>
              {detailError && <Alert type="error" showIcon message={detailError} />}
              {detailBusy && <p role="status">正在读取此配置模块…</p>}
              {!detailBusy && !detailError && !expandedItems.length && <p>{expandedConfiguration?.status==='removed'?'此 SKU 已移除此模块，基础配置保持原值。':'当前模块没有器件。'}</p>}
              <DataTable tableId="mod_items_detail" dataSource={expandedItems.map((row,index)=>({...row,_moduleRowKey:index}))} columns={itemCols} rowKey="_moduleRowKey" size="small" pagination={false} scroll={{ x: 850 }}
                summary={() => (<Table.Summary.Row><Table.Summary.Cell index={0} colSpan={6}><b>合计</b></Table.Summary.Cell><Table.Summary.Cell index={6} align="right"><b style={{ color: '#CF0A2C', fontSize: 14 }}>{moduleMoney(expTotal)}</b></Table.Summary.Cell><Table.Summary.Cell index={7} colSpan={2} /></Table.Summary.Row>)}
              />
              {barData.length > 0 && (
                <div style={{ maxWidth: 600, margin: '16px auto 0' }}>
                  <div style={{ textAlign: 'center', marginBottom: 6 }}><b style={{ fontSize: 13 }}><BarChartOutlined /> 子类成本分布</b></div>
                  <ReactECharts echarts={echarts} option={barOption} style={{ height: Math.max(160, barData.length * 34 + 30) }} />
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* 分类排序弹窗：调整模块分类的显示顺序 */}
      <Modal title="模块分类排序" open={catOrderModal} onCancel={() => setCatOrderModal(false)} footer={null} width={420}>
        <div style={{ marginBottom: 12, fontSize: 13, color: '#6E6A64' }}>
          上下移动调整分类顺序，模块成本基线按此顺序展示（未列出的分类排在最后）。
        </div>
        {(catOrder.length === 0 ? moduleCategories : catOrder).map((cat, idx) => (
          <div key={cat} style={{
            display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px',
            borderRadius: 8, marginBottom: 6, background: '#FAFAFA', border: '1px solid #EEE',
          }}>
            <span style={{ color: '#94A3B8', fontSize: 12, width: 24 }}>{idx + 1}</span>
            <Tag color={getCategoryColor(cat)} style={{ margin: 0 }}>{cat}</Tag>
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 4 }}>
              <Button size="small" type="text" icon={<ArrowUpOutlined />} disabled={idx === 0}
                onClick={() => {
                  const arr = [...catOrder];
                  if (arr.length === 0) arr.push(...moduleCategories);
                  [arr[idx - 1], arr[idx]] = [arr[idx], arr[idx - 1]];
                  setCatOrder(arr);
                }} />
              <Button size="small" type="text" icon={<ArrowDownOutlined />} disabled={idx === catOrder.length - 1 && catOrder.length > 0}
                onClick={() => {
                  const arr = [...catOrder];
                  if (arr.length === 0) arr.push(...moduleCategories);
                  [arr[idx], arr[idx + 1]] = [arr[idx + 1], arr[idx]];
                  setCatOrder(arr);
                }} />
            </div>
          </div>
        ))}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
          <Button size="small" onClick={async () => {
            const { saveModuleCategoryOrder } = await import('../db');
            await saveModuleCategoryOrder([]);
            setCatOrder([]);
            loadAll();
            message.success('已恢复默认顺序');
          }}>恢复默认</Button>
          <Button type="primary" size="small" onClick={async () => {
            const { saveModuleCategoryOrder } = await import('../db');
            await saveModuleCategoryOrder(catOrder);
            setCatOrderModal(false);
            loadAll();
            message.success('分类顺序已保存');
          }}>保存顺序</Button>
        </div>
      </Modal>

      {/* Category modal */}
      <Modal
        title={`设置「${categoryTarget?.name}」的分类`}
        open={categoryModal}
        confirmLoading={categorySaving}
        onOk={handleSaveCategory}
        onCancel={() => {
          if(categorySaving)return;
          setCategoryError('');
          setCategoryModal(false);
          setCategoryTarget(null);
        }}
        width={400}
      >
        {categoryError && <Alert type="error" message={categoryError} />}
        <div style={{ marginBottom: 16 }}>
          <div style={{ marginBottom: 8, color: '#64748B', fontSize: 13 }}>
            此操作将为所有同名模块设置分类
          </div>
          <AutoComplete
            value={categoryValue}
            onChange={setCategoryValue}
            placeholder="选择或输入分类"
            options={moduleCategories.map(c => ({ label: c, value: c }))}
            filterOption={(input,option)=>String(option?.value || '').includes(input.trim())}
            style={{ width: '100%' }}
          ><Input aria-label="模块分类" placeholder="选择或输入分类" /></AutoComplete>
        </div>
      </Modal>

    </div>
  );
}
import {usePageActivity} from '../pageActivity';
