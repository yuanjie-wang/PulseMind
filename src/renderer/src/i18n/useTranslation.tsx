import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { DEFAULT_LOCALE, getDict, setI18nLocale, t as translate } from './index'
import type { Locale, TranslationDict } from './index'

interface TranslationContextValue {
  locale: Locale
  setLocale: (locale: Locale) => void
  t: (path: string, values?: Record<string, string | number>) => string
}

const TranslationContext = createContext<TranslationContextValue | null>(null)

export function TranslationProvider({
  children,
  initialLocale = DEFAULT_LOCALE
}: {
  children: React.ReactNode
  initialLocale?: Locale
}): React.ReactElement {
  const [locale, setLocaleState] = useState<Locale>(initialLocale)
  const dictRef = useRef<TranslationDict>(getDict(initialLocale))

  const setLocale = useCallback((next: Locale) => {
    if (next === locale && dictRef.current === getDict(next)) return
    setLocaleState(next)
    dictRef.current = getDict(next)
    setI18nLocale(next)
  }, [locale])

  const tFn = useCallback((path: string, values?: Record<string, string | number>) => {
    return translate(dictRef.current, path, values)
  }, [])

  // <html lang> 跟着生效的界面语言走（三个窗口各有本 provider，各管各的根节点）：
  // Chromium 按 lang 挑 CJK 回退字形（index.html 的说明），读屏也按它发音。
  // zh 映射到 zh-CN——裸 zh 不是 BCP-47 的简体子标签，部分栈会当 zh-TW 处理。
  useEffect(() => {
    setI18nLocale(locale)
    document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN'
  }, [locale])

  const value = useMemo<TranslationContextValue>(
    () => ({ locale, setLocale, t: tFn }),
    [locale, setLocale, tFn]
  )

  return (
    <TranslationContext.Provider value={value}>
      {children}
    </TranslationContext.Provider>
  )
}

export function useTranslation(): TranslationContextValue {
  const ctx = useContext(TranslationContext)
  if (!ctx) {
    throw new Error('useTranslation must be used within a TranslationProvider')
  }
  return ctx
}
