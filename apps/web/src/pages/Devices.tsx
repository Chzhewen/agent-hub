/** 导出与设备：为每个 agent 平台建一台"设备"，导出对应的插件包。 */
import { CopyOutlined, DownloadOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { App as AntApp, Alert, Button, Card, Drawer, Select, Form, Input, InputNumber, Modal, Popconfirm, Radio, Space, Steps, Table, Tag, Tooltip, Typography, type TableColumnsType } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { PLATFORM_LABELS, PLATFORMS, usesMarketplace, type Device, type Platform } from '@hub/shared';
import { api, errorText } from '../api.ts';
import { CopyButton, CopyableText, PageHeader, useCopy } from '../components.tsx';
import { formatAgo, formatTime } from '../fmt.ts';

const PLATFORM_COLOR: Record<Platform, string> = { zcode: 'geekblue', codex: 'purple', dsh: 'orange', workbuddy: 'cyan' };

const PLATFORM_NOTE: Record<Platform, string> = {
  zcode: '安装 Skill 自动配置 ZCode 的用户级 MCP 服务，也可以手动添加插件市场。',
  codex: '安装 Skill 自动更新当前用户的 Codex MCP 配置。',
  dsh: '安装 Skill 自动更新 DeepSeek Harness 桌面版的 MCP 配置。',
  workbuddy: '安装 Skill 会为 WorkBuddy 桌面版添加 Agent Hub MCP 连接器，保留已有连接器。',
};

const DEFAULT_NAME: Record<Platform, string> = { zcode: '我的 ZCode', codex: '我的 Codex', dsh: '我的 DSH', workbuddy: '我的 WorkBuddy' };

interface ExportResponse {
  bindCode: string;
  /** 插件包里有没有带同步配置。 */
  embedded: boolean;
  steps: string[];
  dirs: { marketDir: string; installDir: string; zipPath: string; keyPath: string } | null;
}

interface ScopeValues {
  sshHostIds: string[];
  dbConnectionIds: string[];
}
interface SecurityEvent { seq: number; action: string; target: string; at: number }
type Option = { label: string; value: string };

function ScopeFields({ hosts, databases }: { hosts: Option[]; databases: Option[] }) {
  return <>
    <Form.Item name="sshHostIds" label="允许使用的 SSH 主机" extra="留空表示不允许访问。新增主机需要单独授权。">
      <Select mode="multiple" optionFilterProp="label" allowClear options={hosts} placeholder="不授权 SSH 主机" />
    </Form.Item>
    <Form.Item name="dbConnectionIds" label="允许使用的数据库" extra="留空表示不允许访问。技能和知识仍会同步。">
      <Select mode="multiple" optionFilterProp="label" allowClear options={databases} placeholder="不授权数据库" />
    </Form.Item>
  </>;
}

interface CreateValues extends ScopeValues {
  name: string;
  platform: Platform;
  syncMode: 'auto' | 'bind';
  intervalSec: number;
}

interface SettingValues extends ScopeValues {
  autoSync: boolean;
  intervalSec: number;
}

const unzipHelp = {
  Windows: '右键点击 ZIP，选择「全部解压」或「全部提取」，然后打开解压后的文件夹。',
  macOS: '在 Finder 中双击 ZIP 解压，再打开解压后的文件夹。',
  Linux: '在文件管理器中将 ZIP 提取到独立文件夹，再打开该文件夹。',
};

function DownloadCard({ platform, download, embedded }: { platform: Platform; download: string; embedded: boolean }) {
  const [os, setOs] = useState<keyof typeof unzipHelp>(() =>
    /Mac/i.test(navigator.platform) ? 'macOS' : /Linux/i.test(navigator.platform) ? 'Linux' : 'Windows',
  );
  const command = `node agent-hub/dist/server.mjs install-info ${platform}`;
  return (
    <Card
      size="small"
      title="下载到使用插件的电脑"
      extra={<Button type="primary" icon={<DownloadOutlined />} href={download} download>下载插件 ZIP</Button>}
    >
      <Space direction="vertical" style={{ width: '100%' }}>
        <Radio.Group size="small" optionType="button" options={Object.keys(unzipHelp)} value={os} onChange={(e) => setOs(e.target.value)} />
        <Typography.Text>{unzipHelp[os]}</Typography.Text>
        {usesMarketplace(platform) && (
          <Typography.Text>添加市场时，选择直接包含 <code>marketplace.json</code> 和 <code>agent-hub</code> 的文件夹。</Typography.Text>
        )}
        <Typography.Text type="secondary">
          {platform === 'zcode' ? '需要粘贴路径时，可在该文件夹内打开终端，运行以下命令获取实际目录。'
            : platform === 'codex' ? '仅在需要手动配置 Codex 时，在该文件夹内打开终端并运行以下命令。'
            : '在包含 agent-hub 的文件夹内打开终端，运行以下命令生成本机配置。'}
        </Typography.Text>
        <CopyableText className="mono" style={{ wordBreak: 'break-all' }} text={command} />
        {embedded && <Typography.Text type="warning">此包包含一次性激活码，请妥善保管，切勿分享。</Typography.Text>}
      </Space>
    </Card>
  );
}

const launchHelp = {
  Windows: '双击 install.cmd。',
  macOS: '双击 install.command。如果系统要求授权，请按提示确认。',
  Linux: '运行 install.sh，或在该目录打开终端执行 sh install.sh。',
};

function InstallSkillCard({ device, download, embedded }: { device: Device; download: string; embedded: boolean }) {
  const [os, setOs] = useState<keyof typeof launchHelp>(() =>
    /Mac/i.test(navigator.platform) ? 'macOS' : /Linux/i.test(navigator.platform) ? 'Linux' : 'Windows',
  );
  const label = PLATFORM_LABELS[device.platform];
  return (
    <Card size="small" title={`${label} 一键安装`} extra={
      <Button type="primary" icon={<DownloadOutlined />} href={`${download}?format=skill`} download>下载安装 Skill</Button>
    }>
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <Radio.Group size="small" optionType="button" options={Object.keys(launchHelp)} value={os} onChange={(e) => setOs(e.target.value)} />
        <Steps direction="vertical" size="small" items={[
          { title: '下载并解压', description: `${unzipHelp[os]}需要 Node.js 20 或更高版本。` },
          { title: '打开包含 SKILL.md 的文件夹', description: `${launchHelp[os]}安装器将备份已有配置，并为当前用户注册 ${label} 的 MCP 服务。` },
          { title: `重启 ${label}，新建会话`, description: embedded ? '首次同步由安装器完成。可发送「列出我的 SSH 主机」验证。' : '请使用下方绑定码绑定这台设备。' },
        ]} />
        <Typography.Text type="secondary">也可以让本机 Agent 按 SKILL.md 安装，或在该文件夹运行以下命令。任选一种方式即可。</Typography.Text>
        <CopyableText className="mono" text="node scripts/install.mjs" />
        {embedded && <Alert type="warning" showIcon message="安装包含一次性激活码，请勿分享或上传到聊天。安装完成后可以删除下载包及解压目录。" />}
      </Space>
    </Card>
  );
}

/** 远程安装使用下载包，本地部署可直接使用本机目录。 */
function ExportView({ data, device, onClose }: { data: ExportResponse; device: Device; onClose: () => void }) {
  const copy = useCopy();
  const [manual, setManual] = useState(false);
  const download = `/api/devices/${device.id}/download`;
  const hasMarket = usesMarketplace(device.platform);
  return (
    <Drawer title={`${device.name} 的插件已导出`} width={680} open onClose={onClose} destroyOnClose>
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <Radio.Group optionType="button" buttonStyle="solid" value={manual ? 'manual' : 'skill'} onChange={(e) => setManual(e.target.value === 'manual')}
          options={[{ label: '一键安装 Skill', value: 'skill' }, { label: '手动安装插件', value: 'manual' }]} />
        {!manual ? <InstallSkillCard device={device} download={download} embedded={data.embedded} /> : (
          <>
            {!data.dirs && <DownloadCard platform={device.platform} download={download} embedded={data.embedded} />}
            <Card size="small" title="安装步骤">
              <Steps
                direction="vertical"
                size="small"
                items={data.steps.map((text) => ({
                  title: <span style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{text}</span>,
                }))}
              />
            </Card>

            {data.dirs && (
              <Card
                size="small"
                title={hasMarket ? '本机插件市场目录' : '本机插件目录'}
                extra={<CopyButton text={hasMarket ? data.dirs.marketDir : data.dirs.installDir} label="复制目录" size="middle" />}
              >
                <CopyableText className="mono" style={{ wordBreak: 'break-all', fontSize: 13 }}
                  text={hasMarket ? data.dirs.marketDir : data.dirs.installDir} />
                {hasMarket && <Typography.Paragraph type="secondary" style={{ margin: '8px 0 0' }}>
                  在「添加插件市场」中选择此文件夹，里面有 marketplace.json。
                </Typography.Paragraph>}
              </Card>
            )}

          </>
        )}

        {data.embedded ? (
          <Alert type="info" showIcon message="请在导出后 10 分钟内安装，仅可激活一次"
            description="重新导出会让上一个未用的激活码失效。新安装激活后，原客户端将无法继续连接。每台电脑请单独创建设备。" />
        ) : (
          <Card size="small" title="绑定码（插件包里没有带同步配置）" extra={<CopyButton text={data.bindCode} label="复制绑定码" />}>
            <CopyableText className="mono" style={{ wordBreak: 'break-all' }} text={data.bindCode} />
            <Typography.Paragraph type="secondary" style={{ margin: '8px 0 0', fontSize: 12 }}>
              绑定码仅可使用一次，导出后 10 分钟内完成绑定。
              这台设备没有开自动同步：绑定后插件只在启动时和你要求时同步。
            </Typography.Paragraph>
          </Card>
        )}

        {manual && <Alert
          type="info"
          showIcon
          message="验证是否装好"
          description="新建一个任务，发送「列出我的 SSH 主机」。预期 agent 会调用 ssh_hosts 工具并返回平台上的主机列表；能力目录会以 hub- 开头的技能出现在技能列表里。"
        />}
      </Space>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 16 }}>
        <Space>
          {data.embedded ? null : (
            <Button icon={<CopyOutlined />} onClick={() => copy(data.bindCode)}>
              复制绑定码
            </Button>
          )}
          {manual && data.dirs && <Button icon={<DownloadOutlined />} href={download} download>下载插件 ZIP</Button>}
        </Space>
        <Button type={data.dirs ? 'primary' : 'default'} onClick={onClose}>
          完成
        </Button>
      </div>
    </Drawer>
  );
}

export function Devices() {
  const { message } = AntApp.useApp();
  const [hosts, setHosts] = useState<Option[]>([]);
  const [databases, setDatabases] = useState<Option[]>([]);
  const [events, setEvents] = useState<SecurityEvent[] | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [exportingId, setExportingId] = useState<string | null>(null);
  const [exported, setExported] = useState<{ data: ExportResponse; device: Device } | null>(null);
  const [settingsFor, setSettingsFor] = useState<Device | null>(null);
  const [bindFor, setBindFor] = useState<{ device: Device; code: string | null; embedded: boolean; error: string | null } | null>(null);
  const [form] = Form.useForm<CreateValues>();
  const [settingsForm] = Form.useForm<SettingValues>();
  const platform = Form.useWatch('platform', form) ?? 'zcode';
  const syncMode = Form.useWatch('syncMode', form) ?? 'auto';

  const load = useCallback(async () => {
    try {
      const [list, ssh, db] = await Promise.all([
        api.get<Device[]>('/api/devices'),
        api.get<{id: string; alias: string}[]>('/api/ssh-hosts'),
        api.get<{id: string; name: string}[]>('/api/db-connections'),
      ]);
      setHosts(ssh.map((h) => ({ label: h.alias, value: h.id })));
      setDatabases(db.map((d) => ({ label: d.name, value: d.id })));
      setDevices(list);
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void load();
  }, [load]);

  // 心跳一直在变：列表定时悄悄刷新；失败不打扰，手动点「刷新」时才提示
  useEffect(() => {
    const timer = setInterval(() => {
      void api.get<Device[]>('/api/devices').then(setDevices).catch(() => undefined);
    }, 30_000);
    return () => clearInterval(timer);
  }, []);

  const openCreate = () => {
    form.setFieldsValue({ sshHostIds: [], dbConnectionIds: [], name: DEFAULT_NAME.zcode, platform: 'zcode', syncMode: 'auto', intervalSec: 300 });
    setCreating(true);
  };

  const create = async () => {
    const values = await form.validateFields().catch(() => null);
    if (!values) return;
    setBusy(true);
    try {
      const created = await api.post<{ device: Device }>('/api/devices', {
        name: values.name.trim(),
        sshHostIds: values.sshHostIds,
        dbConnectionIds: values.dbConnectionIds,
        platform: values.platform,
        autoSync: values.syncMode === 'auto',
        intervalSec: values.intervalSec,
      });
      const data = await api.post<ExportResponse>(`/api/devices/${created.device.id}/export`);
      setCreating(false);
      setExported({ data, device: created.device });
      await load();
    } catch (err) {
      message.error({ content: errorText(err), duration: 8 });
    } finally {
      setBusy(false);
    }
  };

  const exportNow = async (device: Device) => {
    setExportingId(device.id);
    try {
      const data = await api.post<ExportResponse>(`/api/devices/${device.id}/export`);
      setExported({ data, device });
    } catch (err) {
      message.error({ content: errorText(err), duration: 8 });
    } finally {
      setExportingId(null);
    }
  };

  const showBindCode = async (device: Device) => {
    setBindFor({ device, code: null, embedded: device.autoSync, error: null });
    try {
      const res = await api.get<{ bindCode: string; embedded: boolean }>(`/api/devices/${device.id}/bind-code`);
      setBindFor({ device, code: res.bindCode, embedded: res.embedded, error: null });
    } catch (err) {
      setBindFor({ device, code: null, embedded: device.autoSync, error: errorText(err) });
    }
  };

  const saveSettings = async () => {
    if (!settingsFor) return;
    const values = await settingsForm.validateFields().catch(() => null);
    if (!values) return;
    setBusy(true);
    try {
      await api.put(`/api/devices/${settingsFor.id}`, values);
      message.success('同步设置已保存');
      setSettingsFor(null);
      await load();
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const rotate = async (device: Device) => {
    setBusy(true);
    try {
      await api.post(`/api/devices/${device.id}/rotate`);
      message.success({ content: `${device.name} 的凭证已重置。旧插件里的凭证已失效，需要重新导出并安装。`, duration: 8 });
      await load();
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (device: Device) => {
    setBusy(true);
    try {
      await api.post(`/api/devices/${device.id}/revoke`);
      message.success(`${device.name} 已撤销，对应插件无法再同步`);
      await load();
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (device: Device) => {
    setBusy(true);
    try {
      await api.delete(`/api/devices/${device.id}`);
      message.success(`已删除 ${device.name}，导出的插件包一并删除`);
      await load();
    } catch (err) {
      message.error({ content: errorText(err), duration: 8 });
    } finally {
      setBusy(false);
    }
  };

  const columns: TableColumnsType<Device> = [
    {
      title: '设备',
      dataIndex: 'name',
      render: (value: string, device) => (
        <Space size={8}>
          <div>
            <Typography.Text strong>{value}</Typography.Text>
            <div><Typography.Text type="secondary" style={{fontSize:12}}>SSH {device.sshHostIds?.length ?? '全部'} · 数据库 {device.dbConnectionIds?.length ?? '全部'}</Typography.Text></div>
            {!device.activatedAt && !device.revokedAt && <Tag color="orange">请安装新版并激活</Tag>}
          </div>
          {device.revokedAt ? (
            <Tag color="error" style={{ marginInlineEnd: 0 }}>
              已撤销
            </Tag>
          ) : null}
        </Space>
      ),
    },
    {
      title: '平台',
      dataIndex: 'platform',
      render: (value: Platform) => (
        <Tag color={PLATFORM_COLOR[value]} style={{ marginInlineEnd: 0 }}>
          {PLATFORM_LABELS[value]}
        </Tag>
      ),
    },
    {
      title: '同步',
      render: (_, device) => (device.autoSync ? `每 ${device.intervalSec} 秒自动同步` : <Tooltip title="插件包里不带凭证，安装后用绑定码配置">手动（用绑定码）</Tooltip>),
    },
    {
      title: '最近同步',
      render: (_, device) =>
        device.lastSyncAt ? (
          <span>
            {formatTime(device.lastSyncAt)}
            <Typography.Text type="secondary" style={{ marginLeft: 6 }}>
              版本 {device.lastVersion}
            </Typography.Text>
          </span>
        ) : (
          <Typography.Text type="secondary">插件还没有同步过</Typography.Text>
        ),
    },
    {
      title: '最近心跳',
      render: (_, device) =>
        device.lastHeartbeatAt ? (
          <span>
            {formatTime(device.lastHeartbeatAt)}
            <Typography.Text type="secondary" style={{ marginLeft: 6 }}>
              {formatAgo(device.lastHeartbeatAt)}
            </Typography.Text>
          </span>
        ) : (
          <Typography.Text type="secondary">还没有收到心跳</Typography.Text>
        ),
    },
    { title: '创建时间', dataIndex: 'createdAt', width: 170, render: (value: number) => <Typography.Text type="secondary">{formatTime(value)}</Typography.Text> },
    {
      title: '操作',
      width: 430,
      render: (_, device) => (
        <Space size={0} wrap>
          <Button type="link" size="small" loading={exportingId === device.id} disabled={Boolean(device.revokedAt)} onClick={() => void exportNow(device)}>
            安装 / 导出
          </Button>
          <Button type="link" size="small" disabled={Boolean(device.revokedAt)} onClick={() => void showBindCode(device)}>
            绑定码
          </Button>
          <Button type="link" size="small" disabled={Boolean(device.revokedAt)} onClick={() => {
            settingsForm.setFieldsValue({
              autoSync: device.autoSync, intervalSec: device.intervalSec,
              sshHostIds: hosts.filter((h) => device.sshHostIds === null || device.sshHostIds.includes(h.value)).map((h) => h.value),
              dbConnectionIds: databases.filter((d) => device.dbConnectionIds === null || device.dbConnectionIds.includes(d.value)).map((d) => d.value),
            });
            setSettingsFor(device);
          }}>
            授权与同步
          </Button>
          <Popconfirm
            title={`重置 ${device.name} 的凭证？`}
            description="旧凭证立刻失效：已经装好的插件会同步失败，需要重新导出并安装。"
            okText="重置"
            okButtonProps={{ danger: true }}
            onConfirm={() => void rotate(device)}
          >
            <Button type="link" size="small" danger>
              重置凭证
            </Button>
          </Popconfirm>
          {device.revokedAt ? null : (
            <Popconfirm title={`撤销 ${device.name}？`} description="新版客户端将无法新建连接。撤销不能清除旧版已下载的密码，设备丢失请更换目标凭证。" okText="撤销" okButtonProps={{ danger: true }} onConfirm={() => void revoke(device)}>
              <Button type="link" size="small" danger>
                撤销
              </Button>
            </Popconfirm>
          )}
          <Popconfirm
            title={`删除 ${device.name}？`}
            description="设备记录、导出的插件包和同步凭证会一起删除，无法恢复。已经装在 agent 平台上的插件会同步失败，需要在那边卸载；平台上维护的主机、数据库、技能不受影响。只是想让插件停下来，用「撤销」即可。"
            okText="删除"
            okButtonProps={{ danger: true }}
            onConfirm={() => void remove(device)}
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
        title="导出与设备"
        description="每台电脑的每个客户端单独创建设备。旧版设备请先检查授权范围，再重新导出并安装。"
        extra={
          <>
            <Button onClick={() => void api.get<SecurityEvent[]>('/api/security/events').then(setEvents).catch((err) => message.error(errorText(err)))}>安全记录</Button>
            <Button icon={<ReloadOutlined />} onClick={() => void load()}>
              刷新
            </Button>
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
              新建设备并导出
            </Button>
          </>
        }
      />

      <Drawer title="本账号最近 100 条安全记录" open={events !== null} onClose={() => setEvents(null)} width={680}>
        <Table<SecurityEvent> rowKey="seq" size="small" dataSource={events ?? []} columns={[
          { title: '时间', dataIndex: 'at', render: (at: number) => formatTime(at) },
          { title: '操作', dataIndex: 'action' },
          { title: '对象 ID', dataIndex: 'target', render: (id: string) => <span style={{wordBreak:'break-all'}}>{id}</span> },
        ]} />
      </Drawer>
      <Table<Device>
        rowKey="id"
        loading={loading}
        dataSource={devices}
        columns={columns}
        pagination={false}
        locale={{ emptyText: '还没有设备。点右上角「新建设备并导出」，选好平台后按步骤安装插件。' }}
      />

      <Modal
        title="新建设备并导出插件"
        open={creating}
        onCancel={() => setCreating(false)}
        onOk={() => void create()}
        okText="创建并导出"
        confirmLoading={busy}
        width={620}
        destroyOnClose
      >
        <Alert type="info" showIcon style={{ marginBottom: 16 }} message="同一个平台可以建多台设备" description="比如办公室电脑和家里电脑各一台。每台设备有自己的同步凭证，可以单独重置或撤销。" />
        <Form<CreateValues> form={form} layout="vertical" requiredMark={false}>
          <Form.Item name="platform" label="插件用在哪个平台">
            <Radio.Group
              onChange={(event) => {
                const next = event.target.value as Platform;
                const current = form.getFieldValue('name') as string | undefined;
                if (!current || (Object.values(DEFAULT_NAME) as string[]).includes(current)) form.setFieldValue('name', DEFAULT_NAME[next]);
              }}
            >
              {PLATFORMS.map((value) => (
                <Radio.Button key={value} value={value}>
                  {PLATFORM_LABELS[value]}
                </Radio.Button>
              ))}
            </Radio.Group>
          </Form.Item>
          <Typography.Paragraph type="secondary" style={{ marginTop: -8 }}>
            {PLATFORM_NOTE[platform]}
          </Typography.Paragraph>
          <Form.Item name="name" label="设备名称" rules={[{ required: true, message: '请输入设备名称' }]} extra="只是给你自己看的，例如「办公室电脑的 ZCode」。">
            <Input maxLength={64} />
          </Form.Item>
          <ScopeFields hosts={hosts} databases={databases} />
          <Form.Item name="syncMode" label="同步方式">
            <Radio.Group>
              <Radio.Button value="auto">自动同步（推荐）</Radio.Button>
              <Radio.Button value="bind">暂不同步</Radio.Button>
            </Radio.Group>
          </Form.Item>
          {syncMode === 'auto' ? (
            <>
              <Form.Item name="intervalSec" label="自动同步间隔（秒）" rules={[{ required: true, message: '请输入间隔' }]} extra="默认 5 分钟。装好之后也可以在对话里让 agent 调整，最小 30 秒。">
                <InputNumber min={30} max={86_400} step={30} style={{ width: 180 }} />
              </Form.Item>
              <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
                安装包包含 10 分钟内有效的一次性激活码。SSH 和数据库连接需要平台在线授权。
              </Typography.Paragraph>
            </>
          ) : (
            <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
              插件包里不带同步凭证，装好后什么也做不了。之后想启用时，在对话里把平台上的「绑定码」交给 agent（说「用这个绑定码绑定 Agent Hub」）即可。
            </Typography.Paragraph>
          )}
        </Form>
      </Modal>

      <Modal
        title={`同步设置：${settingsFor?.name ?? ''}`}
        open={settingsFor !== null}
        onCancel={() => setSettingsFor(null)}
        onOk={() => void saveSettings()}
        okText="保存"
        confirmLoading={busy}
        destroyOnClose
      >
        <Form<SettingValues> form={settingsForm} layout="vertical" requiredMark={false}>
          <Alert type="info" message="保存后仅授权选中的目标，未使用的安装码将失效。旧设备请重新安装，新增目标需手动勾选。" />
          <ScopeFields hosts={hosts} databases={databases} />
          <Form.Item name="autoSync" label="自动同步" valuePropName="checked" extra="关掉后：已经装好的插件不受影响；下次导出的插件包里不带同步凭证，需要用绑定码配置。">
            <Radio.Group>
              <Radio.Button value={true}>自动同步</Radio.Button>
              <Radio.Button value={false}>暂不同步</Radio.Button>
            </Radio.Group>
          </Form.Item>
          <Form.Item name="intervalSec" label="同步间隔（秒）" rules={[{ required: true, message: '请输入间隔' }]} extra="只对之后导出的插件生效。已装好的插件可以在对话里让它调用 hub_config 修改。">
            <InputNumber min={30} max={86_400} step={30} style={{ width: 180 }} />
          </Form.Item>
        </Form>
      </Modal>

      <Modal title={`绑定码：${bindFor?.device.name ?? ''}`} open={bindFor !== null} onCancel={() => setBindFor(null)} footer={null} width={640}>
        {bindFor?.error ? (
          <Alert type="warning" showIcon message="暂时拿不到绑定码" description={bindFor.error} />
        ) : bindFor?.code ? (
          <Space direction="vertical" style={{ width: '100%' }} size="middle">
            <CopyableText className="mono" style={{ wordBreak: 'break-all' }} text={bindFor.code} />
            <div>
              <CopyButton text={bindFor.code} label="复制绑定码" size="middle" />
            </div>
            <Alert
              type="info"
              showIcon
              message="怎么用"
              description={
                bindFor.embedded
                  ? '自动安装与手动绑定共用一次激活机会，请只选一种方式。'
                  : '在对话里对 agent 说「用这个绑定码绑定 Agent Hub：……」，agent 会调用 hub_bind 完成绑定。也可以在终端运行 node <插件目录>/dist/server.mjs bind <绑定码>。'
              }
            />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              绑定码 10 分钟内有效，只能使用一次。请勿分享。
            </Typography.Text>
          </Space>
        ) : (
          <Typography.Text type="secondary">正在读取…</Typography.Text>
        )}
      </Modal>

      {exported ? <ExportView key={exported.device.id} data={exported.data} device={exported.device} onClose={() => setExported(null)} /> : null}
    </div>
  );
}
