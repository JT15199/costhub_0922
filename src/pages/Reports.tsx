import { message, Alert } from '../uiFeedback';
import { useEffect, useRef, useState } from 'react';
import { Select, Button, Space, Row, Col, Card, Statistic, Tag } from 'antd';
import { DownloadOutlined, FileOutlined, SearchOutlined } from '@ant-design/icons';
import ReactECharts from '../components/InteractiveChart';
import echarts from '../echartsSetup';
import * as XLSX from 'xlsx';
import { getProjects, getProject, getProjectBOMs } from '../db';
import { CATEGORY_COLORS, getCategoryColor } from '../constants';
import DataTable from '../components/DataTable';
import { chartTooltip, chartAxisStyle, chartGrid, chartPieSeries, chartBarSeries, chartTextMuted, barGradient } from '../chartTheme';
import { bomExtendedCostStrict, groupBomCostStrict, sumBomCostStrict } from '../ai/contracts';

export default function Reports({ initialProjectId }: { initialProjectId?: number } = {}) {
  const [projects, setProjects] = useState<any[]>([]);
  const [reportType, setReportType] = useState<'single' | 'compare'>('single');
  const [pid1, setPid1] = useState<number | null>(initialProjectId ?? null);
  const [pid2, setPid2] = useState<number | null>(null);
  const [project, setProject] = useState<any>(null);
  const [boms, setBoms] = useState<any[]>([]);
  const [boms2, setBoms2] = useState<any[]>([]);
  const [project2, setProject2] = useState<any>(null);
  const [categoryFilter, setCategoryFilter] = useState<string>();
  const [loading, setLoading] = useState(false);
  const request = useRef(0);
  useEffect(() => { request.current++; setLoading(false); }, [reportType, pid1, pid2]);
  useEffect(() => () => { request.current++; }, []);

  useEffect(() => { let active = true; getProjects().then(rows => { if (active) setProjects(rows); }).catch(error => { if (active) message.error(`项目读取失败：${String(error?.message || error)}`); }); return () => { active = false; }; }, []);

  const generateSingle = async () => {
    if (!pid1) return;
    const current = ++request.current; setLoading(true);
    try { const [p, b] = await Promise.all([getProject(pid1), getProjectBOMs(pid1)]);
      if (current !== request.current) return;
      setProject(p); setBoms(b); setProject2(null); setBoms2([]); setCategoryFilter(undefined);
    } catch (error: any) { if (current === request.current) message.error(String(error?.message || error)); }
    finally { if (current === request.current) setLoading(false); }
  };

  const generateCompare = async () => {
    if (!pid1 || !pid2) return;
    const current = ++request.current; setLoading(true);
    try { const [p1, p2, b1, b2] = await Promise.all([getProject(pid1), getProject(pid2), getProjectBOMs(pid1), getProjectBOMs(pid2)]);
      if (current !== request.current) return;
      setProject(p1); setProject2(p2); setBoms(b1); setBoms2(b2); setCategoryFilter(undefined);
    } catch (error: any) { if (current === request.current) message.error(String(error?.message || error)); }
    finally { if (current === request.current) setLoading(false); }
  };

  // 计算口径：中间计算一律用原始值，显示层用 toFixed(2) 舍入
  const costState = sumBomCostStrict(boms);
  const costState2 = sumBomCostStrict(boms2);
  const total = costState.missing.length ? null : costState.total;
  const total2 = costState2.missing.length ? null : costState2.total;

  const byCat = Object.fromEntries(groupBomCostStrict(boms, 'main_category'));
  const byCat2 = Object.fromEntries(groupBomCostStrict(boms2, 'main_category'));
  const categories = [...new Set([...Object.keys(byCat), ...Object.keys(byCat2)])];
  const visibleBoms = categoryFilter ? boms.filter(row => (row.main_category || '未分类') === categoryFilter) : boms;
  const selectCategory = (event: any) => { const category = String(event.name || Object.keys(byCat)[event.dataIndex] || ''); if (Object.hasOwn(byCat, category)) setCategoryFilter(category); };

  const pieOption = {
    tooltip: chartTooltip('item'),
    series: [chartPieSeries({
      data: Object.entries(byCat).map(([k, v]) => ({ name: k, value: v, itemStyle: { color: CATEGORY_COLORS[k] || '#64748B' } })),
    })],
  };

  const barOption = {
    tooltip: chartTooltip('axis'),
    xAxis: { type: 'category', data: Object.keys(byCat), ...chartAxisStyle(11, { rotate: 30 }) },
    yAxis: { type: 'value', name: '成本 (¥)', ...chartAxisStyle() },
    series: [chartBarSeries({
      data: Object.entries(byCat).map(([k, v]) => ({ value: v, itemStyle: { color: barGradient(CATEGORY_COLORS[k] || '#64748B') } })),
      label: { show: true, position: 'top', formatter: (p: any) => p.value == null ? '' : `¥${Number(p.value).toFixed(0)}`, fontSize: 10, color: chartTextMuted() },
    })],
    grid: chartGrid({ bottom: 60 }),
  };

  const compareBarOption = {
    tooltip: chartTooltip('axis'),
    legend: { data: [project?.code || '项目A', project2?.code || '项目B'], bottom: 0, textStyle: { color: chartTextMuted() } },
    xAxis: { type: 'category', data: categories, ...chartAxisStyle(11, { rotate: 30 }) },
    yAxis: { type: 'value', name: '成本 (¥)', ...chartAxisStyle() },
    series: [
      { name: project?.code || 'A', type: 'bar', barGap: '10%', data: categories.map(k => Object.hasOwn(byCat, k) ? byCat[k] : 0), itemStyle: { color: '#0A84FF', borderRadius: [8, 8, 0, 0] } },
      { name: project2?.code || 'B', type: 'bar', data: categories.map(k => Object.hasOwn(byCat2, k) ? byCat2[k] : 0), itemStyle: { color: '#5E5CE6', borderRadius: [8, 8, 0, 0] } },
    ],
    grid: chartGrid({ bottom: 40 }),
  };

  const exportSingle = () => {
    const ws = XLSX.utils.json_to_sheet(boms.map(b => ({
      大类: b.main_category, 类型: b.category, 名称: b.part_name, 型号: b.part_model,
      单价: b.price_state === 'confirmed' ? b.part_cost : '待补证据', 数量: b.quantity, 小计: bomExtendedCostStrict(b) ?? '待补证据', 备注: b.remark,
    })));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'BOM明细');
    XLSX.writeFile(wb, `${project?.code || 'report'}_成本报告.xlsx`);
    message.success('已导出');
  };

  const bomCols = [
    { title: '大类', dataIndex: 'main_category', width: 80, render: (v: string) => <Tag color={getCategoryColor(v)}>{v}</Tag> },
    { title: '类型', dataIndex: 'category', width: 90 },
    { title: '名称', dataIndex: 'part_name' },
    { title: '型号', dataIndex: 'part_model' },
    { title: '单价(¥)', dataIndex: 'part_cost', width: 100, align: 'right' as const, render: (v: number, r: any) => r.price_state !== 'confirmed' ? '待补证据' : v?.toFixed(4) },
    { title: '数量', dataIndex: 'quantity', width: 60, align: 'center' as const },
    { title: '小计(¥)', key: 'sub', width: 100, align: 'right' as const, render: (_: any, r: any) => { const value = bomExtendedCostStrict(r); return <b>{value === null ? '待补证据' : value.toFixed(4)}</b>; } },
  ];

  return (
    <div>
      <div className="page-title"><FileOutlined /> 成本报告</div>
      <div className="content-card" style={{ marginBottom: 16 }}>
        <Space wrap>
          <Select aria-label="报告类型" value={reportType} onChange={v => { setReportType(v); setProject(null); setProject2(null); }} style={{ width: 160 }}
            options={[{ label: '单项目报告', value: 'single' }, { label: '项目对比报告', value: 'compare' }]} />
          <Select aria-label="报告项目" placeholder="选择项目" value={pid1} onChange={v => setPid1(v)} style={{ width: 280 }}
            options={projects.map(p => ({ label: `[${p.code}] ${p.name}`, value: p.id }))} />
          {reportType === 'compare' && (
            <Select aria-label="对比项目" placeholder="选择对比项目" value={pid2} onChange={v => setPid2(v)} style={{ width: 280 }}
              options={projects.filter(p => p.id !== pid1).map(p => ({ label: `[${p.code}] ${p.name}`, value: p.id }))} />
          )}
          <Button aria-label="生成报告" type="primary" loading={loading} icon={<SearchOutlined />} onClick={() => reportType === 'single' ? generateSingle() : generateCompare()}>生成报告</Button>
        </Space>
      </div>

      {project && reportType === 'single' && (
        <>
          <div className="content-card" style={{ marginBottom: 16 }}>
            <h2 style={{ color: '#CF0A2C', margin: 0 }}>{project.name} ({project.code})</h2>
            <p style={{ color: '#64748B', marginTop: 8 }}>
              档位: {project.tier} | 状态: {project.status} |
              {project.category === '显示器'
                ? `屏幕: ${[project.screen_size, project.resolution, project.refresh_rate, project.panel_type, project.category_specs, project.specs].filter(Boolean).join(' / ')}`
                : `规格: ${[project.category_specs, project.specs].filter(Boolean).join(' / ') || '—'}`}
            </p>
            <Row gutter={16} style={{ marginTop: 16 }}>
              <Col span={8}><Card size="small"><Statistic title="BOM总成本" value={total ?? '待补证据'} precision={2} prefix={total == null ? undefined : '¥'} valueStyle={{ color: '#CF0A2C' }} /></Card></Col>
              <Col span={8}><Card size="small"><Statistic title="器件数" value={boms.length} /></Card></Col>
            </Row>
            {costState.missing.length > 0 && <Alert type="warning" showIcon message={`有 ${costState.missing.length} 行成本或数量证据缺口，报告总成本不予计算`} style={{ marginTop: 12 }} />}
          </div>

          <Row gutter={16} style={{ marginBottom: 16 }}>
            <Col xs={24} lg={12}><div className="content-card"><div className="card-header"><h3>成本结构</h3></div>{costState.missing.length ? <Alert type="info" showIcon message="存在待补证据，完整成本占比暂不计算" /> : <ReactECharts aria-label="成本结构" echarts={echarts} option={pieOption} style={{ height: 320 }} onEvents={{ click: selectCategory }} />}</div></Col>
            <Col xs={24} lg={12}><div className="content-card"><div className="card-header"><h3>大类成本</h3></div><ReactECharts aria-label="大类成本" echarts={echarts} option={barOption} style={{ height: 320 }} onEvents={{ click: selectCategory }} /></div></Col>
          </Row>

          <div className="content-card">
            <div className="card-header"><h3>BOM 明细</h3><Space wrap><Select aria-label="筛选 BOM 大类" allowClear placeholder="全部大类" value={categoryFilter} onChange={setCategoryFilter} options={Object.keys(byCat).map(value => ({ value, label: value }))} style={{ minWidth: 130 }} /><Button icon={<DownloadOutlined />} onClick={exportSingle}>导出完整BOM</Button></Space></div>
            <DataTable tableId="report_boms" dataSource={visibleBoms} columns={bomCols} rowKey="id" size="small" pagination={{ pageSize: 20 }} scroll={{ x: 760 }} />
          </div>
        </>
      )}

      {project && project2 && reportType === 'compare' && (
        <>
          <div className="content-card" style={{ marginBottom: 16 }}>
            <h2 style={{ color: '#CF0A2C' }}>项目对比: {project.code} vs {project2.code}</h2>
            <Row gutter={16} style={{ marginTop: 16 }}>
              <Col span={8}><Card size="small"><Statistic title={`${project.code} BOM成本`} value={total ?? '待补证据'} precision={2} prefix={total == null ? undefined : '¥'} /></Card></Col>
              <Col span={8}><Card size="small"><Statistic title={`${project2.code} BOM成本`} value={total2 ?? '待补证据'} precision={2} prefix={total2 == null ? undefined : '¥'} /></Card></Col>
              <Col span={8}><Card size="small"><Statistic title="差异" value={total == null || total2 == null ? '待补证据' : total - total2} precision={2} prefix={total == null || total2 == null ? undefined : '¥'} valueStyle={{ color: total != null && total2 != null && total > total2 ? '#CF0A2C' : '#10B981' }} /></Card></Col>
            </Row>
            {(costState.missing.length > 0 || costState2.missing.length > 0) && <Alert type="warning" showIcon message="对比项目存在成本或数量证据缺口，差异不予计算" style={{ marginTop: 12 }} />}
          </div>
          <div className="content-card">
            <div className="card-header"><h3>成本对比</h3></div>
            <ReactECharts aria-label="项目成本对比" echarts={echarts} option={compareBarOption} style={{ height: 350 }} />
          </div>
        </>
      )}
    </div>
  );
}
