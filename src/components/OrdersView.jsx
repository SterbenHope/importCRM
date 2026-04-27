import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { AppContext } from '../context/AppContext'
import { callLocalApiOrFallback, getWebAdminToken } from '../services/localApiClient'

const STATUS_OPTIONS = [
  { value: 'all', label: 'Все' },
  { value: 'reserved', label: 'Резерв' },
  { value: 'awaiting_payment', label: 'Ждет оплаты' },
  { value: 'payment_proof_sent', label: 'Подтв. оплаты от клиента' },
  { value: 'paid_confirmed', label: 'Оплачено' },
  { value: 'cancelled_by_manager', label: 'Отменен менеджером' },
  { value: 'cancelled_by_client', label: 'Отменен клиентом' },
  { value: 'expired', label: 'Просрочен' }
]

function statusLabel(status) {
  const map = {
    reserved: 'Резерв',
    awaiting_payment: 'Ждет оплаты',
    payment_proof_sent: 'Клиент прислал оплату',
    paid_confirmed: 'Оплата подтверждена',
    cancelled_by_client: 'Отменен клиентом',
    cancelled_by_manager: 'Отменен менеджером',
    expired: 'Просрочен',
    draft: 'Черновик'
  }
  return map[status] || status || '—'
}

function formatMoney(value) {
  const n = Number(value || 0)
  return `${n.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ₽`
}

function formatQty(value) {
  const n = Number(value || 0)
  return n.toLocaleString('ru-RU', { maximumFractionDigits: 3 })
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
    minute: '2-digit'
  })
}

function canManagerConfirm(order) {
  return order?.status === 'reserved'
}

function canManagerCancel(order) {
  return ['reserved', 'awaiting_payment', 'payment_proof_sent'].includes(order?.status)
}

function canManagerConfirmPayment(order) {
  return ['awaiting_payment', 'payment_proof_sent'].includes(order?.status)
}

export default function OrdersView() {
  const { state, dispatch } = useContext(AppContext)
  const activeSupplierId = state.activeSupplier?.id || null
  const activeSupplierName = state.activeSupplier?.name || null

  const [statusFilter, setStatusFilter] = useState('all')
  const [orders, setOrders] = useState([])
  const [selectedOrderId, setSelectedOrderId] = useState(null)
  const [selectedOrder, setSelectedOrder] = useState(null)
  const selectedOrderIdRef = useRef(null)
  const [loadingList, setLoadingList] = useState(false)
  const [loadingOrder, setLoadingOrder] = useState(false)
  const [actionLoading, setActionLoading] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [queueStats, setQueueStats] = useState(null)
  const [queueConfig, setQueueConfig] = useState(null)
  const [queueRuntime, setQueueRuntime] = useState(null)
  const [queueLoading, setQueueLoading] = useState(false)
  const [queueProcessing, setQueueProcessing] = useState(false)

  const supplierFilterText = useMemo(() => {
    return activeSupplierId
      ? `Поставщик: ${activeSupplierName}`
      : 'Поставщик: все'
  }, [activeSupplierId, activeSupplierName])

  useEffect(() => {
    selectedOrderIdRef.current = selectedOrderId
  }, [selectedOrderId])

  const loadOrders = useCallback(async (keepSelection = true) => {
    setLoadingList(true)
    setError('')
    try {
      const params = new URLSearchParams()
      if (activeSupplierId) params.set('supplierId', String(activeSupplierId))
      if (statusFilter !== 'all') params.set('status', statusFilter)
      params.set('limit', '200')
      const response = await callLocalApiOrFallback(
        `/api/orders?${params.toString()}`,
        { admin: true },
        () => window.electronAPI.listOrders({
          supplierId: activeSupplierId || undefined,
          status: statusFilter === 'all' ? undefined : statusFilter,
          limit: 200
        })
      )
      if (!response?.success) {
        throw new Error(response?.error || 'Не удалось загрузить заявки')
      }

      const nextOrders = response.orders || []
      setOrders(nextOrders)

      if (nextOrders.length === 0) {
        setSelectedOrderId(null)
        setSelectedOrder(null)
        return
      }

      if (keepSelection && selectedOrderIdRef.current && nextOrders.some(o => o.id === selectedOrderIdRef.current)) {
        return
      }

      setSelectedOrderId(nextOrders[0].id)
    } catch (err) {
      setError(err.message)
    } finally {
      setLoadingList(false)
    }
  }, [activeSupplierId, statusFilter])

  const loadOrder = useCallback(async (orderId) => {
    if (!orderId) {
      setSelectedOrder(null)
      return
    }
    setLoadingOrder(true)
    setError('')
    try {
      const response = await callLocalApiOrFallback(
        `/api/orders/${Number(orderId)}`,
        { admin: true },
        () => window.electronAPI.getOrder(orderId)
      )
      if (!response?.success) {
        throw new Error(response?.error || 'Не удалось загрузить заказ')
      }
      setSelectedOrder(response.order)
    } catch (err) {
      setError(err.message)
    } finally {
      setLoadingOrder(false)
    }
  }, [])

  const loadQueueStats = useCallback(async () => {
    setQueueLoading(true)
    try {
      const response = await callLocalApiOrFallback(
        '/api/notifications/outbox/stats',
        { admin: true },
        () => window.electronAPI.getNotificationWorkerStatus()
      )
      if (!response?.success) {
        throw new Error(response?.error || 'Не удалось загрузить очередь уведомлений')
      }
      setQueueStats(response.stats || null)
      setQueueConfig(response.config || null)
      setQueueRuntime(response.runtime || null)
    } catch (err) {
      setError(err.message)
    } finally {
      setQueueLoading(false)
    }
  }, [])

  useEffect(() => {
    loadOrders(false)
  }, [loadOrders])

  useEffect(() => {
    loadOrder(selectedOrderId)
  }, [selectedOrderId, loadOrder])

  useEffect(() => {
    loadQueueStats()
  }, [loadQueueStats])

  const refreshAll = async () => {
    setMessage('')
    await loadOrders(true)
    await loadQueueStats()
    if (selectedOrderId) {
      await loadOrder(selectedOrderId)
    }
  }

  const handleManagerConfirm = async () => {
    if (!selectedOrder) return
    const managerUserLabel = window.prompt('Имя менеджера (для истории):', 'manager') || ''
    if (!managerUserLabel.trim()) return

    setActionLoading(true)
    setError('')
    setMessage('')
    try {
      const payload = {
        orderId: selectedOrder.id,
        managerUserLabel: managerUserLabel.trim(),
        actorId: managerUserLabel.trim()
      }
      const response = await callLocalApiOrFallback(
        `/api/orders/${selectedOrder.id}/confirm`,
        { admin: true, method: 'POST', body: payload },
        () => window.electronAPI.managerConfirmOrder(payload)
      )
      if (!response?.success) throw new Error(response?.error || 'Не удалось подтвердить заказ')
      setMessage(`Заказ переведен в "Ждет оплаты" до ${response.dueAtMskText}`)
      await refreshAll()
    } catch (err) {
      setError(err.message)
    } finally {
      setActionLoading(false)
    }
  }

  const handleCancel = async () => {
    if (!selectedOrder) return
    const reason = window.prompt('Причина отмены (необязательно):', 'manager_cancelled') || ''

    setActionLoading(true)
    setError('')
    setMessage('')
    try {
      const payload = {
        orderId: selectedOrder.id,
        actorType: 'manager',
        actorId: 'manager',
        status: 'cancelled_by_manager',
        cancelReason: reason.trim() || 'manager_cancelled'
      }
      const response = await callLocalApiOrFallback(
        `/api/orders/${selectedOrder.id}/cancel`,
        { admin: true, method: 'POST', body: payload },
        () => window.electronAPI.cancelOrder(payload)
      )
      if (!response?.success) throw new Error(response?.error || 'Не удалось отменить заказ')
      setMessage('Заказ отменен, резерв снят')
      await refreshAll()
    } catch (err) {
      setError(err.message)
    } finally {
      setActionLoading(false)
    }
  }

  const handleConfirmPayment = async () => {
    if (!selectedOrder) return
    const managerUserLabel = window.prompt('Кто подтверждает оплату:', 'manager') || ''
    if (!managerUserLabel.trim()) return

    setActionLoading(true)
    setError('')
    setMessage('')
    try {
      const payload = {
        orderId: selectedOrder.id,
        managerUserLabel: managerUserLabel.trim(),
        actorId: managerUserLabel.trim()
      }
      const response = await callLocalApiOrFallback(
        `/api/orders/${selectedOrder.id}/confirm-payment`,
        { admin: true, method: 'POST', body: payload },
        () => window.electronAPI.managerConfirmPayment(payload)
      )
      if (!response?.success) throw new Error(response?.error || 'Не удалось подтвердить оплату')
      setMessage('Оплата подтверждена')
      await refreshAll()
    } catch (err) {
      setError(err.message)
    } finally {
      setActionLoading(false)
    }
  }

  const handleProcessQueue = async () => {
    setQueueProcessing(true)
    setError('')
    setMessage('')
    try {
      const response = await callLocalApiOrFallback(
        '/api/notifications/outbox/process',
        { admin: true, method: 'POST', body: { limit: 50 } },
        () => window.electronAPI.processNotificationOutbox({ limit: 50 })
      )
      if (!response?.success) {
        throw new Error(response?.error || 'Не удалось обработать очередь уведомлений')
      }
      const dryRunLabel = response.config?.dryRun ? ' (dry-run)' : ''
      setMessage(`Очередь уведомлений обработана${dryRunLabel}: обработано ${response.processed || 0}, отправлено ${response.sent || 0}, ошибок ${response.errors || 0}`)
      await loadQueueStats()
    } catch (err) {
      setError(err.message)
    } finally {
      setQueueProcessing(false)
    }
  }

  return (
    <div className="orders-container">
      <div className="orders-header">
        <div>
          <div className="orders-title">Заявки</div>
          <div className="orders-subtitle">{supplierFilterText}</div>
        </div>
        <div className="orders-header-actions">
          <button className="btn btn-secondary btn-sm" onClick={() => dispatch({ type: 'CLOSE_GLOBAL_VIEW' })}>
            ← Назад
          </button>
          <button className="btn btn-secondary btn-sm" onClick={refreshAll} disabled={loadingList || loadingOrder || actionLoading}>
            Обновить
          </button>
        </div>
      </div>

      {message && <div className="orders-banner orders-banner-success">{message}</div>}
      {error && <div className="orders-banner orders-banner-error">{error}</div>}

      <div className="orders-filters">
        {STATUS_OPTIONS.map(option => (
          <button
            key={option.value}
            className={`orders-filter-chip ${statusFilter === option.value ? 'active' : ''}`}
            onClick={() => setStatusFilter(option.value)}
            disabled={loadingList || actionLoading}
          >
            {option.label}
          </button>
        ))}
      </div>

      <div className="orders-queue-box">
        <div className="orders-queue-meta">
          <div className="orders-queue-title">Очередь уведомлений</div>
          <div className="orders-queue-sub">
            {queueLoading
              ? 'Загрузка...'
              : queueConfig
                ? `worker: ${queueConfig.enabled ? 'on' : 'off'} · mode: ${queueConfig.dryRun ? 'dry-run' : 'live'} · token: ${queueConfig.hasToken ? 'есть' : 'нет'}${queueRuntime?.lastTickFinishedAt ? ` | last tick: ${new Date(queueRuntime.lastTickFinishedAt).toLocaleTimeString('ru-RU')}` : ''}`
                : '—'}
          </div>
        </div>
        <div className="orders-queue-stats">
          <span className="orders-queue-chip">pending: {queueStats?.pending ?? 0}</span>
          <span className="orders-queue-chip">processing: {queueStats?.processing ?? 0}</span>
          <span className="orders-queue-chip">error: {queueStats?.error ?? 0}</span>
          <span className="orders-queue-chip">sent: {queueStats?.sent ?? 0}</span>
        </div>
        <div className="orders-queue-actions">
          <button
            className="btn btn-secondary btn-sm"
            onClick={loadQueueStats}
            disabled={queueLoading || queueProcessing || actionLoading}
          >
            Обновить очередь
          </button>
          <button
            className="btn btn-secondary btn-sm"
            onClick={handleProcessQueue}
            disabled={queueLoading || queueProcessing || actionLoading}
            title="Ручной прогон notification_outbox"
          >
            {queueProcessing ? 'Обработка...' : 'Прогнать очередь'}
          </button>
        </div>
      </div>

      <div className="orders-layout-grid">
        <div className="orders-list-panel">
          <div className="orders-panel-title">
            Список заявок {loadingList ? '...' : `(${orders.length})`}
          </div>

          {orders.length === 0 && !loadingList ? (
            <div className="orders-empty">Заявок по фильтру нет</div>
          ) : (
            <div className="orders-list">
              {orders.map(order => (
                <button
                  key={order.id}
                  className={`orders-row ${selectedOrderId === order.id ? 'active' : ''}`}
                  onClick={() => setSelectedOrderId(order.id)}
                >
                  <div className="orders-row-top">
                    <span className="orders-row-code">{order.order_code || `#${order.id}`}</span>
                    <span className={`order-status-badge ${order.status}`}>{statusLabel(order.status)}</span>
                  </div>
                  <div className="orders-row-main">{order.company_name_snapshot || '—'} · {order.customer_full_name_snapshot || '—'}</div>
                  <div className="orders-row-meta">
                    <span>{formatQty(order.total_qty)} шт.</span>
                    <span>{formatMoney(order.total_amount_rub)}</span>
                  </div>
                  <div className="orders-row-meta">
                    <span>{order.supplier_name || '—'}</span>
                    <span>{order.payment_due_at ? `до ${formatDateTime(order.payment_due_at)}` : ''}</span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="orders-detail-panel">
          <div className="orders-panel-title">Карточка заявки</div>

          {!selectedOrderId ? (
            <div className="orders-empty">Выберите заявку слева</div>
          ) : loadingOrder ? (
            <div className="orders-empty">Загрузка...</div>
          ) : !selectedOrder ? (
            <div className="orders-empty">Заявка не найдена</div>
          ) : (
            <div className="orders-detail">
              <div className="orders-detail-grid">
                <div className="orders-kv"><span>Номер</span><strong>{selectedOrder.order_code || `#${selectedOrder.id}`}</strong></div>
                <div className="orders-kv"><span>Статус</span><strong>{statusLabel(selectedOrder.status)}</strong></div>
                <div className="orders-kv"><span>Поставщик</span><strong>{selectedOrder.supplier_name}</strong></div>
                <div className="orders-kv"><span>Клиент</span><strong>{selectedOrder.customer_full_name_snapshot || '—'}</strong></div>
                <div className="orders-kv"><span>Telegram</span><strong>{selectedOrder.telegram_username_snapshot ? `@${selectedOrder.telegram_username_snapshot}` : selectedOrder.telegram_user_id_snapshot || '—'}</strong></div>
                <div className="orders-kv"><span>Компания</span><strong>{selectedOrder.company_name_snapshot || '—'}</strong></div>
                <div className="orders-kv"><span>ИНН</span><strong>{selectedOrder.company_inn_snapshot || '—'}</strong></div>
                <div className="orders-kv"><span>Кол-во</span><strong>{formatQty(selectedOrder.total_qty)}</strong></div>
                <div className="orders-kv"><span>Сумма</span><strong>{formatMoney(selectedOrder.total_amount_rub)}</strong></div>
                <div className="orders-kv"><span>Создан</span><strong>{formatDateTime(selectedOrder.created_at)}</strong></div>
                <div className="orders-kv"><span>Дедлайн оплаты</span><strong>{formatDateTime(selectedOrder.payment_due_at)}</strong></div>
                <div className="orders-kv"><span>Менеджер</span><strong>{selectedOrder.manager_user_label || '—'}</strong></div>
              </div>

              <div className="orders-actions-panel">
                <button
                  className="btn btn-primary btn-sm"
                  onClick={handleManagerConfirm}
                  disabled={actionLoading || !canManagerConfirm(selectedOrder)}
                  title="Подтвердить заказ и перевести в ожидание оплаты (до 18:00 МСК)"
                >
                  Подтвердить заказ
                </button>
                <button
                  className="btn btn-primary btn-sm"
                  onClick={handleConfirmPayment}
                  disabled={actionLoading || !canManagerConfirmPayment(selectedOrder)}
                >
                  Подтвердить оплату
                </button>
                <button
                  className="btn btn-danger btn-sm"
                  onClick={handleCancel}
                  disabled={actionLoading || !canManagerCancel(selectedOrder)}
                >
                  Отменить заявку
                </button>
                <button
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    const token = getWebAdminToken()
                    const url = `${window.location.origin}/api/orders/${selectedOrder.id}/export-xlsx?token=${encodeURIComponent(token)}`
                    window.open(url, '_blank')
                  }}
                  disabled={actionLoading}
                >
                  Скачать Excel
                </button>
              </div>

              <div className="orders-items-title">Позиции</div>
              <table className="orders-items-table">
                <thead>
                  <tr>
                    <th>Товар</th>
                    <th>Категория</th>
                    <th style={{ textAlign: 'center' }}>Кол-во</th>
                    <th style={{ textAlign: 'right' }}>Сумма</th>
                    <th style={{ textAlign: 'center' }}>Резерв</th>
                  </tr>
                </thead>
                <tbody>
                  {(selectedOrder.items || []).map(item => (
                    <tr key={item.id}>
                      <td>
                        <div className="orders-item-name">{item.product_name_snapshot}</div>
                        <div className="orders-item-sub">
                          {item.product_code_snapshot || 'без кода'} {item.unit_snapshot ? `· ${item.unit_snapshot}` : ''}
                        </div>
                      </td>
                      <td>{item.category_name_snapshot || '—'}</td>
                      <td style={{ textAlign: 'center' }}>{formatQty(item.qty)}</td>
                      <td style={{ textAlign: 'right' }}>{formatMoney(item.amount_rub)}</td>
                      <td style={{ textAlign: 'center' }}>
                        <span className={`order-status-badge compact ${item.reservation_status || 'released'}`}>
                          {item.reservation_status === 'active' ? 'активен' : 'снят'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
