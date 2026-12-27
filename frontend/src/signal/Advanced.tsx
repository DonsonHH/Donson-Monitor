import { GlassToaster } from '@/components/liquid-glass/glass-toast'
import type { ReactNode } from 'react'
import { Theme } from '@radix-ui/themes'
import '@radix-ui/themes/styles.css'
import '../index.css'
import './advanced.css'
import './console.css'
import { useTheme } from '../contexts/ThemeContext'
import MfaStepUpDialog from '../components/MfaStepUpDialog'
export default function Advanced({ children }: { children: ReactNode }) {
  const { isDark } = useTheme()
  return (
    <Theme
      accentColor="teal"
      grayColor="slate"
      radius="large"
      panelBackground="solid"
      appearance={isDark ? 'dark' : 'light'}
    >
      {children}
      <MfaStepUpDialog />
      <GlassToaster
        align="end"
        side="top"
        title="通知"
        labels={{ less: '收起', clear: '全部清除' }}
        maxVisible={3}
      />
    </Theme>
  )
}
