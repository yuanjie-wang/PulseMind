import React, { useState, useEffect } from 'react'
import { App as AntdApp, Collapse, Drawer, Input, InputNumber, Select, Button, Typography, Space, Modal, Popconfirm, Tag, Switch, Tooltip } from 'antd'
import { PlusOutlined, DeleteOutlined, SaveOutlined, CheckCircleOutlined, ExclamationCircleFilled, ApiOutlined } from '@ant-design/icons'
import { useTranslation } from '../../i18n/useTranslation'
import { useSettings } from '../../hooks/SettingsContext'
import { notify, notifyFailure } from '../../utils/notify'
import { probeProvider, PROBE_TIMEOUT_MS, type ProbeResult } from '../../llm/provider-probe'
import { registerSettingsLeaveGuard } from './settings-leave-guard'
import type { LlmProviderConfig, LlmModelConfig } from '../../types/settings'
import { SectionTitle } from './SectionTitle'
import { SETTINGS_CONTROL_LONG, SETTINGS_CONTROL_SHORT } from './form-controls'

const { Text, Title } = Typography

interface LlmSettingsProps {
  open: boolean
  onClose: () => void
  inline?: boolean
}

/** Section caption — one visual rank below the page title, above field labels. */
function SectionLabel({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <Text type="secondary" style={{ display: 'block', fontSize: 12, fontWeight: 600, marginBottom: 10 }}>
      {children}
    </Text>
  )
}

/** Label + control row, shared by every field so spacing cannot drift. */
function Field({ label, children }: { label: string; children: React.ReactNode }): React.ReactElement {
  return (
    <div>
      <Text strong style={{ display: 'block', marginBottom: 8 }}>
        {label}
      </Text>
      {children}
    </div>
  )
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function newModelEntry(model = ''): LlmModelConfig {
  return {
    id: `model_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    model,
    maxTokens: 32768,
    contextLength: 65536
  }
}

function LlmSettings({ open, onClose, inline }: LlmSettingsProps): React.ReactElement {
  const {
    settings, loading, saving, saveModelConfig
  } = useSettings()

  const { t } = useTranslation()
  // 确认弹窗走 App 上下文的 modal（RoutineCenter.removeRoutine 同款）——静态
  // Modal.confirm 拿不到 css-var 主题壳。
  const { modal } = AntdApp.useApp()

  // ── Two-layer draft ──
  // The draft is the whole providers array (供应商 → 模型): editing a shared
  // field (baseURL/apiKey/headers) writes ONE provider and lands on every
  // model under it; per-model fields (模型名/maxTokens/…) write one entry.
  // settings.providers is persisted providers only — the merged `profiles`
  // views are re-derived main-side on save.
  const [draftProviders, setDraftProviders] = useState<LlmProviderConfig[]>([])
  const [editingProviderId, setEditingProviderId] = useState<string>('')
  const [editingModelId, setEditingModelId] = useState<string>('')

  // When the drawer opens (and settings finished loading), seed the draft.
  // The editing target starts at the DEFAULT model (settings.activeProfileId
  // is a model entry id) and its provider.
  useEffect(() => {
    if (!open || loading) return
    const providers = clone(settings.providers ?? [])
    const activeProvider = providers.find((p) => (p.models ?? []).some((m) => m.id === settings.activeProfileId))
      ?? providers[0]
    // eslint-disable-next-line react-hooks/set-state-in-effect -- dialog-open reset: re-seeds the editing draft from the persisted settings
    setDraftProviders(providers)
    setEditingProviderId(activeProvider?.id ?? '')
    const activeInProvider = activeProvider?.models?.some((m) => m.id === settings.activeProfileId)
    setEditingModelId(activeInProvider ? settings.activeProfileId : (activeProvider?.models?.[0]?.id ?? ''))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, loading])

  const draftProvider = draftProviders.find((p) => p.id === editingProviderId) ?? null
  const draftModel = draftProvider?.models.find((m) => m.id === editingModelId)
    ?? draftProvider?.models[0]
    ?? null

  // Dirty state: the providers draft differs from the persisted one.
  const isDirty = JSON.stringify(draftProviders) !== JSON.stringify(settings.providers ?? [])

  // Custom headers editor: local rows synced to the draft provider's headers.
  const [headerRows, setHeaderRows] = useState<{ key: string; value: string }[]>([])
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the rows are the local editing buffer, re-seeded when the draft provider changes
    setHeaderRows(
      draftProvider?.headers
        ? Object.entries(draftProvider.headers).map(([k, v]) => ({ key: k, value: v }))
        : []
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingProviderId])

  const updateDraftProvider = (id: string, patch: Partial<LlmProviderConfig>): void => {
    setDraftProviders((list) => list.map((p) => (p.id === id ? { ...p, ...patch } : p)))
  }

  const updateDraftModel = (providerId: string, modelId: string, patch: Partial<LlmModelConfig>): void => {
    setDraftProviders((list) => list.map((p) => (
      p.id === providerId
        ? { ...p, models: p.models.map((m) => (m.id === modelId ? { ...m, ...patch } : m)) }
        : p
    )))
  }

  // ── Custom headers row helpers ──
  const updateLocalHeaders = (rows: { key: string; value: string }[]): void => {
    setHeaderRows(rows)
    if (!draftProvider) return
    const headers: Record<string, string> = {}
    for (const r of rows) {
      if (r.key.trim()) headers[r.key.trim()] = r.value
    }
    updateDraftProvider(draftProvider.id, { headers })
  }

  const updateHeaderRow = (idx: number, field: 'key' | 'value', val: string): void => {
    updateLocalHeaders(headerRows.map((r, i) => (i === idx ? { ...r, [field]: val } : r)))
  }

  const removeHeaderRow = (idx: number): void => {
    updateLocalHeaders(headerRows.filter((_, i) => i !== idx))
  }

  const addHeaderRow = (): void => {
    updateLocalHeaders([...headerRows, { key: '', value: '' }])
  }

  // ── Provider / model CRUD on the draft ──

  // "New provider" modal — a provider is born with one empty model so the
  // 模型 section below has something to edit right away.
  const [newProviderOpen, setNewProviderOpen] = useState(false)
  const [newProviderName, setNewProviderName] = useState('')

  const handleAddProvider = () => {
    const name = newProviderName.trim()
    if (!name) return
    const provider: LlmProviderConfig = {
      id: `prov_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      name,
      apiFormat: 'openai',
      baseURL: '',
      models: [newModelEntry()]
    }
    setDraftProviders((list) => [...list, provider])
    setEditingProviderId(provider.id)
    setEditingModelId(provider.models[0].id)
    setNewProviderOpen(false)
    setNewProviderName('')
    notify.success(t('settingsDrawer.providerCreated', { name }))
  }

  const handleDeleteProvider = async () => {
    if (!draftProvider) return
    if (draftProviders.length <= 1) {
      notify.warning(t('settingsDrawer.deleteLastProvider'))
      return
    }
    // 删除供应商 = 连带名下全部模型的一次不可逆丢弃，与会话/连接器删除同规格
    // 走确认（2027-01-02 QA：直删+toast 让误触无处可回）。草稿未保存的编辑
    // 一并作废，确认文案里点明。
    const name = draftProvider.name
    modal.confirm({
      title: t('settingsDrawer.deleteProviderTitle', { name }),
      content: t('settingsDrawer.deleteProviderConfirm'),
      okText: t('common.delete'),
      okButtonProps: { danger: true },
      cancelText: t('common.cancel'),
      onOk: () => {
        const remaining = draftProviders.filter((p) => p.id !== draftProvider.id)
        setDraftProviders(remaining)
        const next = remaining[0]
        setEditingProviderId(next.id)
        setEditingModelId(next.models[0]?.id ?? '')
        notify.success(t('settingsDrawer.providerDeleted', { name }))
      },
    })
  }

  const handleAddModel = () => {
    if (!draftProvider) return
    const entry = newModelEntry()
    updateDraftProvider(draftProvider.id, { models: [...draftProvider.models, entry] })
    setEditingModelId(entry.id)
  }

  const handleDeleteModel = () => {
    if (!draftProvider || !draftModel) return
    const remaining = draftProvider.models.filter((m) => m.id !== draftModel.id)
    updateDraftProvider(draftProvider.id, { models: remaining })
    setEditingModelId(remaining[0]?.id ?? '')
  }

  // ── Save / use ──
  /** The draft with its connection fields trimmed (2026-12-22). A key or
   *  base URL pasted with a trailing newline or space used to be stored
   *  byte-for-byte — the request then failed with a 401 that looked like a
   *  wrong key. Every write goes through here. */
  const trimmedDraft = (): LlmProviderConfig[] =>
    draftProviders.map((p) => ({
      ...p,
      baseURL: p.baseURL.trim(),
      ...(p.apiKey !== undefined ? { apiKey: p.apiKey.trim() } : {}),
      headers: p.headers ? Object.fromEntries(Object.entries(p.headers).map(([k, v]) => [k.trim(), v.trim()])) : p.headers,
    }))

  const validateDraft = (): boolean => {
    if (!draftProvider) return false
    if (!draftProvider.baseURL.trim()) {
      notify.warning(t('settingsDrawer.enterBaseURL'))
      return false
    }
    if (draftProvider.models.length === 0 || draftProvider.models.some((m) => !m.model.trim())) {
      notify.warning(t('settingsDrawer.enterModel'))
      return false
    }
    return true
  }

  const handleSave = async (): Promise<boolean> => {
    if (!validateDraft()) return false
    try {
      await saveModelConfig(trimmedDraft())
      notify.success(t('settingsDrawer.modelSaved'))
      return true
    } catch (err) {
      // 原始原因进附注（此前 catch {} 把它丢掉，只剩一句通用「保存失败」）。
      notifyFailure('settings.saveModel', err, t('settingsDrawer.modelSaveFailed'))
      return false
    }
  }

  // ── 测试连接（2026-12-22）──
  // 用当前编辑中的供应商 + 模型发一次最小请求（provider-probe）：此前填错的密钥
  // 或地址也能「保存成功」，要到第一条消息发出时才报错。结果句旁显示，明细进
  // 悬停提示；草稿的连接字段一变，旧结果作废。
  const [probing, setProbing] = useState(false)
  const [probeResult, setProbeResult] = useState<ProbeResult | null>(null)
  useEffect(() => {
    setProbeResult(null)
  }, [draftProvider?.id, draftProvider?.baseURL, draftProvider?.apiKey, draftProvider?.apiFormat, draftModel?.model])
  /** The one-line verdict for a result (the raw detail rides the tooltip). */
  const probeMessage = (r: ProbeResult): string => {
    switch (r.outcome) {
      case 'ok':
        return t('settingsDrawer.probe.ok', { ms: r.latencyMs })
      case 'server':
        return t('settingsDrawer.probe.server', { status: r.httpStatus ?? '' })
      case 'http':
        // A 200 that carried an error object has no status to quote.
        return r.httpStatus ? t('settingsDrawer.probe.http', { status: r.httpStatus }) : t('settingsDrawer.probe.rejected')
      case 'timeout':
        return t('settingsDrawer.probe.timeout', { seconds: Math.round(PROBE_TIMEOUT_MS / 1000) })
      default:
        return t(`settingsDrawer.probe.${r.outcome}`)
    }
  }
  const handleProbe = async (): Promise<void> => {
    if (!draftProvider || !draftModel || probing) return
    setProbing(true)
    try {
      const result = await probeProvider({
        apiFormat: draftProvider.apiFormat ?? 'openai',
        baseURL: draftProvider.baseURL,
        apiKey: draftProvider.apiKey ?? '',
        headers: draftProvider.headers,
        model: draftModel.model,
      })
      setProbeResult(result)
    } finally {
      setProbing(false)
    }
  }

  // 设为默认模型：save the draft AND point settings.activeProfileId at the
  // selected model in one write (main re-derives the merged views).
  const handleUseModel = async () => {
    if (!draftModel) return
    if (!validateDraft()) return
    try {
      await saveModelConfig(trimmedDraft(), draftModel.id)
      notify.success(t('settingsDrawer.modelSaved'))
    } catch (err) {
      notifyFailure('settings.saveModel', err, t('settingsDrawer.modelSaveFailed'))
      return
    }
    onClose()
  }

  const switchEditingProvider = (providerId: string) => {
    // 分区内切换不问「放弃」（2026-12-12 Nielsen 审查 P1「假放弃」）：草稿是
    // 整个 providers 数组，切换只改编辑目标——已编辑的字段都还在草稿里，底部
    // 的「未保存」横幅与保存契约原样。旧确认弹「放弃未保存的更改？」后却只
    // 切目标、不回滚草稿，之后点保存把「已放弃」的改动照常落盘，等于说谎。
    const next = draftProviders.find((p) => p.id === providerId)
    setEditingProviderId(providerId)
    setEditingModelId(next?.models[0]?.id ?? '')
  }

  const switchEditingModel = (modelId: string) => {
    setEditingModelId(modelId)
  }

  // ── Leaving with unsaved edits ──
  // One discard confirm shared by every exit path: drawer close, (inline)
  // the settings page's tab switch via the leave guard. Resolves true = leave.
  // A clean draft (nothing edited) leaves without asking — the dialog is about
  // discarding EDITS. The editing-target switch deliberately does NOT ride it:
  // those edits live in the draft and survive the switch (see above).
  const confirmDiscard = (): Promise<boolean> => new Promise((resolve) => {
    if (!isDirty) {
      resolve(true)
      return
    }
    Modal.confirm({
      title: t('settingsDrawer.discardChanges'),
      icon: <ExclamationCircleFilled />,
      content: t('settingsDrawer.discardChangesContent'),
      okText: t('settingsDrawer.discard'),
      okButtonProps: { danger: true },
      cancelText: t('common.cancel'),
      onOk: () => resolve(true),
      onCancel: () => resolve(false),
    })
  })

  const handleCloseAttempt = (): void => {
    void confirmDiscard().then((leave) => {
      if (leave) onClose()
    })
  }

  // Re-registered on every render so the guard always sees the live dirty
  // state (no stale closure, no ref bookkeeping).
  useEffect(() => {
    registerSettingsLeaveGuard(confirmDiscard)
    return () => registerSettingsLeaveGuard(null)
  })

  // ── Shared body consts ──

  const emptyBody = (
    <div style={{ textAlign: 'center', paddingTop: 60 }}>
      <Title level={4} type="secondary">{t('settingsDrawer.noProviders')}</Title>
      <Text type="secondary" style={{ display: 'block', marginBottom: 24, fontSize: 12 }}>
        {t('settingsDrawer.providerHint')}
      </Text>
      <Button
        type="primary"
        icon={<PlusOutlined />}
        onClick={() => setNewProviderOpen(true)}
      >
        {t('settingsDrawer.addProvider')}
      </Button>
    </div>
  )

  const providerOptions = draftProviders.map((p) => ({
    value: p.id,
    label: (
      <>
        {p.name}
        {settings.activeProfileId && (p.models ?? []).some((m) => m.id === settings.activeProfileId) && (
          <Tag style={{ marginLeft: 8, marginRight: 0 }}>{t('common.active')}</Tag>
        )}
      </>
    ),
  }))

  const modelOptions = (draftProvider?.models ?? []).map((m) => ({
    value: m.id,
    label: (
      <>
        {m.name || m.model || t('settingsDrawer.modelName')}
        {m.id === settings.activeProfileId && (
          <Tag style={{ marginLeft: 8, marginRight: 0 }}>{t('common.active')}</Tag>
        )}
      </>
    ),
  }))

  const normalBody = loading ? (
    <Text type="secondary" style={{ fontSize: 12 }}>{t('common.loading')}</Text>
  ) : (
    <>
      <SectionTitle>{t('settingsDrawer.title')}</SectionTitle>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
        {/* ── 供应商：连接层（接口规范 / URL / 密钥被名下模型共享） ── */}
        {draftProvider && (
          <section>
            <SectionLabel>{t('settingsDrawer.providerSection')}</SectionLabel>
            <Text type="secondary" style={{ display: 'block', fontSize: 12, marginBottom: 8 }}>
              {t('settingsDrawer.providerHint')}
            </Text>
            <Space.Compact style={SETTINGS_CONTROL_LONG}>
              <Select
                value={editingProviderId}
                onChange={switchEditingProvider}
                style={{ flex: 1, minWidth: 0 }}
                options={providerOptions}
              />
              <Button
                icon={<PlusOutlined />}
                onClick={() => setNewProviderOpen(true)}
                aria-label={t('settingsDrawer.addProvider')}
              />
              <Popconfirm
                title={t('settingsDrawer.deleteProviderConfirm')}
                description={draftProviders.length <= 1 ? t('settingsDrawer.deleteLastProvider') : undefined}
                onConfirm={handleDeleteProvider}
                okText={t('common.delete')}
                okButtonProps={{ danger: true, disabled: draftProviders.length <= 1 }}
              >
                <Button
                  icon={<DeleteOutlined />}
                  danger
                  aria-label={t('settingsDrawer.deleteProviderAria')}
                />
              </Popconfirm>
            </Space.Compact>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 12 }}>
              <Field label={t('settingsDrawer.providerName')}>
                <Input
                  style={SETTINGS_CONTROL_LONG}
                  placeholder={t('settingsDrawer.providerNamePlaceholder')}
                  aria-label={t('settingsDrawer.providerName')}
                  value={draftProvider.name}
                  onChange={(e) => updateDraftProvider(draftProvider.id, { name: e.target.value })}
                />
              </Field>

              <Field label={t('settingsDrawer.apiFormat')}>
                <Select
                  value={draftProvider.apiFormat ?? 'anthropic'}
                  onChange={(val) => updateDraftProvider(draftProvider.id, { apiFormat: val as 'anthropic' | 'openai' })}
                  style={SETTINGS_CONTROL_SHORT}
                  options={[
                    { value: 'anthropic', label: 'Anthropic' },
                    { value: 'openai', label: 'OpenAI Compatible' }
                  ]}
                />
              </Field>

              <Field label={t('settingsDrawer.baseURL')}>
                <Input
                  style={SETTINGS_CONTROL_LONG}
                  placeholder={draftProvider.apiFormat === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com'}
                  value={draftProvider.baseURL}
                  onChange={(e) => updateDraftProvider(draftProvider.id, { baseURL: e.target.value })}
                  // 失焦时去掉首尾空白（2026-12-22）：粘贴带换行的地址不再原样入库。
                  onBlur={() => {
                    const trimmed = draftProvider.baseURL.trim()
                    if (trimmed !== draftProvider.baseURL) updateDraftProvider(draftProvider.id, { baseURL: trimmed })
                  }}
                />
              </Field>

              <Field label={t('settingsDrawer.apiKey')}>
                <Input.Password
                  style={SETTINGS_CONTROL_LONG}
                  placeholder={t('settingsDrawer.apiKeyPlaceholder')}
                  aria-label={t('settingsDrawer.apiKey')}
                  value={draftProvider.apiKey || ''}
                  // 密钥里不会有有意义的空白：输入即去首尾（粘贴的尾随换行曾原样入库）。
                  onChange={(e) => updateDraftProvider(draftProvider.id, { apiKey: e.target.value.trim() })}
                />
              </Field>

              {/* Anthropic 系缓存断点开关（连接层）：Anthropic 无隐式缓存，缺省打
                  标记；严格网关拒绝未知字段时用显式 false 关掉。openai 规范是自动
                  前缀缓存，开关无意义，不渲染。 */}
              {draftProvider.apiFormat === 'anthropic' && (
                <Field label={t('settingsDrawer.promptCache')}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <Switch
                      size="small"
                      checked={draftProvider.promptCache !== false}
                      onChange={(v) => updateDraftProvider(draftProvider.id, { promptCache: v ? undefined : false })}
                      aria-label={t('settingsDrawer.promptCache')}
                    />
                    <Text type="secondary" style={{ fontSize: 12 }}>{t('settingsDrawer.promptCacheHint')}</Text>
                  </div>
                </Field>
              )}

              {/* 缓存会话亲和（连接层，2026-12-13）：给同会话请求带 x-session-id，
                  支持粘性路由的网关（腾讯云 GLM / OpenRouter 等）把请求固定到同一
                  推理实例，提升供应商侧 KV 缓存命中。缺省开（2026-12-22）——不识别
                  该头的供应商会忽略它，严格网关可用显式 false 关掉；两种规范都渲染
                  （头对两者无害）。 */}
              <Field label={t('settingsDrawer.sessionAffinity')}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <Switch
                    size="small"
                    checked={draftProvider.sessionAffinity !== false}
                    onChange={(v) => updateDraftProvider(draftProvider.id, { sessionAffinity: v ? undefined : false })}
                    aria-label={t('settingsDrawer.sessionAffinity')}
                  />
                  <Text type="secondary" style={{ fontSize: 12 }}>{t('settingsDrawer.sessionAffinityHint')}</Text>
                </div>
              </Field>

              {/* Custom headers — advanced (default collapsed) */}
              <Collapse
                ghost
                items={[{
                  key: 'headers',
                  label: t('settingsDrawer.customHeaders'),
                  children: (
                    <Space orientation="vertical" size="small" style={{ width: '100%' }}>
                      {headerRows.map((row, idx) => (
                        <div key={idx} style={{ ...SETTINGS_CONTROL_LONG, display: 'flex', gap: 8, alignItems: 'center' }}>
                          <Input
                            placeholder={t('settingsDrawer.headerKey')}
                            value={row.key}
                            onChange={(e) => updateHeaderRow(idx, 'key', e.target.value)}
                            style={{ flex: 1, minWidth: 0 }}
                          />
                          <Input
                            placeholder={t('settingsDrawer.headerValue')}
                            value={row.value}
                            onChange={(e) => updateHeaderRow(idx, 'value', e.target.value)}
                            style={{ flex: 1, minWidth: 0 }}
                          />
                          <Button
                            icon={<DeleteOutlined />}
                            danger
                            onClick={() => removeHeaderRow(idx)}
                            aria-label={t('settingsDrawer.removeHeader')}
                          />
                        </div>
                      ))}
                      <Button
                        icon={<PlusOutlined />}
                        onClick={addHeaderRow}
                      >
                        {t('settingsDrawer.addHeader')}
                      </Button>
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        {t('settingsDrawer.headersHint')}
                      </Text>
                    </Space>
                  ),
                }]}
              />
            </div>
          </section>
        )}

        {/* ── 模型：属于上方供应商，连接信息复用，参数独立 ── */}
        {draftProvider && (
          <section>
            <SectionLabel>{t('settingsDrawer.modelSection')}</SectionLabel>
            <Text type="secondary" style={{ display: 'block', fontSize: 12, marginBottom: 8 }}>
              {t('settingsDrawer.modelHint')}
            </Text>
            <Space.Compact style={SETTINGS_CONTROL_LONG}>
              <Select
                value={draftModel?.id ?? ''}
                onChange={switchEditingModel}
                style={{ flex: 1, minWidth: 0 }}
                placeholder={t('settingsDrawer.noModels')}
                options={modelOptions}
              />
              <Button
                icon={<PlusOutlined />}
                onClick={handleAddModel}
                aria-label={t('settingsDrawer.addModel')}
              />
              <Popconfirm
                title={t('settingsDrawer.deleteModelConfirm')}
                onConfirm={handleDeleteModel}
                okText={t('common.delete')}
                okButtonProps={{ danger: true, disabled: !draftModel }}
              >
                <Button
                  icon={<DeleteOutlined />}
                  danger
                  disabled={!draftModel}
                  aria-label={t('settingsDrawer.deleteModelAria')}
                />
              </Popconfirm>
            </Space.Compact>
            {draftModel && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 16, marginTop: 12 }}>
                <Field label={t('settingsDrawer.modelName')}>
                  <Input
                    style={SETTINGS_CONTROL_LONG}
                    placeholder={t(draftProvider.apiFormat === 'anthropic' ? 'settingsDrawer.modelPlaceholderAnthropic' : 'settingsDrawer.modelPlaceholderOpenai')}
                    aria-label={t('settingsDrawer.modelName')}
                    value={draftModel.model}
                    onChange={(e) => updateDraftModel(draftProvider.id, draftModel.id, { model: e.target.value })}
                  />
                </Field>

                <Field label={t('settingsDrawer.modelDisplayName')}>
                  <Input
                    style={SETTINGS_CONTROL_LONG}
                    placeholder={t('settingsDrawer.modelDisplayNamePlaceholder')}
                    aria-label={t('settingsDrawer.modelDisplayName')}
                    value={draftModel.name ?? ''}
                    onChange={(e) => updateDraftModel(draftProvider.id, draftModel.id, { name: e.target.value || undefined })}
                  />
                </Field>

                <Field label={t('settingsDrawer.maxTokens')}>
                  <InputNumber
                    min={1024}
                    max={131072}
                    step={1024}
                    value={draftModel.maxTokens}
                    onChange={(val) => updateDraftModel(draftProvider.id, draftModel.id, { maxTokens: val ?? 32768 })}
                    style={SETTINGS_CONTROL_SHORT}
                  />
                </Field>

                <Field label={t('settingsDrawer.contextLength')}>
                  <InputNumber
                    min={4096}
                    max={10000000}
                    step={4096}
                    value={draftModel.contextLength}
                    onChange={(val) => updateDraftModel(draftProvider.id, draftModel.id, { contextLength: val ?? undefined })}
                    style={SETTINGS_CONTROL_SHORT}
                  />
                </Field>

                <Field label={t('settingsDrawer.earlyStopGuard')}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <Switch
                      size="small"
                      checked={draftModel.earlyStopGuard === true}
                      onChange={(v) => updateDraftModel(draftProvider.id, draftModel.id, { earlyStopGuard: v || undefined })}
                      aria-label={t('settingsDrawer.earlyStopGuard')}
                    />
                    <Text type="secondary" style={{ fontSize: 12 }}>{t('settingsDrawer.earlyStopGuardHint')}</Text>
                  </div>
                </Field>

                <Field label={t('settingsDrawer.llmHook')}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <Switch
                      size="small"
                      checked={draftModel.llmHookEnabled !== false}
                      onChange={(v) => updateDraftModel(draftProvider.id, draftModel.id, { llmHookEnabled: v ? undefined : false })}
                      aria-label={t('settingsDrawer.llmHook')}
                    />
                    <Text type="secondary" style={{ fontSize: 12 }}>{t('settingsDrawer.llmHookHint')}</Text>
                  </div>
                </Field>

                <Field label={t('settingsDrawer.vision')}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <Switch
                      size="small"
                      checked={draftModel.vision !== false}
                      onChange={(v) => updateDraftModel(draftProvider.id, draftModel.id, { vision: v ? undefined : false })}
                      aria-label={t('settingsDrawer.vision')}
                    />
                    <Text type="secondary" style={{ fontSize: 12 }}>{t('settingsDrawer.visionHint')}</Text>
                  </div>
                </Field>
              </div>
            )}
          </section>
        )}
      </div>
    </>
  )

  // ── Footer action bar: the page's only commit area ──
  // Left: dirty hint; right: 设为默认模型 (only when the editing model is not
  // the default) + 保存配置 (primary, enabled while dirty).
  const showUseButton = !!draftModel && draftModel.id !== settings.activeProfileId
  const footer = draftProvider ? (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <Text type="secondary" style={{ fontSize: 12, flex: 1, visibility: isDirty ? 'visible' : 'hidden' }}>
        {t('settingsDrawer.unsavedHint')}
      </Text>
      {draftProvider && draftModel && (
        <>
          <Button icon={<ApiOutlined />} loading={probing} onClick={() => void handleProbe()} data-probe-button="">
            {t('settingsDrawer.testConnection')}
          </Button>
          {probeResult && (
            <Tooltip title={probeResult.detail || undefined}>
              <Text
                data-probe-result={probeResult.outcome}
                style={{
                  fontSize: 12,
                  color: probeResult.ok ? 'var(--pm-success-status)' : probeResult.outcome === 'timeout' || probeResult.outcome === 'network' ? 'var(--pm-warn)' : 'var(--pm-error-status)',
                  whiteSpace: 'nowrap',
                }}
              >
                {probeMessage(probeResult)}
              </Text>
            </Tooltip>
          )}
        </>
      )}
      {showUseButton && (
        <Button icon={<CheckCircleOutlined />} onClick={handleUseModel}>
          {t('settingsDrawer.useThisProfile')}
        </Button>
      )}
      <Button
        type="primary"
        icon={<SaveOutlined />}
        loading={saving}
        disabled={!isDirty}
        onClick={handleSave}
      >
        {isDirty ? t('settingsDrawer.saveProfile') : t('settingsDrawer.saved')}
      </Button>
    </div>
  ) : null

  const bodyContent = (!loading && draftProviders.length === 0) ? emptyBody : normalBody

  const newProviderModal = (
    <NewProviderModal
      open={newProviderOpen}
      value={newProviderName}
      onChange={setNewProviderName}
      onSubmit={handleAddProvider}
      onCancel={() => { setNewProviderOpen(false); setNewProviderName('') }}
    />
  )

  if (inline) {
    return (
      <>
        {/* marginBottom cancels the pane wrapper's bottom padding so the bar
            lands flush at scroll end; sticky keeps it visible mid-scroll. */}
        <div style={{ marginBottom: -24 }}>
          {bodyContent}
          {footer && (
            <div
              style={{
                position: 'sticky',
                bottom: 0,
                zIndex: 1,
                margin: '16px -24px 0',
                padding: '12px 24px 16px',
                borderTop: '1px solid var(--pm-border-hairline)',
                background: 'var(--pm-bg)',
              }}
            >
              {footer}
            </div>
          )}
        </div>
        {newProviderModal}
      </>
    )
  }

  return (
    <>
      <Drawer title={t('settingsDrawer.title')} open={open} onClose={handleCloseAttempt} size={400} footer={footer}>
        {bodyContent}
      </Drawer>
      {newProviderModal}
    </>
  )
}

// ── New Provider Modal (extracted for reuse) ──

function NewProviderModal({
  open, value, onChange, onSubmit, onCancel
}: {
  open: boolean
  value: string
  onChange: (v: string) => void
  onSubmit: () => void
  onCancel: () => void
}): React.ReactElement {
  const { t } = useTranslation()
  return (
    <Modal
      title={t('settingsDrawer.newProvider.title')}
      open={open}
      onOk={onSubmit}
      onCancel={onCancel}
      okText={t('settingsDrawer.newProvider.create')}
      okButtonProps={{ disabled: !value.trim() }}
    >
      <div style={{ marginTop: 8 }}>
        <Text style={{ display: 'block', marginBottom: 8 }}>{t('settingsDrawer.newProvider.name')}</Text>
        <Input
          placeholder={t('settingsDrawer.newProviderNamePlaceholder')}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onPressEnter={onSubmit}
          autoFocus
        />
      </div>
    </Modal>
  )
}

export default LlmSettings
