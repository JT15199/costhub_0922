import { useEffect } from 'react';
import { Alert as AntAlert, Button, message as antMessage } from 'antd';
import type { AlertProps, FormInstance } from 'antd';

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return '操作遇到问题，请展开原始错误核对。';
}

/** Advice describes a next step; it never infers whether a write committed. */
export function errorRemedy(error: unknown): string {
  const text = errorText(error);
  if (/^ResizeObserver loop (?:completed with undelivered notifications\.|limit exceeded)$/.test(text)) return '页面正在自动调整布局，无需修改项目数据；若图表持续异常，定位对应图表并保留原始错误反馈。';
  if (/结果未知|写入未知|无法确认.*(?:保存|写入)|未知结果/.test(text)) return '先查看当前记录和设置中的变更审计，确认是否已写入，再决定是否重试；需要恢复时核对数据恢复点。';
  if (/已保存|已写入|已导入|已更新/.test(text)) return '先查看已保存的记录；读取或显示失败可刷新，不要重复导入或保存。';
  if (/并发|已被修改|已经变化|已变化|过期|基础.*(?:变更|变化)|版本.*(?:不一致|改变)/.test(text)) return '保留当前填写内容，重新读取最新记录并核对变化，再继续保存。';
  if (/只读|登录|解锁|权限|批准|审批/.test(text)) return '按提示登录或解锁，核对设置中的 AI 写入保护；需要审批的操作先完成审核。';
  if (/输出.*(?:限制|上限)|输出长度|length.limit|context.*(?:limit|length)|上下文.*(?:超|满)/i.test(text)) return '本轮尚未完成。先查看工具回执和当前记录，再压缩上下文或减少本次任务范围后继续，避免重复写入。';
  if (/受控云端请求失败|CLOUD_CONNECT_FAILED/.test(text)) return '位置：设置 → 本地 AI → 供应商管理。按原始错误检查 DNS、系统代理端口或 TLS 证书，再运行云端连接自检；搜索缺资料时同时检查搜索 API。完整请求与响应见设置 → 安全审计 → 云端外发记录。';
  if (/DSH|runtime|模型服务|连接失败|网络|timeout|timed out|fetch|HTTP\s*[45]\d\d|ECONN|API.*(?:地址|连接|失败)/i.test(text)) return '检查设置中的模型或网络连接并运行自检，服务恢复后重试；AI 操作先查看本轮工具回执。';
  if (/database.*locked|SQLITE_BUSY|数据库.*(?:占用|锁)/i.test(text)) return '稍后再试；若有另一份 CostHub 正在操作同一数据库，先完成那边的操作。';
  if (/UNIQUE constraint|已存在|重复.*(?:代号|编号|名称)/i.test(text)) return '核对重复的名称或代号：编辑已有记录，或为新记录填写不同代号。';
  if (/回滚|校验.*不一致/.test(text)) return '查看标出的字段和原资料，保留正确值；不要为了通过校验改成错误的读回值，再核对后重试。';
  if (/恢复点|备份|数据库|sqlite|SQL/i.test(text)) return '先保留当前内容，检查设置 → 数据管理中的状态和变更审计；确认原记录后再重试，需要恢复时先核对恢复点。';
  if (/文件|附件|原稿|Excel|工作表|表头|列映射/i.test(text)) return '核对原文件、选中的工作表和列对应；有标红行时按原表修正，保留不确定项等待确认。';
  if (/数量|价格|金额|日期|名称|必填|不能为空|请选择|请填写|请确认/.test(text)) return '按提示核对对应字段，填入原资料中的真实值；不确定的信息先保留待补，再继续审核。';
  return '保留当前填写内容，按原始错误核对后重试；保存结果不明确时先查看当前记录，避免重复操作。';
}

export function Alert(props: AlertProps) {
  if (props.type !== 'error') return <AntAlert {...props} />;
  const text = [props.title, props.message, props.description].filter(value => typeof value === 'string').join('；');
  return <AntAlert {...props} role="alert" showIcon className={`costhub-error-alert ${props.className || ''}`} description={<>{props.description}<p className="costhub-error-remedy">怎么处理：{errorRemedy(text)}</p></>} />;
}

export const message: typeof antMessage = {
  ...antMessage,
  error(content, duration, onClose) {
    const options = content && typeof content === 'object' && 'content' in content ? content : { content, onClose };
    const key = options.key ?? 'costhub-action-error';
    const text = typeof options.content === 'string' ? options.content : null;
    const { location, remedy, onLocate, ...notice } = options as typeof options & { location?: string; remedy?: string; onLocate?: () => void };
    return antMessage.error({ ...notice, key, duration: typeof duration === 'number' ? duration : options.duration ?? 0, onClose: typeof duration === 'function' ? duration : options.onClose, className: `costhub-error-message ${options.className || ''}`, content: <div className="costhub-error-notice" role="alert"><strong>{location ? `${location}遇到问题` : text ? text.split(/\r?\n/)[0].slice(0, 160) : options.content}</strong>{location && <p>位置：{location}</p>}<p>怎么处理：{remedy || errorRemedy(text)}</p>{text && <details><summary>查看原始错误</summary><pre>{text}</pre></details>}{onLocate && <Button size="small" onClick={onLocate}>定位问题位置</Button>}<Button size="small" onClick={() => antMessage.destroy(key)}>关闭提示</Button></div> });
  },
};

/** Only highlight an actual supplied element; never guess a data field from a JavaScript exception. */
export function reportUiError(error: unknown, element: HTMLElement | null, location: string, remedy?: string) {
  const options = { content: errorText(error), location, remedy, key: 'costhub-ui-error', onLocate: element ? () => {
    if (!element.isConnected || !element.getClientRects().length) { message.info('对应页面已关闭或切换，请保留原始错误，重新打开该页面核对。'); return; }
    element.scrollIntoView({ block: 'center' });
    element.classList.add('costhub-error-target');
    const hadTabIndex = element.hasAttribute('tabindex');
    if (!hadTabIndex) element.setAttribute('tabindex', '-1');
    element.focus({ preventScroll: true });
    setTimeout(() => { element.classList.remove('costhub-error-target'); if (!hadTabIndex) element.removeAttribute('tabindex'); }, 5000);
  } : undefined };
  message.error(options);
}

export function isResizeNotification(event: Pick<ErrorEvent, 'error' | 'message' | 'filename' | 'lineno' | 'colno'>, pageUrl?: string) {
  return !event.error && (!event.filename || event.filename === pageUrl) && !event.lineno && !event.colno && /^ResizeObserver loop (?:completed with undelivered notifications\.|limit exceeded)$/.test(event.message);
}

/** Modal OK handlers use validateFields, which bypasses Ant's submit scrolling. */
export async function validateForm<T>(form: FormInstance<T>): Promise<T | undefined> {
  try { const values=await form.validateFields();antMessage.destroy('costhub-form-validation');return values; }
  catch (error) {
    const fields = (error as { errorFields?: { name: (string | number)[]; errors: string[] }[] })?.errorFields;
    if (!fields?.length) throw error;
    form.scrollToField(fields[0].name, { block: 'nearest', focus: true });
    antMessage.error({key:'costhub-form-validation',duration:5,content:`请修改标红的 ${fields.length} 处：${fields[0].errors.join('；')}`});
    return undefined;
  }
}

export function reportFormError(error: unknown, form: FormInstance) {
  const text=errorText(error),constraint=text.match(/(UNIQUE|NOT NULL) constraint failed:\s*([^\n]+)/i);
  if (constraint) {
    const columns=[...constraint[2].matchAll(/\b\w+\.([a-z_]\w*)/gi)].map(match=>match[1]);
    const fields=form.getFieldsError().filter(field=>field.name.length===1 && columns.includes(String(field.name[0])));
    if (fields.length) { const remedy=constraint[1].toUpperCase()==='UNIQUE'?'该值已存在，请编辑已有记录或填写不同值。':'请补齐此字段，再保存。';form.setFields(fields.map(field=>({name:field.name,errors:[remedy]})));form.scrollToField(fields[0].name,{block:'nearest',focus:true});antMessage.error({key:'costhub-form-validation',duration:5,content:remedy});return; }
  }
  message.error(text);
}

export function UiErrorGuard() {
  useEffect(() => {
    const handler = (event: PromiseRejectionEvent) => {
      if(event.reason?.name==='AbortError'){event.preventDefault();return;}
      message.error(errorText(event.reason));
      event.preventDefault();
    };
    window.addEventListener('unhandledrejection', handler);
    const runtimeError = (event: ErrorEvent) => {
      // The browser already defers these notifications. A popup would itself resize the page again.
      if (isResizeNotification(event, window.location.href)) { event.preventDefault(); return; }
      const page = document.querySelector<HTMLElement>('.main-content > .page-enter'), label = page?.dataset.pageLabel || '当前页面';
      const source = event.filename ? `\n程序位置：${event.filename}:${event.lineno}:${event.colno}` : '';
      reportUiError(errorText(event.error || event.message) + source, page, `${label} · 运行异常`, '可定位发生时的页面。此错误未能确定具体数据字段，请保留当前内容与原始错误；不要据此改价、删除记录或重复保存。');
    };
    window.addEventListener('error', runtimeError);
    return () => { window.removeEventListener('unhandledrejection', handler); window.removeEventListener('error', runtimeError); };
  }, []);
  return null;
}
