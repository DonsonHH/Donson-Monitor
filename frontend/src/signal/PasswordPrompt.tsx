import { useState, useEffect, useRef, useCallback } from 'react'
import {
  GlassDialog,
  GlassDialogTitle,
  GlassDialogDescription,
  GlassDialogContent,
  GlassDialogFooter,
  GlassDialogClose,
} from '@/components/liquid-glass/glass-dialog'
import { FormInput } from './Forms'

interface PasswordOptions {
  autocomplete?: AutoFill
  validate?: (input: string) => string | null
}
interface Question {
  title: string
  options: PasswordOptions
}

// Scope the request and its secret to the current page, including when navigation unmounts a prompt.
export function usePasswordPrompt() {
  const [question, setQuestion] = useState<Question | null>(null)
  const [value, setValue] = useState(''),
    [error, setError] = useState<string | null>(null)
  const answer = useRef<((value: string | null) => void) | null>(null)
  const finish = useCallback((next: string | null) => {
    const resolve = answer.current
    answer.current = null
    setQuestion(null)
    setValue('')
    setError(null)
    resolve?.(next)
  }, [])
  useEffect(
    () => () => {
      answer.current?.(null)
      answer.current = null
    },
    [],
  )
  const requestPassword = useCallback(
    (title: string, options: PasswordOptions = {}) =>
      new Promise<string | null>((resolve) => {
        if (answer.current) {
          resolve(null)
          return
        }
        answer.current = resolve
        setQuestion({ title, options })
      }),
    [],
  )
  const prompt = question && (
    <GlassDialog
      open
      onOpenChange={(open) => {
        if (!open) finish(null)
      }}
    >
      <GlassDialogContent>
        <GlassDialogTitle>配置备份密码</GlassDialogTitle>
        <GlassDialogDescription>{question?.title}</GlassDialogDescription>
        <form
          className="grid min-h-0 gap-3"
          onSubmit={(e) => {
            e.preventDefault()
            if (!value) return
            const message = question.options.validate?.(value)
            if (message) {
              setError(message)
              return
            }
            finish(value)
          }}
        >
          <FormInput
            label="备份密码"
            type="password"
            value={value}
            autoComplete={question?.options.autocomplete ?? 'current-password'}
            autoFocus
            required
            onValueChange={(s) => {
              setValue(s)
              setError(null)
            }}
          />
          {error && (
            <p className="text-rose-600" role="alert">
              {error}
            </p>
          )}
          <GlassDialogFooter>
            <GlassDialogClose type="button">取消</GlassDialogClose>
            <GlassDialogClose type="submit" variant="solid" disabled={!value}>
              继续
            </GlassDialogClose>
          </GlassDialogFooter>
        </form>
      </GlassDialogContent>
    </GlassDialog>
  )
  return { prompt, requestPassword }
}
