import React, { useContext } from 'react'
import { AppContext } from '../context/AppContext'
import { callLocalApi } from '../services/localApiClient'

export default function Sidebar() {
  const { state, dispatch } = useContext(AppContext)

  const handleSelectSupplier = (supplier) => {
    dispatch({ type: 'SET_ACTIVE_SUPPLIER', payload: supplier })
  }

  const handleEditSupplier = (e, supplier) => {
    e.stopPropagation()
    dispatch({ type: 'SHOW_SUPPLIER_FORM', payload: supplier })
  }

  const handleDeleteSupplier = async (e, supplier) => {
    e.stopPropagation()
    if (confirm(`Удалить поставщика "${supplier.name}"?`)) {
      try {
        const result = await callLocalApi(`/api/suppliers/${supplier.id}/delete`, { admin: true, method: 'POST', body: {} })
        if (result.success) {
          dispatch({ type: 'DELETE_SUPPLIER', payload: supplier.id })
          return
        }
        dispatch({ type: 'SET_ERROR', payload: result.error || 'Не удалось удалить поставщика' })
      } catch (err) {
        dispatch({ type: 'SET_ERROR', payload: err.message || 'Ошибка удаления поставщика' })
      }
    }
  }

  const handleLoadHistory = async () => {
    try {
      const supplierId = state.activeSupplier?.id
      const query = new URLSearchParams()
      if (supplierId) query.set('supplierId', String(supplierId))
      query.set('limit', '50')
      const response = await callLocalApi(`/api/jobs?${query.toString()}`, { admin: true })
      if (!response?.success) {
        dispatch({ type: 'SET_ERROR', payload: response?.error || 'Не удалось загрузить историю обработок' })
        return
      }
      dispatch({ type: 'SET_HISTORY', payload: response?.jobs || [] })
      dispatch({ type: 'SET_VIEW', payload: 'history' })
    } catch (err) {
      dispatch({ type: 'SET_ERROR', payload: err.message || 'Ошибка загрузки истории обработок' })
    }
  }

  const isSupplierProcessing = (id) => {
    return state.supplierStates[id]?.currentJob !== null && state.supplierStates[id]?.currentJob !== undefined
  }

  return (
    <aside className="sidebar">
      {/* Заголовок + кнопка добавления */}
      <div className="sidebar-header">
        <h3>Поставщики</h3>
        <button
          className="btn-add"
          onClick={() => dispatch({ type: 'SHOW_SUPPLIER_FORM' })}
          title="Добавить поставщика"
        >
          +
        </button>
      </div>

      {/* Список поставщиков */}
      <div className="sidebar-suppliers">
        {state.suppliers.map(supplier => (
          <div
            key={supplier.id}
            className={`supplier-item ${state.activeSupplier?.id === supplier.id ? 'active' : ''}`}
            onClick={() => handleSelectSupplier(supplier)}
          >
            <div className={`supplier-dot ${isSupplierProcessing(supplier.id) ? 'processing' : ''}`} />
            <div className="supplier-info">
              <div className="supplier-name">{supplier.name}</div>
              <div className="supplier-inn">
                {supplier.inn ? `ИНН ${supplier.inn}` : ''}
                {isSupplierProcessing(supplier.id) && (
                  <span className="supplier-status-badge">обработка...</span>
                )}
              </div>
            </div>
            <div className="supplier-actions">
              <button
                className="btn btn-icon"
                onClick={(e) => handleEditSupplier(e, supplier)}
                title="Редактировать"
              >
                &#9998;
              </button>
              <button
                className="btn btn-icon"
                onClick={(e) => handleDeleteSupplier(e, supplier)}
                title="Удалить"
              >
                &#128465;
              </button>
            </div>
          </div>
        ))}

        {state.suppliers.length === 0 && (
          <div style={{ textAlign: 'center', padding: '20px', color: 'var(--text-muted)', fontSize: '13px' }}>
            Нет поставщиков
          </div>
        )}
      </div>

      {/* Нижняя панель */}
      <div className="sidebar-bottom">
        <button
          className="btn btn-primary btn-sm"
          style={{ width: '100%', marginBottom: '6px' }}
          onClick={() => dispatch({ type: 'SET_VIEW', payload: 'batch' })}
        >
          &#128230; Пакетная обработка
        </button>
        <button
          className="btn btn-secondary btn-sm"
          style={{ width: '100%', marginBottom: '6px' }}
          onClick={() => dispatch({ type: 'SET_VIEW', payload: 'catalog' })}
        >
          &#128218; &#1058;&#1086;&#1074;&#1072;&#1088;&#1099;
        </button>
        <button
          className="btn btn-secondary btn-sm"
          style={{ width: '100%', marginBottom: '6px' }}
          onClick={() => dispatch({ type: 'SET_VIEW', payload: 'orders' })}
        >
          &#128221; Заявки
        </button>
        <button
          className="btn btn-secondary btn-sm"
          style={{ width: '100%', marginBottom: '6px' }}
          onClick={() => dispatch({ type: 'SET_VIEW', payload: 'clients' })}
        >
          &#128101; Клиенты
        </button>
        <button
          className="btn btn-secondary btn-sm"
          style={{ width: '100%', marginBottom: '6px' }}
          onClick={() => dispatch({ type: 'SET_VIEW', payload: 'notifications' })}
        >
          &#128276; Уведомления
        </button>
        <button
          className="btn btn-secondary btn-sm"
          style={{ width: '100%', marginBottom: '6px' }}
          onClick={() => dispatch({ type: 'SET_VIEW', payload: 'services' })}
        >
          &#128295; Сервис
        </button>
        <button
          className="btn btn-secondary btn-sm"
          style={{ width: '100%', marginBottom: '6px' }}
          onClick={handleLoadHistory}
        >
          &#128337; История обработок
        </button>
        <button
          className="btn btn-secondary btn-sm"
          style={{ width: '100%' }}
          onClick={() => dispatch({ type: 'TOGGLE_SETTINGS' })}
        >
          &#9881; Настройки
        </button>
      </div>
    </aside>
  )
}
