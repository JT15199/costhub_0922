import { memo } from 'react';
import { CopyOutlined } from '@ant-design/icons';
import { Button } from 'antd';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { message } from '../uiFeedback';

const markdownComponents: Components = {
  table: ({ children }) => <div className="local-ai-answer-table" role="region" tabIndex={0} aria-label="回复中的表格"><table>{children}</table></div>,
  pre: ({ children }) => <pre tabIndex={0} aria-label="回复中的代码">{children}</pre>,
  a: ({ children, href }) => <span title={href}>{children}</span>,
  img: ({ alt }) => alt ? <span>{alt}</span> : null,
};

export default memo(function AiAnswer({ text, live }: { text: string; live: boolean }) {
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); message.success('已复制回复'); }
    catch { message.warning('复制未完成，可选中文字后按 Ctrl+C。'); }
  };
  return <div className="local-ai-assistant-bubble local-ai-answer">
    <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={markdownComponents}>{text}</ReactMarkdown>
    {text && !live && <Button className="local-ai-copy-answer" type="text" size="small" icon={<CopyOutlined />} onClick={() => void copy()}>复制回复</Button>}
  </div>;
});
