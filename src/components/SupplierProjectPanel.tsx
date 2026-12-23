import { Alert } from '../uiFeedback';
import { useCallback, useEffect, useState,useRef } from 'react';
import { Button, Empty, Space, Spin, Table, Tag } from 'antd';
import { EnvironmentOutlined, ProjectOutlined, ReloadOutlined } from '@ant-design/icons';
import { getSupplierCategoryMap, getSupplierProjectCoverage, type SupplierProjectCoverage } from '../db/suppliers';

const money = (value: number) => `¥${(Number(value) || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * 供应商「供应项目情况」面板（2026-09-21）
 * 数据全部来自本地库：part_suppliers × project_boms × projects（器件供货）+ project_suppliers（整机承接）+ supplier_quote_batches（招标报价）。
 * 金额口径与项目页一致：快照优先（pb.part_cost > 0），份额按 share_ratio 百分比，未填视为 100%。
 */
export default function SupplierProjectPanel({ supplierName, onEditLocation }: { supplierName: string; onEditLocation?: (supplierName: string) => void }) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [coverage, setCoverage] = useState<SupplierProjectCoverage | null>(null);
  const [categories, setCategories] = useState<string[]>([]);
  const sequence=useRef(0);

  const load = useCallback(async () => {
    if (!supplierName) return;
    const token=++sequence.current;setCoverage(null);setCategories([]);
    setLoading(true);
    setError('');
    try {
      const [data, categoryMap] = await Promise.all([getSupplierProjectCoverage(supplierName), getSupplierCategoryMap()]);
      if(token!==sequence.current)return;
      setCoverage(data);
      setCategories(categoryMap[supplierName] || []);
    } catch (e: any) {
      if(token!==sequence.current)return;
      setError(String(e?.message || e || '加载供应项目情况失败'));
      setCoverage(null);
    } finally {
      if(token===sequence.current)setLoading(false);
    }
  }, [supplierName]);

  useEffect(() => { void load();return()=>{sequence.current++;}; }, [load]);
  useEffect(() => {
    const handler = () => { void load(); };
    window.addEventListener('costhub-suppliers-changed', handler);
    return () => window.removeEventListener('costhub-suppliers-changed', handler);
  }, [load]);

  if (loading && !coverage) return <div className="sup-cov-loading"><Spin size="small" /> 正在汇总该供应商的供应项目…</div>;
  if (error) return <Alert type="error" showIcon message="供应项目情况加载失败" description={error} action={<Button size="small" onClick={() => void load()}>重试</Button>} />;

  const hasAny = Boolean(coverage && (coverage.parts.length || coverage.odm.length || coverage.batches.length || coverage.currentQuotes.length));

  return <div className="sup-cov">
    <div className="sup-cov-head">
      <div className="sup-cov-title"><ProjectOutlined /> 供应项目情况</div>
      <Space size={8} wrap>
        {categories.map(category => <Tag key={category} color="blue">{category}</Tag>)}
        {!categories.length && <span className="sup-cov-hint">未标注供应品类（可在「供应商资源池 → 编辑档案」里选择）</span>}
        <Button size="small" icon={<ReloadOutlined />} onClick={() => void load()}>刷新</Button>
        {onEditLocation && <Button size="small" icon={<EnvironmentOutlined />} onClick={() => onEditLocation(supplierName)}>维护厂家地址</Button>}
      </Space>
    </div>



    {!hasAny && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该供应商暂无项目供货记录（可能只维护了档案，或报价/整机关系尚未关联到项目）" />}

    {coverage && coverage.parts.length > 0 && <>
      <div className="sup-cov-section">器件供货 · {coverage.parts.length} 个项目</div>
      <Table
        size="small"
        rowKey="projectId"
        dataSource={coverage.parts}
        pagination={false}
        scroll={{ x: 720 }}
        columns={[
          { title: '项目', dataIndex: 'projectCode', width: 110, render: (value: string, row) => <span title={row.projectName}>{value}</span> },
          { title: '项目名称', dataIndex: 'projectName', ellipsis: true },
          { title: '品类', dataIndex: 'projectCategory', width: 90, render: (value: string) => <Tag>{value}</Tag> },
          { title: '供货器件', dataIndex: 'partCount', width: 90, align: 'right' as const, render: (value: number) => <span className="sup-cov-num">{value}</span> },
          { title: '库内报价折算（非采购额）', dataIndex: 'supplierAmount', width: 130, align: 'right' as const, render: (value: number) => <span className="sup-cov-num">{money(value)}</span> },
          { title: '项目 BOM', dataIndex: 'projectBomAmount', width: 130, align: 'right' as const, render: (value: number) => <span className="sup-cov-num is-muted">{money(value)}</span> },
          {
            title: '占项目 BOM', dataIndex: 'sharePct', width: 150,
            render: (value: number) => <div className="sup-cov-ratio"><span className="sup-cov-ratio-bar" style={{ width: `${Math.min(100, Math.max(2, value))}%` }} /><small>{value}%</small></div>,
          },
        ]}
      />
    </>}

    {coverage && coverage.odm.length > 0 && <>
      <div className="sup-cov-section">整机 / ODM 承接 · {coverage.odm.length} 个项目</div>
      <Table
        size="small"
        rowKey="projectId"
        dataSource={coverage.odm}
        pagination={false}
        scroll={{ x: 560 }}
        columns={[
          { title: '项目', dataIndex: 'projectCode', width: 110 },
          { title: '项目名称', dataIndex: 'projectName', ellipsis: true },
          { title: '整机报价', dataIndex: 'quotedPrice', width: 130, align: 'right' as const, render: (value: number) => <span className="sup-cov-num">{money(value)}</span> },
          { title: '份额', dataIndex: 'shareRatio', width: 90, align: 'right' as const, render: (value: number) => `${value}%` },
          { title: '状态', dataIndex: 'isActive', width: 80, render: (value: number) => value ? <Tag color="green">启用</Tag> : <Tag>停用</Tag> },
        ]}
      />
    </>}

    {coverage && coverage.currentQuotes.length>0 && <><div className="sup-cov-section">当前招标报价 · {coverage.currentQuotes.length} 个配置</div><Table size="small" rowKey={row=>`${row.projectId}:${row.config}`} pagination={false} scroll={{x:660}} dataSource={coverage.currentQuotes} columns={[
      {title:'项目',dataIndex:'projectCode',width:230,render:(value,row)=><div><Button type="link" style={{padding:0,height:'auto',whiteSpace:'normal',textAlign:'left'}} onClick={()=>window.dispatchEvent(new CustomEvent('costhub-open-project',{detail:{pid:row.projectId,skuId:row.skuId,tab:row.skuId?'sku':'bom'}}))}>{value}</Button><div style={{fontSize:12,color:'var(--color-text-secondary)',overflowWrap:'anywhere'}}>{row.projectName}</div></div>},
      {title:'配置',dataIndex:'config'},{title:'当前整机报价',dataIndex:'price',render:money},{title:'报价日期',dataIndex:'quotedAt',render:value=>value || '待补'},
      {title:'依据原稿',dataIndex:'file',ellipsis:true},
    ]} /></>}
    {coverage && coverage.batches.length > 0 && <>
      <div className="sup-cov-section">摸底 / 招标报价历史 · {coverage.batches.length} 个项目</div>
      <Table
        size="small"
        rowKey="projectId"
        dataSource={coverage.batches}
        pagination={false}
        scroll={{ x: 560 }}
        columns={[
          { title: '项目', dataIndex: 'projectCode', width: 110 },
          { title: '项目名称', dataIndex: 'projectName', ellipsis: true },
          { title: '批次数', dataIndex: 'batchCount', width: 90, align: 'right' as const },
          { title: '历次明细合计（非整机价）', dataIndex: 'quotedAmount', width: 190, align: 'right' as const, render: (value: number) => <span className="sup-cov-num">{money(value)}</span> },
          { title: '最近报价', dataIndex: 'lastQuotedAt', width: 130, render: (value: string) => value || '—' },
        ]}
      />
    </>}
  </div>;
}
