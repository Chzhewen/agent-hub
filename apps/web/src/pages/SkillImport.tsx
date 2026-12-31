/** 导入技能：扫描本机的技能目录，勾选后导入。附属文件（脚本、参考资料）随技能一起带上。 */
import { FolderOpenOutlined, ImportOutlined, SearchOutlined } from '@ant-design/icons';
import { Alert, App as AntApp, Button, Input, Modal, Space, Table, Tag, Tooltip, Typography, type TableColumnsType } from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { previewSkills, uploadSkills } from '../browserSkills.ts';
import type { Overview } from '@hub/shared';
import { api, errorText } from '../api.ts';
import { formatBytes } from '../fmt.ts';

interface Candidate {
  dir: string;
  dirName: string;
  name: string;
  suggestedName: string;
  description: string;
  root: string;
  extraFiles: number;
  extraBytes: number;
  error?: string;
  exists: boolean;
  /** 另一个目录里有同名技能时，指向排在前面的那个。 */
  duplicateOf?: string;
}

interface Scan {
  dryRun: true;
  roots: Array<{ dir: string; exists: boolean }>;
  found: number;
  skills: Candidate[];
}

interface ImportResult {
  dryRun: false;
  imported: Array<{ name: string; dirName: string; fileCount: number; skippedFiles: number }>;
  skipped: Array<{ dir: string; name: string; reason: string }>;
  failed: string[];
}

/** 附属文件超过这个大小的技能，导入时会跳过一部分文件。 */
const FILES_MAX_BYTES = 4 * 1024 * 1024;

/** 目录太长，只显示最后两级；完整路径放在悬停提示里。 */
function rootLabel(dir: string): string {
  const parts = dir.split(/[\\/]/).filter(Boolean);
  return parts.slice(-2).join('/') || dir;
}

const canImport = (c: Candidate) => !c.error && !c.exists && !c.duplicateOf;

export function SkillImport({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const { message } = AntApp.useApp();
  const [scan, setScan] = useState<Scan | null>(null);
  const [loading, setLoading] = useState(false);
  const [extraRoots, setExtraRoots] = useState<string[]>([]);
  const [rootInput, setRootInput] = useState('');
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [browserMode, setBrowserMode] = useState(false);
  const [local, setLocal] = useState<Awaited<ReturnType<typeof previewSkills>>>([]);
  const picker = useRef<HTMLInputElement>(null);

  const preview = async (files: File[]) => {
    setLoading(true);
    setSelected([]);
    setScan(null);
    setLocal([]);
    try {
      const existing = await api.get<{ name: string }[]>('/api/skills');
      const skills = await previewSkills(files, new Set(existing.map((item) => item.name)));
      setLocal(skills);
      setScan({ dryRun: true, roots: [], found: skills.length, skills });
    } catch (err) {
      message.error(errorText(err));
    } finally {
      setLoading(false);
    }
  };

  const runScan = useCallback(
    async (roots: string[]) => {
      setLoading(true);
      try {
        setScan(await api.post<Scan>('/api/import/skills', { dryRun: true, roots }));
      } catch (err) {
        message.error({ content: errorText(err), duration: 8 });
      } finally {
        setLoading(false);
      }
    },
    [message],
  );

  useEffect(() => {
    if (!open) {
      setLocal([]);
      setScan(null);
      return;
    }
    setResult(null);
    setSelected([]);
    setFilter('');
    setExtraRoots([]);
    setRootInput('');
    let cancelled = false;
    setLoading(true);
    void api.get<Overview>('/api/overview').then((overview) => {
      if (cancelled) return;
      setBrowserMode(!overview.dshImport.available);
      if (overview.dshImport.available) return runScan([]);
      setLoading(false);
    }).catch((err) => {
      if (cancelled) return;
      setLoading(false);
      setBrowserMode(true);
      message.error(errorText(err));
    });
    return () => { cancelled = true; };
  }, [open, runScan, message]);

  const addRoot = async () => {
    const dir = rootInput.trim();
    if (!dir) return;
    const next = extraRoots.includes(dir) ? extraRoots : [...extraRoots, dir];
    setExtraRoots(next);
    setRootInput('');
    await runScan(next);
  };

  const keyword = filter.trim().toLowerCase();
  const visible = useMemo(
    () => (scan?.skills ?? []).filter((c) => !keyword || [c.name, c.suggestedName, c.description, c.dirName].some((text) => text.toLowerCase().includes(keyword))),
    [scan, keyword],
  );
  const importableCount = (scan?.skills ?? []).filter(canImport).length;

  const submit = async () => {
    setSubmitting(true);
    try {
      const res = browserMode
        ? await uploadSkills(local, selected)
        : await api.post<ImportResult>('/api/import/skills', { dryRun: false, roots: extraRoots, dirs: selected });
      setResult(res);
      if (res.imported.length > 0) {
        message.success(`已导入 ${res.imported.length} 个技能，插件下次同步时生效`);
        onDone();
      }
    } catch (err) {
      message.error({ content: errorText(err), duration: 8 });
    } finally {
      setSubmitting(false);
    }
  };

  const columns: TableColumnsType<Candidate> = [
    {
      title: '名称',
      width: 280,
      render: (_, c) => (
        <Space size={6}>
          <Typography.Text strong className="mono">
            {c.suggestedName}
          </Typography.Text>
          {c.name !== c.suggestedName ? (
            <Tooltip title="原名里有平台不支持的字符（大写、下划线、点等），导入后用的是左边的名字">
              <Tag style={{ marginInlineEnd: 0 }}>原名 {c.name}</Tag>
            </Tooltip>
          ) : null}
        </Space>
      ),
    },
    { title: '说明', dataIndex: 'description', ellipsis: true },
    {
      title: '来源',
      width: 150,
      render: (_, c) => (
        <Tooltip title={c.dir}>
          <Typography.Text type="secondary" className="mono" style={{ fontSize: 12 }}>
            {rootLabel(c.root)}
          </Typography.Text>
        </Tooltip>
      ),
    },
    {
      title: '附属文件',
      width: 150,
      render: (_, c) =>
        c.extraFiles === 0 ? (
          <Typography.Text type="secondary">—</Typography.Text>
        ) : (
          <Space size={4} wrap>
            <span className="mono" style={{ whiteSpace: 'nowrap' }}>
              {c.extraFiles} 个 · {formatBytes(c.extraBytes)}
            </span>
            {c.extraBytes > FILES_MAX_BYTES ? (
              <Tooltip title={`附属文件总大小超过 ${formatBytes(FILES_MAX_BYTES)}，导入时会跳过超出的部分`}>
                <Tag color="warning" style={{ marginInlineEnd: 0 }}>
                  超出上限
                </Tag>
              </Tooltip>
            ) : null}
          </Space>
        ),
    },
    {
      title: '状态',
      width: 120,
      render: (_, c) =>
        c.error ? (
          <Tooltip title={c.error}>
            <Tag color="error" style={{ marginInlineEnd: 0 }}>
              无法导入
            </Tag>
          </Tooltip>
        ) : c.exists ? (
          <Tooltip title="平台上已经有这个名字的技能">
            <Tag style={{ marginInlineEnd: 0 }}>平台上已有</Tag>
          </Tooltip>
        ) : c.duplicateOf ? (
          <Tooltip title={`和 ${c.duplicateOf} 里的同名技能重复，只能导入排在前面、没有标「重复」的那个`}>
            <Tag color="warning" style={{ marginInlineEnd: 0 }}>
              重复
            </Tag>
          </Tooltip>
        ) : (
          <Tag color="success" style={{ marginInlineEnd: 0 }}>
            可导入
          </Tag>
        ),
    },
  ];

  return (
    <Modal
      title="导入技能"
      open={open}
      width={980}
      centered
      onCancel={() => { if (!loading && !submitting) onClose(); }}
      destroyOnClose
      footer={
        result ? (
          <Space>
            {/* 刚导入过的在旧列表里还显示成可导入，所以回到列表时重新扫一遍 */}
            <Button
              onClick={() => {
                setResult(null);
                setSelected([]);
                if (browserMode) {
                  setLocal([]);
                  setScan(null);
                } else void runScan(extraRoots);
              }}
            >
              继续导入
            </Button>
            <Button type="primary" onClick={onClose}>
              完成
            </Button>
          </Space>
        ) : (
          <Space>
            <Typography.Text type="secondary">已选 {selected.length} 个</Typography.Text>
            <Button onClick={onClose} disabled={loading || submitting}>取消</Button>
            <Button type="primary" icon={<ImportOutlined />} loading={submitting} disabled={loading || selected.length === 0} onClick={() => void submit()}>
              导入选中项
            </Button>
          </Space>
        )
      }
    >
      {result ? (
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Alert
            type={result.failed.length > 0 ? 'warning' : 'success'}
            showIcon
            message={result.imported.length > 0 ? `已导入 ${result.imported.length} 个技能` : '没有导入任何技能'}
            description="导入的是一份副本：之后在平台上修改不会影响原来的目录，原目录有了更新需要删掉重新导入。"
          />
          {result.imported.length > 0 ? (
            <div>
              <Typography.Text strong>导入的技能</Typography.Text>
              <div style={{ marginTop: 6, maxHeight: 260, overflow: 'auto' }}>
                {result.imported.map((item) => (
                  <div key={item.name} style={{ marginBottom: 4 }}>
                    <Typography.Text className="mono">{item.name}</Typography.Text>
                    <Typography.Text type="secondary">
                      {item.dirName !== item.name ? `（来自 ${item.dirName}）` : ''} · 附属文件 {item.fileCount} 个
                      {item.skippedFiles > 0 ? ` · ${item.skippedFiles} 个文件因超出上限没有带上` : ''}
                    </Typography.Text>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          {result.skipped.length > 0 ? (
            <div>
              <Typography.Text strong>跳过的</Typography.Text>
              <div style={{ marginTop: 6, maxHeight: 200, overflow: 'auto' }}>
                {result.skipped.map((item) => (
                  <div key={item.dir}>
                    <Typography.Text className="mono">{item.name}</Typography.Text> <Typography.Text type="secondary">{item.reason}</Typography.Text>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
          {result.failed.length > 0 ? (
            <Alert
              type="error"
              showIcon
              message={`${result.failed.length} 项导入失败`}
              description={result.failed.join('；')}
            />
          ) : null}
        </Space>
      ) : (
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          {browserMode ? (
            <>
              <Space>
                <input ref={picker} type="file" hidden multiple {...{ webkitdirectory: '' }}
                  onChange={(event) => {
                    const files = Array.from(event.target.files ?? []);
                    event.target.value = '';
                    if (files.length) void preview(files);
                  }} />
                <Button icon={<FolderOpenOutlined />} disabled={loading || submitting} onClick={() => picker.current?.click()}>选择本机文件夹</Button>
                {scan ? (scan.found ? `找到 ${scan.found} 个技能，可导入 ${importableCount} 个` : '未找到技能，请选择包含 SKILL.md 的目录或其上一级目录。') : null}
              </Space>
              <Typography.Text>选择一个技能目录或包含多个技能的目录。浏览器先在本机预览，点击「导入选中项」后才会上传所选技能及附属文件。请先移除密码、私钥等敏感文件。</Typography.Text>
            </>
          ) : (
          <>
          <div>
            扫描的是各 agent 平台在本机读取技能的目录：
            {scan?.roots.map((root) => (
              <Tooltip key={root.dir} title={root.dir}>
                <Tag style={root.exists ? undefined : { opacity: 0.55, textDecoration: 'line-through' }}>{rootLabel(root.dir)}</Tag>
              </Tooltip>
            ))}
            {scan ? `，共找到 ${scan.found} 个技能，其中 ${importableCount} 个可以导入。` : loading ? ' 正在扫描…' : ''}
          </div>
          <Space.Compact style={{ width: '100%' }}>
            <Input
              prefix={<FolderOpenOutlined />}
              placeholder="技能放在别的目录？把目录路径填进来再扫描，比如下载下来的技能包"
              value={rootInput}
              onChange={(event) => setRootInput(event.target.value)}
              onPressEnter={() => void addRoot()}
            />
            <Button onClick={() => void addRoot()} loading={loading}>
              扫描这个目录
            </Button>
          </Space.Compact>
          {extraRoots.length > 0 ? (
            <div>
              <Typography.Text type="secondary">额外扫描的目录：</Typography.Text>
              {extraRoots.map((dir) => (
                <Tag
                  key={dir}
                  closable
                  onClose={() => {
                    const next = extraRoots.filter((item) => item !== dir);
                    setExtraRoots(next);
                    void runScan(next);
                  }}
                >
                  <span className="mono">{dir}</span>
                </Tag>
              ))}
            </div>
          ) : null}
          </>
          )}
          <Alert
            type="info"
            showIcon
            message="导入 SKILL.md 的名称、说明和正文；脚本、参考资料等附属文件一起带上，同步时随技能落到 agent 的技能目录。"
            description="附属文件超出单个 2 MB、合计 4 MB 或 500 个的部分会跳过并在结果里说明；平台上已有的同名技能不能重复导入；本平台生成的 hub- 开头的技能不列出。"
          />
          <Space style={{ width: '100%', justifyContent: 'space-between' }}>
            <Input allowClear prefix={<SearchOutlined />} placeholder="按名称或说明筛选" value={filter} onChange={(event) => setFilter(event.target.value)} style={{ width: 320 }} />
            <Space>
              <Button type="link" size="small" onClick={() => setSelected(visible.filter(canImport).map((c) => c.dir))}>
                选中筛选结果里可导入的
              </Button>
              <Button type="link" size="small" disabled={selected.length === 0} onClick={() => setSelected([])}>
                清空选中
              </Button>
            </Space>
          </Space>
          <Table<Candidate>
            rowKey="dir"
            size="small"
            loading={loading}
            dataSource={visible}
            columns={columns}
            // 表格自己滚动，弹窗不跟着页面滚：高度跟着窗口走，窗口太矮时至少留出几行
            scroll={{ y: 'max(200px, calc(100vh - 560px))' }}
            pagination={{ pageSize: 20, showSizeChanger: false, showTotal: (total) => `共 ${total} 个` }}
            rowSelection={{
              selectedRowKeys: selected,
              preserveSelectedRowKeys: true,
              onChange: (keys) => setSelected(keys.map(String)),
              getCheckboxProps: (c) => ({ disabled: !canImport(c) }),
            }}
          />
        </Space>
      )}
    </Modal>
  );
}
