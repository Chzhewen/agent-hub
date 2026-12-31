import { App as AntApp, ConfigProvider, Input } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { api, setPasswordCheck, errorText } from './api.ts';
import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { App } from './App.tsx';
import { AuthProvider } from './auth.tsx';
import './style.css';

function PasswordCheck() {
  const { modal, message } = AntApp.useApp();
  useEffect(() => {
    setPasswordCheck(() => new Promise<void>((resolve, reject) => {
      let password = '';
      let otp = '';
      modal.confirm({
        title: '请验证身份后继续',
        content: <><Input.Password autoFocus autoComplete="current-password" placeholder="输入当前登录密码" onChange={(e) => { password = e.target.value; }} />
          <Input.Password style={{ marginTop: 12 }} placeholder="已开启两步验证时填写动态码" autoComplete="one-time-code"
            onChange={(e) => { otp = e.target.value; }} /></>,
        okText: '验证并继续',
        onOk: async () => {
          try {
            await api.post('/api/auth/verify', { password, otp });
            resolve();
          } catch (err) {
            message.error(errorText(err));
            throw err;
          }
        },
        onCancel: () => reject(new Error('已取消操作')),
        afterClose: () => { password = ''; otp = ''; },
      });
    }));
    return () => setPasswordCheck();
  }, [modal, message]);
  return null;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ConfigProvider
      locale={zhCN}
      theme={{
        token: { borderRadius: 6, colorPrimary: '#2f6fed', colorBgLayout: '#f5f7fa' },
        components: { Table: { cellPaddingBlock: 10 } },
      }}
    >
      <AntApp>
        <PasswordCheck />
        <BrowserRouter>
          <AuthProvider>
            <App />
          </AuthProvider>
        </BrowserRouter>
      </AntApp>
    </ConfigProvider>
  </StrictMode>,
);
