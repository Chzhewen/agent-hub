/** 登录页。 */
import { LockOutlined, UserOutlined } from '@ant-design/icons';
import { Alert, App as AntApp, Button, Card, Form, Input, Typography } from 'antd';
import { useEffect, useState } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router';
import { api, errorText } from '../api.ts';
import { useAuth } from '../auth.tsx';

export function Login() {
  const auth = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const { message } = AntApp.useApp();
  const [hint, setHint] = useState<{ defaultPasswordInUse: boolean; adminUser: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.get<{ defaultPasswordInUse: boolean; adminUser: string }>('/api/auth/login-hint').then(setHint).catch(() => undefined);
  }, []);

  const from = (location.state as { from?: string } | null)?.from ?? '/';

  const submit = async (values: { username: string; password: string; otp?: string }) => {
    setBusy(true);
    try {
      await auth.login(values.username.trim(), values.password, values.otp);
      navigate(from, { replace: true });
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  if (auth.username && !auth.loading) return <Navigate to={from} replace />;

  return (
    <div style={{ height: '100%', display: 'grid', placeItems: 'center', background: 'linear-gradient(160deg, #eef3ff 0%, #f5f7fa 60%)' }}>
      <Card style={{ width: 400 }} styles={{ body: { padding: 32 } }}>
        <Typography.Title level={3} style={{ marginTop: 0 }}>
          登录 Agent Hub
        </Typography.Title>
        <Typography.Paragraph type="secondary">统一维护 SSH 主机、数据库、技能与知识，导出给各个 agent 平台使用。</Typography.Paragraph>
        {hint?.defaultPasswordInUse ? (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 16 }}
            message="还在使用初始密码"
            description={
              <>
                初始账号 <Typography.Text code>{hint.adminUser}</Typography.Text>，初始密码 <Typography.Text code>admin123</Typography.Text>
                。登录后请在顶栏「修改密码」里尽快改掉。
              </>
            }
          />
        ) : null}
        <Form layout="vertical" initialValues={{ username: hint?.adminUser ?? 'admin' }} onFinish={(values) => void submit(values)} requiredMark={false}>
          <Form.Item name="username" label="用户名" rules={[{ required: true, message: '请输入用户名' }]}>
            <Input prefix={<UserOutlined />} autoFocus />
          </Form.Item>
          <Form.Item name="password" label="密码" rules={[{ required: true, message: '请输入密码' }]}>
            <Input.Password prefix={<LockOutlined />} />
          </Form.Item>
          <Form.Item name="otp" label="动态验证码" extra="仅开启两步验证后填写。使用恢复码登录将解除两步验证。">
            <Input.Password autoComplete="one-time-code" placeholder="6 位动态码或一次性恢复码" maxLength={64} />
          </Form.Item>
          <Button type="primary" htmlType="submit" block loading={busy}>
            登录
          </Button>
        </Form>
      </Card>
    </div>
  );
}
