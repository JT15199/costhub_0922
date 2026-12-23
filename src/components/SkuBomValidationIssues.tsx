import { Alert } from '../uiFeedback';
import { Button, Table, Tag } from 'antd';
import {SKU_BOM_FIELDS,skuBomIssueLocation,skuBomIssueValue,type SkuBomIssue} from '../quoteImportReview';

export default function SkuBomValidationIssues({issues,onLocate}:{issues:SkuBomIssue[];onLocate:(issue:SkuBomIssue)=>void}) {
  if(!issues.length)return null;
  return <section className="sku-bom-validation" aria-label="SKU 校验差异明细">
    <Alert type="error" showIcon message={`${issues.length} 行未通过 SKU 一致性校验，尚未保存`} description="审核稿仍保留。先核对高亮字段和原表；审核值正确时请保留原值，不要照读回值修改。再次保存仍失败，说明保存读回或差异合成异常，需要排查程序。" />
    <Table size="small" rowKey={issue=>`${issue.kind}:${issue.expectedIndex}:${issue.actualIndex}`} dataSource={issues} pagination={{pageSize:8,showSizeChanger:false,hideOnSinglePage:true}} scroll={{x:700}} columns={[
      {title:'器件与位置',width:210,render:(_:unknown,issue:SkuBomIssue)=><div><strong>{(issue.expected || issue.actual)?.part_name || '未命名器件'}</strong><p>{skuBomIssueLocation(issue)}</p><p>{(issue.expected || issue.actual)?.module_name || '未分模块'} / {(issue.expected || issue.actual)?.part_model || '型号为空'}</p>{issue.expected && <Button size="small" onClick={()=>onLocate(issue)}>定位并核对</Button>}</div>},
      {title:'错误与具体差异',render:(_:unknown,issue:SkuBomIssue)=><div>{issue.kind!=='changed' && <Tag color="error">{issue.kind==='missing'?'读回缺少该行':'读回多出该行'}</Tag>}{issue.fields.map(field=><div key={field} className="sku-bom-validation-value"><strong>{SKU_BOM_FIELDS[field]}</strong><span><small>审核值</small><mark>{skuBomIssueValue(issue,field,'expected')}</mark></span><span><small>读回值</small><mark>{skuBomIssueValue(issue,field,'actual')}</mark></span></div>)}</div>},
      {title:'如何处理',width:200,render:(_:unknown,issue:SkuBomIssue)=>issue.kind==='changed'?`核对${issue.fields.map(field=>SKU_BOM_FIELDS[field]).join('、')}。原表确有错误时定位修改，重新核对后保存。`:'核对完整 BOM 纳入范围、模块和同料分行数量；不要删除正确的重复行。多行不能唯一对应时，分别列示，不猜关联。'},
    ]} />
  </section>;
}
