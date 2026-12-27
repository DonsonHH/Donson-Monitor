import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogTitle,
  GlassDialogDescription,
} from '@/components/liquid-glass/glass-dialog';
import { GlassTabs } from '@/components/liquid-glass';
import { FormInput, Action } from '@/signal/Forms';
import { useEffect, useRef, useState } from 'react';
import { Flex, Text } from '@radix-ui/themes';
import { KeyRound, ShieldCheck } from 'lucide-react';
import { buildApiRequest } from '../utils/api';
import { normalizeMfaCode, registerMfaStepUpHandler, type MfaMethod } from '../utils/mfa';

export default function MfaStepUpDialog() {
  const resolver = useRef<((value: boolean) => void) | null>(null);
  const [open, setOpen] = useState(false);
  const [method, setMethod] = useState<MfaMethod>('totp');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const finish = (success: boolean) => {
    if (!resolver.current) return;
    const resolve = resolver.current;
    resolver.current = null;
    setOpen(false);
    setSubmitting(false);
    setCode('');
    setError('');
    setMethod('totp');
    resolve(success);
  };

  useEffect(
    () =>
      registerMfaStepUpHandler(
        () =>
          new Promise<boolean>((resolve) => {
            resolver.current = resolve;
            setOpen(true);
          }),
      ),
    [],
  );

  useEffect(
    () => () => {
      resolver.current?.(false);
      resolver.current = null;
    },
    [],
  );

  const submit = async () => {
    if (submitting) return;
    const normalized = normalizeMfaCode(code, method);
    if (!normalized) {
      setError(method === 'totp' ? '请输入 6 位动态验证码' : '恢复码格式无效');
      return;
    }

    setSubmitting(true);
    setError('');
    try {
      const { url, init } = buildApiRequest('/admin/account/mfa/step-up', {
        method: 'POST',
        body: JSON.stringify({ method, code: normalized }),
      });
      const response = await fetch(url, init);
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(data.error || '验证失败');
        setSubmitting(false);
        return;
      }
      finish(true);
    } catch {
      setError('网络错误，请稍后重试');
      setSubmitting(false);
    }
  };

  if (!open) return null;
  return (
    <GlassDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) finish(false);
      }}
    >
      <GlassDialogContent className="mn-dialog ">
        <GlassDialogTitle>
          <Flex align="center" gap="2">
            <ShieldCheck size={20} />
            确认敏感操作
          </Flex>
        </GlassDialogTitle>
        <GlassDialogDescription>本次验证通过后，5 分钟内执行敏感操作无需重复输入。</GlassDialogDescription>
        <div className="mn-form-scroll min-h-0 overflow-y-auto">
          <Flex direction="column" gap="3">
            <GlassTabs
              aria-label="验证方式"
              value={method}
              onValueChange={(value) => {
                setMethod(value as MfaMethod);
                setCode('');
                setError('');
              }}
              options={[
                { value: 'totp', label: '动态验证码' },
                { value: 'recovery_code', label: '恢复码' },
              ]}
            />

            <div data-form-item="">
              <Text size="2" weight="bold">
                {method === 'totp' ? '6 位验证码' : '一次性恢复码'}
              </Text>
              <FormInput
                label="验证码"
                id="mfa-step-up-code"
                value={code}
                placeholder={method === 'totp' ? '000000' : 'XXXX-XXXX-XXXX-XXXX-XXXX-XXXX'}
                autoComplete="one-time-code"
                inputMode={method === 'totp' ? 'numeric' : 'text'}
                autoFocus
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void submit();
                  }
                }}
                onValueChange={(next) => setCode(next)}
              />
            </div>

            {error && (
              <Text size="2" color="red" role="alert">
                {error}
              </Text>
            )}

            <Flex justify="end" gap="2" mt="2">
              <Action disabled={submitting} onClick={() => finish(false)} tone="normal">
                取消
              </Action>
              <Action disabled={submitting} onClick={() => void submit()} icon={<KeyRound />} tone="primary">
                {submitting ? '验证中...' : '确认'}
              </Action>
            </Flex>
          </Flex>
        </div>
      </GlassDialogContent>
    </GlassDialog>
  );
}
