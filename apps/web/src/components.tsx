/** 各页面共用的小组件。 */
import { CheckCircleOutlined, CloseCircleOutlined, CopyOutlined, LockOutlined } from '@ant-design/icons';
import { App as AntApp, Button, Form, Input, Modal, Space, Table, Tag, Tooltip, Typography, type FormRule } from 'antd';
import { useState, type CSSProperties, type ReactNode } from 'react';
import type { TestResult } from '@hub/shared';
import { api, errorText } from './api.ts';
import { formatDuration, formatTime } from './fmt.ts';

export function PageHeader({ title, description, extra }: { title: ReactNode; description?: ReactNode; extra?: ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, marginBottom: 16 }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <Typography.Title level={4} style={{ margin: 0 }}>
          {title}
        </Typography.Title>
        {description ? (
          <Typography.Paragraph type="secondary" style={{ margin: '4px 0 0' }}>
            {description}
          </Typography.Paragraph>
        ) : null}
      </div>
      {extra ? <Space wrap style={{ flex: 'none', justifyContent: 'flex-end' }}>{extra}</Space> : null}
    </div>
  );
}

/** 复制到剪贴板并提示；浏览器不允许自动复制时提示手动复制。 */
export function useCopy(): (text: string) => void {
  const { message } = AntApp.useApp();
  return (text: string) => {
    navigator.clipboard
      .writeText(text)
      .then(() => message.success('已复制'))
      .catch(() => message.warning('浏览器不允许自动复制，请手动选中复制'));
  };
}

export function CopyButton({ text, label = '复制', size = 'small' }: { text: string; label?: string; size?: 'small' | 'middle' }) {
  const copy = useCopy();
  return (
    <Button size={size} icon={<CopyOutlined />} onClick={() => copy(text)}>
      {label}
    </Button>
  );
}

/** 最近一次连接测试的结果，鼠标悬停看详情。 */
export function TestResultTag({ result }: { result: TestResult | null }) {
  if (!result) return <Typography.Text type="secondary">未测试</Typography.Text>;
  const detail = [`${formatTime(result.at)} · ${formatDuration(result.durationMs)}`, result.message, result.detail ?? ''].filter(Boolean).join('\n');
  return (
    <Tooltip title={<div style={{ whiteSpace: 'pre-wrap', maxWidth: 480 }}>{detail}</div>}>
      <Tag color={result.ok ? 'success' : 'error'} icon={result.ok ? <CheckCircleOutlined /> : <CloseCircleOutlined />} style={{ marginInlineEnd: 0 }}>
        {result.ok ? '正常' : '失败'}
      </Tag>
    </Tooltip>
  );
}

function renderCell(value: unknown): ReactNode {
  if (value === null || value === undefined) return <Typography.Text type="secondary">NULL</Typography.Text>;
  if (value === '[REDACTED]') return <Typography.Text type="warning">[REDACTED]</Typography.Text>;
  if (typeof value === 'object') return <span className="mono">{JSON.stringify(value)}</span>;
  return String(value);
}

/** 查询结果表：列名来自结果本身，单元格太长时悬停看全文。 */
export function DataTable({ columns, rows, pageSize = 50 }: { columns: string[]; rows: unknown[][]; pageSize?: number }) {
  return (
    <Table<Record<string, unknown>>
      size="small"
      rowKey={(_, index) => String(index)}
      dataSource={rows.map((row) => Object.fromEntries(columns.map((column, i) => [column, row[i]])))}
      pagination={{ pageSize, size: 'small', showSizeChanger: true, showTotal: (total) => `共 ${total} 行` }}
      scroll={{ x: 'max-content' }}
      columns={columns.map((column, index) => ({
        title: column,
        key: `${column}#${index}`,
        render: (_: unknown, record: Record<string, unknown>) => renderCell(record[column]),
        ellipsis: { showTitle: false },
      }))}
    />
  );
}

/** 一组标签；一个都没有时显示占位符。 */
export function Tags({ values, color }: { values: Array<string | undefined | null>; color?: string }) {
  const list = values.filter((v): v is string => Boolean(v));
  if (list.length === 0) return <Typography.Text type="secondary">—</Typography.Text>;
  return (
    <Space size={4} wrap>
      {list.map((value) => (
        <Tag key={value} color={color} style={{ marginInlineEnd: 0 }}>
          {value}
        </Tag>
      ))}
    </Space>
  );
}

/** 可点击复制的长文本（路径、绑定码等）。 */
export function CopyableText({ text, className, style }: { text: string; className?: string; style?: CSSProperties }) {
  const copy = useCopy();
  return (
    <Typography.Text className={className} style={style} copyable={{ text, onCopy: () => copy(text) }}>
      {text}
    </Typography.Text>
  );
}

/** 两次输入的密码要一致；配合 Form.Item 的 dependencies 使用。 */
export function passwordConfirmRule(field: string): FormRule {
  return ({ getFieldValue }) => ({
    validator: (_rule, value) => (!value || getFieldValue(field) === value ? Promise.resolve() : Promise.reject(new Error('两次输入的密码不一致'))),
  });
}

interface PasswordValues {
  currentPassword: string;
  newPassword: string;
  confirm: string;
}

/** 顶栏的「修改密码」：改自己的密码。改完后别的设备上的登录会失效。 */
export function ChangePassword() {
  const { message } = AntApp.useApp();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form] = Form.useForm<PasswordValues>();

  const openDialog = () => {
    // 上次输入的密码不留在表单里
    form.resetFields();
    setOpen(true);
  };

  const submit = async () => {
    const values = await form.validateFields().catch(() => null);
    if (!values) return;
    setBusy(true);
    try {
      await api.post('/api/auth/password', { currentPassword: values.currentPassword, newPassword: values.newPassword });
      message.success('密码已修改，其他设备上的登录已失效');
      setOpen(false);
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  // 外面包一层 span：顶栏的 Space 会把片段里的每一项都当成一个子元素
  return (
    <span>
      <Button type="text" size="small" icon={<LockOutlined />} onClick={openDialog}>
        修改密码
      </Button>
      <Modal title="修改密码" open={open} onCancel={() => setOpen(false)} onOk={() => void submit()} okText="修改" confirmLoading={busy} destroyOnClose>
        <Form<PasswordValues> form={form} layout="vertical" requiredMark={false} style={{ marginTop: 16 }}>
          <Form.Item name="currentPassword" label="当前密码" rules={[{ required: true, message: '请输入当前密码' }]}>
            <Input.Password autoComplete="current-password" />
          </Form.Item>
          <Form.Item name="newPassword" label="新密码" rules={[{ required: true, message: '请输入新密码' }, { min: 8, message: '新密码至少 8 位' }]} extra="至少 8 位。改完后其他设备上的登录会失效，需要重新登录。">
            <Input.Password autoComplete="new-password" />
          </Form.Item>
          <Form.Item name="confirm" label="确认新密码" dependencies={['newPassword']} rules={[{ required: true, message: '请再输入一次新密码' }, passwordConfirmRule('newPassword')]}>
            <Input.Password autoComplete="new-password" />
          </Form.Item>
        </Form>
      </Modal>
    </span>
  );
}
