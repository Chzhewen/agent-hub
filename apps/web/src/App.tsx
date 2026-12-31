/** 路由、登录保护和整体布局。 */
import {
  AppstoreOutlined,
  DatabaseOutlined,
  ExportOutlined,
  KeyOutlined,
  LogoutOutlined,
  ReadOutlined,
  SafetyCertificateOutlined,
  TeamOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { App as AntApp, Button, Layout, Menu, Space, Spin, Typography } from 'antd';
import type { ReactNode } from 'react';
import { Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router';
import { useAuth } from './auth.tsx';
import { errorText } from './api.ts';
import { TwoFactor } from './TwoFactor.tsx';
import { ChangePassword } from './components.tsx';
import { Databases } from './pages/Databases.tsx';
import { Devices } from './pages/Devices.tsx';
import { HostKeys } from './pages/HostKeys.tsx';
import { Knowledge, Skills } from './pages/Library.tsx';
import { Login } from './pages/Login.tsx';
import { Overview } from './pages/Overview.tsx';
import { SshHosts } from './pages/SshHosts.tsx';
import { Users } from './pages/Users.tsx';

/** 侧边栏的菜单。adminOnly 的只有内置管理员看得到。 */
const NAV: Array<{ key: string; label: string; icon: ReactNode; adminOnly?: boolean }> = [
  { key: '/', label: '概览', icon: <AppstoreOutlined /> },
  { key: '/ssh', label: 'SSH 主机', icon: <ThunderboltOutlined /> },
  { key: '/databases', label: '数据库', icon: <DatabaseOutlined /> },
  { key: '/skills', label: '技能', icon: <ReadOutlined /> },
  { key: '/knowledge', label: '知识库', icon: <SafetyCertificateOutlined /> },
  { key: '/devices', label: '导出与设备', icon: <ExportOutlined /> },
  { key: '/host-keys', label: '主机指纹', icon: <KeyOutlined /> },
  { key: '/users', label: '用户管理', icon: <TeamOutlined />, adminOnly: true },
];

function Shell({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const navigate = useNavigate();
  const { message } = AntApp.useApp();
  const { pathname } = useLocation();
  const nav = NAV.filter((item) => !item.adminOnly || auth.isAdmin);

  const logout = async () => {
    try {
      await auth.logout();
      navigate('/login', { replace: true });
    } catch (err) {
      message.error(errorText(err));
    }
  };

  return (
    <Layout style={{ minHeight: '100%' }}>
      <Layout.Sider width={208} theme="light" style={{ borderRight: '1px solid #e9ebf0' }}>
        <div style={{ height: 56, display: 'flex', alignItems: 'center', padding: '0 20px', fontSize: 17, fontWeight: 600, color: '#2f6fed' }}>Agent Hub</div>
        <Menu
          mode="inline"
          selectedKeys={nav.filter((item) => item.key === pathname).map((item) => item.key)}
          items={nav.map((item) => ({ key: item.key, icon: item.icon, label: <NavLink to={item.key}>{item.label}</NavLink> }))}
          style={{ borderInlineEnd: 0 }}
        />
      </Layout.Sider>
      <Layout>
        <Layout.Header style={{ background: '#fff', borderBottom: '1px solid #e9ebf0', padding: '0 24px', height: 56, lineHeight: '56px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <Typography.Text type="secondary">主机、数据库、技能与知识只维护一次，所有 agent 都能用</Typography.Text>
            <Space size={12}>
              <Typography.Text>{auth.username}</Typography.Text>
              <TwoFactor />
              <ChangePassword />
              <Button type="text" size="small" icon={<LogoutOutlined />} onClick={() => void logout()}>
                退出
              </Button>
            </Space>
          </div>
        </Layout.Header>
        <Layout.Content style={{ padding: 24 }}>
          <div style={{ maxWidth: 1400, margin: '0 auto' }}>{children}</div>
        </Layout.Content>
      </Layout>
    </Layout>
  );
}

/** 没登录的一律送回登录页，并记住原来要去的页面。 */
function Protected({ children }: { children: ReactNode }) {
  const auth = useAuth();
  const location = useLocation();
  if (auth.loading) {
    return (
      <div style={{ height: '100%', display: 'grid', placeItems: 'center' }}>
        <Spin />
      </div>
    );
  }
  if (!auth.username) return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  return <Shell>{children}</Shell>;
}

/** 只有内置管理员能进的页面；其他人送回概览。 */
function AdminOnly({ children }: { children: ReactNode }) {
  const auth = useAuth();
  if (!auth.isAdmin) return <Navigate to="/" replace />;
  return <>{children}</>;
}

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route
        path="/"
        element={
          <Protected>
            <Overview />
          </Protected>
        }
      />
      <Route
        path="/ssh"
        element={
          <Protected>
            <SshHosts />
          </Protected>
        }
      />
      <Route
        path="/databases"
        element={
          <Protected>
            <Databases />
          </Protected>
        }
      />
      <Route
        path="/skills"
        element={
          <Protected>
            <Skills />
          </Protected>
        }
      />
      <Route
        path="/knowledge"
        element={
          <Protected>
            <Knowledge />
          </Protected>
        }
      />
      <Route
        path="/devices"
        element={
          <Protected>
            <Devices />
          </Protected>
        }
      />
      <Route
        path="/host-keys"
        element={
          <Protected>
            <HostKeys />
          </Protected>
        }
      />
      <Route
        path="/users"
        element={
          <Protected>
            <AdminOnly>
              <Users />
            </AdminOnly>
          </Protected>
        }
      />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
