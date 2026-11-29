// Zero-dependency browser settings surface for `colabreel-dsh-plugin` in DSH Desktop & Web.
(() => {
  const MODULE_URL = typeof document !== 'undefined' ? document.currentScript?.src : undefined

  window.__ModuleLoader__.load({
    id: 'colabreel-dsh-plugin',
    factory: (require) => {
      const ReactMod = require('react')
      const React = ReactMod?.default || ReactMod
      const h = React.createElement
      const { useState, useEffect, useCallback } = React

      function apiUrl(path) {
        try {
          const page = new URL(window.location.href)
          const mod = new URL(MODULE_URL || page.href, page)
          const idx = mod.pathname.indexOf('/plugins/')
          const base = idx >= 0 && mod.origin === page.origin
            ? new URL(mod.pathname.slice(0, idx + 1), page)
            : new URL('./', page)
          base.search = ''
          base.hash = ''
          return new URL(path.replace(/^\/+/, ''), base).toString()
        } catch {
          return path
        }
      }

      async function requestBridge(action, fields) {
        const options = fields === undefined ? {} : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(fields),
        }
        const response = await fetch(apiUrl('/colabreel/api/' + action), options)
        const data = await response.json().catch(() => null)
        if (response.ok && data?.ok === true) return data
        if (typeof data?.error === 'string' && data.error) throw new Error(data.error)
        if (response.status === 404) {
          throw new Error('DSH 未加载 ColabReel 插件接口（HTTP 404）。请退出并重新打开桌面应用，或重启 dsh web。')
        }
        throw new Error(`DSH 插件接口响应异常（HTTP ${response.status}），请刷新后重试。`)
      }

      const CSS = `
.cr-dsh-card {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 16px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.25));
  background: var(--dsw-alias-bg-layer-1, rgba(128,128,128,.06));
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 13px;
  max-width: 560px;
}
.cr-dsh-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.cr-dsh-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}
.cr-dsh-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.25));
}
.cr-dsh-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #8e8e93;
}
.cr-dsh-dot.ok { background: #28a745; }
.cr-dsh-dot.warn { background: #e09f1f; }
.cr-dsh-dot.bad { background: #dc3545; }
.cr-dsh-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.cr-dsh-field label {
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary, #888);
}
.cr-dsh-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.cr-dsh-input {
  flex: 1;
  min-width: 0;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3));
  background: var(--dsw-alias-bg-base, transparent);
  color: inherit;
  font: 13px/1.4 ui-monospace, Menlo, monospace;
}
.cr-dsh-btn {
  padding: 7px 12px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.3));
  background: transparent;
  color: inherit;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}
.cr-dsh-btn.primary {
  background: var(--dsw-alias-brand-primary, #0a84ff);
  border-color: transparent;
  color: #fff;
}
.cr-dsh-btn:disabled {
  opacity: .55;
  cursor: not-allowed;
}
.cr-dsh-msg {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #888);
  margin: 0;
}
.cr-dsh-msg.err { color: #dc3545; }
.cr-dsh-msg.ok { color: #28a745; }
`

      const STATE_LABELS = {
        connected: ['已连接', 'ok'],
        connecting: ['正在连接…', 'warn'],
        reconnecting: ['断线重连中…', 'warn'],
        auth_error: ['配对码无效', 'bad'],
        unconfigured: ['未配置', ''],
        disconnected: ['已断开', 'bad'],
      }

      function BridgePanel() {
        const [backendUrl, setBackendUrl] = useState('')
        const [bridgeToken, setBridgeToken] = useState('')
        const [showToken, setShowToken] = useState(false)
        const [snapshot, setSnapshot] = useState(null)
        const [hostInfo, setHostInfo] = useState(null)
        const [busy, setBusy] = useState(false)
        const [notice, setNotice] = useState(null)
        const [statusError, setStatusError] = useState('')

        const loadStatus = useCallback(async (syncInputs = false) => {
          try {
            const data = await requestBridge('status')
            if (data?.bridge) {
              setSnapshot(data.bridge)
              if (syncInputs) setBackendUrl(data.bridge.backendUrl || 'http://127.0.0.1:8787')
            }
            if (data?.host) setHostInfo(data.host)
            setStatusError('')
          } catch (err) {
            setStatusError(String(err?.message || err))
          }
        }, [])

        useEffect(() => {
          void loadStatus(true)
          const timer = setInterval(() => void loadStatus(false), 3000)
          return () => clearInterval(timer)
        }, [loadStatus])

        const save = async (e) => {
          e.preventDefault()
          setBusy(true)
          setNotice(null)
          try {
            const data = await requestBridge('config', { backendUrl, bridgeToken })
            setSnapshot(data.bridge)
            setNotice({ kind: 'ok', text: '配置已保存，正在建立桥接连接' })
          } catch (err) {
            setNotice({ kind: 'err', text: String(err?.message || err) })
          } finally {
            setBusy(false)
          }
        }

        const test = async () => {
          setBusy(true)
          setNotice(null)
          try {
            await requestBridge('test', { backendUrl, bridgeToken })
            setNotice({ kind: 'ok', text: '连接测试通过，后端可达且配对码有效' })
          } catch (err) {
            setNotice({ kind: 'err', text: String(err?.message || err) })
          } finally {
            setBusy(false)
          }
        }

        const state = snapshot?.state || 'unconfigured'
        const [label, dot] = statusError ? ['接口不可用', 'bad'] : STATE_LABELS[state] || [state, '']

        return h('form', { className: 'cr-dsh-card', onSubmit: save },
          h('style', null, CSS),
          h('div', { className: 'cr-dsh-head' },
            h('h4', { className: 'cr-dsh-title' }, 'ColabReel 桥接配置'),
            h('span', { className: 'cr-dsh-pill' },
              h('span', { className: `cr-dsh-dot ${dot}` }),
              label
            )
          ),
          h('p', { className: 'cr-dsh-msg' },
            '填好 ColabReel 工作台的后端地址与配对码后，ColabReel 的浮窗助手和提示词改写会自动复用当前宿主模型、插件、技能与会话。'
          ),
          h('div', { className: 'cr-dsh-field' },
            h('label', null, 'ColabReel 后端地址'),
            h('input', {
              className: 'cr-dsh-input',
              type: 'url',
              placeholder: 'http://127.0.0.1:8787',
              value: backendUrl,
              onChange: (e) => setBackendUrl(e.target.value),
              required: true,
            })
          ),
          h('div', { className: 'cr-dsh-field' },
            h('label', null, snapshot?.tokenConfigured ? '配对码（已保存，留空保留现有；修改时粘贴新配对码）' : '配对码（Bridge Token）'),
            h('div', { className: 'cr-dsh-row' },
              h('input', {
                className: 'cr-dsh-input',
                type: showToken ? 'text' : 'password',
                placeholder: snapshot?.tokenConfigured ? '已配置，留空保持不变' : '从 ColabReel 设置页复制配对码',
                value: bridgeToken,
                onChange: (e) => setBridgeToken(e.target.value),
                required: !snapshot?.tokenConfigured,
              }),
              h('button', {
                type: 'button',
                className: 'cr-dsh-btn',
                onClick: () => setShowToken((v) => !v),
              }, showToken ? '隐藏' : '显示')
            )
          ),
          hostInfo && h('p', { className: 'cr-dsh-msg' },
            `当前宿主：${hostInfo.profile === 'desktop' ? '桌面端' : '网页端'} ${hostInfo.version || ''} · 默认模型：${hostInfo.defaultModel ? `${hostInfo.defaultModel.provider}/${hostInfo.defaultModel.model}` : '未选择'}`
          ),
          snapshot?.lastError && h('p', { className: 'cr-dsh-msg err' }, snapshot.lastError),
          statusError && statusError !== notice?.text && h('p', { className: 'cr-dsh-msg err' }, statusError),
          notice && h('p', { className: `cr-dsh-msg ${notice.kind}` }, notice.text),
          h('div', { className: 'cr-dsh-row' },
            h('button', { type: 'submit', className: 'cr-dsh-btn primary', disabled: busy }, busy ? '处理中…' : '保存并连接'),
            h('button', { type: 'button', className: 'cr-dsh-btn', disabled: busy, onClick: test }, '测试连接')
          )
        )
      }

      function DetailView({ view } = {}) {
        if (view === 'summary') return h('span', null, 'ColabReel 桥接 · 1.0.0')
        return h(BridgePanel)
      }

      return {
        name: 'colabreel-dsh-plugin',
        inject: ['slots'],
        apply(ctx) {
          ctx.slots.inject('plugins.bundle.config', () =>
            ctx.slots.register({ name: 'plugins.bundle.config', key: 'colabreel-dsh-plugin' }, DetailView)
          )
          ctx.slots.inject('plugins.row.config', () =>
            ctx.slots.register({ name: 'plugins.row.config', key: 'colabreel-dsh-plugin#colabreel-bridge' }, DetailView)
          )
          ctx.slots.inject('settings.section', () =>
            ctx.slots.register({
              name: 'settings.section',
              id: 'colabreel-bridge',
              order: 85,
              label: 'ColabReel',
            }, BridgePanel)
          )
        },
      }
    },
  })
})()
