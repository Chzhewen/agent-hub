/** 概览：各类能力的数量、上手步骤、从 DSH 导入。 */
import {
  ArrowRightOutlined,
  DatabaseOutlined,
  ExportOutlined,
  ReadOutlined,
  SafetyCertificateOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { App as AntApp, Alert, Button, Card, Col, Modal, Row, Space, Spin, Statistic, Tag, Typography } from 'antd';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import type { Overview as OverviewData } from '@hub/shared';
import { api, errorText } from '../api.ts';
import { useAuth } from '../auth.tsx';
import { formatTime } from '../fmt.ts';

interface Skipped {
  name: string;
  reason: string;
}

/** /api/import/dsh 的返回：预览和真正导入是同一个结构。 */
interface DshReport {
  dryRun: boolean;
  source: { ssh: string | null; datasource: string | null };
  ssh: { found: number; toImport: string[]; needsSecret: string[]; skipped: Skipped[] };
  db: { found: number; toImport: string[]; missingPassword: string[]; skipped: Skipped[] };
  imported: { sshHosts: number; dbConnections: number };
  failed: string[];
}

function NameList({ title, names, color, empty }: { title: string; names: string[]; color?: string; empty: string }) {
  return (
    <div style={{ marginBottom: 12 }}>
      <Typography.Text strong>
        {title}（{names.length}）
      </Typography.Text>
      <div style={{ marginTop: 4 }}>
        {names.length === 0 ? (
          <Typography.Text type="secondary">{empty}</Typography.Text>
        ) : (
          <Space size={[4, 4]} wrap>
            {names.map((name) => (
              <Tag key={name} color={color} style={{ marginInlineEnd: 0 }}>
                {name}
              </Tag>
            ))}
          </Space>
        )}
      </div>
    </div>
  );
}

function SkippedList({ title, items }: { title: string; items: Skipped[] }) {
  if (items.length === 0) return null;
  return (
    <div style={{ marginBottom: 12 }}>
      <Typography.Text strong>
        {title}（{items.length}）
      </Typography.Text>
      <div style={{ marginTop: 4, maxHeight: 120, overflow: 'auto' }}>
        {items.map((item, index) => (
          <div key={`${item.name}-${index}`}>
            <Typography.Text code>{item.name}</Typography.Text> <Typography.Text type="secondary">{item.reason}</Typography.Text>
          </div>
        ))}
      </div>
    </div>
  );
}

/** 从本机 DSH 桌面版的文件导入主机和连接。先预览，确认后再真正写入。 */
function DshImport({ info, onDone }: { info: OverviewData['dshImport']; onDone: () => void }) {
  const { message } = AntApp.useApp();
  const [open, setOpen] = useState(false);
  const [report, setReport] = useState<DshReport | null>(null);
  const [loading, setLoading] = useState(false);

  const preview = async () => {
    setLoading(true);
    try {
      setReport(await api.post<DshReport>('/api/import/dsh', { dryRun: true }));
      setOpen(true);
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setLoading(false);
    }
  };

  const run = async () => {
    setLoading(true);
    try {
      const result = await api.post<DshReport>('/api/import/dsh', { dryRun: false });
      const total = result.imported.sshHosts + result.imported.dbConnections;
      if (total > 0) message.success(`已导入 ${result.imported.sshHosts} 台主机、${result.imported.dbConnections} 个数据库连接`);
      else message.info('没有新的内容需要导入');
      if (result.failed.length) message.warning(`${result.failed.length} 项导入失败，详见导入结果`);
      setReport(result);
      onDone();
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setLoading(false);
    }
  };

  const nothing = report ? report.ssh.toImport.length + report.db.toImport.length === 0 : false;

  return (
    <>
      <Button type="primary" loading={loading && !open} onClick={() => void preview()} disabled={!info.available}>
        从 DSH 导入
      </Button>
      <Modal
        title={report?.dryRun ? '导入预览' : '导入结果'}
        open={open}
        width={720}
        maskClosable={false}
        onCancel={() => setOpen(false)}
        footer={
          report?.dryRun ? (
            <Space>
              <Button onClick={() => setOpen(false)}>取消</Button>
              <Button type="primary" loading={loading} disabled={nothing} onClick={() => void run()}>
                确认导入
              </Button>
            </Space>
          ) : (
            <Button type="primary" onClick={() => setOpen(false)}>
              完成
            </Button>
          )
        }
      >
        {report ? (
          <div>
            <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
              来源：<Typography.Text code>{report.source.ssh}</Typography.Text>
              <br />
              <Typography.Text code>{report.source.datasource}</Typography.Text>
            </Typography.Paragraph>
            {!report.dryRun ? (
              <Alert
                type={report.failed.length ? 'warning' : 'success'}
                showIcon
                style={{ marginBottom: 12 }}
                message={`已导入 ${report.imported.sshHosts} 台主机、${report.imported.dbConnections} 个数据库连接`}
                description={report.failed.length ? report.failed.join('；') : undefined}
              />
            ) : null}
            <NameList color="blue" title={`${report.dryRun ? '将导入' : '已导入'}的 SSH 主机`} names={report.ssh.toImport} empty="没有新的主机" />
            <NameList color="green" title={`${report.dryRun ? '将导入' : '已导入'}的数据库连接`} names={report.db.toImport} empty="没有新的连接" />
            <NameList color="orange" title={`DSH 文件里没有密码、需要${report.dryRun ? '导入后' : ''}补填密码的主机`} names={report.ssh.needsSecret} empty="所有主机都带密码" />
            <NameList color="gold" title="DSH 文件里没有存密码的连接（导入后按空密码连接，连不上再补填）" names={report.db.missingPassword} empty="所有连接都带密码" />
            <SkippedList title="跳过的主机" items={report.ssh.skipped} />
            <SkippedList title="跳过的连接" items={report.db.skipped} />
            {report.dryRun ? (
              <Typography.Paragraph type="secondary" style={{ marginTop: 8 }}>
                导入的只是配置和凭证，不会去连接任何主机或数据库。凭证在平台上加密保存，只通过加密的同步通道交给插件。
              </Typography.Paragraph>
            ) : null}
          </div>
        ) : null}
      </Modal>
    </>
  );
}

/** adminNote 是只有管理员才用得上的补充（从本机导入）。 */
const STEPS: Array<{ title: string; text: string; adminNote?: string; to: string; icon: ReactNode }> = [
  { to: '/ssh', title: '维护 SSH 主机', text: '录入主机、账号和密码', adminNote: '，或从 DSH 一键导入', icon: <ThunderboltOutlined /> },
  { to: '/databases', title: '维护数据库', text: 'MySQL / Doris / PostgreSQL 连接，采集表结构并写业务说明', icon: <DatabaseOutlined /> },
  { to: '/skills', title: '沉淀技能与知识', text: '把做法和资料写成技能、知识', adminNote: '，或导入本机已有的技能', icon: <ReadOutlined /> },
  { to: '/devices', title: '导出插件', text: '为 ZCode、Codex、DSH 或 WorkBuddy 创建专属安装包', icon: <ExportOutlined /> },
];

export function Overview() {
  const { message } = AntApp.useApp();
  const { isAdmin } = useAuth();
  const navigate = useNavigate();
  const [data, setData] = useState<OverviewData | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api.get<OverviewData>('/api/overview'));
    } catch (err) {
      message.error(errorText(err));
    }
  }, [message]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!data) {
    return (
      <div style={{ display: 'grid', placeItems: 'center', padding: 80 }}>
        <Spin />
      </div>
    );
  }

  const stats: Array<{ title: string; value: number; to: string; hint: string }> = [
    { title: 'SSH 主机', value: data.sshHosts, to: '/ssh', hint: '可登录的服务器' },
    { title: '数据库连接', value: data.dbConnections, to: '/databases', hint: 'MySQL / Doris / PostgreSQL' },
    { title: '已采集的表', value: data.tables, to: '/databases', hint: '带业务说明' },
    { title: '技能', value: data.skills, to: '/skills', hint: '做事的方法' },
    { title: '知识', value: data.knowledge, to: '/knowledge', hint: '参考资料' },
    { title: '设备', value: data.devices, to: '/devices', hint: '已创建的插件' },
  ];

  return (
    <div>
      <Row gutter={[16, 16]}>
        {stats.map((item) => (
          <Col xs={12} md={8} xl={4} key={item.title}>
            <Card hoverable size="small" style={{ height: '100%' }} onClick={() => navigate(item.to)}>
              <Statistic title={item.title} value={item.value} />
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {item.hint}
              </Typography.Text>
            </Card>
          </Col>
        ))}
      </Row>

      <Row gutter={[16, 16]} style={{ marginTop: 16 }}>
        {/* 从本机导入只有管理员能用：其他人不显示这张卡片，上手步骤占满一行 */}
        <Col xs={24} xl={isAdmin ? 14 : 24}>
          <Card title="上手步骤" extra={<Typography.Text type="secondary">能力版本 {data.capabilityVersion}</Typography.Text>}>
            {STEPS.map((step, index) => (
              <div key={step.to} style={{ display: 'flex', gap: 12, alignItems: 'flex-start', padding: '10px 0', borderTop: index ? '1px solid #f0f0f0' : undefined }}>
                <div style={{ width: 32, height: 32, borderRadius: 16, background: '#eaf1ff', color: '#2f6fed', display: 'grid', placeItems: 'center', flex: 'none' }}>
                  {step.icon}
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div>
                    <Typography.Text strong>
                      {index + 1}. {step.title}
                    </Typography.Text>
                  </div>
                  <Typography.Text type="secondary">
                    {step.text}
                    {isAdmin ? step.adminNote : null}
                  </Typography.Text>
                </div>
                <Link to={step.to}>
                  前往 <ArrowRightOutlined />
                </Link>
              </div>
            ))}
          </Card>
        </Col>
        {isAdmin ? (
          <Col xs={24} xl={10}>
            <Card title="从 DSH 导入">
              {data.dshImport.available ? (
                <Space direction="vertical" style={{ width: '100%' }} size="middle">
                  <Typography.Paragraph type="secondary" style={{ margin: 0 }}>
                    平台和 DSH 装在同一台机器上，可以直接读取 DSH 桌面版保存的 SSH 主机和数据源连接。先预览要导入的内容，确认后再写入；平台上已有的同名条目会跳过。
                  </Typography.Paragraph>
                  <div className="mono" style={{ fontSize: 12, color: '#666', wordBreak: 'break-all' }}>
                    <div>{data.dshImport.sshPath}</div>
                    <div>{data.dshImport.datasourcePath}</div>
                  </div>
                  <Space wrap>
                    <DshImport info={data.dshImport} onDone={() => void load()} />
                    {data.dshImport.importedAt ? <Typography.Text type="secondary">上次导入：{formatTime(data.dshImport.importedAt)}</Typography.Text> : null}
                  </Space>
                </Space>
              ) : (
                <Alert
                  type="info"
                  showIcon
                  message="没有开启从本机导入"
                  description="平台默认允许读取本机 DSH 的文件；设置了 HUB_ALLOW_LOCAL_IMPORT=0 时关闭。关闭时请在「SSH 主机」和「数据库」页面手工添加。"
                />
              )}
              {data.sshHosts > 0 ? (
                <Typography.Paragraph style={{ marginTop: 12 }}>
                  <Link to="/ssh">去补填密码或测试连接</Link>
                </Typography.Paragraph>
              ) : null}
            </Card>
          </Col>
        ) : null}
      </Row>
      <div style={{ marginTop: 8 }}>
        <SafetyCertificateOutlined style={{ color: '#999' }} />{' '}
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          导出的插件包里只有同步客户端和工具。主机、数据库的凭证在平台上加密保存，通过加密的同步通道交给插件，由工具内部使用，不会出现在对话里。是否允许某次操作由各 agent 平台自己的权限设置决定。
        </Typography.Text>
      </div>
    </div>
  );
}
