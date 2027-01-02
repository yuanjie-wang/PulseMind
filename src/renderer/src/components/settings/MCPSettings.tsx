import React, { useEffect, useState, useCallback } from 'react'
import { Button, Tag, Tooltip, Modal, Input, Form, Radio, Segmented } from 'antd'
import {
  ApiOutlined,
  ReloadOutlined,
  CloseCircleOutlined,
  LinkOutlined,
  ToolOutlined,
  PlusOutlined,
  DeleteOutlined
} from '@ant-design/icons'
import type { MCPManagedServer, MCPClientConfig } from '../../types/electron'
import { useAppSettings } from '../../hooks/useAppSettings'
import { createLlmAdapter } from '../../llm'
import { generateMcpSummaries } from '../../agent/mcp-summary-service'
import CapabilityCard, {
  CAPABILITY_GRID,
  CapabilityDeleteButton,
  CapabilitySwitch
} from '../common/CapabilityCard'
import { EmptyState } from '../common/EmptyState'
import { LoadErrorState } from '../common/LoadErrorState'
import { Skeleton } from '../common/Skeleton'
import { notifyFailure } from '../../utils/notify'
import { useTranslation } from '../../i18n/useTranslation'

/** A dot, not a filled Tag: on a ~260px card a colored status pill competes with
 *  the server name for the eye, which is exactly the crowding we're removing. */
const STATUS: Record<MCPManagedServer['status'], { color: string; labelKey: string; pulse?: boolean }> = {
// The connected/error dot hues stay literals on purpose (the same judgment as
// the run-status icons): antd's green-6/red-5 carry enough contrast on a dark
// ground as-is, and a connection state must not shift hue with the theme.
  connected: { color: '#52c41a', labelKey: 'mcpSettings.statusConnected' },
  connecting: { color: 'var(--pm-link)', labelKey: 'mcpSettings.statusConnecting', pulse: true },
  stopped: { color: 'var(--pm-border)', labelKey: 'mcpSettings.statusStopped' },
  error: { color: '#ff4d4f', labelKey: 'mcpSettings.statusError' },
}

const TRANSPORT_LABEL: Record<string, string> = {
  sse: 'SSE',
  'streamable-http': 'HTTP',
}

/** The form edits headers as key/value rows; MCPClientConfig stores a record. */
interface HeaderRow {
  key: string
  value: string
}

function toHeaderRows(headers?: Record<string, string>): HeaderRow[] {
  return Object.entries(headers ?? {}).map(([key, value]) => ({ key, value }))
}

/** A row with a blank name is one the user added but never filled — drop it. */
function fromHeaderRows(rows?: Array<Partial<HeaderRow>>): Record<string, string> | undefined {
  const entries = (rows ?? [])
    .map((row) => [(row?.key ?? '').trim(), row?.value ?? ''] as const)
    .filter(([key]) => key)
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

const CARD_CSS = `
  @keyframes mcp-dot-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.3; } }
`

function ServerStatusLine({ status }: { status: MCPManagedServer['status'] }): React.ReactElement {
  const { t } = useTranslation()
  const cfg = STATUS[status] ?? STATUS.stopped
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
      <span
        style={{
          width: 6,
          height: 6,
          borderRadius: '50%',
          background: cfg.color,
          boxShadow: `0 0 0 3px ${cfg.color}1f`,
          animation: cfg.pulse ? 'mcp-dot-pulse 1.2s ease-in-out infinite' : undefined,
        }}
      />
      {t(cfg.labelKey)}
    </span>
  )
}

interface McpServerCardProps {
  server: MCPManagedServer
  busy: boolean
  onOpenEditor: () => void
  onStart: () => void
  onStop: () => void
  onRestart: () => void
  onDelete: () => void
}

/** Connector card. What used to make this tab look unlike 技能/专家 was that the
 *  header was hand-rolled inside a headless Card body; the header is now the shared
 *  CapabilityCard head, and the status + transport line moved down into the body.
 *  The whole card is the edit affordance. */
function McpServerCard({
  server,
  busy,
  onOpenEditor,
  onStart,
  onStop,
  onRestart,
  onDelete
}: McpServerCardProps): React.ReactElement {
  const { t } = useTranslation()
  const transport = server.config.transportType || 'stdio'
  const isRemote = transport === 'sse' || transport === 'streamable-http'
  const connected = server.status === 'connected'
  // The switch reads "on" while connecting too; flipping it stops/starts the server.
  const active = connected || server.status === 'connecting'
  const endpoint = isRemote
    ? server.config.url || ''
    : [server.config.command, ...(server.config.args ?? [])].filter(Boolean).join(' ')

  // One muted line carries what used to be serverInfo + status + a separate row.
  const meta: string[] = [transport === 'stdio' ? t('mcpSettings.transportStdio') : (TRANSPORT_LABEL[transport] ?? transport)]
  if (server.tools.length > 0) meta.push(t('mcpSettings.toolsCount', { count: server.tools.length }))
  if (server.serverInfo?.version) meta.push(`v${server.serverInfo.version}`)

  return (
    <CapabilityCard
      icon={<ApiOutlined style={{ fontSize: 14 }} />}
      name={server.name}
      onClick={onOpenEditor}
      actions={
        <>
          <CapabilitySwitch
            checked={active}
            loading={busy}
            disabled={server.status === 'connecting'}
            onToggle={() => (active ? onStop() : onStart())}
            onLabel={t('mcpSettings.start')}
            offLabel={t('mcpSettings.stop')}
          />
          {connected && (
            <Tooltip title={t('mcpSettings.restart')}>
              <Button type="text" size="small" icon={<ReloadOutlined />} disabled={busy} onClick={onRestart} />
            </Tooltip>
          )}
          <CapabilityDeleteButton onClick={onDelete} />
        </>
      }
      footer={
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            height: 20,
            padding: '0 4px',
            marginLeft: -4,
            fontSize: 12,
            color: server.tools.length > 0 ? 'var(--pm-text-secondary)' : 'var(--pm-text-ghost)'
          }}
        >
          <ToolOutlined style={{ fontSize: 12 }} />
          {t('mcpSettings.toolsFooter', { count: server.tools.length })}
        </span>
      }
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          columnGap: 6,
          rowGap: 2,
          fontSize: 12,
          color: 'var(--pm-text-quiet)',
          minWidth: 0
        }}
      >
        <ServerStatusLine status={server.status} />
        <span style={{ color: 'var(--pm-frame)' }}>·</span>
        <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {meta.join(' · ')}
        </span>
      </div>

      {/* One ellipsized line instead of N wrapped code chips. */}
      {endpoint && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            marginTop: 10,
            padding: '5px 8px',
            borderRadius: 6,
            background: 'var(--pm-row-hover)',
            minWidth: 0
          }}
        >
          {isRemote ? (
            <LinkOutlined style={{ fontSize: 11, color: 'var(--pm-wash-ink)', flexShrink: 0 }} />
          ) : (
            <span style={{ fontSize: 11, color: 'var(--pm-wash-ink)', flexShrink: 0, fontFamily: 'monospace' }}>$</span>
          )}
          <Tooltip title={endpoint}>
            <code style={{ flex: 1, minWidth: 0, fontSize: 12, color: 'var(--pm-text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {endpoint}
            </code>
          </Tooltip>
        </div>
      )}

      {server.error && (
        <Tooltip title={server.error}>
          <div
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 6,
              marginTop: 8,
              padding: '6px 8px',
              borderRadius: 6,
              background: 'var(--pm-error-bg)',
              fontSize: 12,
              lineHeight: 1.5,
              color: 'var(--pm-error)'
            }}
          >
            <CloseCircleOutlined style={{ marginTop: 2, flexShrink: 0 }} />
            <span
              style={{
                display: '-webkit-box',
                WebkitLineClamp: 2,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
                wordBreak: 'break-word'
              }}
            >
              {server.error}
            </span>
          </div>
        </Tooltip>
      )}
    </CapabilityCard>
  )
}

/** Header actions the capability center renders next to its pill tabs. */
export interface MCPSettingsHandle {
  reloadFromDisk: () => void
  openAddModal: () => void
}

const MCPSettings = React.forwardRef<MCPSettingsHandle>(function MCPSettings(_props, ref) {
  const { t } = useTranslation()
  // 三态（手感批次 C）：undefined = 首载未落定（mcpListServers IPC 在途）→
  // 骨架卡；[] = 确认空 → EmptyState；数组 = 就绪。原来 [] 起步会让打开
  // 设置的头几百 ms 闪「还没有连接器」的误导性空态。
  const [servers, setServers] = useState<MCPManagedServer[] | undefined>(undefined)
  // 首载失败（2026-12-22）：此前 refresh 的 catch 只 console.log，servers 永远停在
  // undefined —— 骨架卡无限转。现在失败落在这里，渲染成「加载失败 + 原因 + 重试」。
  const [loadError, setLoadError] = useState<{ error: unknown } | null>(null)
  const [loading, setLoading] = useState<Record<string, boolean>>({})
  const [formOpen, setFormOpen] = useState(false)
  const [transportCategory, setTransportCategory] = useState('local')
  const [editingServer, setEditingServer] = useState<MCPManagedServer | null>(null)
  const [form] = Form.useForm()
  const { activeProfile, settings } = useAppSettings()

  const refresh = useCallback(async () => {
    try {
      const list = await window.electronAPI.mcpListServers()
      setServers(list)
      setLoadError(null)
    } catch (err) {
      console.log('[MCPSettings] Failed to list servers:', err)
      setLoadError({ error: err })
    }
  }, [])

  const reloadFromDisk = useCallback(async () => {
    try {
      const result = await window.electronAPI.mcpReloadServers()
      if (result.success && result.servers) {
        setServers(result.servers)
      } else {
        // {success,error} 契约必须判返回值（full_20261011 X5）：内部 catch 后
        // return 的失败永远走不到外层 catch，静默 = 点击毫无反应。
        notifyFailure('mcp-reload', result.error ?? 'reload failed', t('mcpSettings.reloadFailed'))
      }
    } catch (err) {
      notifyFailure('mcp-reload', err, t('mcpSettings.reloadFailed'))
    }
  }, [t])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async server-list refresh on mount and on the external change event below
    refresh()
    const onMcpChange = () => refresh()
    window.addEventListener('mcp-state-changed', onMcpChange)
    return () => window.removeEventListener('mcp-state-changed', onMcpChange)
  }, [refresh])

  // 变更类 IPC 的 {success,error} 契约必须判返回值（full_20261011 M4-P1-1/X5）：
  // main 侧内部 catch 后 return 而不是 reject，调用点的 catch 永远不会走——
  // 连接器启动失败（配置错/命令不存在）曾静默无提示。统一 notify + 判 r.success。
  const handleStart = async (id: string) => {
    setLoading((prev) => ({ ...prev, [id]: true }))
    try {
      const r = await window.electronAPI.mcpStartServer(id)
      if (!r.success) notifyFailure('mcp-start', r.error ?? 'start failed', r.error || t('mcpSettings.startFailed'))
      await refresh()
    } catch (err) {
      notifyFailure('mcp-start', err, t('mcpSettings.startFailed'))
    } finally {
      setLoading((prev) => ({ ...prev, [id]: false }))
    }
  }

  const handleStop = async (id: string) => {
    setLoading((prev) => ({ ...prev, [id]: true }))
    try {
      const r = await window.electronAPI.mcpStopServer(id)
      if (!r.success) notifyFailure('mcp-stop', r.error ?? 'stop failed', r.error || t('mcpSettings.stopFailed'))
      await refresh()
    } catch (err) {
      notifyFailure('mcp-stop', err, t('mcpSettings.stopFailed'))
    } finally {
      setLoading((prev) => ({ ...prev, [id]: false }))
    }
  }

  const handleRestart = async (id: string) => {
    setLoading((prev) => ({ ...prev, [id]: true }))
    try {
      const r = await window.electronAPI.mcpRestartServer(id)
      if (!r.success) notifyFailure('mcp-restart', r.error ?? 'restart failed', r.error || t('mcpSettings.restartFailed'))
      await refresh()
    } catch (err) {
      notifyFailure('mcp-restart', err, t('mcpSettings.restartFailed'))
    } finally {
      setLoading((prev) => ({ ...prev, [id]: false }))
    }
  }

  const openAddModal = () => {
    setEditingServer(null)
    form.resetFields()
    form.setFieldsValue({ transportType: 'stdio', args: '', envKey: '', envValue: '', headers: [] })
    setTransportCategory('local')
    setFormOpen(true)
  }

  const openEditModal = (server: MCPManagedServer) => {
    setEditingServer(server)
    const tt = server.config.transportType || 'stdio'
    setTransportCategory(tt === 'stdio' ? 'local' : 'http')
    form.setFieldsValue({
      name: server.name,
      transportType: tt,
      command: server.config.command,
      args: (server.config.args || []).join('\n'),
      url: server.config.url || '',
      headers: toHeaderRows(server.config.headers),
    })
    setTransportCategory(tt === 'stdio' ? 'local' : 'http')
    setFormOpen(true)
  }

  const handleDelete = async (server: MCPManagedServer) => {
    Modal.confirm({
      title: t('mcpSettings.deleteTitle'),
      content: t('mcpSettings.deleteContent', { name: server.name }),
      okText: t('common.delete'),
      okButtonProps: { danger: true },
      cancelText: t('common.cancel'),
      onOk: async () => {
        const r = await window.electronAPI.mcpUnregisterServer(server.id)
        if (!r.success) notifyFailure('mcp-unregister', r.error ?? 'unregister failed', r.error || t('mcpSettings.deleteFailed'))
        await refresh()
      }
    })
  }

  const handleSubmit = async () => {
    try {
      const values = await form.validateFields()
      const config: MCPClientConfig = {
        name: values.name,
        transportType: values.transportType || 'stdio',
        command: '',
        args: [],
      }

      if (config.transportType === 'sse' || config.transportType === 'streamable-http') {
        config.url = values.url
        config.headers = fromHeaderRows(values.headers)
      } else {
        config.command = values.command
        config.args = values.args
          ? values.args.split('\n').map((s: string) => s.trim()).filter(Boolean)
          : []
      }

      // 保存失败时保留弹窗让用户改，而不是静默关闭让人以为已保存：
      const r = editingServer
        ? await window.electronAPI.mcpUpdateServer(editingServer.id, config)
        : await window.electronAPI.mcpRegisterServer(config)
      if (!r.success) {
        notifyFailure(editingServer ? 'mcp-update' : 'mcp-register', r.error ?? 'save failed', r.error || t('mcpSettings.saveFailed'))
        return
      }
      setFormOpen(false)
      await refresh()
      // Trigger background summary generation for newly added/updated servers
      if (activeProfile?.apiKey && activeProfile?.provider) {
        generateMcpSummaries({
          adapter: createLlmAdapter(activeProfile.provider),
          apiKey: activeProfile.apiKey,
          baseURL: activeProfile.baseURL || '',
          model: activeProfile.model || '',
          modelMaxTokens: activeProfile.maxTokens,
          locale: settings.locale,
        }).catch(() => {})
      }
    } catch {
      // validation failed, form will show errors
    }
  }

  // Expose the former title-row actions to the capability center's pill row.
  React.useImperativeHandle(ref, () => ({ reloadFromDisk, openAddModal }))

  const content = (
    <>
      <style>{CARD_CSS}</style>
      {servers === undefined && loadError ? (
        <LoadErrorState error={loadError.error} onRetry={() => void refresh()} />
      ) : servers === undefined ? (
        // 骨架卡与真卡同栅格（CAPABILITY_GRID）、同圆角——数据落地时网格不跳。
        <Skeleton variant="cards" count={3} label={t('mcpSettings.loading')} cardStyle={{ borderRadius: 10 }} style={CAPABILITY_GRID} />
      ) : servers.length === 0 ? (
        <EmptyState title={t('mcpSettings.emptyTitle')} hint={t('mcpSettings.emptyHint')} />
      ) : (
        <div style={CAPABILITY_GRID}>
          {servers.map((server) => (
            <McpServerCard
              key={server.id}
              server={server}
              busy={!!loading[server.id]}
              onOpenEditor={() => openEditModal(server)}
              onStart={() => handleStart(server.id)}
              onStop={() => handleStop(server.id)}
              onRestart={() => handleRestart(server.id)}
              onDelete={() => handleDelete(server)}
            />
          ))}
        </div>
      )}

      {/* Add / Edit dialog — one surface for both the header button and a card click */}
      <Modal
        title={editingServer ? t('mcpSettings.editTitle') : t('mcpSettings.addTitle')}
        open={formOpen}
        onCancel={() => setFormOpen(false)}
        width={520}
        maskClosable={false}
        styles={{ body: { maxHeight: '62vh', overflowY: 'auto', paddingTop: 4 } }}
        footer={[
          <Button key="cancel" onClick={() => setFormOpen(false)}>
            {t('common.cancel')}
          </Button>,
          <Button key="submit" type="primary" onClick={handleSubmit} style={{ background: 'var(--pm-ink)', borderColor: 'var(--pm-ink)' }}>
            {editingServer ? t('mcpSettings.save') : t('mcpSettings.add')}
          </Button>
        ]}
      >
        <Form form={form} layout="vertical" autoComplete="off">
          <Form.Item name="name" label={t('mcpSettings.nameLabel')} rules={[{ required: true, message: t('mcpSettings.nameRequired') }]}>
            <Input placeholder={t('mcpSettings.namePlaceholder')} />
          </Form.Item>
          <div style={{ marginBottom: 8 }}>
            <div style={{ fontSize: 14, color: 'var(--pm-text-strong)', marginBottom: 8, fontWeight: 500 }}>{t('mcpSettings.transportHeading')}</div>
            <Segmented
              block
              value={transportCategory}
              onChange={(val) => {
                setTransportCategory(val)
                form.setFieldsValue({ transportType: val === 'local' ? 'stdio' : 'streamable-http' })
              }}
              options={[
                { label: t('mcpSettings.transportLocal'), value: 'local' },
                { label: t('mcpSettings.transportHttp'), value: 'http' },
              ]}
            />
          </div>

          {transportCategory === 'local' && (
            <div style={{ border: '1px solid var(--pm-border-soft)', borderRadius: 8, padding: '16px 16px 0', marginBottom: 8, background: 'var(--pm-wash)' }}>
              <Form.Item name="command" label={t('mcpSettings.commandLabel')} rules={[{ required: true, message: t('mcpSettings.commandRequired') }]}>
                <Input placeholder={t('mcpSettings.commandPlaceholder')} />
              </Form.Item>
              <Form.Item name="args" label={t('mcpSettings.argsLabel')}>
                <Input.TextArea rows={4} placeholder={"-y\nmy-mcp-server@latest\n--flag"} />
              </Form.Item>
            </div>
          )}

          {transportCategory === 'http' && (
            <div style={{ border: '1px solid var(--pm-border-soft)', borderRadius: 8, padding: '16px 16px 0', marginBottom: 8, background: 'var(--pm-wash)' }}>
              <Form.Item label={t('mcpSettings.protocolLabel')} name="transportType">
                <Radio.Group>
                  <Radio value="sse">{t('mcpSettings.sseLegacy')}</Radio>
                  <Radio value="streamable-http">
                    Streamable HTTP
                    <Tag color="blue" style={{ marginLeft: 6, fontSize: 11, lineHeight: '18px' }}>{t('mcpSettings.recommended')}</Tag>
                  </Radio>
                </Radio.Group>
              </Form.Item>
              <Form.Item name="url" label={t('mcpSettings.urlLabel')} rules={[{ required: true, message: t('mcpSettings.urlRequired') }]}>
                <Input placeholder={t('mcpSettings.urlPlaceholder')} />
              </Form.Item>
              <Form.List name="headers">
                {(fields, { add, remove }) => (
                  <Form.Item label={t('mcpSettings.headersLabel')}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      {fields.map(({ key, name }) => (
                        <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <Form.Item name={[name, 'key']} noStyle>
                            <Input placeholder={t('mcpSettings.headerKeyPlaceholder')} />
                          </Form.Item>
                          <Form.Item name={[name, 'value']} noStyle>
                            <Input placeholder={t('mcpSettings.headerValuePlaceholder')} />
                          </Form.Item>
                          <Button
                            type="text"
                            danger
                            icon={<DeleteOutlined />}
                            onClick={() => remove(name)}
                          />
                        </div>
                      ))}
                      <Button type="dashed" block icon={<PlusOutlined />} onClick={() => add({ key: '', value: '' })}>
                        {t('mcpSettings.addHeader')}
                      </Button>
                    </div>
                  </Form.Item>
                )}
              </Form.List>
            </div>
          )}
        </Form>
      </Modal>
    </>
  )

  // No overflow of its own: the capability center's pane is the scroll container, so
  // an over-tall grid scrolls there instead of being clipped here (see its comment).
  return <div style={{ height: '100%' }}>{content}</div>
})

export default MCPSettings
