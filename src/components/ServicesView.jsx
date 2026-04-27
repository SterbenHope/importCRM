import React, { useCallback, useContext, useEffect, useState } from 'react'
import { AppContext } from '../context/AppContext'
import { callLocalApiOrFallback } from '../services/localApiClient'

function boolLabel(value) {
  return value ? 'on' : 'off'
}

function formatQty(value) {
  return Number(value || 0).toLocaleString('ru-RU', { maximumFractionDigits: 3 })
}

function formatDateTime(value) {
  if (!value) return '—'
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return String(value)
  return d.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  })
}

function formatProbeStatus(probe) {
  if (!probe) return '—'
  if (probe.ok) return 'ok'
  if (probe.statusCode) return `fail (${probe.statusCode})`
  return `fail (${probe.error || 'n/a'})`
}

export default function ServicesView() {
  const { dispatch } = useContext(AppContext)
  const [queueStats, setQueueStats] = useState(null)
  const [queueConfig, setQueueConfig] = useState(null)
  const [runtimeSettings, setRuntimeSettings] = useState(null)
  const [loading, setLoading] = useState(false)
  const [actionLoading, setActionLoading] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [lastAutoCancelResult, setLastAutoCancelResult] = useState(null)
  const [lastAutoCancelRunAt, setLastAutoCancelRunAt] = useState(null)
  const [apiRuntimeSnapshot, setApiRuntimeSnapshot] = useState(null)

  const loadData = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const runtimeResponse = await callLocalApiOrFallback(
        '/api/runtime/status?probe=true',
        { admin: true },
        async () => {
          const [notificationStatus, mockApiStatus, telegramBotStatus, lastDailyRun] = await Promise.all([
            window.electronAPI.getNotificationWorkerStatus(),
            window.electronAPI.getMockApiStatus({ probe: true }),
            window.electronAPI.getTelegramBotStatus(),
            window.electronAPI.getSetting('commerce.autoCancel.lastRunMskDate')
          ])

          if (!notificationStatus?.success) {
            throw new Error(notificationStatus?.error || 'Не удалось загрузить статус notification worker')
          }
          if (!mockApiStatus?.success) {
            throw new Error(mockApiStatus?.error || 'Не удалось загрузить статус Mock API')
          }
          if (!telegramBotStatus?.success) {
            throw new Error(telegramBotStatus?.error || 'Не удалось загрузить статус Telegram bot')
          }

          return {
            success: true,
            runtime: {
              mockApi: mockApiStatus,
              notifications: notificationStatus,
              telegramBot: telegramBotStatus,
              commerce: {
                autoCancelLastRunMskDate: lastDailyRun || null
              }
            },
            now: new Date().toISOString()
          }
        }
      )

      if (!runtimeResponse?.success) {
        throw new Error(runtimeResponse?.error || 'Не удалось загрузить runtime статус')
      }

      const runtime = runtimeResponse.runtime || {}
      const notificationStatus = runtime.notifications || {}
      const mockApiStatus = runtime.mockApi || {}
      const telegramBotStatus = runtime.telegramBot || {}
      const lastDailyRun = runtime.commerce?.autoCancelLastRunMskDate || null

      setQueueStats(notificationStatus.stats || null)
      setQueueConfig(notificationStatus.config || null)

      setApiRuntimeSnapshot({
        ok: true,
        status: null,
        data: runtimeResponse,
        fetchedAt: new Date().toISOString(),
        error: null
      })

      setRuntimeSettings({
        autoCancelLastRunMskDate: lastDailyRun || '—',
        notificationWorker: notificationStatus.runtime || null,
        mockApi: {
          runtime: mockApiStatus.runtime || null,
          settings: mockApiStatus.settings || null,
          probe: mockApiStatus.probe || null
        },
        telegramBot: {
          config: telegramBotStatus.config || null,
          runtime: telegramBotStatus.runtime || null,
          state: telegramBotStatus.state || null
        }
      })
    } catch (err) {
      setError(err.message)
      setApiRuntimeSnapshot({
        ok: false,
        status: null,
        data: null,
        fetchedAt: new Date().toISOString(),
        error: String(err.message || err)
      })
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    loadData()
  }, [loadData])

  const runAction = async (fn) => {
    setActionLoading(true)
    setError('')
    setMessage('')
    try {
      const text = await fn()
      if (text) setMessage(text)
      await loadData()
    } catch (err) {
      setError(err.message)
    } finally {
      setActionLoading(false)
    }
  }

  const handleAutoCancelNow = () => runAction(async () => {
    const payload = {
      actorType: 'manager',
      actorId: 'crm_service_manual_run',
      markDailyRun: false
    }
    const response = await callLocalApiOrFallback(
      '/api/commerce/auto-cancel',
      { admin: true, method: 'POST', body: payload },
      () => window.electronAPI.autoCancelExpiredOrders(payload)
    )
    if (!response?.success) throw new Error(response?.error || 'Не удалось выполнить автоотмену')
    setLastAutoCancelResult(response)
    setLastAutoCancelRunAt(new Date().toISOString())
    return `Автоотмена выполнена: scanned=${response.scanned || 0}, cancelled=${response.cancelled || 0}, releasedQty=${formatQty(response.releasedQty || 0)}`
  })

  const handleProcessQueue = () => runAction(async () => {
    const response = await callLocalApiOrFallback(
      '/api/notifications/outbox/process',
      { admin: true, method: 'POST', body: { limit: 100 } },
      () => window.electronAPI.processNotificationOutbox({ limit: 100 })
    )
    if (!response?.success) throw new Error(response?.error || 'Не удалось обработать очередь уведомлений')
    const mode = response.config?.dryRun ? 'dry-run' : 'live'
    return `Очередь обработана (${mode}): processed=${response.processed || 0}, sent=${response.sent || 0}, errors=${response.errors || 0}`
  })

  const handleRetryErrors = () => runAction(async () => {
    const response = await callLocalApiOrFallback(
      '/api/notifications/outbox/retry',
      { admin: true, method: 'POST', body: { status: 'error', limit: 300 } },
      () => window.electronAPI.retryNotificationOutbox({ status: 'error', limit: 300 })
    )
    if (!response?.success) throw new Error(response?.error || 'Не удалось вернуть ошибки в pending')
    return `Возвращено ошибок в pending: ${response.updated || 0}`
  })

  const handleResetProcessing = () => runAction(async () => {
    const response = await callLocalApiOrFallback(
      '/api/notifications/outbox/retry',
      { admin: true, method: 'POST', body: { status: 'processing', limit: 300 } },
      () => window.electronAPI.retryNotificationOutbox({ status: 'processing', limit: 300 })
    )
    if (!response?.success) throw new Error(response?.error || 'Не удалось сбросить processing')
    return `Сброшено processing -> pending: ${response.updated || 0}`
  })

  return (
    <div className="orders-container services-container">
      <div className="orders-header">
        <div>
          <div className="orders-title">Сервис</div>
          <div className="orders-subtitle">Ручные задачи и реальные статусы интеграций</div>
        </div>
        <div className="orders-header-actions">
          <button className="btn btn-secondary btn-sm" onClick={() => dispatch({ type: 'SET_VIEW', payload: 'orders' })}>
            В заявки
          </button>
          <button className="btn btn-secondary btn-sm" onClick={loadData} disabled={loading || actionLoading}>
            Обновить
          </button>
        </div>
      </div>

      {message && <div className="orders-banner orders-banner-success">{message}</div>}
      {error && <div className="orders-banner orders-banner-error">{error}</div>}

      <div className="services-grid">
        <section className="services-card">
          <div className="services-card-title">Автоотмена заказов</div>
          <div className="services-card-sub">
            Подтверждение до 18:00 МСК, плановая автоотмена запускается в 00:00 МСК.
          </div>
          <div className="services-kv-list">
            <div className="services-kv"><span>Последний daily run (МСК)</span><strong>{runtimeSettings?.autoCancelLastRunMskDate || '—'}</strong></div>
            <div className="services-kv"><span>Последний ручной запуск</span><strong>{formatDateTime(lastAutoCancelRunAt)}</strong></div>
            <div className="services-kv"><span>Последний ручной результат</span><strong>{lastAutoCancelResult ? `cancelled=${lastAutoCancelResult.cancelled || 0}` : '—'}</strong></div>
            <div className="services-kv"><span>Освобождено qty</span><strong>{lastAutoCancelResult ? formatQty(lastAutoCancelResult.releasedQty || 0) : '—'}</strong></div>
          </div>
          <div className="services-actions">
            <button className="btn btn-primary btn-sm" onClick={handleAutoCancelNow} disabled={actionLoading || loading}>
              {actionLoading ? 'Выполняется...' : 'Прогнать автоотмену сейчас'}
            </button>
          </div>
        </section>

        <section className="services-card">
          <div className="services-card-title">Очередь уведомлений</div>
          <div className="services-card-sub">
            DB + runtime worker: notification_outbox, статистика и последние тики.
          </div>
          <div className="services-chip-row">
            <span className="orders-queue-chip">pending: {queueStats?.pending ?? 0}</span>
            <span className="orders-queue-chip">processing: {queueStats?.processing ?? 0}</span>
            <span className="orders-queue-chip">error: {queueStats?.error ?? 0}</span>
            <span className="orders-queue-chip">sent: {queueStats?.sent ?? 0}</span>
          </div>
          <div className="services-kv-list">
            <div className="services-kv"><span>Worker enabled</span><strong>{queueConfig ? boolLabel(queueConfig.enabled) : '—'}</strong></div>
            <div className="services-kv"><span>Mode</span><strong>{queueConfig ? (queueConfig.dryRun ? 'dry-run' : 'live') : '—'}</strong></div>
            <div className="services-kv"><span>Bot token</span><strong>{queueConfig ? (queueConfig.hasToken ? 'есть' : 'нет') : '—'}</strong></div>
            <div className="services-kv"><span>Tick count</span><strong>{runtimeSettings?.notificationWorker?.tickCount ?? '—'}</strong></div>
            <div className="services-kv"><span>Last tick</span><strong>{formatDateTime(runtimeSettings?.notificationWorker?.lastTickFinishedAt)}</strong></div>
            <div className="services-kv"><span>Last duration</span><strong>{runtimeSettings?.notificationWorker?.lastDurationMs != null ? `${runtimeSettings.notificationWorker.lastDurationMs} ms` : '—'}</strong></div>
            <div className="services-kv"><span>Last result</span><strong>{runtimeSettings?.notificationWorker?.lastResult ? `processed=${runtimeSettings.notificationWorker.lastResult.processed || 0}, errors=${runtimeSettings.notificationWorker.lastResult.errors || 0}` : '—'}</strong></div>
            <div className="services-kv"><span>Last error</span><strong>{runtimeSettings?.notificationWorker?.lastError || '—'}</strong></div>
          </div>
          <div className="services-actions">
            <button className="btn btn-secondary btn-sm" onClick={handleRetryErrors} disabled={actionLoading || loading}>
              Ошибки → pending
            </button>
            <button className="btn btn-secondary btn-sm" onClick={handleResetProcessing} disabled={actionLoading || loading}>
              processing → pending
            </button>
            <button className="btn btn-secondary btn-sm" onClick={handleProcessQueue} disabled={actionLoading || loading}>
              Прогнать очередь
            </button>
            <button className="btn btn-secondary btn-sm" onClick={() => dispatch({ type: 'SET_VIEW', payload: 'notifications' })}>
              Открыть очередь
            </button>
          </div>
        </section>

        <section className="services-card">
          <div className="services-card-title">Интеграции</div>
          <div className="services-card-sub">
            Runtime процессов + локальный probe /health для Mock API.
          </div>
          <div className="services-kv-list">
            <div className="services-kv"><span>Mock API setting</span><strong>{runtimeSettings?.mockApi?.settings ? boolLabel(runtimeSettings.mockApi.settings.enabled) : '—'}</strong></div>
            <div className="services-kv"><span>Mock API admin auth</span><strong>{runtimeSettings?.mockApi?.settings ? (runtimeSettings.mockApi.settings.adminTokenConfigured ? 'required' : 'off') : '—'}</strong></div>
            <div className="services-kv"><span>Mock API listening</span><strong>{runtimeSettings?.mockApi?.runtime ? boolLabel(runtimeSettings.mockApi.runtime.listening) : '—'}</strong></div>
            <div className="services-kv"><span>Mock API bound</span><strong>{runtimeSettings?.mockApi?.runtime ? `${runtimeSettings.mockApi.runtime.boundHost || '—'}:${runtimeSettings.mockApi.runtime.boundPort || '—'}` : '—'}</strong></div>
            <div className="services-kv"><span>Mock API /health probe</span><strong>{formatProbeStatus(runtimeSettings?.mockApi?.probe)}</strong></div>
            <div className="services-kv"><span>Local API /api/runtime/status</span><strong>{apiRuntimeSnapshot ? (apiRuntimeSnapshot.ok ? 'ok' : `fail (${apiRuntimeSnapshot.error || apiRuntimeSnapshot.status || 'n/a'})`) : '—'}</strong></div>
            <div className="services-kv"><span>Local API fetched at</span><strong>{formatDateTime(apiRuntimeSnapshot?.fetchedAt)}</strong></div>
            <div className="services-kv"><span>API outbox pending/error</span><strong>{apiRuntimeSnapshot?.data?.runtime?.notifications?.stats ? `${apiRuntimeSnapshot.data.runtime.notifications.stats.pending || 0}/${apiRuntimeSnapshot.data.runtime.notifications.stats.error || 0}` : '—'}</strong></div>
            <div className="services-kv"><span>API auto-cancel last run</span><strong>{apiRuntimeSnapshot?.data?.runtime?.commerce?.autoCancelLastRunMskDate || '—'}</strong></div>
            <div className="services-kv"><span>API tg totals</span><strong>{apiRuntimeSnapshot?.data?.runtime?.telegramBot?.runtime ? `${apiRuntimeSnapshot.data.runtime.telegramBot.runtime.updatesTotal || 0}/${apiRuntimeSnapshot.data.runtime.telegramBot.runtime.handledTotal || 0}` : '—'}</strong></div>
            <div className="services-kv"><span>Mock API requests total</span><strong>{runtimeSettings?.mockApi?.runtime?.requestsTotal ?? '—'}</strong></div>
            <div className="services-kv"><span>Mock API last request</span><strong>{runtimeSettings?.mockApi?.runtime?.lastRequestMethod ? `${runtimeSettings.mockApi.runtime.lastRequestMethod} ${runtimeSettings.mockApi.runtime.lastRequestPath}` : '—'}</strong></div>
            <div className="services-kv"><span>Mock API last request at</span><strong>{formatDateTime(runtimeSettings?.mockApi?.runtime?.lastRequestAt)}</strong></div>
            <div className="services-kv"><span>Mock API last error</span><strong>{runtimeSettings?.mockApi?.runtime?.lastError || '—'}</strong></div>

            <div className="services-kv"><span>Telegram bot enabled</span><strong>{runtimeSettings?.telegramBot?.config ? boolLabel(runtimeSettings.telegramBot.config.enabled) : '—'}</strong></div>
            <div className="services-kv"><span>Telegram token</span><strong>{runtimeSettings?.telegramBot?.config ? (runtimeSettings.telegramBot.config.hasToken ? 'есть' : 'нет') : '—'}</strong></div>
            <div className="services-kv"><span>Telegram polling delay</span><strong>{runtimeSettings?.telegramBot?.config?.pollDelayMs ?? '—'}</strong></div>
            <div className="services-kv"><span>Telegram last tick</span><strong>{formatDateTime(runtimeSettings?.telegramBot?.runtime?.lastTickFinishedAt)}</strong></div>
            <div className="services-kv"><span>Telegram last duration</span><strong>{runtimeSettings?.telegramBot?.runtime?.lastDurationMs != null ? `${runtimeSettings.telegramBot.runtime.lastDurationMs} ms` : '—'}</strong></div>
            <div className="services-kv"><span>Telegram totals (updates/handled)</span><strong>{runtimeSettings?.telegramBot?.runtime ? `${runtimeSettings.telegramBot.runtime.updatesTotal || 0}/${runtimeSettings.telegramBot.runtime.handledTotal || 0}` : '—'}</strong></div>
            <div className="services-kv"><span>Telegram offset</span><strong>{runtimeSettings?.telegramBot?.state?.lastUpdateOffset ?? '—'}</strong></div>
            <div className="services-kv"><span>Telegram last result</span><strong>{runtimeSettings?.telegramBot?.runtime?.lastResult ? `${runtimeSettings.telegramBot.runtime.lastResult.updatesCount || 0}/${runtimeSettings.telegramBot.runtime.lastResult.handled || 0}` : '—'}</strong></div>
            <div className="services-kv"><span>Telegram last error</span><strong>{runtimeSettings?.telegramBot?.runtime?.lastError || '—'}</strong></div>
          </div>
          <div className="services-actions">
            <button className="btn btn-secondary btn-sm" onClick={() => dispatch({ type: 'TOGGLE_SETTINGS' })}>
              Открыть настройки
            </button>
          </div>
        </section>
      </div>
    </div>
  )
}

