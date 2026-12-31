/** 用户管理：只有内置管理员能进。新建用户、重置密码、删除用户（连同名下的全部数据）。 */
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { Alert, App as AntApp, Button, Form, Input, Modal, Popconfirm, Space, Table, Tag, Typography, type TableColumnsType } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { USERNAME_PATTERN, type UserInfo } from '@hub/shared';
import { api, errorText } from '../api.ts';
import { PageHeader, passwordConfirmRule } from '../components.tsx';
import { formatTime } from '../fmt.ts';

interface CreateValues {
  username: string;
  password: string;
  confirm: string;
}

interface ResetValues {
  newPassword: string;
  confirm: string;
}

const PASSWORD_RULE = { min: 8, message: '密码至少 8 位' };
const USERNAME_MESSAGE = '2–64 个字符，可用字母、数字、下划线、点和连字符，以字母或数字开头';

/** 删除确认里说清楚会一起删掉什么。 */
function dataSummary(counts: UserInfo['counts']): string {
  const parts = [
    counts.sshHosts ? `${counts.sshHosts} 台主机` : '',
    counts.dbConnections ? `${counts.dbConnections} 个数据库连接` : '',
    counts.skills ? `${counts.skills} 个技能` : '',
    counts.knowledge ? `${counts.knowledge} 条知识` : '',
    counts.devices ? `${counts.devices} 台设备（含导出的插件包）` : '',
  ].filter(Boolean);
  return parts.length ? `会一起删除他名下的${parts.join('、')}，无法恢复。` : '他名下还没有任何数据。';
}

export function Users() {
  const { message } = AntApp.useApp();
  const [users, setUsers] = useState<UserInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [resetFor, setResetFor] = useState<UserInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [createForm] = Form.useForm<CreateValues>();
  const [resetForm] = Form.useForm<ResetValues>();

  const load = useCallback(async () => {
    try {
      setUsers(await api.get<UserInfo[]>('/api/users'));
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void load();
  }, [load]);

  const create = async () => {
    const values = await createForm.validateFields().catch(() => null);
    if (!values) return;
    setBusy(true);
    try {
      const user = await api.post<UserInfo>('/api/users', { username: values.username.trim(), password: values.password });
      message.success(`已创建用户 ${user.username}，把用户名和密码告诉对方就可以登录了`);
      setCreating(false);
      await load();
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const reset = async () => {
    if (!resetFor) return;
    const values = await resetForm.validateFields().catch(() => null);
    if (!values) return;
    setBusy(true);
    try {
      await api.put(`/api/users/${resetFor.id}/password`, { newPassword: values.newPassword });
      message.success(`${resetFor.username} 的密码已重置，对方需要用新密码重新登录`);
      setResetFor(null);
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (user: UserInfo) => {
    setBusy(true);
    try {
      await api.delete(`/api/users/${user.id}`);
      message.success({ content: `已删除用户 ${user.username} 和他名下的全部数据`, duration: 8 });
      await load();
    } catch (err) {
      message.error({ content: errorText(err), duration: 8 });
    } finally {
      setBusy(false);
    }
  };

  const columns: TableColumnsType<UserInfo> = [
    {
      title: '用户名',
      dataIndex: 'username',
      render: (value: string, user) => (
        <Space size={8}>
          <Typography.Text strong>{value}</Typography.Text>
          {user.isAdmin ? (
            <Tag color="geekblue" style={{ marginInlineEnd: 0 }}>
              管理员
            </Tag>
          ) : null}
        </Space>
      ),
    },
    { title: '创建时间', dataIndex: 'createdAt', width: 175, render: (value: number) => <Typography.Text type="secondary">{formatTime(value)}</Typography.Text> },
    {
      title: '名下数据',
      render: (_, user) => (
        <Typography.Text type="secondary">
          主机 {user.counts.sshHosts} · 连接 {user.counts.dbConnections} · 技能 {user.counts.skills} · 知识 {user.counts.knowledge} · 设备 {user.counts.devices}
        </Typography.Text>
      ),
    },
    {
      title: '操作',
      width: 220,
      render: (_, user) =>
        user.isAdmin ? (
          <Typography.Text type="secondary">内置管理员，不能重置或删除</Typography.Text>
        ) : (
          <Space size={0}>
            <Button
              type="link"
              size="small"
              onClick={() => {
                resetForm.resetFields();
                setResetFor(user);
              }}
            >
              重置密码
            </Button>
            <Popconfirm
              title={`删除用户 ${user.username}？`}
              description={dataSummary(user.counts)}
              okText="删除"
              okButtonProps={{ danger: true }}
              onConfirm={() => void remove(user)}
            >
              <Button type="link" size="small" danger>
                删除
              </Button>
            </Popconfirm>
          </Space>
        ),
    },
  ];

  return (
    <div>
      <PageHeader
        title="用户管理"
        description="平台上的全部账号。只有内置管理员能进这里；每个用户的数据互相隔离，管理员也看不到别人的主机和凭证。"
        extra={
          <>
            <Button icon={<ReloadOutlined />} onClick={() => void load()}>
              刷新
            </Button>
            <Button
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => {
                createForm.resetFields();
                setCreating(true);
              }}
            >
              新建用户
            </Button>
          </>
        }
      />
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 12 }}
        message="新建的都是普通用户"
        description="登录后只能维护自己的主机、数据库连接、技能、知识和设备，看不到也改不了别人的。平台不开放自助注册，密码忘了由管理员在这里重置。"
      />
      <Table<UserInfo>
        rowKey="id"
        loading={loading}
        dataSource={users}
        columns={columns}
        pagination={false}
        locale={{ emptyText: '还没有其他用户。点右上角「新建用户」创建一个。' }}
      />

      <Modal title="新建用户" open={creating} onCancel={() => setCreating(false)} onOk={() => void create()} okText="创建" confirmLoading={busy} destroyOnClose>
        <Form<CreateValues> form={createForm} layout="vertical" requiredMark={false} style={{ marginTop: 16 }}>
          <Form.Item name="username" label="用户名" rules={[{ required: true, message: '请输入用户名' }, { pattern: USERNAME_PATTERN, message: USERNAME_MESSAGE }]} extra="登录时使用，创建后不能改。">
            <Input maxLength={64} autoComplete="off" />
          </Form.Item>
          <Form.Item name="password" label="初始密码" rules={[{ required: true, message: '请输入密码' }, PASSWORD_RULE]} extra="至少 8 位。告诉对方之后，让对方登录并在顶栏「修改密码」里改掉。">
            <Input.Password autoComplete="new-password" />
          </Form.Item>
          <Form.Item name="confirm" label="确认密码" dependencies={['password']} rules={[{ required: true, message: '请再输入一次密码' }, passwordConfirmRule('password')]}>
            <Input.Password autoComplete="new-password" />
          </Form.Item>
        </Form>
      </Modal>

      <Modal title={`重置 ${resetFor?.username ?? ''} 的密码`} open={resetFor !== null} onCancel={() => setResetFor(null)} onOk={() => void reset()} okText="重置" confirmLoading={busy} destroyOnClose>
        <Form<ResetValues> form={resetForm} layout="vertical" requiredMark={false} style={{ marginTop: 16 }}>
          <Form.Item name="newPassword" label="新密码" rules={[{ required: true, message: '请输入新密码' }, PASSWORD_RULE]} extra="重置后对方已经登录的会话会全部失效，需要用新密码重新登录。">
            <Input.Password autoComplete="new-password" />
          </Form.Item>
          <Form.Item name="confirm" label="确认新密码" dependencies={['newPassword']} rules={[{ required: true, message: '请再输入一次新密码' }, passwordConfirmRule('newPassword')]}>
            <Input.Password autoComplete="new-password" />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
