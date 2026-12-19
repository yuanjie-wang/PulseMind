/** Options page (PLAN-browser-extension M0.5): manual serviceUrl/token
 *  overrides + live connection state from the service worker. */

const STATE_MESSAGE_TYPE = 'pulsemind/get-state'
const RECONNECT_MESSAGE_TYPE = 'pulsemind/reconnect'
const STORAGE_KEY = 'pulsemind'

const serviceUrlInput = document.getElementById('serviceUrl') as HTMLInputElement
const tokenInput = document.getElementById('token') as HTMLInputElement
const statusEl = document.getElementById('status') as HTMLDivElement
const saveBtn = document.getElementById('save') as HTMLButtonElement
const refreshBtn = document.getElementById('refresh') as HTMLButtonElement

interface StatePayload {
  connected: boolean
  state: string
  serviceUrl: string | null
  port: number | null
  reason?: string
}

async function loadForm(): Promise<void> {
  const stored = await chrome.storage.local.get(STORAGE_KEY)
  const cfg = (stored[STORAGE_KEY] ?? {}) as { serviceUrl?: string; token?: string }
  serviceUrlInput.value = cfg.serviceUrl ?? ''
  tokenInput.value = cfg.token ?? ''
}

function renderStatus(s: StatePayload): void {
  if (s.connected) {
    statusEl.className = 'status ok'
    statusEl.textContent = `已连接：${s.serviceUrl ?? ''}`
    return
  }
  statusEl.className = 'status bad'
  if (!s.serviceUrl) {
    statusEl.textContent = `未发现桌面端服务——请确认 PulseMind 正在运行（端口 8765–8779）。${s.reason ?? ''}`
    return
  }
  const detail = s.reason ? `；原因：${s.reason}` : ''
  statusEl.textContent = `未连接（${s.serviceUrl}，状态 ${s.state}）${detail}——请确认桌面端 PulseMind 正在运行`
}

async function sendMessage(type: string): Promise<StatePayload | null> {
  try {
    return (await chrome.runtime.sendMessage({ type })) as StatePayload
  } catch {
    return null
  }
}

async function refresh(): Promise<void> {
  const s = await sendMessage(STATE_MESSAGE_TYPE)
  if (s) renderStatus(s)
  else {
    statusEl.className = 'status bad'
    statusEl.textContent = '无法联系后台——请重新加载扩展'
  }
}

saveBtn.addEventListener('click', async () => {
  if (saveBtn.disabled) return
  saveBtn.disabled = true
  const label = saveBtn.textContent
  saveBtn.textContent = '保存中…'
  try {
    await chrome.storage.local.set({
      [STORAGE_KEY]: {
        serviceUrl: serviceUrlInput.value.trim(),
        token: tokenInput.value.trim(),
      },
    })
    await sendMessage(RECONNECT_MESSAGE_TYPE)
    const host = saveBtn.parentElement
    // 连续点击不再叠出多个「已保存 ✓」：先清掉上一枚，再挂新的。
    host?.querySelectorAll('.saved').forEach((node) => node.remove())
    const saved = document.createElement('span')
    saved.className = 'saved'
    saved.setAttribute('role', 'status')
    saved.textContent = '已保存 ✓'
    host?.appendChild(saved)
    window.setTimeout(() => saved.remove(), 1500)
    window.setTimeout(() => void refresh(), 800)
  } finally {
    saveBtn.disabled = false
    saveBtn.textContent = label
  }
})

refreshBtn.addEventListener('click', refresh)

void loadForm().then(refresh)
chrome.runtime.onMessage.addListener((msg: { type?: string; payload?: StatePayload }) => {
  if (msg?.type === 'pulsemind/get-state' && msg.payload) renderStatus(msg.payload)
})
