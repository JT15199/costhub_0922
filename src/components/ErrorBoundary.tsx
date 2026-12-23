import { Component } from 'react';
import { Button } from 'antd';
import { Alert } from '../uiFeedback';

// 全局错误边界（v2.3.19）：任何页面渲染崩溃 → 显示错误信息而不是白屏
// 用户可复制错误文本反馈，或点重试恢复
interface State { hasError: boolean; message: string; }

export default class ErrorBoundary extends Component<{ children: any; label?: string }, State> {
  constructor(props: any) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(err: any) {
    return { hasError: true, message: String(err?.message || err) };
  }

  componentDidCatch(err: any, info: any) {
    console.error('[ErrorBoundary]', this.props.label || '', err, info?.componentStack || '');
  }

  handleReset = () => {
    this.setState({ hasError: false, message: '' });
  };

  render() {
    if (this.state.hasError) {
      return (
        <div style={{ padding: 40, textAlign: 'center' }}>
          <Alert type="error" title="当前页面显示遇到问题" description={<><p>先重试打开此页面；若仍失败，保留原资料并反馈下方错误信息。重新打开页面不会替你确认或修改业务记录。</p><details><summary>查看原始错误</summary><pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{this.state.message}</pre></details></>} action={<Button onClick={this.handleReset}>重试此页</Button>} />
        </div>
      );
    }
    return this.props.children;
  }
}
