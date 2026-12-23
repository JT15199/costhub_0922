import { formatMoney } from '../formatMoney';
import { Alert, message, validateForm } from '../uiFeedback';
import SupplierResourcePool, { SupplierNameInput,SupplierLocationFields } from '../components/SupplierResourcePool';
import { lazy, Suspense, useState, useEffect, useMemo } from 'react';
import { Card, Button, Input, Select, Tag, Space, Modal, Form, Tabs, Row, Col, Popconfirm, Empty, InputNumber, Radio, Upload, Spin, Checkbox } from 'antd';
import { ShopOutlined, AppstoreOutlined, UnorderedListOutlined, EditOutlined, DeleteOutlined, HistoryOutlined, HomeOutlined, BuildOutlined, ToolOutlined, CameraOutlined } from '@ant-design/icons';
import { getAllPartSuppliers, getParts, addPartSupplier, updatePartSupplier, deletePartSupplier, getSupplierPriceHistory, getProjects, getProjectSuppliers, getProjectSupplierPriceHistory, getSupplierProfiles, saveSupplierProfile, getSupplierSites, saveSupplierSite, deleteSupplierSite, getSupplierCategoryMap, getSupplierCategories } from '../db';
import { getCategoryColor } from '../constants';
import DataTable from '../components/DataTable';
import SupplierProjectPanel from '../components/SupplierProjectPanel';
import { supplierLocationFromProfile } from '../components/supplierLocation';
import type { PartSupplier, ProjectSupplier } from '../types';
import {getCurrentSupplierQuotes} from '../db/suppliers';

const ChinaSupplierMap = lazy(() => import('../components/ChinaSupplierMap'));

interface SupplierMapItem {
  supplierName: string;
  partCount: number;
  mainCategories: string[]; // 该供应商涉及的大类列表
  parts: Array<{
    partId: number;
    partName: string;
    partModel: string;
    mainCategory: string;
    subCategory: string;
    price: number;
    shareRatio: number;
    supplierId: number;
    supplierName: string;
  }>;
}

/** 供应商覆盖口径：同一份可见器件全集，只统计启用且有名称的有效关系。 */
export function summarizePartSupplierCoverage(parts: any[], relations: PartSupplier[]) {
  const partIds = new Set((parts || []).map(part => Number(part.id)).filter(Number.isFinite));
  const valid = (relations || []).filter(row => partIds.has(Number(row.part_id)) && row.is_active !== 0 && String(row.supplier_name || '').trim());
  const counts = new Map<number, number>();
  valid.forEach(row => counts.set(Number(row.part_id), (counts.get(Number(row.part_id)) || 0) + 1));
  const noSourcePartCount = (parts || []).filter(part => !counts.has(Number(part.id))).length;
  const singleSourcePartCount = (parts || []).filter(part => counts.get(Number(part.id)) === 1).length;
  return { valid, relationCount: valid.length, coveredPartCount: counts.size, noSourcePartCount, singleSourcePartCount, multiSourcePartCount: Math.max(0, counts.size - singleSourcePartCount) };
}

export default function SupplierManagement() {
  const [loading, setLoading] = useState(false);
  const [activeTab, setActiveTab] = useState('list');
  const [supplierType, setSupplierType] = useState<'part' | 'project'>('part'); // 器件供应商 or 整机供应商

  // 筛选条件
  const [mainCatFilter, setMainCatFilter] = useState('');
  const [subCatFilter, setSubCatFilter] = useState('');
  const [supplierFilter, setSupplierFilter] = useState('');
  const [searchText, setSearchText] = useState('');

  // 器件供应商数据
  const [supplierMap, setSupplierMap] = useState<SupplierMapItem[]>([]);
  // 供应商档案（含Logo）
  const [profiles, setProfiles] = useState<Record<string, any>>({});
  const [supplierSites, setSupplierSites] = useState<Record<string, any[]>>({});
  const [uploadTarget, setUploadTarget] = useState<string | null>(null);
  const [profileTarget, setProfileTarget] = useState<string | null>(null);
  const [profileSiteId, setProfileSiteId] = useState<number | null>(null);
  const [profileModalOpen, setProfileModalOpen] = useState(false);
  const [allSuppliers, setAllSuppliers] = useState<PartSupplier[]>([]);
  const [allParts, setAllParts] = useState<any[]>([]);
  const [mainCategories, setMainCategories] = useState<string[]>([]);
  const [subCategories, setSubCategories] = useState<string[]>([]);
  // 子类 → 大类 映射（用于筛选联动：选了大类后子类只显示该大类下的）
  const [subCatToMain, setSubCatToMain] = useState<Record<string, string>>({});
  // 按大类过滤后的子类选项
  const filteredSubCats = useMemo(() => {
    if (!mainCatFilter) return subCategories;
    return subCategories.filter(c => subCatToMain[c] === mainCatFilter);
  }, [mainCatFilter, subCategories, subCatToMain]);

  // 整机供应商数据
  const [projectSuppliers, setProjectSuppliers] = useState<ProjectSupplier[]>([]);
  const [currentQuotes,setCurrentQuotes]=useState<Awaited<ReturnType<typeof getCurrentSupplierQuotes>>>([]);
  const [allProjects, setAllProjects] = useState<any[]>([]);

  // 详情弹窗
  const [detailModalOpen, setDetailModalOpen] = useState(false);
  const [selectedSupplier, setSelectedSupplier] = useState<SupplierMapItem | null>(null);

  // 关系编辑
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [editingRelation, setEditingRelation] = useState<PartSupplier | null>(null);
  const [form] = Form.useForm();
  const [profileForm] = Form.useForm();

  // 价格历史
  const [priceHistoryOpen, setPriceHistoryOpen] = useState(false);
  const [priceHistory, setPriceHistory] = useState<any[]>([]);

  // 供应商品类（用户可自定义，2026-09-21）：品类字典 + 供应商↔品类映射 + 地图品类筛选 + 项目情况弹窗
  const [categoryMap, setCategoryMap] = useState<Record<string, string[]>>({});
  const [categoryDict, setCategoryDict] = useState<string[]>([]);
  const [mapCategoryFilter, setMapCategoryFilter] = useState('');
  const [overviewSupplier, setOverviewSupplier] = useState('');

  useEffect(() => {
    loadData();
  }, [supplierType]);

  // AI 数据工程联动：切回页面或资源池档案发生变化时自动刷新。
  useEffect(() => {
    const h = (e: Event) => { const d = (e as CustomEvent).detail; if (d?.page === 'supplierManagement' || d?.page==='suppliers') { loadData(); } };
    const onSuppliersChanged = () => { void loadData(); };
    window.addEventListener('app-page-active', h);
    window.addEventListener('costhub-suppliers-changed', onSuppliersChanged);
    return () => {
      window.removeEventListener('app-page-active', h);
      window.removeEventListener('costhub-suppliers-changed', onSuppliersChanged);
    };
  }, [supplierType]);

  const loadData = async () => {
    setLoading(true);
    try {
        // 加载供应商档案（Logo等）
        try {
          const profs = await getSupplierProfiles();
          const pmap: Record<string, any> = {};
          profs.forEach((p: any) => { pmap[p.supplier_name] = p; });
          setProfiles(pmap);
          const sites = await getSupplierSites();
          const smap: Record<string, any[]> = {};
          sites.forEach((site: any) => { (smap[site.supplier_name] ||= []).push(site); });
          setSupplierSites(smap);
          setCategoryMap(await getSupplierCategoryMap());
          setCategoryDict(await getSupplierCategories());
        } catch (e) { console.error('加载供应商档案失败:', e); }
      if (supplierType === 'part') {
        // 加载器件供应商数据
                const suppliers = await getAllPartSuppliers();
        
        const parts = await getParts('', '', '');
        
        setAllSuppliers(suppliers);
        setAllParts(parts);

        // 提取大类和子类（子类记录所属大类，用于筛选联动）
        const mainCats = Array.from(new Set(parts.map((p: any) => p.main_category).filter(Boolean)));
        const subCatMap: Record<string, string> = {}; // 子类 → 大类
        parts.forEach((p: any) => {
          if (p.sub_category && p.main_category) {
            if (!subCatMap[p.sub_category]) subCatMap[p.sub_category] = p.main_category;
          }
        });
        setSubCatToMain(subCatMap);
        const subCats = Array.from(new Set(parts.map((p: any) => p.sub_category).filter(Boolean)));
        setMainCategories(mainCats);
        setSubCategories(subCats);

        // 构建供应商地图
        buildSupplierMap(suppliers, parts);
      } else {
        // 加载整机供应商数据
                const projects = await getProjects();
                setAllProjects(projects);

        // 获取所有整机供应商
        const allProjectSuppliers: ProjectSupplier[] = [];
        for (const project of projects) {
          const suppliers = await getProjectSuppliers(project.id!);
          allProjectSuppliers.push(...suppliers);
        }
                setProjectSuppliers(allProjectSuppliers);
                setCurrentQuotes(await getCurrentSupplierQuotes());
      }
    } catch (e) {
      console.error('Error loading supplier data:', e);
      message.error(`加载数据失败: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setLoading(false);
    }
  };

  const buildSupplierMap = (suppliers: PartSupplier[], parts: any[]) => {
    const map: Record<string, SupplierMapItem> = {};

    suppliers.forEach(s => {
      const supplierName = String(s.supplier_name || '').trim();
      if (s.is_active === 0 || !supplierName) return;
      const part = parts.find(p => p.id === s.part_id);
      if (!part) return;

      if (!map[supplierName]) {
        map[supplierName] = {
          supplierName,
          partCount: 0,
          mainCategories: [],
          parts: []
        };
      }

      map[supplierName].partCount++;

      // 记录涉及的大类（去重）
      if (!map[supplierName].mainCategories.includes(part.main_category)) {
        map[supplierName].mainCategories.push(part.main_category);
      }

      map[supplierName].parts.push({
        partId: part.id,
        partName: part.name,
        partModel: part.model || '',
        mainCategory: part.main_category,
        subCategory: part.sub_category || '',
        price: s.price || 0,
        shareRatio: s.share_ratio || 0,
        supplierId: s.id!,
        supplierName
      });
    });

    setSupplierMap(Object.values(map));
  };

  // 筛选后的数据
  const filteredSupplierMap = supplierMap.map(supplier => {
    const filteredParts = supplier.parts.filter(part => {
      if (mainCatFilter && part.mainCategory !== mainCatFilter) return false;
      if (subCatFilter && part.subCategory !== subCatFilter) return false;
      if (searchText && !part.partName.toLowerCase().includes(searchText.toLowerCase())) return false;
      return true;
    });

    return { ...supplier, parts: filteredParts, partCount: filteredParts.length };
  }).filter(supplier => {
    if (supplierFilter && supplier.supplierName !== supplierFilter) return false;
    if (supplier.partCount === 0) return false;
    return true;
  });

  // 供应商品类筛选：与"器件大类"筛选相互独立，只看供应商资料里标注的品类。
  const categoryMatchedSupplierMap = filteredSupplierMap.filter(supplier => !mapCategoryFilter || (categoryMap[supplier.supplierName] || []).includes(mapCategoryFilter));

  // 查看供应商详情
  const showSupplierDetail = (supplier: SupplierMapItem) => {
    setOverviewSupplier('');
    setSelectedSupplier(supplier);
    setDetailModalOpen(true);
  };

  /** 地图/资源池点击供应商：直接看它的供应项目情况（器件与整机两种视图共用）。 */
  const showSupplierOverview = (supplierName: string) => {
    const supplier = supplierType === 'part' ? filteredSupplierMap.find(item => item.supplierName === supplierName) : undefined;
    if (supplier) { showSupplierDetail(supplier); return; }
    setSelectedSupplier(null);
    setOverviewSupplier(supplierName);
    setDetailModalOpen(true);
  };

  const openProfileModal = (supplierName: string, siteId?: number) => {
    const profile = profiles[supplierName] || {};
    const sites = supplierSites[supplierName] || [];
    const site = sites.find(item => Number(item.id) === Number(siteId)) || sites.find(item => Number(item.is_primary) === 1) || sites[0];
    setProfileTarget(supplierName);
    setProfileSiteId(site?.id || null);
    profileForm.setFieldsValue({
      site_name: site?.site_name || '总部 / 主厂',
      address: site?.address || profile.address || '',
      province: site?.province || profile.province || '',
      city: site?.city || profile.city || '',
      longitude: site?.longitude || profile.longitude || undefined,
      latitude: site?.latitude || profile.latitude || undefined,
      contact: site?.contact || profile.contact || '',
      phone: site?.phone || profile.phone || '',
      is_primary: site ? Number(site.is_primary) === 1 : true,
    });
    setProfileModalOpen(true);
  };

  const addSupplierSiteForm = () => {
    if (!profileTarget) return;
    setProfileSiteId(null);
    profileForm.resetFields();
    profileForm.setFieldsValue({ site_name: '新厂家', is_primary: false });
  };

  const saveProfileLocation = async () => {
    if (!profileTarget) return;
    try {
      const values = await validateForm(profileForm); if (!values) return;
      await saveSupplierSite({ supplier_name: profileTarget, id: profileSiteId || undefined, ...values });
      message.success(profileSiteId ? '厂家地址已更新' : '厂家地址已新增');
      setProfileModalOpen(false);
      await loadData();
    } catch (e: any) {
      if (e?.errorFields) return;
      message.error(e?.message || '保存供应商位置失败');
    }
  };

  // 打开编辑弹窗
  const openEditModal = (relation?: PartSupplier) => {
    if (relation) {
      setEditingRelation(relation);
      form.setFieldsValue({
        part_id: relation.part_id,
        supplier_name: relation.supplier_name,
        price: relation.price,
        share_ratio: relation.share_ratio,
        is_active: relation.is_active
      });
    } else {
      setEditingRelation(null);
      form.resetFields();
    }
    setEditModalOpen(true);
  };

  // 保存供应商关系
  const saveRelation = async () => {
    try {
      const values = await validateForm(form); if (!values) return;

      if (editingRelation) {
        // 更新
        await updatePartSupplier({ ...values, id: editingRelation.id });
        message.success('已更新');
      } else {
        // 新增
        await addPartSupplier(values);
        message.success('已添加');
      }

      setEditModalOpen(false);
      loadData();
    } catch (e: any) {
      console.error(e);
      message.error(e.message || '保存失败');
    }
  };

  // 删除供应商关系
  const deleteRelation = async (id: number) => {
    try {
      await deletePartSupplier(id);
      message.success('已删除');
      loadData();
    } catch (e) {
      console.error(e);
      message.error('删除失败');
    }
  };

  // 查看价格历史
  const showPriceHistory = async (partId: number, supplierName: string) => {
    try {
      const history = await getSupplierPriceHistory(partId, supplierName);
      setPriceHistory(history);
      setPriceHistoryOpen(true);
    } catch (e) {
      console.error(e);
      message.error('加载价格历史失败');
    }
  };

  // 查看整机供应商（ODM）报价历史
  const showProjectPriceHistory = async (supplierId: number) => {
    try {
      const history = await getProjectSupplierPriceHistory(supplierId);
      setPriceHistory(history);
      setPriceHistoryOpen(true);
    } catch (e) {
      console.error(e);
      message.error('加载报价历史失败');
    }
  };

  // 详细列表表格数据
  const detailListData = allSuppliers
    .map(s => {
      const part = allParts.find(p => p.id === s.part_id);
      if (!part) return null;

      if (mainCatFilter && part.main_category !== mainCatFilter) return null;
      if (subCatFilter && part.sub_category !== subCatFilter) return null;
      if (supplierFilter && s.supplier_name !== supplierFilter) return null;
      if (searchText && !part.name.toLowerCase().includes(searchText.toLowerCase())) return null;

      return {
        id: s.id,
        partId: part.id,
        mainCategory: part.main_category,
        subCategory: part.sub_category || '-',
        partName: part.name,
        partModel: part.model || '-',
        supplierName: s.supplier_name,
        price: s.price,
        shareRatio: s.share_ratio,
        isActive: s.is_active,
        supplierId: s.id
      };
    })
    .filter(Boolean);

  // 整机供应商列表数据
  const projectSupplierListData = [...currentQuotes.filter(row=>(!supplierFilter || row.supplierName===supplierFilter) && (!searchText || `${row.projectName} ${row.projectCode} ${row.config}`.toLowerCase().includes(searchText.toLowerCase()))).map(row=>({id:`quote:${row.projectId}:${row.config}`,projectId:row.projectId,projectCategory:row.projectCategory,projectCode:row.projectCode,projectName:row.projectName,supplierName:row.supplierName,quotedPrice:row.price,config:row.config,quoteDate:row.quotedAt,isQuote:true,shareRatio:null,isActive:1,supplierId:null})),...projectSuppliers.filter(s=>!currentQuotes.some(row=>row.projectId===s.project_id && row.supplierName===s.supplier_name))
    .map(s => {
      const project = allProjects.find(p => p.id === s.project_id);
      if (!project) return null;

      if (supplierFilter && s.supplier_name !== supplierFilter) return null;
      if (searchText && !project.name.toLowerCase().includes(searchText.toLowerCase())) return null;

      return {
        id: s.id,
        projectId:s.project_id,
        config:'基础配置',quoteDate:'',isQuote:false,
        projectCategory: project.category || project.product_category || '整机',
        projectCode: project.code,
        projectName: project.name,
        supplierName: s.supplier_name,
        quotedPrice: s.quoted_price,
        shareRatio: s.share_ratio,
        isActive: s.is_active,
        supplierId: s.id
      };
    })
    .filter(Boolean)];

  const mapSuppliers = supplierType === 'part' ? categoryMatchedSupplierMap : [...new Set(projectSupplierListData.map(row => row!.supplierName))].filter(supplierName => !mapCategoryFilter || (categoryMap[supplierName] || []).includes(mapCategoryFilter)).map(supplierName => ({
    supplierName,
    partCount: new Set(projectSupplierListData.filter(row => row!.supplierName === supplierName).map(row => row!.projectId)).size,
  }));
  const supplierMapPoints = useMemo(() => {
    const base = mapSuppliers.map(supplier => ({
      supplierName: supplier.supplierName,
      partCount: supplier.partCount,
      location: supplierLocationFromProfile(profiles[supplier.supplierName]),
    })).flatMap((point: any) => {
      const sites = supplierSites[point.supplierName] || [];
      if (sites.length === 0) return [{ ...point, id: `profile-${point.supplierName}`, siteName: '主厂 / 档案地址', address: profiles[point.supplierName]?.address || '' }];
      return sites.map(site => ({
        ...point,
        id: `site-${site.id}`,
        siteId: Number(site.id),
        siteName: site.site_name || '未命名厂家',
        address: site.address || '',
        location: supplierLocationFromProfile(site),
      }));
    });
    const seen = new Set(base.map((point: any) => point.supplierName));
    const poolOnly = Object.values(profiles)
      .filter((profile: any) => profile?.supplier_name && !seen.has(profile.supplier_name))
      .map((profile: any) => ({
        supplierName: profile.supplier_name,
        partCount: 0,
        location: supplierLocationFromProfile(profile),
        id: `profile-${profile.supplier_name}`,
        siteName: '资源池档案',
        address: profile.address || '',
      }));
    return [...base, ...poolOnly];
  }, [mapSuppliers, profiles, supplierSites]);

  return (
    <div style={{ padding: 20 }}>
      <div style={{ marginBottom: 20, display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <h2 style={{ margin: 0 }}><HomeOutlined /> 供应商管理</h2><Button onClick={() => setActiveTab('resources')}>维护供应商资源池</Button>
        <Radio.Group value={supplierType} onChange={e => setSupplierType(e.target.value)} buttonStyle="solid">
          <Radio.Button value="part"><ToolOutlined /> 器件供应商</Radio.Button>
          <Radio.Button value="project"><BuildOutlined /> 整机供应商（ODM）</Radio.Button>
        </Radio.Group>
      </div>

      {/* ODM 说明条（整机供应商视图下显示） */}
      {supplierType === 'project' && (
        <Card size="small" style={{ marginBottom: 16, background: '#F0F9FF', borderColor: '#BAE6FD' }}>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, fontSize: 12.5, color: '#334155', lineHeight: 1.7 }}>
            <BuildOutlined style={{ color: '#0369A1', fontSize: 16, marginTop: 2 }} />
            <div>
              <b style={{ color: '#0C4A6E' }}>整机供应商（ODM）</b>：指承接整机生产制造的 ODM 工厂，可能提供<b>部分物料或全部物料</b>（含整机 BOM、结构件、组装等）。
              <div style={{ marginTop: 2 }}>
                在项目中导入报价并选择供应商后，招标报价按配置自动同步到这里；摸底及历轮原稿见供应商资料里的「供应与报价」。份额可按需维护。
              </div>
            </div>
          </div>
        </Card>
      )}

      {supplierType === 'part' ? (
        <>
          {/* 器件供应商筛选区 */}
          <Card size="small" style={{ marginBottom: 20 }}>
            <Space wrap>
              <Select
                placeholder="大类"
                style={{ width: 120 }}
                allowClear
                value={mainCatFilter || undefined}
                onChange={v => {
                  setMainCatFilter(v || '');
                  // 切换大类时清空子类筛选，避免无效组合
                  if (v !== mainCatFilter) setSubCatFilter('');
                }}
              >
                {mainCategories.map(c => (
                  <Select.Option key={c} value={c}>{c}</Select.Option>
                ))}
              </Select>
              <Select
                placeholder="子类"
                style={{ width: 120 }}
                allowClear
                value={subCatFilter || undefined}
                onChange={v => setSubCatFilter(v || '')}
              >
                {filteredSubCats.map(c => (
                  <Select.Option key={c} value={c}>{c}</Select.Option>
                ))}
              </Select>
              <Select
                placeholder="供应商"
                style={{ width: 150 }}
                allowClear
                showSearch
                value={supplierFilter || undefined}
                onChange={v => setSupplierFilter(v || '')}
              >
                {Array.from(new Set(allSuppliers.map(s => s.supplier_name))).map(name => (
                  <Select.Option key={name} value={name}>{name}</Select.Option>
                ))}
              </Select>
              <Input
                placeholder="搜索器件名称"
                style={{ width: 200 }}
                allowClear
                value={searchText}
                onChange={e => setSearchText(e.target.value)}
              />
            </Space>
          </Card>
        </>
      ) : (
        <>
          {/* 整机供应商筛选区 */}
          <Card size="small" style={{ marginBottom: 20 }}>
            <Space wrap>
              <Select
                placeholder="供应商"
                style={{ width: 150 }}
                allowClear
                showSearch
                value={supplierFilter || undefined}
                onChange={v => setSupplierFilter(v || '')}
              >
                {Array.from(new Set([...projectSuppliers.map(s => s.supplier_name),...currentQuotes.map(row=>row.supplierName)])).map(name => (
                  <Select.Option key={name} value={name}>{name}</Select.Option>
                ))}
              </Select>
              <Input
                placeholder="搜索项目名称"
                style={{ width: 200 }}
                allowClear
                value={searchText}
                onChange={e => setSearchText(e.target.value)}
              />
              {supplierType === 'project' && (
                <span style={{ fontSize: 12, color: '#94A3B8' }}>
                  ODM 供应商在「项目管理」中添加后自动出现在这里
                </span>
              )}
            </Space>
          </Card>
        </>
      )}

      {/* 标签页 */}
      <p style={{ color: 'var(--color-text-secondary)' }}>只维护关键物料或整机供应关系即可，未录入供应商的物料不视为缺失。这里查看品类、供应商、供应内容和报价。</p>
      <Tabs
        activeKey={activeTab}
        onChange={setActiveTab}
        items={[
          { key: 'resources', label: '供应商资源池', children: <SupplierResourcePool /> },
          {
            key: 'map',
            label: <span><AppstoreOutlined /> 供应商地图</span>,
            children: supplierType === 'part' ? (
              <div>
                <Card size="small" style={{ marginBottom: 12, background: '#F8FAFC' }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                    <span style={{ color: '#475569', fontSize: 12 }}>一个供应商可维护多个厂家/基地；地图按厂家地址分别落点，供应商名称仍合并统计。点击圆点可查看该供应商的供应项目情况。</span>
                    <Space wrap>
                      {categoryMatchedSupplierMap.slice(0, 6).map(item => <Button key={item.supplierName} type="link" size="small" onClick={() => showSupplierOverview(item.supplierName)}>{item.supplierName} · 供应项目</Button>)}
                    </Space>
                  </div>
                </Card>
                <Card size="small" style={{ marginBottom: 12 }} styles={{ body: { padding: '8px 12px' } }}>
                  <div className="sup-cat-filter">
                    <span className="sup-cat-filter-label">按供应品类看地图</span>
                    <Space wrap size={6}>
                      <Tag.CheckableTag checked={!mapCategoryFilter} onChange={() => setMapCategoryFilter('')}>全部</Tag.CheckableTag>
                      {categoryDict.map(category => <Tag.CheckableTag key={category} checked={mapCategoryFilter === category} onChange={checked => setMapCategoryFilter(checked ? category : '')}>{category}</Tag.CheckableTag>)}
                    </Space>
                    <span className="sup-cat-filter-hint">
                      {mapCategoryFilter
                        ? `当前只看「${mapCategoryFilter}」品类的 ${categoryMatchedSupplierMap.length} 家供应商`
                        : `共 ${Object.values(categoryMap).filter(list => list.length).length} 家已标注品类（在「供应商资源池 → 编辑档案」里选择，可自己新增品类）`}
                    </span>
                  </div>
                </Card>
                <Suspense fallback={<Card size="small"><Spin tip="正在加载供应商地图…" /></Card>}>
                  <ChinaSupplierMap
                    suppliers={supplierMapPoints}
                    selectedSupplier={selectedSupplier?.supplierName}
                    onSelect={name => showSupplierOverview(name)}
                    onEditLocation={openProfileModal}
                  />
                </Suspense>
                {categoryMatchedSupplierMap.length === 0 ? (
                  <Empty description={mapCategoryFilter ? `暂无「${mapCategoryFilter}」品类的供应商` : '暂无数据'} />
                ) : (
                  (() => {
                    // 按大类分组供应商
                    const groupedByCategory: Record<string, SupplierMapItem[]> = {};

                    categoryMatchedSupplierMap.forEach(supplier => {
                      // 找出该供应商主要供应的大类（器件数量最多的大类）
                      const categoryCounts: Record<string, number> = {};
                      supplier.parts.forEach(part => {
                        categoryCounts[part.mainCategory] = (categoryCounts[part.mainCategory] || 0) + 1;
                      });

                      const mainCategory = Object.entries(categoryCounts)
                        .sort((a, b) => b[1] - a[1])[0]?.[0] || '其他';

                      if (!groupedByCategory[mainCategory]) {
                        groupedByCategory[mainCategory] = [];
                      }
                      groupedByCategory[mainCategory].push(supplier);
                    });

                    return (
                      <div>
                        {Object.entries(groupedByCategory).map(([category, suppliers]) => {
                          const categoryColor = getCategoryColor(category);
                          const lightBg = categoryColor + '15'; // 添加透明度

                          return (
                            <div key={category} style={{ marginBottom: 24 }}>
                              <div style={{
                                marginBottom: 12,
                                padding: '8px 12px',
                                background: lightBg,
                                borderLeft: `4px solid ${categoryColor}`,
                                borderRadius: 4,
                                display: 'flex',
                                alignItems: 'center',
                                gap: 8
                              }}>
                                <Tag color={categoryColor} style={{ margin: 0 }}>{category}</Tag>
                                <span style={{ fontSize: 13, color: '#666' }}>
                                  {suppliers.length} 个供应商
                                </span>
                              </div>

                              <Row gutter={[16, 16]}>
                                {suppliers.map(supplier => (
                                  <Col key={supplier.supplierName} xs={24} sm={12} md={8} lg={6}>
                                    <Card
                                      hoverable
                                      size="small"
                                      style={{
                                        height: '100%',
                                        background: lightBg,
                                        borderColor: categoryColor + '40'
                                      }}
                                      onClick={() => showSupplierDetail(supplier)}
                                    >
                                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                                        {/* 供应商Logo（有档案显示图片，无档案显示首字母） */}
                                        <div style={{
                                          width: 36, height: 36, borderRadius: 8, flexShrink: 0,
                                          display: 'flex', alignItems: 'center', justifyContent: 'center',
                                          background: '#fff', border: '1px solid #eee', overflow: 'hidden',
                                          fontSize: 14, fontWeight: 600, color: getCategoryColor(supplier.mainCategories[0] || '其他'),
                                        }}
                                          onClick={(e) => { e.stopPropagation(); setUploadTarget(supplier.supplierName); }}
                                        >
                                          {profiles[supplier.supplierName]?.logo
                                            ? <img src={profiles[supplier.supplierName].logo} alt="logo" style={{ width: '100%', height: '100%', objectFit: 'contain', padding: 3 }} />
                                            : <CameraOutlined style={{ fontSize: 16, color: '#bbb' }} />}
                                        </div>
                                        <div style={{ fontSize: 14, fontWeight: 600, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                          <ShopOutlined style={{ marginRight: 4 }} />{supplier.supplierName}
                                        </div>
                                      </div>
                                      <div style={{ marginTop: 10, fontSize: 11, color: '#888' }}>
                                        <div style={{ marginBottom: 4, color: '#0369A1' }}>
                                          厂家地点：{supplierSites[supplier.supplierName]?.length || (profiles[supplier.supplierName] ? 1 : 0)} 个 · <Button type="link" size="small" onClick={(e) => { e.stopPropagation(); openProfileModal(supplier.supplierName); }} style={{ padding: 0, height: 'auto', fontSize: 11 }}>维护地址</Button>
                                        </div>
                                        {(categoryMap[supplier.supplierName] || []).length > 0 && (
                                          <div style={{ marginBottom: 4 }}>
                                            {(categoryMap[supplier.supplierName] || []).map(category => <Tag key={category} color="blue" style={{ marginInlineEnd: 4 }}>{category}</Tag>)}
                                          </div>
                                        )}
                                        {supplier.mainCategories.length > 1 && (
                                          <div style={{ marginBottom: 4 }}>
                                            涉及 {supplier.mainCategories.length} 个大类
                                          </div>
                                        )}
                                        点击查看供应项目
                                      </div>
                                    </Card>
                                  </Col>
                                ))}
                              </Row>
                            </div>
                          );
                        })}
                      </div>
                    );
                  })()
                )}
              </div>
            ) : (
              <div>
                <Suspense fallback={<Spin tip="正在加载供应商地图…" />}>
                  <ChinaSupplierMap suppliers={supplierMapPoints} countLabel="项目" onSelect={name => showSupplierOverview(name)} onEditLocation={openProfileModal} />
                </Suspense>
                {(() => {
                  // 整机供应商：按供应商分组
                  const groupedBySupplier: Record<string, Array<{id:string|number;config:string;projectCode: string; projectName: string; quotedPrice: number; shareRatio: number|null; isActive: number; supplierId: number|null }>> = {};

                  projectSupplierListData.forEach((item: any) => {
                    if (!groupedBySupplier[item.supplierName]) {
                      groupedBySupplier[item.supplierName] = [];
                    }
                    groupedBySupplier[item.supplierName].push({
                      id:item.id,config:item.config,
                      projectCode: item.projectCode,
                      projectName: item.projectName,
                      quotedPrice: item.quotedPrice,
                      shareRatio: item.shareRatio,
                      isActive: item.isActive,
                      supplierId: item.supplierId
                    });
                  });

                  return Object.keys(groupedBySupplier).length === 0 ? (
                    <Empty description="暂无整机供应商数据 — 请到「项目管理」的项目详情中添加工厂整机报价" />
                  ) : (
                    <Row gutter={[16, 16]}>
                      {Object.entries(groupedBySupplier).map(([supplierName, projects]) => {

                        return (
                          <Col key={supplierName} xs={24} sm={12} md={8} lg={6}>
                            <Card
                              hoverable
                              size="small"
                              style={{ height: '100%' }}
                            >
                              <strong><BuildOutlined /> {supplierName} <Tag color="blue">ODM</Tag></strong>
                              <div style={{ marginTop: 10 }}>{projects.map(p => <div key={p.id}>{p.projectCode} · {p.config} · ¥{formatMoney(p.quotedPrice)}</div>)}</div>
                              <div style={{ marginTop: 8, fontSize: 11, color: '#888' }}>
                                承接项目：{[...new Set(projects.map(p => p.projectCode))].join(', ')}
                                <Button type="link" size="small" onClick={() => openProfileModal(supplierName)}>厂家地址</Button>
                              </div>
                              <div style={{ marginTop: 8, fontSize: 11, color: '#0369A1' }}>
                                <BuildOutlined style={{ marginRight: 4 }} />ODM 提供部分或全部物料，报价/份额在项目详情中管理
                              </div>
                            </Card>
                          </Col>
                        );
                      })}
                    </Row>
                  );
                })()}
              </div>
            )
          },
          {
            key: 'list',
            label: <span><UnorderedListOutlined /> 供应与报价</span>,
            children: supplierType === 'part' ? (
              <div className="supplier-detail-list">
                <DataTable tableId="sup_detail"
                  dataSource={detailListData}
                  rowKey="id"
                  size="small"
                  loading={loading}
                  pagination={{ pageSize: 8, showSizeChanger: false, hideOnSinglePage: true }}
                  columns={[
                  { title: '大类', dataIndex: 'mainCategory', width: 100, render: (v: string) => <Tag color={getCategoryColor(v)}>{v}</Tag> },
                  { title: '子类', dataIndex: 'subCategory', width: 100 },
                  { title: '器件名称', dataIndex: 'partName', ellipsis: true },
                  { title: '型号', dataIndex: 'partModel', width: 120, ellipsis: true },
                  { title: '供应商', dataIndex: 'supplierName', width: 120 },
                  { title: '供应品类', width: 140, render: (_: unknown, row: any) => (categoryMap[row.supplierName] || []).join('、') || '未标注（可选）' },
                  { title: '价格(¥)', dataIndex: 'price', width: 100, align: 'right', render: (v: number) => <span style={{ fontFamily: 'monospace' }}>¥{formatMoney(v)}</span> },
                  { title: '份额（可选）', dataIndex: 'shareRatio', width: 100, render: (v: number) => `${v}%` },
                  { title: '状态', dataIndex: 'isActive', width: 80, render: (v: number) => v ? <Tag color="green">启用</Tag> : <Tag>停用</Tag> },
                  {
                    title: '操作',
                    width: 120,
                    render: (_: any, record: any) => (
                      <Space size="small">
                        <Button type="link" size="small" icon={<HistoryOutlined />} onClick={() => showPriceHistory(record.partId, record.supplierName)} />
                        <Button type="link" size="small" icon={<EditOutlined />} onClick={() => {
                          const relation = allSuppliers.find(s => s.id === record.id);
                          if (relation) openEditModal(relation);
                        }} />
                        <Popconfirm title="删除？" onConfirm={() => deleteRelation(record.id)}>
                          <Button type="link" size="small" danger icon={<DeleteOutlined />} />
                        </Popconfirm>
                      </Space>
                    )
                  }
                  ]}
                />
              </div>
            ) : (
              <div className="supplier-detail-list">
                <DataTable tableId="sup_odm_list"
                  dataSource={projectSupplierListData}
                  rowKey="id"
                  size="small"
                  loading={loading}
                  pagination={{ pageSize: 8, showSizeChanger: false, hideOnSinglePage: true }}
                  columns={[
                  { title: '品类', dataIndex: 'projectCategory', width: 100 },
                  { title: '项目代号', dataIndex: 'projectCode', width: 120 },
                  { title: '项目名称', dataIndex: 'projectName', ellipsis: true },
                  { title: '配置',dataIndex:'config',width:100 },
                  { title: '报价日期',dataIndex:'quoteDate',width:110,render:(value:string)=>value || '待补' },
                  { title: '供应商', dataIndex: 'supplierName', width: 150 },
                  { title: '供应品类', width: 140, render: (_: unknown, row: any) => (categoryMap[row.supplierName] || []).join('、') || row.projectCategory },
                  { title: '整机报价(¥)', dataIndex: 'quotedPrice', width: 120, align: 'right', render: (v: number) => <span style={{ fontFamily: 'monospace' }}>¥{formatMoney(v)}</span> },
                  { title: '份额（可选）', dataIndex: 'shareRatio', width: 100, render: (v: number|null) => v==null?'未设置':`${v}%` },
                  { title: '状态', dataIndex: 'isActive', width: 100, render: (v: number,row:any) => row.isQuote ? <Tag color="blue">当前招标价</Tag> : v ? <Tag color="green">启用</Tag> : <Tag>停用</Tag> },
                  {
                    title: '操作',
                    width: 80,
                    render: (_: any, record: any) => (
                      <Space size="small">
                        <Button type="link" size="small" icon={<HistoryOutlined />} onClick={() => record.isQuote?showSupplierOverview(record.supplierName):showProjectPriceHistory(record.supplierId)} />
                      </Space>
                    )
                  }
                  ]}
                />
              </div>
            )
          },
        ].filter((item): item is { key: string; label: React.ReactElement; children: React.ReactElement } => item !== null)}
      />

      {/* 供应商详情弹窗：供应项目情况（默认）+ 供货器件明细 */}
      <Modal
        title={<span><ShopOutlined /> {selectedSupplier?.supplierName || overviewSupplier}</span>}
        open={detailModalOpen}
        onCancel={() => { setDetailModalOpen(false); setOverviewSupplier(''); }}
        width={960}
        footer={null}
      >
        {(selectedSupplier || overviewSupplier) && (
          <Tabs
            size="small"
            items={[
              {
                key: 'projects',
                label: '供应项目情况',
                children: <>
                  <SupplierProjectPanel
                    supplierName={selectedSupplier?.supplierName || overviewSupplier}
                    onEditLocation={openProfileModal}
                  />
                </>,
              },
              ...(selectedSupplier ? [{
                key: 'parts',
                label: `供货器件明细（${selectedSupplier.parts.length}）`,
                children: <DataTable tableId="sup_detail_parts"
                  dataSource={selectedSupplier.parts}
                  rowKey="supplierId"
                  size="small"
                  pagination={false}
                  columns={[
                    { title: '大类', dataIndex: 'mainCategory', width: 100, render: (v: string) => <Tag color={getCategoryColor(v)}>{v}</Tag> },
                    { title: '子类', dataIndex: 'subCategory', width: 100 },
                    { title: '器件名称', dataIndex: 'partName', ellipsis: true },
                    { title: '型号', dataIndex: 'partModel', width: 120, ellipsis: true },
                    { title: '价格(¥)', dataIndex: 'price', width: 100, align: 'right' as const, render: (v: number) => <span style={{ fontFamily: 'monospace' }}>¥{formatMoney(v)}</span> },
                    { title: '份额（可选）', dataIndex: 'shareRatio', width: 100, render: (v: number) => `${v}%` },
                    {
                      title: '操作',
                      width: 80,
                      render: (_: any, record: any) => (
                        <Button type="link" size="small" icon={<HistoryOutlined />} onClick={() => showPriceHistory(record.partId, record.supplierName)} />
                      )
                    }
                  ]}
                />,
              }] : []),
            ]}
          />
        )}
      </Modal>

      {/* 编辑关系弹窗 */}
      <Modal
        title={editingRelation ? '编辑供应商关系' : '添加供应商关系'}
        open={editModalOpen}
        onOk={saveRelation}
        onCancel={() => setEditModalOpen(false)}
      >
        <Form form={form} layout="vertical">
          <Form.Item label="器件" name="part_id" rules={[{ required: true, message: '请选择器件' }]}>
            <Select
              showSearch
              placeholder="选择器件"
              optionFilterProp="children"
            >
              {allParts.map(p => (
                <Select.Option key={p.id} value={p.id}>
                  {p.name} {p.model ? `(${p.model})` : ''}
                </Select.Option>
              ))}
            </Select>
          </Form.Item>
          <Form.Item label="供应商名称" name="supplier_name" rules={[{ required: true, message: '请输入供应商名称' }]}>
            <SupplierNameInput />
          </Form.Item>
          <Form.Item label="报价(¥)" name="price" rules={[{ required: true, message: '请输入报价' }]}>
            <InputNumber min={0} precision={2} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item label="份额(%)" name="share_ratio" rules={[{ required: true, message: '请输入份额' }]}>
            <InputNumber min={0} max={100} precision={0} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item label="状态" name="is_active" initialValue={1}>
            <Select>
              <Select.Option value={1}>启用</Select.Option>
              <Select.Option value={0}>停用</Select.Option>
            </Select>
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        title={`维护供应商厂家地址 - ${profileTarget || ''}`}
        open={profileModalOpen}
        onOk={saveProfileLocation}
        onCancel={() => setProfileModalOpen(false)}
        okText="保存位置"
      >
        <div style={{ display: 'flex', gap: 8, marginBottom: 14, alignItems: 'center' }}>
          <Select
            style={{ flex: 1 }}
            value={profileSiteId || undefined}
            aria-label="选择厂家地址"
            placeholder="选择已有厂家"
            allowClear
            options={(supplierSites[profileTarget || ''] || []).map(site => ({ label: `${site.site_name}${site.city ? ` · ${site.city}` : ''}`, value: site.id }))}
            onChange={siteId => profileTarget && openProfileModal(profileTarget, siteId)}
          />
          <Button onClick={addSupplierSiteForm}>新增厂家</Button>
          {profileSiteId && <Popconfirm title="删除这个厂家地址？" onConfirm={async () => { await deleteSupplierSite(profileSiteId); message.success('厂家地址已删除'); setProfileModalOpen(false); await loadData(); }}>
            <Button danger>删除</Button>
          </Popconfirm>}
        </div>
        <Alert
          type="info"
          showIcon
          message="一个供应商可以维护多个厂家；地址用于识别工厂，地图落点仍建议填写准确经纬度。"
          style={{ marginBottom: 16 }}
        />
        <Form form={profileForm} layout="vertical">
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <Form.Item label="厂家名称" name="site_name" rules={[{ required: true, message: '请输入厂家名称' }]}>
              <Input placeholder="例如：深圳总部 / 东莞注塑厂" />
            </Form.Item>
            <Form.Item label="厂家地址" name="address" rules={[{ required: true, message: '请输入厂家地址' }]}>
              <Input placeholder="例如：广东省东莞市松山湖某工业园" />
            </Form.Item>
            <SupplierLocationFields form={profileForm} provinceLabel="省 / 区域" />
            <Form.Item label="经度" name="longitude">
              <InputNumber min={73} max={136} precision={6} style={{ width: '100%' }} placeholder="例如：114.0579" />
            </Form.Item>
            <Form.Item label="纬度" name="latitude">
              <InputNumber min={3} max={54} precision={6} style={{ width: '100%' }} placeholder="例如：22.5431" />
            </Form.Item>
            <Form.Item label="联系人" name="contact">
              <Input placeholder="厂家联系人" />
            </Form.Item>
            <Form.Item label="联系电话" name="phone">
              <Input placeholder="厂家联系电话" />
            </Form.Item>
          </div>
          <Form.Item name="is_primary" valuePropName="checked" style={{ marginBottom: 8 }}>
            <Checkbox>设为该供应商主厂</Checkbox>
          </Form.Item>
          <div style={{ color: 'var(--color-text-secondary)', fontSize: 12 }}>经纬度可从厂家官网地址、地图工具或企业档案中确认；不要凭估计填写。未填经纬度时，仅“华东/华南/华北/西南”支持区域中心定位；其他地址会列为待定位。</div>
        </Form>
      </Modal>

      {/* 价格历史弹窗 */}
      <Modal
        title="价格历史"
        open={priceHistoryOpen}
        onCancel={() => setPriceHistoryOpen(false)}
        footer={null}
        width={800}
      >
        <DataTable tableId="sup_price_hist"
          dataSource={priceHistory}
          rowKey="id"
          size="small"
          pagination={false}
          scroll={{ x: 800 }}
          columns={[
            { title: '变更时间', dataIndex: 'changed_at', width: 150 },
            { title: '旧价格', dataIndex: 'old_price', width: 100, render: (v: number) => `¥${formatMoney(v)}` },
            { title: '新价格', dataIndex: 'new_price', width: 100, render: (v: number) => `¥${formatMoney(v)}` },
            {
              title: '变动',
              width: 120,
              render: (_: any, record: any) => {
                const diff = record.new_price - record.old_price;
                const percent = ((diff / record.old_price) * 100).toFixed(1);
                return (
                  <span style={{ color: diff > 0 ? '#f5222d' : '#52c41a' }}>
                    {diff > 0 ? '↑' : '↓'} {formatMoney(Math.abs(diff))} ({percent}%)
                  </span>
                );
              }
            },
            { title: '变更原因', dataIndex: 'change_reason', ellipsis: true }
          ]}
        />
      </Modal>

      {/* 供应商Logo上传弹窗 */}
      <Modal
        title={`上传 Logo - ${uploadTarget || ''}`}
        open={!!uploadTarget}
        onCancel={() => setUploadTarget(null)}
        footer={null}
        width={420}
      >
        <Upload
          accept="image/png,image/jpeg,image/svg+xml"
          showUploadList={false}
          beforeUpload={(file) => {
            // 限制2MB以内
            if (file.size > 2 * 1024 * 1024) { message.warning('图片请小于2MB'); return false; }
            const reader = new FileReader();
            reader.onload = async (e) => {
              const base64 = String(e.target?.result || '');
              if (uploadTarget) {
                try {
                  await saveSupplierProfile({ supplier_name: uploadTarget, logo: base64 });
                  // 刷新档案
                  const profs = await getSupplierProfiles();
                  const pmap: Record<string, any> = {};
                  profs.forEach((p: any) => { pmap[p.supplier_name] = p; });
                  setProfiles(pmap);
                  message.success('Logo 已上传');
                } catch (err: any) { message.error(`上传失败：${err?.message || err}`); }
              }
            };
            reader.readAsDataURL(file);
            return false;
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, padding: '20px 0', border: '1px dashed #d9d9d9', borderRadius: 8, cursor: 'pointer' }}>
            <CameraOutlined style={{ fontSize: 36, color: '#999' }} />
            <div style={{ fontSize: 13, color: '#666' }}>点击选择图片（PNG/JPG/SVG，小于2MB）</div>
            {uploadTarget && profiles[uploadTarget]?.logo && (
              <img src={profiles[uploadTarget].logo} alt="logo" style={{ width: 60, height: 60, objectFit: 'contain' }} />
            )}
          </div>
        </Upload>
        {uploadTarget && profiles[uploadTarget]?.logo && (
          <div style={{ textAlign: 'center', marginTop: 8 }}>
            <Button size="small" danger onClick={async () => {
              if (uploadTarget) {
                await saveSupplierProfile({ supplier_name: uploadTarget, logo: '' });
                const profs = await getSupplierProfiles();
                const pmap: Record<string, any> = {};
                profs.forEach((p: any) => { pmap[p.supplier_name] = p; });
                setProfiles(pmap);
                message.success('已移除 Logo');
              }
            }}>移除 Logo</Button>
          </div>
        )}
      </Modal>
    </div>
  );
}
