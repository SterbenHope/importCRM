import React, { useContext } from 'react'
import { AppContext } from '../context/AppContext'
import { getWebAdminToken } from '../services/localApiClient'

export default function ProcessingView() {
  const { state, dispatch } = useContext(AppContext)
  const ss = state.supplierStates[state.activeSupplier?.id]
  const job = ss?.currentJob

  const handleCancel = async () => {
    if (!window.confirm('Отменить обработку? Прогресс будет потерян.')) return
    const supplierId = state.activeSupplier?.id
    try {
      const jobId = job?._jobId
      if (jobId) {
        await fetch(`/api/categorization/${jobId}/cancel`, {
          method: 'POST',
          headers: { 'x-crm-admin-token': getWebAdminToken() }
        }).catch(() => {})
      }
    } catch { /* ignore */ }
    dispatch({ type: 'JOB_ERROR', payload: { supplierId, error: 'Операция отменена' } })
  }

  if (!job) return null

  const total = job.total || 0
  const categorized = job.categorized || 0
  const cacheHits = job.cacheHits || 0
  const batchesDone = job.batchesDone || 0
  const batchesTotal = job.batchesTotal || 0
  const phase = job.phase || 'starting'

  let progress = 0
  if (total > 0) {
    progress = Math.round((categorized / total) * 100)
  } else if (batchesTotal > 0) {
    progress = Math.round((batchesDone / batchesTotal) * 100)
  }

  const phaseText = {
    starting: 'Подготовка...',
    cache: 'Проверка кэша...',
    categorizing: 'Категоризация товаров...'
  }

  return (
    <div className="processing-container">
      <div className="processing-title">
        {phaseText[phase] || 'Обработка...'}
      </div>

      <div className="progress-bar">
        <div className="progress-bar-fill" style={{ width: `${progress}%` }} />
      </div>

      <div className="progress-info">
        {batchesTotal > 0 && (
          <div className="progress-row">
            <span>Пакет</span>
            <span className="progress-value">{batchesDone} / {batchesTotal}</span>
          </div>
        )}

        {total > 0 && (
          <div className="progress-row">
            <span>Обработано</span>
            <span className="progress-value">{categorized} из {total}</span>
          </div>
        )}

        {cacheHits > 0 && (
          <div className="progress-row">
            <span>Из кэша</span>
            <span className="progress-value">{cacheHits}</span>
          </div>
        )}

        <div className="progress-row">
          <span>Прогресс</span>
          <span className="progress-value">{progress}%</span>
        </div>
      </div>

      <button className="btn btn-secondary" onClick={handleCancel}>
        Отменить
      </button>
    </div>
  )
}
