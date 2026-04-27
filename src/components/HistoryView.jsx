import React, { useContext } from 'react'
import { AppContext } from '../context/AppContext'
import { getWebAdminToken } from '../services/localApiClient'

function formatDate(dateStr) {
  if (!dateStr) return '—'
  const d = new Date(dateStr)
  return d.toLocaleDateString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  })
}

function statusText(status) {
  const map = {
    completed: 'Готово',
    processing: 'В процессе',
    error: 'Ошибка',
    pending: 'Ожидание'
  }
  return map[status] || status
}

export default function HistoryView() {
  const { state, dispatch } = useContext(AppContext)

  const handleBack = () => {
    dispatch({ type: 'CLOSE_GLOBAL_VIEW' })
  }

  const handleOpenResult = (job) => {
    if (job.id && job.status === 'completed') {
      const token = getWebAdminToken()
      const url = `/api/jobs/${job.id}/result${token ? `?token=${encodeURIComponent(token)}` : ''}`
      window.open(url, '_blank')
    }
  }

  return (
    <div className="history-container">
      <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '16px' }}>
        <button className="btn btn-secondary btn-sm" onClick={handleBack}>
          &#8592; Назад
        </button>
        <h2 className="history-title" style={{ marginBottom: 0 }}>
          История обработок
        </h2>
      </div>

      {state.history.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '40px', color: 'var(--text-muted)' }}>
          Нет обработок
        </div>
      ) : (
        state.history.map(job => (
          <div
            key={job.id}
            className="history-item"
            style={{ cursor: job.status === 'completed' ? 'pointer' : 'default' }}
            onClick={() => handleOpenResult(job)}
          >
            <div className="history-date">{formatDate(job.created_at)}</div>
            <div className="history-supplier">{job.supplier_name}</div>
            <div className="history-products">
              {job.total_products || 0} товаров
            </div>
            <div className={`history-status ${job.status}`}>
              {statusText(job.status)}
            </div>
          </div>
        ))
      )}
    </div>
  )
}
