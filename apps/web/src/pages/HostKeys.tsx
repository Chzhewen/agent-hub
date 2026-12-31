/** 平台自己记录的主机指纹（测试连接、采集表结构时用到）。 */
import { ReloadOutlined } from '@ant-design/icons';
import { App as AntApp, Alert, Button, Popconfirm, Space, Table, Tag, Typography, type TableColumnsType } from 'antd';
import { useCallback, useEffect, useState } from 'react';
import { api, errorText } from '../api.ts';
import { PageHeader } from '../components.tsx';

interface HostKey {
  host: string;
  port: number;
  fingerprint: string;
}

export function HostKeys() {
  const { message } = AntApp.useApp();
  const [keys, setKeys] = useState<HostKey[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    try {
      setKeys(await api.get<HostKey[]>('/api/host-keys'));
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void load();
  }, [load]);

  const forget = async (key: HostKey) => {
    try {
      await api.delete('/api/host-keys', { host: key.host, port: key.port });
      message.success(`已清除 ${key.host}:${key.port} 的指纹，下次连接会重新记录`);
      await load();
    } catch (err) {
      message.error(errorText(err));
    }
  };

  const columns: TableColumnsType<HostKey> = [
    {
      title: '主机',
      render: (_, key) => (
        <span className="mono">
          {key.host}:{key.port}
        </span>
      ),
    },
    {
      title: '指纹',
      dataIndex: 'fingerprint',
      render: (value: string) => (
        <Typography.Text className="mono" copyable={{ text: value }} style={{ wordBreak: 'break-all' }}>
          {value}
        </Typography.Text>
      ),
    },
    {
      title: '操作',
      width: 140,
      render: (_, key) => (
        <Popconfirm
          title={`清除 ${key.host}:${key.port} 的指纹？`}
          description="只在人工确认过主机重装或更换了密钥之后清除。"
          okText="清除"
          okButtonProps={{ danger: true }}
          onConfirm={() => void forget(key)}
        >
          <Button type="link" size="small" danger>
            清除
          </Button>
        </Popconfirm>
      ),
    },
  ];

  return (
    <div>
      <PageHeader title="主机指纹" description="指纹按账号分别保存。首次连接请核对目标身份，之后指纹发生变化时平台会拒绝连接。" />
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 12 }}
        message="这里是平台自己的记录"
        description={
          <Space direction="vertical" size={4}>
            <span>平台在「测试连接」「采集表结构」时用的是这份记录。</span>
            <span>
              每个插件设备另外记一份自己的指纹，存在本机 <Typography.Text code>~/.agent-hub/&lt;设备 id&gt;/known_hosts.json</Typography.Text>
              ，agent 实际登录主机时用的是那一份。主机换了密钥后，按工具返回的提示在本机运行 <Typography.Text code>node &lt;插件目录&gt;/dist/server.mjs hostkeys forget &lt;主机&gt; &lt;端口&gt;</Typography.Text> 清除。
            </span>
          </Space>
        }
      />
      <Table<HostKey> rowKey={(key) => `${key.host}:${key.port}`} loading={loading} dataSource={keys} columns={columns} pagination={false} locale={{ emptyText: '还没有记录。测试一台主机的连接后会出现在这里' }} />    </div>
  );
}
