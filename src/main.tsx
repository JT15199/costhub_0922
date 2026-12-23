import React from 'react';
import ReactDOM from 'react-dom/client';
import { ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import App from './App';
import './index.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ConfigProvider
      locale={zhCN}
      form={{
        scrollToFirstError: { block: 'nearest', focus: true },
        validateMessages: {
          required: '请填写${label}',
          whitespace: '${label}不能只有空格，请填写实际内容',
          types: { number: '${label}请填写数字', email: '${label}请填写有效的邮箱地址', url: '${label}请填写完整的网址' },
          number: { min: '${label}不能小于${min}，请按原资料修改', max: '${label}不能大于${max}，请按原资料修改', range: '${label}应在${min}至${max}之间' },
          string: { max: '${label}最多${max}个字，请精简', min: '${label}至少${min}个字，请补齐', len: '${label}应为${len}个字' },
          pattern: { mismatch: '${label}格式不正确，请按此字段的说明修改' },
        },
      }}
      theme={{
        token: {
          colorPrimary: '#CF0A2C',
          colorSuccess: '#10B981',
          colorWarning: '#F59E0B',
          colorError: '#EF4444',
          colorInfo: '#2563EB',
          borderRadius: 8,
          fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif',
        },
      }}
    >
      <App />
    </ConfigProvider>
  </React.StrictMode>
);
