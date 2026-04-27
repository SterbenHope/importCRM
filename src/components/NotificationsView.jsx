import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { AppContext } from '../context/AppContext'
import { callLocalApiOrFallback } from '../services/localApiClient'

const STATUS_OPTIONS = [
  { value: 'all', label: 'Все' },
  { value: 'pending', label: 'pending' },
  { value: 'processing', label: 'processing' },
  { value: 'error', label: 'error' },
  { value: 'sent', label: 'sent' }
]

function formatDateTime(value) {
  if (!value) return '—'
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return String(value)
  return d.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}

function safeParsePayload(payloadJson) {
  if (!payloadJson) return { parsed: null, pretty: '' }
  try {
    const parsed = JSON.parse(payloadJson)
    return { parsed, pretty: JSON.stringify(parsed, null, 2) }
  } catch (err) {
    return {
      parsed: null,
      pretty: String(payloadJson),
      parseError: err.message
    }
  }
}

function compactPayloadSummary(payload) {
  if (!payload || typeof payload !== 'object') return '—'
  if (payload.orderCode || payload.orderId) return payload.orderCode || `#${payload.orderId}`
  if (payload.supplierName) return payload.supplierName
  if (payload.customerName) return payload.customerName
  return Object.keys(payload).slice(0, 3).join(', ') || '—'
}

export default function NotificationsView() {
  const { dispatch } = useContext(AppContext)
  const [statusFilter, setStatusFilter] = useState('all')
  const [rows, setRows] = useState([])
  const [selectedId, setSelectedId] = useState(null)
  const selectedIdRef = useRef(null)
  const [stats, setStats] = useState(null)
  const [config, setConfig] = useState(null)
  const [loading, setLoading] = useState(false)
  const [statsLoading, setStatsLoading] = useState(false)
  const [actionLoading, setActionLoading] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [broadcastText, setBroadcastText] = useState('')
  const [broadcastSending, setBroadcastSending] = useState(false)

  const selectedRow = useMemo(() => rows.find(row => row.id === selectedId) || null, [rows, selectedId])
  const selectedPayload = useMemo(() => safeParsePayload(selectedRow?.payload_json), [selectedRow])

  useEffect(() => {
    selectedIdRef.current = selectedId
  }, [selectedId])

  const loadRows = useCallback(async (keepSelection = true) => {
    setLoading(true)
    setError('')
    try {
      const params = new URLSearchParams()
      if (statusFilter && statusFilter !== 'all') params.set('status', statusFilter)
      params.set('limit', '300')
      const response = await callLocalApiOrFallback(
        `/api/notifications/outbox?${params.toString()}`,
        { admin: true },
        () => window.electronAPI.listNotificationOutbox({
          status: statusFilter,
          limit: 300
        })
      )
      if (!response?.success) {
        throw new Error(response?.error || 'Не удалось загрузить очередь уведомлений')
      }

      const nextRows = response.rows || []
      setRows(nextRows)

      if (!nextRows.length) {
        setSelectedId(null)
        return
      }

      if (keepSelection && selectedIdRef.current && nextRows.some(row => row.id === selectedIdRef.current)) {
        return
      }
      setSelectedId(nextRows[0].id)
    } catch (err) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }, [statusFilter])

  const loadStats = useCallback(async () => {
    setStatsLoading(true)
    try {
      const response = await callLocalApiOrFallback(
        '/api/notifications/outbox/stats',
        { admin: true },
        () => window.electronAPI.getNotificationQueueStats()
      )
      if (!response?.success) {
        throw new Error(response?.error || 'Не удалось загрузить статистику уведомлений')
      }
      setStats(response.stats || null)
      setConfig(response.config || null)
    } catch (err) {
      setError(err.message)
    } finally {
      setStatsLoading(false)
    }
  }, [])

  const refreshAll = async (keepSelection = true) => {
    await Promise.all([loadRows(keepSelection), loadStats()])
  }

  useEffect(() => {
    loadRows(false)
  }, [loadRows])

  useEffect(() => {
    loadStats()
  }, [loadStats])

  const runAction = async (fn) => {
    setActionLoading(true)
    setError('')
    setMessage('')
    try {
      const resultMessage = await fn()
      if (resultMessage) setMessage(resultMessage)
      await refreshAll(true)
    } catch (err) {
      setError(err.message)
    } finally {
      setActionLoading(false)
    }
  }

  const handleProcessQueue = () => runAction(async () => {
    const response = await callLocalApiOrFallback(
      '/api/notifications/outbox/process',
      { admin: true, method: 'POST', body: { limit: 100 } },
      () => window.electronAPI.processNotificationOutbox({ limit: 100 })
    )
    if (!response?.success) throw new Error(response?.error || 'Не удалось обработать очередь')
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
    return `В pending возвращено записей: ${response.updated || 0}`
  })

  const handleResetProcessing = () => runAction(async () => {
    const response = await callLocalApiOrFallback(
      '/api/notifications/outbox/retry',
      { admin: true, method: 'POST', body: { status: 'processing', limit: 300 } },
      () => window.electronAPI.retryNotificationOutbox({ status: 'processing', limit: 300 })
    )
    if (!response?.success) throw new Error(response?.error || 'Не удалось сбросить processing')
    return `Сброшено зависших processing: ${response.updated || 0}`
  })

  const handleBroadcast = async () => {
    if (!broadcastText.trim()) return
    if (!window.confirm(`Отправить рассылку всем пользователям бота?\n\n"${broadcastText.trim().slice(0, 200)}${broadcastText.trim().length > 200 ? '...' : ''}"`)) return
    setBroadcastSending(true)
    setError('')
    setMessage('')
    try {
      const response = await callLocalApiOrFallback(
        '/api/notifications/broadcast',
        { admin: true, method: 'POST', body: { text: broadcastText.trim() } }
      )
      if (!response?.success) throw new Error(response?.error || 'Не удалось создать рассылку')
      setMessage(`Рассылка создана (outbox #${response.outboxId}). Нажмите "Прогнать очередь" для отправки.`)
      setBroadcastText('')
      await refreshAll(false)
    } catch (err) {
      setError(err.message)
    } finally {
      setBroadcastSending(false)
    }
  }

  const handleRetrySelected = () => {
    if (!selectedRow) return
    runAction(async () => {
      const response = await callLocalApiOrFallback(
        '/api/notifications/outbox/retry',
        { admin: true, method: 'POST', body: { ids: [selectedRow.id], status: selectedRow.status } },
        () => window.electronAPI.retryNotificationOutbox({
          ids: [selectedRow.id],
          status: selectedRow.status
        })
      )
      if (!response?.success) throw new Error(response?.error || 'Не удалось повторить запись')
      return `Запись #${selectedRow.id} возвращена в pending (${response.updated || 0})`
    })
  }

  return (
    <div className="orders-container notifications-container">
      <div className="orders-header">
        <div>
          <div className="orders-title">Очередь уведомлений</div>
          <div className="orders-subtitle">
            notification_outbox · история / ошибки / ручной повтор
          </div>
        </div>
        <div className="orders-header-actions">
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => {
              dispatch({ type: 'SET_VIEW', payload: 'orders' })
            }}
          >
            В заявки
          </button>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => refreshAll(true)}
            disabled={loading || statsLoading || actionLoading}
          >
            Обновить
          </button>
        </div>
      </div>

      {message && <div className="orders-banner orders-banner-success">{message}</div>}
      {error && <div className="orders-banner orders-banner-error">{error}</div>}

      <div className="notifications-toolbar">
        <div className="orders-filters" style={{ marginBottom: 0 }}>
          {STATUS_OPTIONS.map(option => (
            <button
              key={option.value}
              className={`orders-filter-chip ${statusFilter === option.value ? 'active' : ''}`}
              onClick={() => setStatusFilter(option.value)}
              disabled={loading || actionLoading}
            >
              {option.label}
            </button>
          ))}
        </div>
        <div className="notifications-actions">
          <button className="btn btn-secondary btn-sm" onClick={handleRetryErrors} disabled={actionLoading || loading}>
            Повторить ошибки
          </button>
          <button className="btn btn-secondary btn-sm" onClick={handleResetProcessing} disabled={actionLoading || loading}>
            Сбросить processing
          </button>
          <button className="btn btn-secondary btn-sm" onClick={handleProcessQueue} disabled={actionLoading || loading}>
            {actionLoading ? 'Выполняется...' : 'Прогнать очередь'}
          </button>
        </div>
      </div>

      <div className="orders-queue-box notifications-summary-box">
        <div className="orders-queue-meta">
          <div className="orders-queue-title">Статистика</div>
          <div className="orders-queue-sub">
            {statsLoading
              ? 'Загрузка...'
              : config
                ? `worker: ${config.enabled ? 'on' : 'off'} · mode: ${config.dryRun ? 'dry-run' : 'live'} · token: ${config.hasToken ? 'есть' : 'нет'}`
                : '—'}
          </div>
        </div>
        <div className="orders-queue-stats">
          <span className="orders-queue-chip">pending: {stats?.pending ?? 0}</span>
          <span className="orders-queue-chip">processing: {stats?.processing ?? 0}</span>
          <span className="orders-queue-chip">error: {stats?.error ?? 0}</span>
          <span className="orders-queue-chip">sent: {stats?.sent ?? 0}</span>
        </div>
      </div>

      <div className="notifications-broadcast-box">
        <div className="notifications-broadcast-title">Рассылка всем пользователям бота</div>
        <textarea
          className="notifications-broadcast-textarea"
          value={broadcastText}
          onChange={(e) => setBroadcastText(e.target.value)}
          placeholder="Текст сообщения для рассылки..."
          rows={3}
        />
        <div className="notifications-broadcast-actions">
          <span className="notifications-broadcast-hint">
            {broadcastText.trim().length > 0 ? `${broadcastText.trim().length} символов` : ''}
          </span>
          <button
            className="btn btn-primary btn-sm"
            onClick={handleBroadcast}
            disabled={broadcastSending || !broadcastText.trim() || actionLoading}
          >
            {broadcastSending ? 'Создание...' : 'Создать рассылку'}
          </button>
        </div>
      </div>

      <div className="orders-layout-grid">
        <div className="orders-list-panel">
          <div className="orders-panel-title">
            Записи {loading ? '...' : `(${rows.length})`}
          </div>
          {!rows.length && !loading ? (
            <div className="orders-empty">Записей по фильтру нет</div>
          ) : (
            <div className="notifications-list">
              {rows.map(row => {
                const payload = safeParsePayload(row.payload_json).parsed
                return (
                  <button
                    key={row.id}
                    className={`notifications-row ${selectedId === row.id ? 'active' : ''}`}
                    onClick={() => setSelectedId(row.id)}
                  >
                    <div className="notifications-row-top">
                      <span className="notifications-row-id">#{row.id}</span>
                      <span className={`order-status-badge ${row.status}`}>{row.status}</span>
                    </div>
                    <div className="notifications-row-main">{row.event_type}</div>
                    <div className="notifications-row-meta">
                      <span>{row.audience_type}</span>
                      <span>{row.channel}</span>
                    </div>
                    <div className="notifications-row-meta">
                      <span>{compactPayloadSummary(payload)}</span>
                      <span>{formatDateTime(row.created_at)}</span>
                    </div>
                    {row.error_message && (
                      <div className="notifications-row-error">
                        {String(row.error_message).slice(0, 120)}
                      </div>
                    )}
                  </button>
                )
              })}
            </div>
          )}
        </div>

        <div className="orders-detail-panel">
          <div className="orders-panel-title">Детали записи</div>
          {!selectedRow ? (
            <div className="orders-empty">Выберите запись слева</div>
          ) : (
            <div className="notifications-detail">
              <div className="orders-detail-grid">
                <div className="orders-kv"><span>ID</span><strong>#{selectedRow.id}</strong></div>
                <div className="orders-kv"><span>Статус</span><strong>{selectedRow.status}</strong></div>
                <div className="orders-kv"><span>Событие</span><strong>{selectedRow.event_type}</strong></div>
                <div className="orders-kv"><span>Аудитория</span><strong>{selectedRow.audience_type}</strong></div>
                <div className="orders-kv"><span>Канал</span><strong>{selectedRow.channel}</strong></div>
                <div className="orders-kv"><span>Поставщик</span><strong>{selectedRow.supplier_id || '—'}</strong></div>
                <div className="orders-kv"><span>Создано</span><strong>{formatDateTime(selectedRow.created_at)}</strong></div>
                <div className="orders-kv"><span>Отправлено</span><strong>{formatDateTime(selectedRow.sent_at)}</strong></div>
              </div>

              <div className="orders-actions-panel">
                <button
                  className="btn btn-secondary btn-sm"
                  onClick={handleRetrySelected}
                  disabled={actionLoading || !['error', 'processing'].includes(selectedRow.status)}
                  title="Вернуть запись в pending"
                >
                  Повторить запись
                </button>
                <button
                  className="btn btn-secondary btn-sm"
                  onClick={handleProcessQueue}
                  disabled={actionLoading}
                >
                  Прогнать очередь
                </button>
              </div>

              {selectedRow.error_message && (
                <div className="notifications-block">
                  <div className="notifications-block-title">Ошибка</div>
                  <pre className="notifications-pre">{selectedRow.error_message}</pre>
                </div>
              )}

              <div className="notifications-block">
                <div className="notifications-block-title">Payload JSON</div>
                {selectedPayload.parseError && (
                  <div className="notifications-payload-error">
                    JSON parse error: {selectedPayload.parseError}
                  </div>
                )}
                <pre className="notifications-pre">{selectedPayload.pretty || '—'}</pre>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

