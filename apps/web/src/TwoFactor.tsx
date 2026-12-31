import { Alert, App, Button, Form, Input, Modal, Typography } from 'antd';
import { useState } from 'react';
import { api, errorText } from './api.ts';

interface Enrollment { seed: string; recovery: string }

export function TwoFactor() {
  const { message } = App.useApp();
  const [step, setStep] = useState<'setup' | 'enable' | 'disable' | null>(null);
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [busy, setBusy] = useState(false);
  const [form] = Form.useForm();

  function close() {
    setStep(null);
    setEnrollment(null);
    form.resetFields();
  }
  async function open() {
    try {
      const status = await api.get<{ enabled: boolean }>('/api/auth/totp');
      setStep(status.enabled ? 'disable' : 'setup');
    } catch (err) { message.error(errorText(err)); }
  }
  async function submit(values: { password: string; otp?: string }) {
    if (!step || busy) return;
    setBusy(true);
    try {
      const result = await api.post<Enrollment>('/api/auth/totp/' + step, values);
      if (step === 'setup') {
        setEnrollment(result);
        setStep('enable');
      } else {
        close();
        message.success(step === 'enable' ? '两步验证已开启，其他会话已退出' : '两步验证已关闭，其他会话已退出');
      }
    } catch (err) { message.error(errorText(err)); }
    finally { setBusy(false); }
  }

  return <>
    <Button type="text" size="small" onClick={() => void open()}>两步验证</Button>
    <Modal title={step === 'disable' ? '已开启两步验证' : '开启两步验证'} open={!!step}
      okText={step === 'setup' ? '获取设置密钥' : step === 'enable' ? '确认开启' : '关闭两步验证'}
      okButtonProps={{ danger: step === 'disable' }} confirmLoading={busy} onOk={() => form.submit()}
      onCancel={() => { if (!busy) close(); }} destroyOnClose>
      {step === 'setup' && <p>验证密码后，用手机上的身份验证器添加账号。以后登录和敏感操作需要动态码。</p>}
      {enrollment && <>
        <p>在身份验证器中选择手动输入密钥，类型选择基于时间（TOTP），10 分钟内完成。</p>
        <Typography.Paragraph copyable code>{enrollment.seed}</Typography.Paragraph>
        <Alert showIcon type="warning" message="请单独保存以下一次性恢复码，关闭后无法再查看"
          description="手机丢失时可用密码和恢复码登录并解除两步验证。请勿分享这两个密钥。" />
        <Typography.Paragraph style={{marginTop:12}} copyable code>{enrollment.recovery}</Typography.Paragraph>
      </>}
      <Form form={form} layout="vertical" onFinish={submit} preserve={false}>
        <Form.Item name="password" label="当前密码" rules={[{ required: true, message: '请输入密码' }]}>
          <Input.Password autoComplete="current-password" />
        </Form.Item>
        {step !== 'setup' && <Form.Item name="otp" label="身份验证器中的 6 位动态码" rules={[{ pattern: /^\d{6}$/, required: true, message: '请输入新的 6 位动态码' }]}>
          <Input inputMode="numeric" autoComplete="one-time-code" maxLength={6} />
        </Form.Item>}
      </Form>
    </Modal>
  </>;
}
