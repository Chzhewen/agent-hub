/** 数据库连接：列表、增删改、测试与采集，以及单个连接的表结构浏览和只读查询。 */
import {
  ArrowLeftOutlined,
  DatabaseOutlined,
  EditOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
  TableOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { App as AntApp, Alert, Button, Card, Checkbox, Drawer, Empty, Form, Input, InputNumber, Modal, Popconfirm, Select, Space, Switch, Table, Tabs, Tag, Tooltip, Typography, type TableColumnsType } from 'antd';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ENGINE_DEFAULT_PORT, ENGINE_LABELS, type DbConnection, type DbEngine, type DbSchema, type SchemaTable, type TestResult } from '@hub/shared';
import { ApiError, api, errorText } from '../api.ts';
import { DataTable, PageHeader, TestResultTag } from '../components.tsx';
import { formatDuration, formatTime, testOutcome } from '../fmt.ts';

const ENGINE_COLOR: Record<DbEngine, string> = { mysql: 'blue', doris: 'gold', postgres: 'cyan' };

interface ConnFormValues {
  name: string;
  engine: DbEngine;
  host: string;
  port: number;
  database: string;
  user: string;
  password?: string;
  ssl: boolean;
  /** 界面上的说法是"允许写入"，接口里是 readOnly。 */
  writable: boolean;
  rowLimit: number;
  queryTimeoutSec: number;
  redactColumns: string[];
  notes?: string;
}

type Editing = DbConnection | 'new' | null;

interface QueryResponse {
  columns: string[];
  rows: unknown[][];
  rowCount: number;
  truncated: boolean;
  redacted: string[];
  durationMs: number;
}

/** 表名里的引号：PostgreSQL 用双引号，MySQL / Doris 用反引号。 */
function quote(engine: DbEngine, name: string): string {
  return engine === 'postgres' ? `"${name.replace(/"/g, '""')}"` : `\`${name.replace(/`/g, '``')}\``;
}

function KeyTags({ keys }: { keys: string }) {
  const list = keys.split(',').map((k) => k.trim()).filter(Boolean);
  if (list.length === 0) return <Typography.Text type="secondary">—</Typography.Text>;
  const color: Record<string, string> = { PRI: 'gold', UNI: 'geekblue', MUL: 'green' };
  return (
    <Space size={2} wrap>
      {list.map((key) => (
        <Tag key={key} color={color[key] ?? 'default'} style={{ marginInlineEnd: 0 }}>
          {key}
        </Tag>
      ))}
    </Space>
  );
}

function NoteCell({ note, onEdit }: { note: string; onEdit: () => void }) {
  return (
    <Space size={4} style={{ width: '100%' }}>
      <Typography.Paragraph ellipsis={{ rows: 2, tooltip: note }} style={{ margin: 0, flex: 1, minWidth: 0 }}>
        {note || <Typography.Text type="secondary">未填写</Typography.Text>}
      </Typography.Paragraph>
      <Button type="text" size="small" icon={<EditOutlined />} onClick={onEdit} aria-label="编辑业务说明" />
    </Space>
  );
}

/** 单个连接的详情：表结构（带可编辑的业务说明）和只读查询。 */
function ConnectionDetail({ conn, onBack, onChanged }: { conn: DbConnection; onBack: () => void; onChanged: () => void }) {
  const { message } = AntApp.useApp();
  const [schema, setSchema] = useState<DbSchema | null>(null);
  const [schemaLoading, setSchemaLoading] = useState(true);
  const [collecting, setCollecting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [selected, setSelected] = useState<SchemaTable | null>(null);
  const [filter, setFilter] = useState('');
  const [tab, setTab] = useState<'schema' | 'query'>('schema');
  const [noteTarget, setNoteTarget] = useState<{ tableName: string; columnName: string | null; note: string } | null>(null);
  const [savingNote, setSavingNote] = useState(false);
  const [sql, setSql] = useState('');
  const [limit, setLimit] = useState(100);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<QueryResponse | null>(null);
  const [queryError, setQueryError] = useState<string | null>(null);
  const [current, setCurrent] = useState<DbConnection>(conn);

  const loadSchema = useCallback(async () => {
    setSchemaLoading(true);
    try {
      setSchema(await api.get<DbSchema | null>(`/api/db-connections/${conn.id}/schema`));
    } catch (err) {
      // 404 表示还没有采集过，不是错误
      if (!(err instanceof ApiError && err.status === 404)) message.error(errorText(err));
      setSchema(null);
    } finally {
      setSchemaLoading(false);
    }
  }, [conn.id, message]);

  useEffect(() => {
    void loadSchema();
  }, [loadSchema]);

  const collect = async () => {
    setCollecting(true);
    try {
      const next = await api.post<DbSchema>(`/api/db-connections/${conn.id}/collect`);
      setSchema(next);
      setSelected(null);
      message.success(`已采集 ${next.tables.length} 张表${next.warnings.length ? `，${next.warnings.length} 条提醒` : ''}`);
      if (next.warnings.length) message.warning(next.warnings[0]);
      onChanged();
    } catch (err) {
      message.error({ content: errorText(err), duration: 8 });
    } finally {
      setCollecting(false);
    }
  };

  const test = async () => {
    setTesting(true);
    try {
      const res = await api.post<{ result: TestResult; connection: DbConnection }>(`/api/db-connections/${conn.id}/test`);
      setCurrent(res.connection);
      const text = testOutcome(conn.name, res.result);
      if (res.result.ok) message.success({ content: text, duration: 6 });
      else {
        // 没保存密码的连接是按空密码连的：失败时提醒一下，免得以为是漏填了
        const hint = res.connection.hasSecret ? '' : '（这个连接没有保存密码，是按空密码连接的；需要密码的话点「编辑」补填）';
        message.error({ content: `${text}${hint}`, duration: 8 });
      }
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setTesting(false);
    }
  };

  const saveNote = async () => {
    if (!noteTarget) return;
    setSavingNote(true);
    try {
      const next = await api.put<DbSchema>(`/api/db-connections/${conn.id}/annotations`, {
        schemaName: selected?.schema,
        tableName: noteTarget.tableName,
        columnName: noteTarget.columnName,
        note: noteTarget.note,
      });
      setSchema(next);
      setSelected((prev) => (prev ? next.tables.find((t) => t.schema === prev.schema && t.name === prev.name) ?? prev : prev));
      setNoteTarget(null);
      message.success('业务说明已保存，插件下次同步时生效');
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setSavingNote(false);
    }
  };

  const run = async (statement: string, rowLimit: number) => {
    setRunning(true);
    setQueryError(null);
    try {
      const res = await api.post<QueryResponse>(`/api/db-connections/${conn.id}/query`, { sql: statement, limit: rowLimit });
      setResult(res);
    } catch (err) {
      setResult(null);
      setQueryError(errorText(err));
    } finally {
      setRunning(false);
    }
  };

  const preview = (table: SchemaTable) => {
    const statement = `SELECT * FROM ${quote(conn.engine, table.schema)}.${quote(conn.engine, table.name)} LIMIT 50`;
    setSql(statement);
    setTab('query');
    void run(statement, 50);
  };

  const tables = useMemo(() => {
    if (!schema) return [];
    const wanted = filter.trim().toLowerCase();
    return wanted
      ? schema.tables.filter((t) => [t.name, t.comment, t.note, t.schema].filter(Boolean).join(' ').toLowerCase().includes(wanted))
      : schema.tables;
  }, [schema, filter]);

  const tableColumns: TableColumnsType<SchemaTable> = [
    {
      title: '表',
      render: (_, table) => (
        <div style={{ minWidth: 0 }}>
          <div className="ellipsis">
            <Typography.Text strong>{table.name}</Typography.Text>
          </div>
          {table.note || table.comment ? (
            <div className="ellipsis">
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {table.note || table.comment}
              </Typography.Text>
            </div>
          ) : null}
        </div>
      ),
    },
    {
      title: '行数',
      dataIndex: 'rows',
      width: 80,
      align: 'right',
      render: (value: number | null) => (value === null ? '—' : value >= 10_000 ? `${Math.round(value / 1000)}k` : value),
    },
    {
      title: '字段',
      width: 60,
      align: 'right',
      render: (_, table) => table.columns.length,
    },
  ];

  const actions = (
    <Space wrap>
      <Button icon={<ReloadOutlined />} loading={testing} onClick={() => void test()}>
        测试连接
      </Button>
      <Button type="primary" icon={<DatabaseOutlined />} loading={collecting} onClick={() => void collect()}>
        {schema ? '重新采集表结构' : '采集表结构'}
      </Button>
    </Space>
  );

  return (
    <div>
      <PageHeader
        title={
          <Space size={8}>
            <Tag color={ENGINE_COLOR[current.engine]} style={{ marginInlineEnd: 0 }}>
              {ENGINE_LABELS[current.engine]}
            </Tag>
            {current.name}
          </Space>
        }
        description={
          <>
            <span className="mono">
              {current.user}@{current.host}:{current.port}/{current.database}
            </span>
            {' · '}
            {current.readOnly === false ? <Tag color="volcano">可写</Tag> : <Tag>只读</Tag>}
            {current.ssl ? <Tag>SSL</Tag> : null}
            {current.notes ? <span> · {current.notes}</span> : null}
            {schema ? ` · 表结构采集于 ${formatTime(schema.collectedAt)}` : ''}
          </>
        }
        extra={
          <>
            <Button icon={<ArrowLeftOutlined />} onClick={onBack}>
              返回列表
            </Button>
            {actions}
          </>
        }
      />

      {!schema && !schemaLoading ? (
        <Card>
          <Empty description={<span>还没有采集表结构。<br />采集后可以在这里浏览表和字段、写业务说明，agent 写 SQL 前也会先看这些说明。</span>}>
            <Button type="primary" icon={<DatabaseOutlined />} loading={collecting} onClick={() => void collect()}>
              采集表结构
            </Button>
          </Empty>
        </Card>
      ) : null}

      {schema ? (
        <Tabs
          activeKey={tab}
          onChange={(key) => setTab(key as 'schema' | 'query')}
          items={[
            {
              key: 'schema',
              label: (
                <span>
                  <TableOutlined /> 表结构（{schema.tables.length}）
                </span>
              ),
              children: (
                <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start' }}>
                  <Card size="small" style={{ width: 280, flex: 'none' }} styles={{ body: { padding: 8 } }}>
                    <Input allowClear prefix={<SearchOutlined />} placeholder="搜索表名、注释、说明" value={filter} onChange={(event) => setFilter(event.target.value)} style={{ marginBottom: 8 }} />
                    <Table<SchemaTable>
                      size="small"
                      rowKey={(table) => `${table.schema}.${table.name}`}
                      loading={schemaLoading}
                      dataSource={tables}
                      columns={tableColumns}
                      pagination={false}
                      scroll={{ y: 'calc(100vh - 330px)' }}
                      showHeader={false}
                      rowClassName={(table) => (selected && selected.schema === table.schema && selected.name === table.name ? 'row-selected' : '')}
                      onRow={(table) => ({ onClick: () => setSelected(table), style: { cursor: 'pointer' } })}
                      locale={{ emptyText: filter ? '没有匹配的表' : '没有表' }}
                    />
                  </Card>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    {selected ? (
                      <Card
                        size="small"
                        title={
                          <Space size={8}>
                            <Typography.Text strong className="mono">
                              {selected.schema}.{selected.name}
                            </Typography.Text>
                            <Typography.Text type="secondary">{selected.type}</Typography.Text>
                            {selected.rows !== null ? <Typography.Text type="secondary">约 {selected.rows} 行</Typography.Text> : null}
                          </Space>
                        }
                        extra={
                          <Space size={0}>
                            <Button size="small" onClick={() => preview(selected)}>
                              预览数据
                            </Button>
                          </Space>
                        }
                      >
                        <div style={{ marginBottom: 12 }}>
                          <Typography.Text type="secondary">数据库注释：</Typography.Text>
                          {selected.comment || '—'}
                        </div>
                        <div style={{ marginBottom: 12, display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                          <div style={{ width: 84, flex: 'none', paddingTop: 4 }}>
                            <Typography.Text type="secondary">业务说明</Typography.Text>
                          </div>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <NoteCell note={selected.note} onEdit={() => setNoteTarget({ tableName: selected.name, columnName: null, note: selected.note })} />
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              写给 agent 看的：这张表的用途、常用的过滤条件、哪些状态值是什么意思。
                            </Typography.Text>
                          </div>
                        </div>
                        <Table<SchemaTable['columns'][number]>
                          size="small"
                          rowKey="name"
                          pagination={false}
                          dataSource={selected.columns}
                          // 定宽按比例分配，不出现横向滚动；窄窗口下长的类型名、默认值在单元格内换行
                          tableLayout="fixed"
                          columns={[
                            { title: '字段', dataIndex: 'name', width: '14%', render: (value: string) => <span className="mono wrap">{value}</span> },
                            { title: '类型', dataIndex: 'type', width: '18%', render: (value: string) => <span className="mono wrap">{value}</span> },
                            {
                              title: '可空',
                              dataIndex: 'nullable',
                              width: 52,
                              render: (value: boolean) => (value ? '是' : <Typography.Text type="secondary">否</Typography.Text>),
                            },
                            { title: '键', dataIndex: 'key', width: 100, render: (value: string) => <KeyTags keys={value} /> },
                            {
                              title: '默认值',
                              dataIndex: 'default',
                              width: '22%',
                              render: (value: string | null) => (value ? <span className="mono wrap">{value}</span> : <Typography.Text type="secondary">—</Typography.Text>),
                            },
                            {
                              // 库里的注释和写给 agent 的业务说明放在一列：上面一行是注释，下面一行是业务说明
                              title: '注释 / 业务说明',
                              render: (_, column) => (
                                <>
                                  {column.comment ? <div>{column.comment}</div> : null}
                                  <NoteCell note={column.note} onEdit={() => setNoteTarget({ tableName: selected.name, columnName: column.name, note: column.note })} />
                                </>
                              ),
                            },
                          ]}
                        />
                        {selected.foreignKeys.length ? (
                          <div style={{ marginTop: 12 }}>
                            <Typography.Text type="secondary">外键：</Typography.Text>
                            {selected.foreignKeys.map((fk) => (
                              <div key={fk.name} className="mono" style={{ fontSize: 12 }}>
                                {fk.columns.join(', ')} → {fk.refSchema}.{fk.refTable}（{fk.refColumns.join(', ')}）
                              </div>
                            ))}
                          </div>
                        ) : null}
                      </Card>
                    ) : (
                      <Card size="small">
                        <Empty description="点左边的表查看字段、外键和业务说明" image={Empty.PRESENTED_IMAGE_SIMPLE} />
                      </Card>
                    )}
                  </div>
                </div>
              ),
            },
            {
              key: 'query',
              label: (
                <span>
                  <ThunderboltOutlined /> 只读查询
                </span>
              ),
              children: (
                <Card size="small">
                  <Alert
                    type="info"
                    showIcon
                    style={{ marginBottom: 12 }}
                    message="平台上的查询只读"
                    description="只允许查询语句，会话本身也是只读的，最多返回下方设置的行数。配置了脱敏的列在这里同样会被替换成 [REDACTED]。"
                  />
                  <Input.TextArea
                    className="code-area"
                    rows={5}
                    value={sql}
                    onChange={(event) => setSql(event.target.value)}
                    placeholder={`SELECT * FROM ${quote(conn.engine, '表名')} LIMIT 20`}
                    style={{ marginBottom: 8 }}
                    onPressEnter={(event) => {
                      if (event.ctrlKey || event.metaKey) {
                        event.preventDefault();
                        if (sql.trim()) void run(sql, limit);
                      }
                    }}
                  />
                  <Space wrap style={{ marginBottom: 12 }}>
                    <Button type="primary" icon={<ThunderboltOutlined />} loading={running} disabled={!sql.trim()} onClick={() => void run(sql, limit)}>
                      执行
                    </Button>
                    <Space>
                      最多返回
                      <InputNumber min={1} max={500} value={limit} onChange={(value) => setLimit(Number(value) || 100)} style={{ width: 90 }} />
                      行
                    </Space>
                    <Typography.Text type="secondary">Ctrl + Enter 执行</Typography.Text>
                  </Space>
                  {queryError ? <Alert type="error" showIcon style={{ marginBottom: 12 }} message="查询没有执行" description={<span className="mono">{queryError}</span>} /> : null}
                  {result ? (
                    <>
                      <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
                        共 {result.rowCount} 行 · 用时 {formatDuration(result.durationMs)}
                        {result.truncated ? (
                          <Tag color="warning" style={{ marginLeft: 8 }}>
                            结果没有全部返回
                          </Tag>
                        ) : null}
                        {result.redacted.length ? <Tag style={{ marginLeft: 8 }}>已脱敏：{result.redacted.join('、')}</Tag> : null}
                      </Typography.Paragraph>
                      <DataTable columns={result.columns} rows={result.rows} />
                    </>
                  ) : null}
                </Card>
              ),
            },
          ]}
        />
      ) : null}

      <Modal
        title={
          <span>
            业务说明：<span className="mono">{noteTarget ? `${selected?.schema}.${noteTarget.tableName}${noteTarget.columnName ? `.${noteTarget.columnName}` : ''}` : ''}</span>
          </span>
        }
        open={noteTarget !== null}
        onCancel={() => setNoteTarget(null)}
        onOk={() => void saveNote()}
        okText="保存"
        confirmLoading={savingNote}
        destroyOnClose
      >
        <Typography.Paragraph type="secondary">这段说明会随同步交给 agent，写 SQL 之前它会先读到。写清楚用途、取值含义和注意事项；留空表示删除说明。</Typography.Paragraph>
        <Input.TextArea rows={6} maxLength={2000} showCount value={noteTarget?.note ?? ''} onChange={(event) => setNoteTarget((prev) => (prev ? { ...prev, note: event.target.value } : prev))} />
      </Modal>
    </div>
  );
}

export function Databases() {
  const { message } = AntApp.useApp();
  const [conns, setConns] = useState<DbConnection[]>([]);
  const [loading, setLoading] = useState(true);
  const [openId, setOpenId] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing>(null);
  const [saving, setSaving] = useState(false);
  const [clearSecret, setClearSecret] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [form] = Form.useForm<ConnFormValues>();

  const load = useCallback(async () => {
    try {
      setConns(await api.get<DbConnection[]>('/api/db-connections'));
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
      form.setFieldsValue({ name: '', engine: 'mysql', host: '', port: 3306, database: '', user: '', ssl: false, writable: false, rowLimit: 500, queryTimeoutSec: 30, redactColumns: [] });
    } else {
      form.setFieldsValue({
        name: target.name,
        engine: target.engine,
        host: target.host,
        port: target.port,
        database: target.database,
        user: target.user,
        ssl: target.ssl ?? false,
        writable: target.readOnly === false,
        rowLimit: target.rowLimit ?? 500,
        queryTimeoutSec: target.queryTimeoutSec ?? 30,
        redactColumns: target.redactColumns ?? [],
        notes: target.notes,
        password: undefined,
      });
    }
  };

  const save = async () => {
    if (!editing) return;
    const values = await form.validateFields().catch(() => null);
    if (!values) return;
    const body = {
      name: values.name,
      engine: values.engine,
      host: values.host,
      port: values.port,
      database: values.database,
      user: values.user,
      password: clearSecret ? '' : values.password || undefined,
      ssl: values.ssl,
      readOnly: !values.writable,
      rowLimit: values.rowLimit,
      queryTimeoutSec: values.queryTimeoutSec,
      redactColumns: values.redactColumns,
      notes: values.notes || undefined,
    };
    setSaving(true);
    try {
      if (editing === 'new') await api.post('/api/db-connections', body);
      else await api.put(`/api/db-connections/${editing.id}`, body);
      message.success(editing === 'new' ? '已添加' : '已保存');
      setEditing(null);
      await load();
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const test = async (conn: DbConnection) => {
    setTestingId(conn.id);
    try {
      const res = await api.post<{ result: TestResult; connection: DbConnection }>(`/api/db-connections/${conn.id}/test`);
      setConns((list) => list.map((item) => (item.id === conn.id ? res.connection : item)));
      const text = testOutcome(conn.name, res.result);
      if (res.result.ok) message.success({ content: text, duration: 6 });
      else {
        // 没保存密码的连接是按空密码连的：失败时提醒一下，免得以为是漏填了
        const hint = res.connection.hasSecret ? '' : '（这个连接没有保存密码，是按空密码连接的；需要密码的话点「编辑」补填）';
        message.error({ content: `${text}${hint}`, duration: 8 });
      }
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setTestingId(null);
    }
  };

  const remove = async (conn: DbConnection) => {
    try {
      await api.delete(`/api/db-connections/${conn.id}`);
      message.success(`已删除 ${conn.name}`);
      await load();
    } catch (err) {
      message.error(errorText(err));
    }
  };

  const isEdit = editing !== null && editing !== 'new';
  const current = openId ? conns.find((conn) => conn.id === openId) : null;

  const columns: TableColumnsType<DbConnection> = [
    {
      title: '名称',
      dataIndex: 'name',
      render: (value: string, conn) => (
        <Button type="link" size="small" style={{ padding: 0 }} onClick={() => setOpenId(conn.id)}>
          {value}
        </Button>
      ),
    },
    {
      title: '引擎',
      dataIndex: 'engine',
      render: (value: DbEngine) => (
        <Tag color={ENGINE_COLOR[value]} style={{ marginInlineEnd: 0 }}>
          {ENGINE_LABELS[value]}
        </Tag>
      ),
    },
    {
      title: '库',
      render: (_, conn) => (
        <span className="mono" style={{ whiteSpace: 'nowrap' }}>
          {conn.host}:{conn.port}/{conn.database}
        </span>
      ),
    },
    { title: '用户', dataIndex: 'user' },
    {
      title: '模式',
      render: (_, conn) =>
        conn.readOnly === false ? (
          <Tooltip title="可写连接：agent 可以用 db_exec 执行写入">
            <Tag color="volcano" style={{ marginInlineEnd: 0 }}>
              可写
            </Tag>
          </Tooltip>
        ) : (
          <Tag style={{ marginInlineEnd: 0 }}>只读</Tag>
        ),
    },
    {
      title: '密码',
      // 不填密码是正常配置（比如内网不设密码的库），不做成警告
      render: (_, conn) =>
        conn.hasSecret ? (
          <Typography.Text type="secondary">已保存</Typography.Text>
        ) : (
          <Tooltip title="没有保存密码，按空密码连接">
            <Tag style={{ marginInlineEnd: 0 }}>空密码</Tag>
          </Tooltip>
        ),
    },
    {
      title: '表结构',
      render: (_, conn) => (conn.lastCollectedAt ? formatTime(conn.lastCollectedAt) : <Typography.Text type="secondary">未采集</Typography.Text>),
    },
    {
      title: '最近测试',
      render: (_, conn) => <TestResultTag result={conn.lastTest} />,
    },
    {
      title: '说明',
      dataIndex: 'notes',
      ellipsis: true,
      render: (value: string | undefined) => value || <Typography.Text type="secondary">—</Typography.Text>,
    },
    {
      title: '操作',
      width: 250,
      render: (_, conn) => (
        <Space size={0}>
          <Button type="link" size="small" loading={testingId === conn.id} onClick={() => void test(conn)}>
            测试
          </Button>
          <Button type="link" size="small" onClick={() => open(conn)}>
            编辑
          </Button>
          <Popconfirm title={`删除连接 ${conn.name}？`} description="业务说明会一起删除。已导出的插件会在下次同步后看不到它。" okText="删除" okButtonProps={{ danger: true }} onConfirm={() => void remove(conn)}>
            <Button type="link" size="small" danger>
              删除
            </Button>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  if (current) return <ConnectionDetail key={current.id} conn={current} onBack={() => setOpenId(null)} onChanged={() => void load()} />;

  return (
    <div>
      <PageHeader
        title="数据库"
        description="维护 MySQL / Doris / PostgreSQL 连接，采集表结构并写业务说明。agent 写 SQL 之前会先读这些说明，让查询更准。"
        extra={
          <>
            <Button icon={<ReloadOutlined />} onClick={() => void load()}>
              刷新
            </Button>
            <Button type="primary" icon={<PlusOutlined />} onClick={() => open('new')}>
              添加连接
            </Button>
          </>
        }
      />

      {conns.length > 0 && conns.some((conn) => !conn.lastCollectedAt) ? (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 12 }}
          message={`有 ${conns.filter((conn) => !conn.lastCollectedAt).length} 个连接还没有采集表结构`}
          description="点连接名进入详情，点「采集表结构」。采集后才能浏览字段、写业务说明。"
        />
      ) : null}

      <Table<DbConnection>
        rowKey="id"
        loading={loading}
        dataSource={conns}
        columns={columns}
        pagination={false}
        locale={{ emptyText: '还没有数据库连接。点右上角「添加连接」，或回到概览从 DSH 导入。' }}
      />

      <Drawer
        title={isEdit ? `编辑连接 ${editing.name}` : '添加连接'}
        width={560}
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
        <Form<ConnFormValues> form={form} layout="vertical" requiredMark={false}>
          <Form.Item name="name" label="名称" rules={[{ required: true, message: '请输入名称' }, { pattern: /^[a-zA-Z0-9][\w.-]*$/, message: '只能包含字母、数字、下划线、点、连字符' }]} extra="对话里用它指定数据库，例如「查一下订单库里昨天的订单」。">
            <Input disabled={isEdit} placeholder="orders" />
          </Form.Item>
          <Form.Item name="engine" label="引擎">
            <Select
              options={Object.entries(ENGINE_LABELS).map(([value, label]) => ({ value, label }))}
              onChange={(value: DbEngine) => form.setFieldValue('port', ENGINE_DEFAULT_PORT[value])}
            />
          </Form.Item>
          <Space style={{ display: 'flex' }} align="start">
            <Form.Item name="host" label="地址" rules={[{ required: true, message: '请输入地址' }]} style={{ flex: 1 }}>
              <Input />
            </Form.Item>
            <Form.Item name="port" label="端口" rules={[{ required: true, message: '请输入端口' }]}>
              <InputNumber min={1} max={65535} style={{ width: 110 }} />
            </Form.Item>
          </Space>
          <Form.Item name="database" label="数据库" rules={[{ required: true, message: '请输入数据库' }]}>
            <Input placeholder="数据库名" />
          </Form.Item>
          <Form.Item name="user" label="用户" rules={[{ required: true, message: '请输入用户' }]}>
            <Input />
          </Form.Item>
          <Form.Item
            name="password"
            label="密码"
            extra={isEdit && editing.hasSecret && !clearSecret ? '已保存密码。留空保持不变。' : '不是必填：不设密码的库（比如内网的 Doris）留空，按空密码连接。'}
          >
            <Input.Password autoComplete="new-password" placeholder={isEdit && editing.hasSecret ? '••••••••' : '没有密码就留空'} />
          </Form.Item>
          {isEdit && editing.hasSecret ? (
            <Form.Item>
              <Checkbox checked={clearSecret} onChange={(event) => setClearSecret(event.target.checked)}>
                清除已保存的密码
              </Checkbox>
            </Form.Item>
          ) : null}
          <Form.Item label="写入" extra="默认只读：agent 只能查询。打开后 agent 可以在这个库上执行 INSERT / UPDATE / DELETE / DDL，是否放行由各 agent 平台的权限设置决定。">
            <Space>
              <Form.Item name="writable" valuePropName="checked" noStyle>
                <Switch checkedChildren="可写" unCheckedChildren="只读" />
              </Form.Item>
            </Space>
          </Form.Item>
          <Form.Item name="ssl" label="SSL" valuePropName="checked" extra="连接要求加密传输时打开（MySQL / Doris 不校验证书）">
            <Checkbox>使用 SSL 连接</Checkbox>
          </Form.Item>
          <Space style={{ display: 'flex' }} align="start">
            <Form.Item name="rowLimit" label="单次查询最多返回行数" extra="没有 LIMIT 的查询自动补上" style={{ flex: 1 }}>
              <InputNumber min={1} max={10_000} step={100} style={{ width: '100%' }} />
            </Form.Item>
            <Form.Item name="queryTimeoutSec" label="查询超时（秒）" style={{ flex: 1 }}>
              <InputNumber min={1} max={600} style={{ width: '100%' }} />
            </Form.Item>
          </Space>
          <Form.Item name="redactColumns" label="脱敏列（可选）" extra="这些列的值不会交给 agent，例如 phone、id_card">
            <Select mode="tags" placeholder="输入列名后回车" open={false} suffixIcon={null} tokenSeparators={[',', '，']} />
          </Form.Item>
          <Form.Item name="notes" label="说明（可选）" extra="写给 agent 看的：这个库是做什么的、有哪些重要的表">
            <Input.TextArea rows={3} maxLength={4000} showCount />
          </Form.Item>
          <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 0 }}>
            保存后请点「测试连接」确认能连上；表结构和业务说明要在连接详情里单独「采集表结构」。
          </Typography.Paragraph>
        </Form>
      </Drawer>
    </div>
  );
}
