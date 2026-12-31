/** 技能与知识库：同一套"列表 + 编辑器"的两种表现。 */
import { EyeInvisibleOutlined, ImportOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { Alert, App as AntApp, Button, Card, Drawer, Empty, Form, Input, Popconfirm, Select, Space, Switch, Table, Tag, Tooltip, Typography, type TableColumnsType } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import type { KnowledgeFormat } from '@hub/shared';
import { api, errorText } from '../api.ts';
import { useAuth } from '../auth.tsx';
import { PageHeader } from '../components.tsx';
import { formatTime } from '../fmt.ts';
import { SkillImport } from './SkillImport.tsx';

type Kind = 'skill' | 'knowledge';

interface Item {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  /** 技能的 SKILL.md 正文。 */
  body?: string;
  /** 知识的原文。 */
  content?: string;
  format?: KnowledgeFormat;
  /** 技能的附属文件（导入时带进来的），接口里只给路径和大小。 */
  files?: Array<{ path: string; size: number }>;
}

interface FormValues {
  name: string;
  description: string;
  enabled: boolean;
  body: string;
  content: string;
  format: KnowledgeFormat;
}

const COPY: Record<
  Kind,
  {
    title: string;
    description: string;
    noun: string;
    contentLabel: string;
    contentExtra: string;
    contentPlaceholder: string;
    exampleName: string;
    exampleDescription: string;
  }
> = {
  skill: {
    title: '技能',
    noun: '技能',
    description: '把反复要向 agent 交代的做法写成技能，或者把本机已有的技能导进来：做什么、按什么步骤、有哪些注意事项。同步后每个技能都是一个独立的技能，agent 在合适的时机会自动使用。',
    contentLabel: '正文',
    contentExtra: 'Markdown，写步骤和要点。不需要写开头的那段元数据（名称和说明），同步时会自动加上。',
    contentPlaceholder: '## 适用场景\n\n……\n\n## 步骤\n\n1. ……\n2. ……\n\n## 注意\n\n- ……',
    exampleName: 'release-checklist',
    exampleDescription: '发版前的检查清单。需要上线、回滚或验证发布结果时使用。',
  },
  knowledge: {
    title: '知识库',
    noun: '知识',
    description: '放给 agent 查的资料：环境对应关系、端口、编码规则、接口约定等。同步后每条知识都是一个独立的技能，agent 需要时会读原文，不会凭记忆改写其中的数据。',
    contentLabel: '内容',
    contentExtra: 'Markdown 原样放入；YAML / JSON 放进代码块，agent 按需引用。',
    contentPlaceholder: 'prod:\n  web: 80\n  db: 5432',
    exampleName: 'env-ports',
    exampleDescription: '各环境的服务端口和中间件地址。',
  },
};

function Library({ kind }: { kind: Kind }) {
  const copy = COPY[kind];
  const { message } = AntApp.useApp();
  // 从本机导入技能读的是平台所在机器上的文件，只有管理员能用
  const { isAdmin } = useAuth();
  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<Item | 'new' | null>(null);
  const [saving, setSaving] = useState(false);
  const [importing, setImporting] = useState(false);
  /** 编辑时带附属文件的技能：把文件清单留下来给抽屉里显示。 */
  const [editingFiles, setEditingFiles] = useState<Array<{ path: string; size: number }>>([]);
  const [form] = Form.useForm<FormValues>();
  const base = `/api/${kind === 'skill' ? 'skills' : 'knowledge'}`;

  const load = useCallback(async () => {
    try {
      setItems(await api.get<Item[]>(base));
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [base, message]);

  useEffect(() => {
    void load();
  }, [load]);

  const open = async (target: Exclude<typeof editing, null>) => {
    setEditing(target);
    if (target === 'new') {
      setEditingFiles([]);
      form.setFieldsValue({ name: '', description: '', enabled: true, body: '', content: '', format: 'markdown' });
      return;
    }
    try {
      const full = await api.get<Item>(`${base}/${target.id}`);
      setEditingFiles(full.files ?? []);
      form.setFieldsValue({
        name: full.name,
        description: full.description,
        enabled: full.enabled,
        body: full.body ?? '',
        content: full.content ?? '',
        format: full.format ?? 'markdown',
      });
    } catch (err) {
      message.error(errorText(err));
    }
  };

  const save = async () => {
    if (!editing) return;
    const values = await form.validateFields().catch(() => null);
    if (!values) return;
    const body = kind === 'skill' ? { name: values.name, description: values.description, enabled: values.enabled, body: values.body } : { name: values.name, description: values.description, enabled: values.enabled, format: values.format, content: values.content };
    setSaving(true);
    try {
      if (editing === 'new') await api.post(base, body);
      else await api.put(`${base}/${editing.id}`, body);
      message.success(kind === 'skill' ? '技能已保存，插件下次同步时生效' : '知识已保存，插件下次同步时生效');
      setEditing(null);
      await load();
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const toggle = async (item: Item) => {
    try {
      const full = await api.get<Item>(`${base}/${item.id}`);
      const body = kind === 'skill' ? { name: full.name, description: full.description, enabled: !full.enabled, body: full.body } : { name: full.name, description: full.description, enabled: !full.enabled, format: full.format, content: full.content };
      await api.put(`${base}/${item.id}`, body);
      await load();
    } catch (err) {
      message.error(errorText(err));
    }
  };

  const remove = async (item: Item) => {
    try {
      await api.delete(`${base}/${item.id}`);
      message.success(`已删除 ${item.name}`);
      await load();
    } catch (err) {
      message.error(errorText(err));
    }
  };

  const isEdit = editing !== null && editing !== 'new';

  const columns: TableColumnsType<Item> = [
    {
      title: '名称',
      dataIndex: 'name',
      width: 260,
      // 名称很长时省略，悬停看全名；不折成两行
      ellipsis: { showTitle: false },
      render: (value: string, item) => (
        <Space size={6}>
          <Typography.Text strong className="mono" title={value} style={{ whiteSpace: 'nowrap' }}>
            {value}
          </Typography.Text>
          {!item.enabled ? (
            <Tag icon={<EyeInvisibleOutlined />} style={{ marginInlineEnd: 0 }}>
              已停用
            </Tag>
          ) : null}
        </Space>
      ),
    },
    { title: '说明', dataIndex: 'description', ellipsis: true },
    ...(kind === 'knowledge' ? [{ title: '格式', dataIndex: 'format', width: 100, render: (value: string) => <Tag style={{ marginInlineEnd: 0 }}>{value}</Tag> }] : []),
    ...(kind === 'skill'
      ? [
          {
            title: '附件',
            width: 110,
            render: (_: unknown, item: Item) =>
              item.files && item.files.length > 0 ? (
                <Tooltip title={<div style={{ whiteSpace: 'pre-wrap' }}>{item.files.slice(0, 12).map((file) => file.path).join('\n')}{item.files.length > 12 ? `\n…共 ${item.files.length} 个` : ''}</div>}>
                  <Tag style={{ marginInlineEnd: 0, cursor: 'help' }}>{item.files.length} 个文件</Tag>
                </Tooltip>
              ) : (
                <Typography.Text type="secondary">—</Typography.Text>
              ),
          },
        ]
      : []),
    {
      title: '同步后的目录',
      width: 200,
      render: (_, item) => (
        <Typography.Text type="secondary" className="mono" style={{ fontSize: 12 }}>
          {kind === 'skill' ? 'hub-' : 'hub-ref-'}
          {item.name.length > 60 ? item.name.slice(0, 60) : item.name}/SKILL.md
        </Typography.Text>
      ),
    },
    { title: '更新时间', dataIndex: 'updatedAt', width: 175, render: (value: number) => <Typography.Text type="secondary">{formatTime(value)}</Typography.Text> },
    {
      title: '操作',
      width: 160,
      render: (_, item) => (
        <Space size={0}>
          <Button type="link" size="small" onClick={() => void open(item)}>
            编辑
          </Button>
          <Button type="link" size="small" onClick={() => void toggle(item)}>
            {item.enabled ? '停用' : '启用'}
          </Button>
          <Popconfirm title={`删除${copy.noun} ${item.name}？`} description="已导出的插件会在下次同步后移除对应的技能目录。" okText="删除" okButtonProps={{ danger: true }} onConfirm={() => void remove(item)}>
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
        title={copy.title}
        description={copy.description}
        extra={
          <>
            <Button icon={<ReloadOutlined />} onClick={() => void load()}>
              刷新
            </Button>
            {kind === 'skill' && isAdmin ? (
              <Button icon={<ImportOutlined />} onClick={() => setImporting(true)}>
                导入技能
              </Button>
            ) : null}
            <Button type="primary" icon={<PlusOutlined />} onClick={() => void open('new')}>
              添加{copy.noun}
            </Button>
          </>
        }
      />
      <Table<Item>
        rowKey="id"
        loading={loading}
        dataSource={items}
        columns={columns}
        pagination={false}
        // 窗口窄时表格自己横向滚动，不把名称挤成两行
        scroll={{ x: kind === 'skill' ? 1170 : 1070 }}
        expandable={{
          expandedRowRender: (item) => (
            <Card size="small" styles={{ body: { padding: 12, background: '#fafafa' } }}>
              <pre className="code-area" style={{ margin: 0, maxHeight: 360, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                {kind === 'skill' ? item.body : item.format === 'markdown' ? item.content : `\`\`\`${item.format}\n${item.content}\n\`\`\``}
              </pre>
            </Card>
          ),
        }}
        locale={{ emptyText: `还没有${copy.noun}。点右上角「添加${copy.noun}」${kind === 'skill' && isAdmin ? '，或点「导入技能」把本机已有的技能导进来' : ''}。` }}
      />

      {kind === 'skill' && isAdmin ? <SkillImport open={importing} onClose={() => setImporting(false)} onDone={() => void load()} /> : null}

      <Drawer
        title={isEdit ? `编辑${copy.noun} ${editing.name}` : `添加${copy.noun}`}
        width={720}
        open={editing !== null}
        onClose={() => setEditing(null)}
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
        {kind === 'skill' && isEdit && editingFiles.length > 0 ? (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 16 }}
            message={`这个技能带 ${editingFiles.length} 个附属文件`}
            description={
              <>
                导入时一起带进来的，会随技能同步到 agent 的技能目录，这里不能编辑；要更新它们，删掉这个技能后重新导入。
                <br />
                <Typography.Text type="secondary" className="mono" style={{ fontSize: 12, wordBreak: 'break-all' }}>
                  {editingFiles.slice(0, 15).map((file) => file.path).join('、')}
                  {editingFiles.length > 15 ? ` …等 ${editingFiles.length} 个` : ''}
                </Typography.Text>
              </>
            }
          />
        ) : null}
        <Form<FormValues> form={form} layout="vertical" requiredMark={false}>
          <Form.Item
            name="name"
            label="名称"
            rules={[{ required: true, message: '请输入名称' }, { pattern: /^[a-z0-9][a-z0-9-]*$/, message: '只能用小写字母、数字和连字符' }]}
            extra="同步后作为技能目录名和技能名，保存后不建议再改。"
          >
            <Input disabled={isEdit} placeholder={copy.exampleName} className="mono" />
          </Form.Item>
          <Form.Item name="description" label="说明" rules={[{ required: true, message: '请输入说明' }]} extra="一句话写清楚这是什么、什么时候用。agent 靠这句话判断要不要用它。">
            <Input.TextArea rows={2} maxLength={1024} showCount placeholder={copy.exampleDescription} />
          </Form.Item>
          {kind === 'knowledge' ? (
            <Form.Item name="format" label="格式" extra="决定同步时怎么放进技能：Markdown 原样放入，YAML / JSON 放进代码块。">
              <Select
                style={{ width: 200 }}
                options={[
                  { value: 'markdown', label: 'Markdown' },
                  { value: 'yaml', label: 'YAML' },
                  { value: 'json', label: 'JSON' },
                ]}
              />
            </Form.Item>
          ) : null}
          <Form.Item name={kind === 'skill' ? 'body' : 'content'} label={copy.contentLabel} rules={[{ required: true, message: '请输入内容' }]} extra={copy.contentExtra}>
            <Input.TextArea className="code-area" autoSize={{ minRows: 16, maxRows: 32 }} placeholder={copy.contentPlaceholder} />
          </Form.Item>
          <Form.Item name="enabled" label="启用" valuePropName="checked" extra="停用后不同步给插件，已落盘的技能目录会在下次同步时移除。">
            <Switch checkedChildren="启用" unCheckedChildren="停用" />
          </Form.Item>
        </Form>
      </Drawer>
    </div>
  );
}

export function Skills() {
  return <Library kind="skill" />;
}

export function Knowledge() {
  return <Library kind="knowledge" />;
}
