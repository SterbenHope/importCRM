import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { AppContext } from '../context/AppContext'
import { callLocalApiOrFallback } from '../services/localApiClient'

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

function telegramLabel(row) {
  if (!row) return '—'
  if (row.telegram_username) return `@${row.telegram_username}`
  return row.telegram_user_id || '—'
}

export default function ClientsView() {
  const { state, dispatch } = useContext(AppContext)
  const activeSupplierId = state.activeSupplier?.id || null

  const [rows, setRows] = useState([])
  const [search, setSearch] = useState('')
  const [appliedSearch, setAppliedSearch] = useState('')
  const [selectedTg, setSelectedTg] = useState(null)
  const [profile, setProfile] = useState(null)
  const [orders, setOrders] = useState([])
  const [loading, setLoading] = useState(false)
  const [detailsLoading, setDetailsLoading] = useState(false)
  const [error, setError] = useState('')

  const selected = useMemo(() => rows.find((row) => row.telegram_user_id === selectedTg) || null, [rows, selectedTg])

  const selectedTgRef = useRef(selectedTg)
  useEffect(() => { selectedTgRef.current = selectedTg }, [selectedTg])

  const loadCustomers = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const params = new URLSearchParams()
      params.set('limit', '500')
      if (appliedSearch.trim()) params.set('search', appliedSearch.trim())
      if (activeSupplierId) params.set('supplierId', String(activeSupplierId))

      const response = await callLocalApiOrFallback(
        `/api/customers?${params.toString()}`,
        { admin: true },
        () => window.electronAPI.listCustomers({
          search: appliedSearch.trim() || undefined,
          supplierId: activeSupplierId || undefined,
          limit: 500
        })
      )

      if (!response?.success) {
        throw new Error(response?.error || 'Не удалось загрузить список клиентов')
      }

      const nextRows = response.customers || []
      setRows(nextRows)
      if (!nextRows.length) {
        setSelectedTg(null)
        setProfile(null)
        setOrders([])
        return
      }

      const prev = selectedTgRef.current
      const current = prev && nextRows.some((row) => row.telegram_user_id === prev)
      setSelectedTg(current ? prev : nextRows[0].telegram_user_id)
    } catch (err) {
      setError(err.message || 'Ошибка загрузки клиентов')
    } finally {
      setLoading(false)
    }
  }, [activeSupplierId, appliedSearch])

  const applySearch = useCallback(() => {
    setAppliedSearch(search.trim())
  }, [search])

  const loadDetails = useCallback(async (telegramUserId) => {
    if (!telegramUserId) return
    setDetailsLoading(true)
    try {
      const [profileRes, ordersRes] = await Promise.all([
        callLocalApiOrFallback(
          `/api/customers/${encodeURIComponent(telegramUserId)}`,
          { admin: true },
          () => window.electronAPI.getCustomerProfile(telegramUserId)
        ),
        callLocalApiOrFallback(
          `/api/customers/${encodeURIComponent(telegramUserId)}/orders?limit=30`,
          { admin: true },
          () => window.electronAPI.listOrders({ telegramUserId, limit: 30 })
        )
      ])

      if (!profileRes?.success) {
        throw new Error(profileRes?.error || 'Не удалось загрузить профиль клиента')
      }
      if (!ordersRes?.success) {
        throw new Error(ordersRes?.error || 'Не удалось загрузить заказы клиента')
      }

      setProfile(profileRes.data || null)
      setOrders(ordersRes.orders || [])
    } catch (err) {
      setError(err.message || 'Ошибка загрузки карточки клиента')
      setProfile(null)
      setOrders([])
    } finally {
      setDetailsLoading(false)
    }
  }, [])

  useEffect(() => {
    loadCustomers()
  }, [loadCustomers])

  useEffect(() => {
    if (selectedTg) {
      loadDetails(selectedTg)
    }
  }, [selectedTg, loadDetails])

  return (
    <div className="orders-container">
      <div className="orders-header">
        <div>
          <div className="orders-title">Клиенты</div>
          <div className="orders-subtitle">Профили Telegram клиентов и их компании</div>
        </div>
        <div className="orders-header-actions">
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => dispatch({ type: 'SET_VIEW', payload: 'orders' })}
          >
            В заявки
          </button>
          <button
            className="btn btn-secondary btn-sm"
            onClick={loadCustomers}
            disabled={loading}
          >
            Обновить
          </button>
        </div>
      </div>

      {error && <div className="orders-banner orders-banner-error">{error}</div>}

      <div className="orders-toolbar">
        <input
          className="orders-search-input"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') applySearch()
          }}
          placeholder="Поиск по ФИО / username / ИНН / компании"
        />
        <button className="btn btn-secondary btn-sm" onClick={applySearch} disabled={loading}>
          Найти
        </button>
      </div>

      <div className="orders-grid">
        <div className="orders-list clients-list">
          {loading && rows.length === 0 ? (
            <div className="orders-empty">Загрузка...</div>
          ) : rows.length === 0 ? (
            <div className="orders-empty">Клиенты не найдены</div>
          ) : rows.map((row) => (
            <button
              key={row.telegram_user_id}
              type="button"
              className={`orders-row ${row.telegram_user_id === selectedTg ? 'active' : ''}`}
              onClick={() => setSelectedTg(row.telegram_user_id)}
            >
              <div className="orders-row-main">{row.full_name || '—'}</div>
              <div className="orders-row-sub">{telegramLabel(row)}</div>
              <div className="orders-row-meta">
                <span>{row.default_company_name || 'Без компании'}</span>
                <span>{row.default_company_inn || '—'}</span>
              </div>
              <div className="orders-row-meta">
                <span>Заказов: {row.orders_total || 0}</span>
                <span>{formatDateTime(row.last_order_at)}</span>
              </div>
            </button>
          ))}
        </div>

        <div className="orders-detail clients-detail">
          {!selected ? (
            <div className="orders-empty">Выберите клиента</div>
          ) : (
            <>
              <div className="orders-detail-header">
                <div>
                  <div className="orders-detail-title">{selected.full_name || 'Без имени'}</div>
                  <div className="orders-detail-subtitle">{telegramLabel(selected)} · id {selected.telegram_user_id}</div>
                </div>
              </div>

              {detailsLoading ? (
                <div className="orders-empty">Загрузка деталей...</div>
              ) : (
                <>
                  <div className="orders-kv-grid" style={{ marginBottom: '12px' }}>
                    <div className="orders-kv"><span>Chat ID</span><strong>{selected.telegram_chat_id || '—'}</strong></div>
                    <div className="orders-kv"><span>Дата обновления</span><strong>{formatDateTime(selected.updated_at)}</strong></div>
                  </div>

                  <div className="orders-items-box">
                    <div className="orders-items-title">Компании</div>
                    {profile?.companies?.length ? profile.companies.map((company) => (
                      <div key={company.id} className="orders-item-row">
                        <div>
                          <div className="orders-item-name">{company.company_name}</div>
                          <div className="orders-item-sub">ИНН: {company.inn}{company.is_default ? ' · default' : ''}</div>
                        </div>
                      </div>
                    )) : <div className="orders-empty">Компании не заполнены</div>}
                  </div>

                  <div className="orders-items-box" style={{ marginTop: '12px' }}>
                    <div className="orders-items-title">Последние заказы</div>
                    {orders.length ? orders.slice(0, 10).map((order) => (
                      <div key={order.id} className="orders-item-row">
                        <div>
                          <div className="orders-item-name">{order.order_code || `#${order.id}`}</div>
                          <div className="orders-item-sub">
                            {order.status} · {order.supplier_name || '—'} · {formatDateTime(order.created_at)}
                          </div>
                        </div>
                        <div className="orders-item-qty">
                          {Number(order.total_qty || 0).toLocaleString('ru-RU', { maximumFractionDigits: 3 })}
                        </div>
                      </div>
                    )) : <div className="orders-empty">Заказов нет</div>}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
