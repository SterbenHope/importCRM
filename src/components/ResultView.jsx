import React, { useContext, useState } from 'react'
import { AppContext } from '../context/AppContext'
import { callLocalApi, getWebAdminToken } from '../services/localApiClient'

function subscribeJobProgress(jobId, { onProgress, onComplete, onError }) {
  const sse = new EventSource(`/api/categorization/${jobId}/progress`)
  sse.onmessage = (e) => {
    try {
      const data = JSON.parse(e.data)
      if (data.type === 'connected') return
      if (data.type === 'progress') { onProgress(data); return }
      if (data.type === 'complete') { sse.close(); onComplete(data); return }
      if (data.type === 'error') { sse.close(); onError(data.error || 'Unknown error'); return }
    } catch { /* ignore */ }
  }
  sse.onerror = () => { sse.close(); onError('Ошибка подключения к серверу') }
  return () => sse.close()
}

export default function ResultView() {
  const { state, dispatch } = useContext(AppContext)
  const ss = state.supplierStates[state.activeSupplier?.id]
  const result = ss?.jobResult
  const [reclassifying, setReclassifying] = useState(false)
  const [publishingCatalog, setPublishingCatalog] = useState(false)
  const [publishMessage, setPublishMessage] = useState('')
  const [publishError, setPublishError] = useState('')

  if (!result) return null

  const handleDownload = () => {
    if (result.resultPath) {
      const token = getWebAdminToken()
      const url = `${result.resultPath}${token ? `?token=${encodeURIComponent(token)}` : ''}`
      const a = document.createElement('a')
      a.href = url
      a.download = `${state.activeSupplier?.name || 'result'}_categorized.xlsx`
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
    }
  }

  const handleOpenFile = () => {
    if (result.resultPath) {
      const token = getWebAdminToken()
      const url = `${result.resultPath}${token ? `?token=${encodeURIComponent(token)}` : ''}`
      window.open(url, '_blank')
    }
  }

  const handleNewJob = () => {
    dispatch({ type: 'CLEAR_RESULT', payload: state.activeSupplier?.id })
  }

  const handlePublishCatalog = async () => {
    const supplier = state.activeSupplier
    if (!supplier?.id || !result?.jobId) return

    const confirmed = window.confirm(
      `Обновить БД для поставщика "${supplier.name}"?\n\nСтарые товары этого поставщика будут полностью удалены и заменены текущим результатом категоризации.`
    )
    if (!confirmed) return

    setPublishingCatalog(true)
    setPublishMessage('')
    setPublishError('')

    try {
      const response = await callLocalApi('/api/catalog/replace-from-job', {
        admin: true,
        method: 'POST',
        body: { jobId: result.jobId }
      })
      if (!response?.success) {
        throw new Error(response?.error || 'Не удалось обновить каталог в БД')
      }

      const amount = Number(response.totalAmountRub || 0).toLocaleString('ru-RU', {
        minimumFractionDigits: 2, maximumFractionDigits: 2
      })
      const qty = Number(response.totalQty || 0).toLocaleString('ru-RU', { maximumFractionDigits: 3 })

      setPublishMessage(
        `БД обновлена: удалено ${response.deletedItems}, добавлено ${response.insertedItems}. Кол-во: ${qty}, сумма: ${amount} ₽. Уведомление Telegram поставлено в очередь (#${response.outboxEventId}).`
      )
    } catch (err) {
      setPublishError(err.message)
    } finally {
      setPublishingCatalog(false)
    }
  }

  const handleReclassifyMisc = async () => {
    const supplierId = state.activeSupplier?.id
    if (!supplierId) return

    setReclassifying(true)
    try {
      // Очищаем кэш "Прочее"
      await callLocalApi('/api/cache/clear-misc', { admin: true, method: 'POST', body: { supplierId } })

      const taskId = `reclassify_${Date.now()}_${supplierId}`
      dispatch({
        type: 'START_JOB',
        payload: { supplierId, taskId, phase: 'starting', total: 0, cacheHits: 0, batchesDone: 0, batchesTotal: 0, categorized: 0 }
      })

      if (!result.originalFilePath) {
        dispatch({ type: 'JOB_ERROR', payload: { supplierId, error: 'Оригинальный файл не найден на сервере' } })
        return
      }

      // Загружаем оригинальный файл с сервера и отправляем на новую категоризацию
      const token = getWebAdminToken()
      const originalResp = await fetch(result.originalFilePath, {
        headers: { 'x-crm-admin-token': token }
      })
      if (!originalResp.ok) throw new Error('Не удалось загрузить оригинальный файл')
      const fileBlob = await originalResp.blob()
      const filename = result.originalFilePath.split('/').pop() || 'original.xlsx'

      const resp = await fetch('/api/categorization/start', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'x-crm-admin-token': token,
          'x-filename': encodeURIComponent(filename),
          'x-supplier-id': String(supplierId),
          'x-supplier-name': encodeURIComponent(state.activeSupplier?.name || ''),
          'x-model': state.settings.model,
          'x-batch-size': String(state.settings.batchSize),
          'x-task-id': taskId
        },
        body: fileBlob
      })

      if (!resp.ok) {
        const errData = await resp.json().catch(() => ({}))
        throw new Error(errData.error || `HTTP ${resp.status}`)
      }

      const { jobId } = await resp.json()
      dispatch({ type: 'UPDATE_PROGRESS', payload: { supplierId, _jobId: jobId } })

      subscribeJobProgress(jobId, {
        onProgress: (data) => dispatch({ type: 'UPDATE_PROGRESS', payload: { supplierId, ...data } }),
        onComplete: (data) => {
          dispatch({
            type: 'JOB_COMPLETE',
            payload: {
              supplierId, jobId,
              totalProducts: data.totalProducts,
              cacheHits: data.cacheHits,
              resultPath: `/api/jobs/${jobId}/result`,
              originalFilePath: `/api/jobs/${jobId}/original`,
              categorySummary: data.categorySummary
            }
          })
        },
        onError: (error) => dispatch({ type: 'JOB_ERROR', payload: { supplierId, error } })
      })
    } catch (err) {
      dispatch({ type: 'JOB_ERROR', payload: { supplierId: state.activeSupplier?.id, error: err.message } })
    } finally {
      setReclassifying(false)
    }
  }

  const categories = result.categorySummary
    ? Object.entries(result.categorySummary)
        .filter(([, v]) => v.count > 0)
        .sort(([, a], [, b]) => b.count - a.count)
    : []

  const totalAmount = categories.reduce((sum, [, v]) => sum + (v.amount || 0), 0)
  const miscCount = result.categorySummary?.['Прочее']?.count || 0
  const miscPercent = result.totalProducts > 0 ? Math.round((miscCount / result.totalProducts) * 100) : 0

  return (
    <div className="result-container">
      <div className="result-header">
        <div className="result-title">Обработка завершена</div>
        <div className="result-actions">
          <button
            className="btn btn-secondary"
            onClick={handlePublishCatalog}
            disabled={publishingCatalog || reclassifying}
            title="Полная замена каталога текущего поставщика в БД"
          >
            {publishingCatalog ? 'Обновление БД...' : 'Обновить БД поставщика'}
          </button>
          <button className="btn btn-secondary" onClick={handleNewJob}>
            Обработать новый
          </button>
          <button className="btn btn-primary" onClick={handleDownload}>
            &#128190; Скачать файл
          </button>
        </div>
      </div>

      {publishMessage && (
        <div className="misc-warning" style={{ marginTop: '12px', borderLeftColor: '#4caf50' }}>
          <div className="misc-warning-text">{publishMessage}</div>
        </div>
      )}

      {publishError && (
        <div className="misc-warning" style={{ marginTop: '12px', borderLeftColor: '#ef5350' }}>
          <div className="misc-warning-text">{publishError}</div>
        </div>
      )}

      <div className="result-stats">
        <div className="stat-card">
          <div className="stat-value">{result.totalProducts}</div>
          <div className="stat-label">Всего товаров</div>
        </div>
        <div className="stat-card">
          <div className="stat-value">{categories.length}</div>
          <div className="stat-label">Категорий</div>
        </div>
        <div className="stat-card">
          <div className="stat-value">{result.cacheHits}</div>
          <div className="stat-label">Из кэша</div>
        </div>
        <div className={`stat-card ${miscPercent > 5 ? 'stat-card-warning' : ''}`}>
          <div className="stat-value">{miscCount} ({miscPercent}%)</div>
          <div className="stat-label">Прочее</div>
        </div>
        <div className="stat-card">
          <div className="stat-value">
            {totalAmount > 0 ? totalAmount.toLocaleString('ru-RU', { maximumFractionDigits: 0 }) : '—'}
          </div>
          <div className="stat-label">Общая сумма</div>
        </div>
      </div>

      {miscPercent > 5 && result.originalFilePath && (
        <div className="misc-warning">
          <div className="misc-warning-text">
            {miscPercent}% товаров попали в "Прочее" (цель &lt;5%). Можно переклассифицировать.
          </div>
          <button
            className="btn btn-secondary btn-sm"
            onClick={handleReclassifyMisc}
            disabled={reclassifying}
          >
            {reclassifying ? 'Переклассификация...' : 'Переклассифицировать "Прочее"'}
          </button>
        </div>
      )}

      <table className="category-table">
        <thead>
          <tr>
            <th>Категория</th>
            <th style={{ textAlign: 'center' }}>Товаров</th>
            <th style={{ textAlign: 'right' }}>Сумма</th>
          </tr>
        </thead>
        <tbody>
          {categories.map(([name, data]) => (
            <tr key={name} className={name === 'Прочее' && miscPercent > 5 ? 'row-warning' : ''}>
              <td>{name}</td>
              <td style={{ textAlign: 'center' }}>
                <span className="category-count">{data.count}</span>
              </td>
              <td style={{ textAlign: 'right' }}>
                <span className="category-amount">
                  {data.amount > 0
                    ? data.amount.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
                    : '—'}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <div style={{ marginTop: '24px', textAlign: 'center' }}>
        <button className="btn btn-secondary btn-sm" onClick={handleOpenFile}>
          Открыть файл
        </button>
      </div>
    </div>
  )
}
