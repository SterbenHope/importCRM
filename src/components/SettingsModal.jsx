import React, { useContext, useState, useEffect } from 'react'
import { AppContext } from '../context/AppContext'
import { callLocalApi, getWebAdminToken, setWebAdminToken } from '../services/localApiClient'

function getProvider(model) {
  return model.startsWith('ollama:') ? 'ollama' : 'claude'
}

export default function SettingsModal() {
  const { state, dispatch } = useContext(AppContext)

  const currentModel = state.settings.model
  const [provider, setProvider] = useState(getProvider(currentModel))
  const [claudeModel, setClaudeModel] = useState(
    currentModel.startsWith('ollama:') ? 'claude-haiku-4-5-20251001' : currentModel
  )
  const [ollamaUrl, setOllamaUrl] = useState(state.settings.ollamaUrl || 'http://localhost:11434')
  const [ollamaModel, setOllamaModel] = useState(
    currentModel.startsWith('ollama:') ? currentModel.slice('ollama:'.length) : (state.settings.ollamaModel || 'qwen2.5:7b')
  )

  const [apiKey, setApiKey] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [batchSize, setBatchSize] = useState(state.settings.batchSize)
  const [adminToken, setAdminToken] = useState(getWebAdminToken())
  const [saving, setSaving] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [hasExistingKey, setHasExistingKey] = useState(false)
  const [isFirstLaunch, setIsFirstLaunch] = useState(false)
  const [cacheStats, setCacheStats] = useState(null)
  const [ollamaStatus, setOllamaStatus] = useState(null) // null | 'checking' | 'ok' | 'error'

  useEffect(() => {
    callLocalApi('/api/settings/has-api-key', { admin: true })
      .then((r) => {
        setHasExistingKey(!!r?.hasApiKey)
        setIsFirstLaunch(!r?.hasApiKey)
      }).catch(() => {})
    loadCacheStats()
  }, [])

  const loadCacheStats = async () => {
    try {
      const stats = await callLocalApi('/api/cache/stats', { admin: true })
      setCacheStats(stats)
    } catch { /* ignore */ }
  }

  const checkOllama = async () => {
    setOllamaStatus('checking')
    try {
      // Запрос через бэкенд — он не ограничен CORS браузера
      const result = await callLocalApi(
        `/api/ollama/check?url=${encodeURIComponent(ollamaUrl)}&model=${encodeURIComponent(ollamaModel)}`,
        { admin: true }
      )
      if (result?.success) {
        setOllamaStatus(result.modelFound ? 'ok' : 'ok_no_model')
      } else {
        setOllamaStatus('error')
      }
    } catch {
      setOllamaStatus('error')
    }
  }

  const handleSave = async () => {
    setSaving(true)
    try {
      if (adminToken.trim()) {
        setWebAdminToken(adminToken.trim())
      }

      const isOllama = provider === 'ollama'
      const finalModel = isOllama ? `ollama:${ollamaModel.trim()}` : claudeModel

      // Re-check server state with the (possibly new) token
      let serverHasKey = hasExistingKey
      try {
        const r = await callLocalApi('/api/settings/has-api-key', { admin: true })
        serverHasKey = !!r?.hasApiKey
        setHasExistingKey(serverHasKey)
        setIsFirstLaunch(!serverHasKey)
      } catch { /* ignore */ }

      // Claude requires API key; Ollama does not
      if (!isOllama) {
        if (apiKey.trim()) {
          const result = await callLocalApi('/api/settings/set', {
            admin: true,
            method: 'POST',
            body: { values: { anthropicApiKey: apiKey.trim() } }
          })
          if (!result?.success) {
            alert('Ошибка сохранения API ключа: ' + (result?.error || ''))
            setSaving(false)
            return
          }
          setHasExistingKey(true)
          serverHasKey = true
        } else if (!serverHasKey) {
          alert('Введите API ключ Anthropic для начала работы')
          setSaving(false)
          return
        }
      }

      const settingsResult = await callLocalApi('/api/settings/set', {
        admin: true,
        method: 'POST',
        body: { values: { model: finalModel, batchSize } }
      })
      if (!settingsResult?.success) {
        alert('Ошибка сохранения настроек: ' + (settingsResult?.error || ''))
        setSaving(false)
        return
      }

      dispatch({
        type: 'SET_SETTINGS',
        payload: { model: finalModel, batchSize, ollamaUrl: ollamaUrl.trim(), ollamaModel: ollamaModel.trim() }
      })
      dispatch({ type: 'TOGGLE_SETTINGS' })
    } catch (err) {
      alert('Ошибка: ' + err.message)
    } finally {
      setSaving(false)
    }
  }

  const handleClose = () => {
    if (isFirstLaunch && !hasExistingKey && provider !== 'ollama') return
    dispatch({ type: 'TOGGLE_SETTINGS' })
  }

  const handleClearCache = async () => {
    const confirmed = window.confirm(
      'Очистить кэш категорий?\nЭто заставит заново классифицировать товары и может увеличить расход API.'
    )
    if (!confirmed) return
    setClearing(true)
    try {
      const result = await callLocalApi('/api/cache/clear', { admin: true, method: 'POST', body: {} })
      if (!result?.success) {
        alert('Ошибка очистки кэша: ' + (result?.error || ''))
        return
      }
      alert(`Кэш очищен. Удалено записей: ${result.cleared ?? 0}`)
      loadCacheStats()
    } catch (err) {
      alert('Ошибка очистки кэша: ' + err.message)
    } finally {
      setClearing(false)
    }
  }

  const handleReclassifyMisc = async () => {
    const confirmed = window.confirm(
      'Переклассифицировать всё из "Прочее"?\nМы удалим эти записи из кэша — при следующей обработке они будут пересчитаны.'
    )
    if (!confirmed) return
    setClearing(true)
    try {
      const result = await callLocalApi('/api/cache/clear-misc', { admin: true, method: 'POST', body: {} })
      if (!result?.success) {
        alert('Ошибка очистки "Прочее": ' + (result?.error || ''))
        return
      }
      alert(`Очистили "Прочее". Удалено записей: ${result.cleared ?? 0}. Теперь запустите обработку файла заново.`)
      loadCacheStats()
    } catch (err) {
      alert('Ошибка очистки "Прочее": ' + err.message)
    } finally {
      setClearing(false)
    }
  }

  const ollamaStatusText = {
    checking: 'Проверка...',
    ok: 'Ollama доступна',
    ok_no_model: `Ollama доступна, но модель "${ollamaModel}" не найдена — запустите: ollama pull ${ollamaModel}`,
    error: 'Ollama недоступна. Убедитесь, что Ollama запущена (ollama serve)'
  }[ollamaStatus] || ''

  const ollamaStatusColor = {
    ok: 'var(--success, #22c55e)',
    ok_no_model: 'var(--warning, #e6a700)',
    error: 'var(--danger, #ef4444)',
    checking: 'var(--text-muted)'
  }[ollamaStatus] || 'transparent'

  return (
    <div className="modal-overlay" onClick={handleClose}>
      <div className="modal settings-modal" onClick={e => e.stopPropagation()}>
        <h2 className="modal-title">Настройки</h2>

        <div className="settings-section">
          <div className="settings-section-title">Токен доступа (Admin Token)</div>
          <div className="form-group">
            <input
              className="form-input"
              type="password"
              value={adminToken}
              onChange={(e) => setAdminToken(e.target.value)}
              placeholder="Значение API_ADMIN_TOKEN из backend/.env"
            />
            <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '4px' }}>
              Токен из файла <code>backend/.env</code> (поле <code>API_ADMIN_TOKEN</code>)
            </div>
          </div>
        </div>

        <div className="settings-section">
          <div className="settings-section-title">Провайдер категоризации</div>
          <div className="form-group">
            <select
              className="form-select"
              value={provider}
              onChange={(e) => setProvider(e.target.value)}
            >
              <option value="claude">Claude API (Anthropic) — облако</option>
              <option value="ollama">Ollama — локальная модель (без интернета)</option>
            </select>
          </div>
        </div>

        {provider === 'claude' && (
          <>
            <div className="settings-section">
              <div className="settings-section-title">API ключ Anthropic</div>
              <div className="form-group">
                <div className="password-group">
                  <input
                    className="form-input"
                    type={showKey ? 'text' : 'password'}
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder={hasExistingKey ? 'Ключ сохранён (введите новый для замены)' : 'sk-ant-...'}
                  />
                  <button
                    type="button"
                    className="password-toggle"
                    onClick={() => setShowKey(!showKey)}
                  >
                    {showKey ? '👁' : '👀'}
                  </button>
                </div>
                {!hasExistingKey && (
                  <div className="form-error" style={{ color: 'var(--warning)' }}>
                    Для работы необходим API ключ Anthropic
                  </div>
                )}
              </div>
            </div>

            <div className="settings-section">
              <div className="settings-section-title">Модель Claude</div>
              <div className="form-group">
                <select
                  className="form-select"
                  value={claudeModel}
                  onChange={(e) => setClaudeModel(e.target.value)}
                >
                  <option value="claude-haiku-4-5-20251001">Claude Haiku 4.5 (рекомендуется — быстро и дёшево)</option>
                  <option value="claude-sonnet-4-5-20250929">Claude Sonnet 4.5 (точнее, но дороже)</option>
                  <option value="claude-sonnet-4-20250514">Claude Sonnet 4</option>
                </select>
              </div>
            </div>
          </>
        )}

        {provider === 'ollama' && (
          <>
            <div className="settings-section">
              <div className="settings-section-title">Ollama — адрес сервера</div>
              <div className="form-group">
                <input
                  className="form-input"
                  type="text"
                  value={ollamaUrl}
                  onChange={(e) => { setOllamaUrl(e.target.value); setOllamaStatus(null) }}
                  placeholder="http://localhost:11434"
                />
                <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '4px' }}>
                  Ollama должна быть запущена: <code>ollama serve</code>
                </div>
              </div>
            </div>

            <div className="settings-section">
              <div className="settings-section-title">Ollama — модель</div>
              <div className="form-group">
                <select
                  className="form-select"
                  value={ollamaModel}
                  onChange={(e) => { setOllamaModel(e.target.value); setOllamaStatus(null) }}
                >
                  <option value="qwen3:8b">qwen3:8b — лучший выбор (5 ГБ, умнее, русский отлично)</option>
                  <option value="qwen2.5:7b">qwen2.5:7b — хорошо (4 ГБ, стабильный)</option>
                  <option value="qwen3:4b">qwen3:4b — быстрее (2.5 ГБ, чуть хуже)</option>
                  <option value="qwen2.5:3b">qwen2.5:3b — совсем лёгкий (2 ГБ)</option>
                  <option value="llama3.1:8b">llama3.1:8b — альтернатива (4.5 ГБ)</option>
                  <option value="mistral:7b">mistral:7b — альтернатива (4 ГБ)</option>
                </select>
                <div style={{ marginTop: '6px' }}>
                  <input
                    className="form-input"
                    type="text"
                    value={ollamaModel}
                    onChange={(e) => { setOllamaModel(e.target.value); setOllamaStatus(null) }}
                    placeholder="или введите свою модель"
                    style={{ marginTop: '4px' }}
                  />
                </div>
                <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '4px' }}>
                  Установить модель: <code>ollama pull {ollamaModel || 'qwen2.5:7b'}</code>
                </div>
              </div>
            </div>

            <div className="settings-section">
              <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={checkOllama}
                  disabled={ollamaStatus === 'checking'}
                  style={{ flexShrink: 0 }}
                >
                  {ollamaStatus === 'checking' ? 'Проверка...' : 'Проверить связь'}
                </button>
                {ollamaStatus && (
                  <div style={{ fontSize: '12px', color: ollamaStatusColor }}>
                    {ollamaStatusText}
                  </div>
                )}
              </div>
            </div>
          </>
        )}

        <div className="settings-section">
          <div className="settings-section-title">
            Размер пакета
            {provider === 'ollama' && <span style={{ fontSize: '12px', color: 'var(--text-muted)', marginLeft: '8px' }}>(для Ollama по умолчанию 30)</span>}
          </div>
          <div className="form-group">
            <div className="slider-container">
              <input
                type="range"
                min="10"
                max={provider === 'ollama' ? 80 : 300}
                step={provider === 'ollama' ? 5 : 25}
                value={batchSize}
                onChange={(e) => setBatchSize(parseInt(e.target.value))}
              />
              <span className="slider-value">{batchSize}</span>
            </div>
            <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '4px' }}>
              {provider === 'ollama'
                ? 'Количество товаров за один вызов локальной модели. Меньше = надёжнее (10–80).'
                : 'Количество товаров в одном запросе к API (50–300). Меньше = надёжнее.'}
            </div>
          </div>
        </div>

        <div className="settings-section">
          <div className="settings-section-title">Кэш категорий</div>
          {cacheStats?.success && (
            <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginBottom: '10px' }}>
              Всего в кэше: <strong>{cacheStats.total}</strong> записей
              {cacheStats.misc > 0 && (
                <span style={{ color: cacheStats.miscPercent > 5 ? 'var(--warning, #e6a700)' : 'inherit' }}>
                  {' '}| "Прочее": <strong>{cacheStats.misc}</strong> ({cacheStats.miscPercent}%)
                </span>
              )}
            </div>
          )}
          <div className="form-group" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
              <button type="button" className="btn btn-danger" onClick={handleClearCache} disabled={clearing}>
                {clearing ? 'Очистка...' : 'Очистить кэш'}
              </button>
              <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                Удалит все сохранённые категории и заставит пересчитать товары заново.
              </div>
            </div>
            <div style={{ display: 'flex', gap: '10px', alignItems: 'center' }}>
              <button type="button" className="btn btn-secondary" onClick={handleReclassifyMisc} disabled={clearing}>
                {clearing ? 'Очистка...' : 'Переклассифицировать "Прочее"'}
              </button>
              <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                Удалит из кэша только товары с категорией "Прочее".
              </div>
            </div>
          </div>
        </div>

        <div className="modal-actions">
          {!(isFirstLaunch && !hasExistingKey && provider !== 'ollama') && (
            <button type="button" className="btn btn-secondary" onClick={handleClose}>
              Отмена
            </button>
          )}
          <button className="btn btn-primary" onClick={handleSave} disabled={saving}>
            {saving ? 'Сохранение...' : 'Сохранить'}
          </button>
        </div>
      </div>
    </div>
  )
}
