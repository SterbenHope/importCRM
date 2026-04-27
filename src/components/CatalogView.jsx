import React, { useCallback, useContext, useEffect, useMemo, useState } from 'react'
import { AppContext } from '../context/AppContext'
import { callLocalApiOrFallback } from '../services/localApiClient'

const CATEGORY_NAMES = [
  'Стройматериалы', 'Электрика и освещение', 'Промышленное оборудование',
  'Автозапчасти и автокомпоненты', 'Посуда и кухонная утварь',
  'Одежда, головные уборы, аксессуары', 'Текстиль и ткани',
  'Упаковочные материалы и складское оборудование', 'Детские товары и игрушки',
  'Спортивные товары', 'Электроника и гаджеты', 'Канцелярские товары',
  'Бытовая техника', 'Инструменты', 'Благоустройство и ландшафтный дизайн',
  'Парфюмерия и косметика', 'Хозяйственные товары', 'Металлоконструкции',
  'Мебель и мебельная фурнитура', 'Зоотовары и товары для животных',
  'Сценическое оборудование и музыкальные инструменты',
  'Товары для интерьера и дизайна помещений', 'Прочее'
]

const STATUS_OPTIONS = [
  { value: 'all', label: 'Все' },
  { value: 'active', label: 'Активные' },
  { value: 'hidden', label: 'Скрытые' },
  { value: 'archived', label: 'Архив' }
]

function statusLabel(status) {
  if (status === 'active') return 'Активен'
  if (status === 'hidden') return 'Скрыт'
  if (status === 'archived') return 'Архив'
  return status || '—'
}

function fmtQty(value) {
  return Number(value || 0).toLocaleString('ru-RU', { maximumFractionDigits: 3 })
}

function fmtMoney(value) {
  const n = Number(value || 0)
  if (n === 0) return '—'
  return n.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

export default function CatalogView() {
  const { state, dispatch } = useContext(AppContext)
  const activeSupplierId = state.activeSupplier?.id ?? null
  const activeSupplierName = state.activeSupplier?.name ?? null

  const [items, setItems] = useState([])
  const [total, setTotal] = useState(0)
  const [serverStats, setServerStats] = useState(null)
  const [statusFilter, setStatusFilter] = useState('active')
  const [supplierFilter, setSupplierFilter] = useState(activeSupplierId ? String(activeSupplierId) : '')
  const [categoryFilter, setCategoryFilter] = useState('')
  const [search, setSearch] = useState('')
  const [loading, setLoading] = useState(false)
  const [updatingId, setUpdatingId] = useState(null)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')

  const suppliers = state.suppliers || []

  // Используем серверные агрегаты если доступны (по всему поставщику, без фильтра статуса)
  const stats = useMemo(() => {
    if (serverStats) return serverStats
    const active = items.filter((i) => i.status === 'active').length
    const hidden = items.filter((i) => i.status === 'hidden').length
    const archived = items.filter((i) => i.status === 'archived').length
    const totalAvail = items.reduce((s, i) => s + Number(i.qty_available || 0), 0)
    const totalReserved = items.reduce((s, i) => s + Math.max(0, Number(i.qty_total || 0) - Number(i.qty_available || 0)), 0)
    const totalAmount = items.reduce((s, i) => s + Number(i.amount_rub || 0), 0)
    return { active, hidden, archived, totalQtyAvail: totalAvail, totalReserved, totalAmount }
  }, [items, serverStats])

  const loadItems = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const filters = {}
      if (supplierFilter) filters.supplierId = Number(supplierFilter)
      if (statusFilter && statusFilter !== 'all') filters.status = statusFilter
      if (categoryFilter) filters.categoryName = categoryFilter
      if (search.trim()) filters.search = search.trim()
      filters.limit = 10000

      const params = new URLSearchParams()
      Object.entries(filters).forEach(([k, v]) => params.set(k, String(v)))

      const response = await callLocalApiOrFallback(
        `/api/catalog/items?${params.toString()}`,
        { admin: true },
        () => window.electronAPI.listCatalogItemsAdmin(filters)
      )

      if (!response?.success) throw new Error(response?.error || 'Не удалось загрузить каталог')
      setItems(response.items || [])
      setTotal(response.total ?? response.items?.length ?? 0)
      if (response.stats) setServerStats(response.stats)
    } catch (err) {
      setError(err.message || 'Ошибка загрузки каталога')
    } finally {
      setLoading(false)
    }
  }, [supplierFilter, statusFilter, categoryFilter, search])

  useEffect(() => {
    loadItems()
  }, [loadItems])

  // Sync supplier filter when active supplier changes in sidebar
  useEffect(() => {
    setSupplierFilter(activeSupplierId ? String(activeSupplierId) : '')
  }, [activeSupplierId])

  const handleUpdateStatus = async (item, newStatus) => {
    setUpdatingId(item.id)
    setError('')
    setMessage('')
    try {
      const response = await callLocalApiOrFallback(
        `/api/catalog/items/${item.id}/status`,
        { admin: true, method: 'POST', body: { status: newStatus } },
        () => window.electronAPI.updateCatalogItemStatus(item.id, newStatus)
      )
      if (!response?.success) throw new Error(response?.error || 'Не удалось обновить статус')
      const label = statusLabel(newStatus)
      setMessage(`"${item.product_name.slice(0, 40)}" → ${label}`)
      setItems((prev) => prev.map((i) =>
        i.id === item.id ? { ...i, status: newStatus } : i
      ))
    } catch (err) {
      setError(err.message)
    } finally {
      setUpdatingId(null)
    }
  }

  const handleSearchKey = (e) => {
    if (e.key === 'Enter') loadItems()
  }

  const currentSupplierLabel = supplierFilter
    ? (suppliers.find((s) => String(s.id) === supplierFilter)?.name || `Поставщик #${supplierFilter}`)
    : 'Все поставщики'

  return (
    <div className="orders-container">
      <div className="orders-header">
        <div>
          <div className="orders-title">Товары</div>
          <div className="orders-subtitle">
            {currentSupplierLabel}
            {!loading && ` · ${total} позиций`}
          </div>
        </div>
        <div className="orders-header-actions">
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => dispatch({ type: 'CLOSE_GLOBAL_VIEW' })}
          >
            ← Назад
          </button>
          <button className="btn btn-secondary btn-sm" onClick={loadItems} disabled={loading}>
            Обновить
          </button>
        </div>
      </div>

      {message && (
        <div className="orders-banner orders-banner-success">{message}</div>
      )}
      {error && (
        <div className="orders-banner orders-banner-error">{error}</div>
      )}

      {/* Сводная статистика */}
      <div className="catalog-stats-row">
        <div className="stat-card">
          <div className="stat-value">{stats.active}</div>
          <div className="stat-label">Активных</div>
        </div>
        <div className="stat-card">
          <div className="stat-value">{stats.hidden}</div>
          <div className="stat-label">Скрытых</div>
        </div>
        <div className="stat-card">
          <div className="stat-value">{stats.archived}</div>
          <div className="stat-label">В архиве</div>
        </div>
        <div className="stat-card">
          <div className="stat-value">{fmtQty(stats.totalQtyAvail)}</div>
          <div className="stat-label">Доступно</div>
        </div>
        <div className={`stat-card ${stats.totalReserved > 0 ? 'stat-card-warning' : ''}`}>
          <div className="stat-value">{fmtQty(stats.totalReserved)}</div>
          <div className="stat-label">В резерве</div>
        </div>
        <div className="stat-card">
          <div className="stat-value" style={{ fontSize: '14px' }}>
            {fmtMoney(stats.totalAmount)}
          </div>
          <div className="stat-label">Сумма</div>
        </div>
      </div>

      {/* Фильтры статуса */}
      <div className="orders-filters">
        {STATUS_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            className={`orders-filter-chip ${statusFilter === opt.value ? 'active' : ''}`}
            onClick={() => setStatusFilter(opt.value)}
            disabled={loading}
          >
            {opt.label}
          </button>
        ))}
      </div>

      {/* Тулбар поиска */}
      <div className="orders-toolbar">
        <select
          className="orders-search-input catalog-select"
          value={supplierFilter}
          onChange={(e) => setSupplierFilter(e.target.value)}
          disabled={loading}
        >
          <option value="">Все поставщики</option>
          {suppliers.map((s) => (
            <option key={s.id} value={String(s.id)}>{s.name}</option>
          ))}
        </select>

        <select
          className="orders-search-input catalog-select"
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value)}
          disabled={loading}
        >
          <option value="">Все категории</option>
          {CATEGORY_NAMES.map((cat) => (
            <option key={cat} value={cat}>{cat}</option>
          ))}
        </select>

        <input
          className="orders-search-input"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={handleSearchKey}
          placeholder="Поиск по названию или коду"
          disabled={loading}
        />
        <button className="btn btn-secondary btn-sm" onClick={loadItems} disabled={loading}>
          Найти
        </button>
      </div>

      {/* Таблица товаров */}
      <div className="catalog-table-wrap">
        {loading && items.length === 0 ? (
          <div className="orders-empty">Загрузка...</div>
        ) : items.length === 0 ? (
          <div className="orders-empty">Нет товаров по выбранным фильтрам</div>
        ) : (
          <table className="catalog-items-table">
            <thead>
              <tr>
                {!supplierFilter && <th>Поставщик</th>}
                <th>Название</th>
                <th>Код</th>
                <th>Категория</th>
                <th>Ед.</th>
                <th className="catalog-th-num">Остаток</th>
                <th className="catalog-th-num">Резерв</th>
                <th className="catalog-th-num">Доступно</th>
                <th className="catalog-th-num">Сумма</th>
                <th className="catalog-th-center">Статус</th>
                <th className="catalog-th-center">Действия</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr
                  key={item.id}
                  className={`catalog-item-row${item.status !== 'active' ? ' catalog-item-inactive' : ''}`}
                >
                  {!supplierFilter && (
                    <td className="catalog-cell-supplier">{item.supplier_name}</td>
                  )}
                  <td className="catalog-cell-name" title={item.product_name}>
                    {item.product_name}
                  </td>
                  <td className="catalog-cell-code">{item.product_code || '—'}</td>
                  <td className="catalog-cell-category">{item.category_name}</td>
                  <td>{item.unit || '—'}</td>
                  <td className="catalog-cell-num">{fmtQty(item.qty_total)}</td>
                  <td
                    className="catalog-cell-num"
                    style={{ color: (item.qty_total - item.qty_available) > 0 ? 'var(--warning)' : undefined }}
                  >
                    {fmtQty(item.qty_total - item.qty_available)}
                  </td>
                  <td
                    className="catalog-cell-num"
                    style={{ color: item.qty_available <= 0 ? 'var(--text-muted)' : undefined }}
                  >
                    {fmtQty(item.qty_available)}
                  </td>
                  <td className="catalog-cell-num">{fmtMoney(item.amount_rub)}</td>
                  <td className="catalog-cell-center">
                    <span className={`catalog-status-badge catalog-badge-${item.status}`}>
                      {statusLabel(item.status)}
                    </span>
                  </td>
                  <td className="catalog-cell-center">
                    <div className="catalog-item-actions">
                      {item.status === 'active' && (
                        <button
                          className="btn btn-secondary btn-xs"
                          onClick={() => handleUpdateStatus(item, 'hidden')}
                          disabled={updatingId === item.id}
                          title="Скрыть от покупателей"
                        >
                          Скрыть
                        </button>
                      )}
                      {item.status === 'hidden' && (
                        <button
                          className="btn btn-primary btn-xs"
                          onClick={() => handleUpdateStatus(item, 'active')}
                          disabled={updatingId === item.id}
                          title="Сделать видимым"
                        >
                          Показать
                        </button>
                      )}
                      {item.status !== 'archived' && (
                        <button
                          className="btn btn-secondary btn-xs catalog-btn-archive"
                          onClick={() => handleUpdateStatus(item, 'archived')}
                          disabled={updatingId === item.id}
                          title="Переместить в архив"
                        >
                          Архив
                        </button>
                      )}
                      {item.status === 'archived' && (
                        <button
                          className="btn btn-primary btn-xs"
                          onClick={() => handleUpdateStatus(item, 'active')}
                          disabled={updatingId === item.id}
                          title="Вернуть из архива"
                        >
                          Вернуть
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {loading && items.length > 0 && (
        <div style={{ textAlign: 'center', padding: '12px', color: 'var(--text-muted)', fontSize: '13px' }}>
          Обновление...
        </div>
      )}
    </div>
  )
}
