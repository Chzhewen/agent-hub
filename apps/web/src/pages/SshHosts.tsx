/** SSH 主机：列表、增删改、测试连接。 */
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { App as AntApp, Alert, Button, Checkbox, Drawer, Form, Input, InputNumber, Popconfirm, Select, Space, Table, Tag, Tooltip, Typography, type TableColumnsType } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import type { SshAuthKind, SshHost, TestResult } from '@hub/shared';
import { api, errorText } from '../api.ts';
import { PageHeader, Tags, TestResultTag } from '../components.tsx';
import { formatTime, testOutcome } from '../fmt.ts';

interface HostFormValues {
  alias: string;
  host: string;
  port: number;
  user: string;
  authKind: SshAuthKind;
  password?: string;
  privateKey?: string;
  passphrase?: string;
  env?: string;
  tags: string[];
  description?: string;
  timeoutMs: number;
}

interface TestResponse {
  result: TestResult;
  host: SshHost;
  hostKey: { known: boolean; changed: boolean; fingerprint: string } | null;
}

type Editing = SshHost | 'new' | null;

export function SshHosts() {
  const { message } = AntApp.useApp();
  const [hosts, setHosts] = useState<SshHost[]>([]);
  const [loading, setLoading] = useState(true);
  const [keyword, setKeyword] = useState('');
  const [editing, setEditing] = useState<Editing>(null);
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [clearSecret, setClearSecret] = useState(false);
  const [form] = Form.useForm<HostFormValues>();
  const authKind = Form.useWatch('authKind', form);

  const load = useCallback(async () => {
    try {
      setHosts(await api.get<SshHost[]>('/api/ssh-hosts'));
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void load();
  }, [load]);

  const open = (target: Exclude<Editing, null>) => {
    setClearSecret(false);
    setEditing(target);
    if (target === 'new') {
      form.setFieldsValue({ alias: '', host: '', port: 22, user: 'root', authKind: 'password', tags: [], timeoutMs: 15_000 });
    } else {
      form.setFieldsValue({
        alias: target.alias,
        host: target.host,
        port: target.port,
        user: target.user,
        authKind: target.authKind,
        tags: target.tags ?? [],
        env: target.env,
        description: target.description,
        timeoutMs: target.timeoutMs ?? 15_000,
        password: undefined,
        privateKey: undefined,
        passphrase: undefined,
      });
    }
  };

  const save = async () => {
    if (!editing) return;
    const values = await form.validateFields().catch(() => null);
    if (!values) return;
    const body = {
      ...values,
      // 编辑时留空表示不改；勾了"清除"才把已保存的凭证删掉
      password: clearSecret ? '' : values.password || undefined,
      privateKey: clearSecret ? '' : values.privateKey || undefined,
      passphrase: values.passphrase || undefined,
      env: values.env || undefined,
      description: values.description || undefined,
    };
    setSaving(true);
    try {
      if (editing === 'new') await api.post('/api/ssh-hosts', body);
      else await api.put(`/api/ssh-hosts/${editing.id}`, body);
      message.success(editing === 'new' ? '已添加' : '已保存');
      setEditing(null);
      await load();
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const test = async (host: SshHost) => {
    setTestingId(host.id);
    try {
      const res = await api.post<TestResponse>(`/api/ssh-hosts/${host.id}/test`);
      setHosts((list) => list.map((item) => (item.id === host.id ? res.host : item)));
      const keyNote = res.result.ok && res.hostKey && !res.hostKey.known ? `（首次连接，已记录主机指纹 ${res.hostKey.fingerprint}）` : '';
      const text = testOutcome(host.alias, res.result);
      if (res.result.ok) message.success({ content: `${text}${keyNote}`, duration: 6 });
      else message.error({ content: text, duration: 8 });
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setTestingId(null);
    }
  };

  const remove = async (host: SshHost) => {
    try {
      await api.delete(`/api/ssh-hosts/${host.id}`);
      message.success(`已删除 ${host.alias}`);
      await load();
    } catch (err) {
      message.error(errorText(err));
    }
  };

  const isEdit = editing !== null && editing !== 'new';

  const columns: TableColumnsType<SshHost> = [
    {
      title: '别名',
      dataIndex: 'alias',
      render: (value: string) => <Typography.Text strong>{value}</Typography.Text>,
    },
    {
      title: '地址',
      render: (_, host) => (
        <span className="mono" style={{ whiteSpace: 'nowrap' }}>
          {host.host}:{host.port}
        </span>
      ),
    },
    { title: '用户', dataIndex: 'user' },
    {
      title: '认证',
      render: (_, host) =>
        host.hasSecret ? (
          <Tag style={{ marginInlineEnd: 0 }}>{host.authKind === 'key' ? '密钥' : '密码'}</Tag>
        ) : (
          <Tooltip title="没有凭证，agent 无法登录这台主机">
            <Tag color="warning" style={{ marginInlineEnd: 0 }}>
              未填{host.authKind === 'key' ? '私钥' : '密码'}
            </Tag>
          </Tooltip>
        ),
    },
    { title: '环境 / 标签', width: 170, render: (_, host) => <Tags values={[host.env, ...(host.tags ?? [])]} /> },
    {
      title: '说明',
      dataIndex: 'description',
      ellipsis: true,
      render: (value: string | undefined) => value || <Typography.Text type="secondary">—</Typography.Text>,
    },
    {
      title: '最近测试',
      width: 190,
      render: (_, host) => (
        <div>
          <TestResultTag result={host.lastTest} />
          {host.lastTest ? (
            <div className="nowrap" style={{ fontSize: 12, color: '#8c8c8c' }}>
              {formatTime(host.lastTest.at)}
            </div>
          ) : null}
        </div>
      ),
    },
    {
      title: '操作',
      width: 230,
      render: (_, host) => (
        <Space size={0}>
          <Button type="link" size="small" loading={testingId === host.id} onClick={() => void test(host)}>
            测试
          </Button>
          <Button type="link" size="small" onClick={() => open(host)}>
            编辑
          </Button>
          <Popconfirm title={`删除主机 ${host.alias}？`} description="已导出的插件会在下次同步后看不到它。" okText="删除" okButtonProps={{ danger: true }} onConfirm={() => void remove(host)}>
            <Button type="link" size="small" danger>
              删除
            </Button>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  const shown = keyword.trim()
    ? hosts.filter((host) => [host.alias, host.host, host.user, host.env, host.description, ...(host.tags ?? [])].filter(Boolean).join(' ').toLowerCase().includes(keyword.trim().toLowerCase()))
    : hosts;

  return (
    <div>
      <PageHeader
        title="SSH 主机"
        description="在这里维护服务器列表。agent 通过插件工具登录这些主机，对话里只需要说别名；凭证不会出现在对话里。"
        extra={
          <>
            <Input.Search allowClear placeholder="搜索别名、地址、标签、说明" style={{ width: 280 }} onSearch={setKeyword} onChange={(event) => !event.target.value && setKeyword('')} />
            <Button icon={<ReloadOutlined />} onClick={() => void load()}>
              刷新
            </Button>
            <Button type="primary" icon={<PlusOutlined />} onClick={() => open('new')}>
              添加主机
            </Button>
          </>
        }
      />

      {hosts.length > 0 && hosts.some((host) => !host.hasSecret) ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message={`有 ${hosts.filter((host) => !host.hasSecret).length} 台主机还没有凭证`}
          description="这些主机在列表里标着「未填密码 / 未填私钥」，agent 登录时会失败。点「编辑」补填。"
        />
      ) : null}

      <Table<SshHost>
        rowKey="id"
        loading={loading}
        dataSource={shown}
        columns={columns}
        pagination={{ pageSize: 20, showSizeChanger: true, showTotal: (total) => `共 ${total} 台` }}
        locale={{ emptyText: '还没有主机。点右上角「添加主机」，或回到概览从 DSH 导入。' }}
      />

      <Drawer
        title={isEdit ? `编辑主机 ${editing.alias}` : '添加主机'}
        width={520}
        open={editing !== null}
        onClose={() => setEditing(null)}
        destroyOnClose={false}
        forceRender
        extra={
          <Space>
            <Button onClick={() => setEditing(null)}>取消</Button>
            <Button type="primary" loading={saving} onClick={() => void save()}>
              保存
            </Button>
          </Space>
        }
      >
        <Form<HostFormValues> form={form} layout="vertical" requiredMark={false}>
          <Form.Item name="alias" label="别名" rules={[{ required: true, message: '请输入别名' }, { pattern: /^[a-zA-Z0-9][\w.-]*$/, message: '只能包含字母、数字、下划线、点、连字符' }]} extra="对话里用它指定主机，例如「到 build 机上看下负载」。">
            <Input disabled={isEdit} placeholder="build" />
          </Form.Item>
          <Space style={{ display: 'flex' }} align="start">
            <Form.Item name="host" label="地址" rules={[{ required: true, message: '请输入地址' }]} style={{ flex: 1 }}>
              <Input placeholder="192.168.1.10 或主机名" />
            </Form.Item>
            <Form.Item name="port" label="端口" rules={[{ required: true, message: '请输入端口' }]}>
              <InputNumber min={1} max={65535} style={{ width: 110 }} />
            </Form.Item>
          </Space>
          <Form.Item name="user" label="用户" rules={[{ required: true, message: '请输入用户' }]}>
            <Input placeholder="root" />
          </Form.Item>
          <Form.Item name="authKind" label="认证方式">
            <Select
              options={[
                { value: 'password', label: '密码' },
                { value: 'key', label: '私钥' },
              ]}
            />
          </Form.Item>
          {authKind === 'key' ? (
            <>
              <Form.Item
                name="privateKey"
                label="私钥"
                extra={isEdit && editing.hasSecret && !clearSecret ? '已保存私钥。留空保持不变。' : 'OpenSSH / PEM 格式，-----BEGIN ... PRIVATE KEY----- 开头的整段内容'}
              >
                <Input.TextArea rows={6} className="code-area" autoComplete="off" />
              </Form.Item>
              <Form.Item name="passphrase" label="私钥口令（没有可不填）" extra={isEdit && editing.hasSecret && !clearSecret ? '留空保持不变' : undefined}>
                <Input.Password autoComplete="new-password" />
              </Form.Item>
            </>
          ) : (
            <Form.Item name="password" label="密码" extra={isEdit && editing.hasSecret && !clearSecret ? '已保存密码。留空保持不变。' : undefined}>
              <Input.Password autoComplete="new-password" placeholder={isEdit ? '••••••••' : '请输入密码'} />
            </Form.Item>
          )}
          {isEdit && editing.hasSecret ? (
            <Form.Item>
              <Checkbox checked={clearSecret} onChange={(event) => setClearSecret(event.target.checked)}>
                清除已保存的凭证
              </Checkbox>
            </Form.Item>
          ) : null}
          <Form.Item name="env" label="环境（可选）" extra="例如 生产 / 测试 / 办公网，会作为标签展示给 agent">
            <Input placeholder="生产" maxLength={32} style={{ width: 220 }} />
          </Form.Item>
          <Form.Item name="tags" label="标签（可选）">
            <Select mode="tags" placeholder="输入后回车添加" open={false} suffixIcon={null} tokenSeparators={[',', '，']} />
          </Form.Item>
          <Form.Item name="description" label="说明（可选）" extra="写给 agent 看的：这台机器是做什么的、上面有哪些服务、操作时要注意什么">
            <Input.TextArea rows={3} maxLength={1000} showCount placeholder="构建机，部署了订单服务的测试环境；磁盘空间紧张，清理前先确认" />
          </Form.Item>
          <Form.Item name="timeoutMs" label="连接超时（毫秒）">
            <InputNumber min={1000} max={120000} step={1000} style={{ width: 140 }} />
          </Form.Item>
        </Form>
      </Drawer>
    </div>
  );
}
