import React, { useContext, useState, useEffect, useRef } from 'react'
import { AppContext } from '../context/AppContext'
import { getWebAdminToken } from '../services/localApiClient'

const FILE_CONCURRENCY = 3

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

export default function BatchProcessView() {
  const { state, dispatch } = useContext(AppContext)
  const [queue, setQueue] = useState([])
  const [itemProgress, setItemProgress] = useState({}) // taskId → progress data
  const batch = state.batch
  const fileInputRef = useRef(null)
  const webJobIdsRef = useRef({})   // taskId → webJobId
  const sseCleanupRef = useRef({})  // jobId → cleanup fn

  // Cleanup SSE subscriptions при размонтировании
  useEffect(() => {
    return () => {
      Object.values(sseCleanupRef.current).forEach(fn => fn?.())
    }
  }, [])

  const addToQueue = () => { fileInputRef.current?.click() }

  const handleFileInputChange = (e) => {
    const files = Array.from(e.target.files || [])
    e.target.value = ''
    if (!files.length) return
    const defaultSupplier = state.activeSupplier || state.suppliers[0]
    if (!defaultSupplier) {
      dispatch({ type: 'SET_ERROR', payload: 'Сначала добавьте поставщика' })
      return
    }
    const valid = files.filter(f => f.name.match(/\.xlsx?$/i))
    if (valid.length < files.length) {
      dispatch({ type: 'SET_ERROR', payload: 'Некоторые файлы пропущены: поддерживаются только .xlsx' })
    }
    if (!valid.length) return
    setQueue(prev => [
      ...prev,
      ...valid.map(file => ({
        supplierId: defaultSupplier.id,
        supplierName: defaultSupplier.name,
        _file: file,
        fileName: file.name,
        status: 'pending',
        result: null
      }))
    ])
  }

  const removeFromQueue = (index) => {
    setQueue(prev => prev.filter((_, i) => i !== index))
  }

  const changeSupplier = (index, supplierId) => {
    const supplier = state.suppliers.find(s => s.id === parseInt(supplierId))
    if (!supplier) return
    setQueue(prev => prev.map((item, i) =>
      i === index ? { ...item, supplierId: supplier.id, supplierName: supplier.name } : item
    ))
  }

  const startBatch = async () => {
    if (queue.length === 0) return

    const items = queue.map((item, i) => ({
      ...item,
      taskId: `batch_${Date.now()}_${i}`,
      status: 'pending'
    }))

    dispatch({ type: 'SET_BATCH', payload: { queue: items, currentIndex: 0, isRunning: true } })
    setItemProgress({})
    webJobIdsRef.current = {}

    let nextIdx = 0

    async function worker() {
      while (nextIdx < items.length) {
        const idx = nextIdx++
        const item = items[idx]

        dispatch({ type: 'UPDATE_BATCH_ITEM', payload: { index: idx, data: { status: 'processing' } } })

        try {
          const file = item._file
          if (!file) throw new Error('Файл не найден, выберите заново')

          const resp = await fetch('/api/categorization/start', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              'x-crm-admin-token': getWebAdminToken(),
              'x-filename': encodeURIComponent(file.name),
              'x-supplier-id': String(item.supplierId),
              'x-supplier-name': encodeURIComponent(item.supplierName || ''),
              'x-model': state.settings.model,
              'x-batch-size': String(state.settings.batchSize),
              'x-task-id': item.taskId,
              ...(state.settings.model.startsWith('ollama:') && state.settings.ollamaUrl
                ? { 'x-ollama-url': state.settings.ollamaUrl }
                : {})
            },
            body: file
          })

          if (!resp.ok) {
            const errData = await resp.json().catch(() => ({}))
            throw new Error(errData.error || `HTTP ${resp.status}`)
          }

          const { jobId } = await resp.json()
          webJobIdsRef.current[item.taskId] = jobId

          // Ждём завершения через SSE
          await new Promise((resolve) => {
            const cleanup = subscribeJobProgress(jobId, {
              onProgress: (data) => {
                setItemProgress(prev => ({ ...prev, [item.taskId]: data }))
              },
              onComplete: (data) => {
                sseCleanupRef.current[jobId] = null
                dispatch({
                  type: 'UPDATE_BATCH_ITEM',
                  payload: {
                    index: idx,
                    data: {
                      status: 'completed',
                      result: { totalProducts: data.totalProducts, cacheHits: data.cacheHits, webJobId: jobId }
                    }
                  }
                })
                resolve()
              },
              onError: (error) => {
                sseCleanupRef.current[jobId] = null
                dispatch({
                  type: 'UPDATE_BATCH_ITEM',
                  payload: { index: idx, data: { status: 'error', result: { error } } }
                })
                resolve()
              }
            })
            sseCleanupRef.current[jobId] = cleanup
          })
        } catch (err) {
          dispatch({
            type: 'UPDATE_BATCH_ITEM',
            payload: { index: idx, data: { status: 'error', result: { error: err.message } } }
          })
        }
      }
    }

    const workers = []
    for (let i = 0; i < Math.min(FILE_CONCURRENCY, items.length); i++) {
      workers.push(worker())
    }
    await Promise.all(workers)
    dispatch({ type: 'BATCH_COMPLETE' })
  }

  const cancelBatch = async () => {
    const adminToken = getWebAdminToken()
    const jobIds = Object.values(webJobIdsRef.current)
    await Promise.all(
      jobIds.map(jobId =>
        fetch(`/api/categorization/${jobId}/cancel`, {
          method: 'POST',
          headers: { 'x-crm-admin-token': adminToken }
        }).catch(() => {})
      )
    )
    Object.values(sseCleanupRef.current).forEach(fn => fn?.())
    sseCleanupRef.current = {}
    dispatch({ type: 'BATCH_COMPLETE' })
  }

  const openResult = (item) => {
    if (item.result?.webJobId) {
      const token = getWebAdminToken()
      const url = `/api/jobs/${item.result.webJobId}/result${token ? `?token=${encodeURIComponent(token)}` : ''}`
      window.open(url, '_blank')
    }
  }

  const goBack = () => {
    dispatch({ type: 'SET_BATCH', payload: null })
    dispatch({ type: 'CLOSE_GLOBAL_VIEW' })
  }

  // ===== Режим выполнения =====
  if (batch) {
    const completed = batch.queue.filter(q => q.status === 'completed').length
    const errors = batch.queue.filter(q => q.status === 'error').length
    const total = batch.queue.length
    const progress = Math.round(((completed + errors) / total) * 100)

    return (
      <div className="batch-container">
        <div className="batch-header">
          <h2 style={{ margin: 0 }}>
            {batch.isRunning ? 'Пакетная обработка...' : 'Обработка завершена'}
          </h2>
          <div className="batch-summary">
            {completed}/{total} готово
            {errors > 0 && <span style={{ color: 'var(--danger)' }}> | {errors} ошибок</span>}
          </div>
        </div>

        <div className="progress-bar" style={{ marginBottom: '20px' }}>
          <div className="progress-bar-fill" style={{ width: `${progress}%` }} />
        </div>

        <div className="batch-list">
          {batch.queue.map((item, i) => {
            const prog = itemProgress[item.taskId]
            return (
              <div key={i} className={`batch-item batch-item-${item.status}`}>
                <div className="batch-item-info">
                  <span className="batch-item-status">
                    {item.status === 'pending' && '\u23F3'}
                    {item.status === 'processing' && '\u2699\uFE0F'}
                    {item.status === 'completed' && '\u2705'}
                    {item.status === 'error' && '\u274C'}
                  </span>
                  <div style={{ minWidth: 0 }}>
                    <div className="batch-item-supplier">{item.supplierName}</div>
                    <div className="batch-item-file">{item.fileName}</div>
                    {item.status === 'processing' && prog && (
                      <div className="batch-item-progress">
                        {prog.phase === 'cache' && `Кэш: ${prog.cacheHits} из ${prog.total}`}
                        {prog.phase === 'categorizing' && (
                          <>
                            <span>Пакет {prog.batchesDone}/{prog.batchesTotal}</span>
                            <span style={{ marginLeft: 8, color: 'var(--text-muted)' }}>
                              ({prog.categorized}/{prog.total} товаров)
                            </span>
                          </>
                        )}
                      </div>
                    )}
                    {item.result?.totalProducts && (
                      <div className="batch-item-result-text">
                        {item.result.totalProducts} товаров, кэш: {item.result.cacheHits}
                      </div>
                    )}
                    {item.result?.error && (
                      <div className="batch-item-error-text">{item.result.error}</div>
                    )}
                  </div>
                </div>
                {item.status === 'completed' && item.result?.webJobId && (
                  <button className="btn btn-sm btn-secondary" onClick={() => openResult(item)}>
                    Открыть
                  </button>
                )}
              </div>
            )
          })}
        </div>

        <div style={{ marginTop: '20px', display: 'flex', gap: '12px' }}>
          {batch.isRunning ? (
            <button className="btn btn-danger" onClick={cancelBatch}>Отменить все</button>
          ) : (
            <button className="btn btn-primary" onClick={goBack}>Готово</button>
          )}
        </div>
      </div>
    )
  }

  // ===== Режим формирования очереди =====
  return (
    <div className="batch-container">
      <input
        ref={fileInputRef}
        type="file"
        accept=".xlsx,.xls"
        multiple
        style={{ display: 'none' }}
        onChange={handleFileInputChange}
      />

      <div className="batch-header">
        <h2 style={{ margin: 0 }}>Пакетная обработка</h2>
        <button className="btn btn-secondary" onClick={() => dispatch({ type: 'CLOSE_GLOBAL_VIEW' })}>
          Назад
        </button>
      </div>

      <p style={{ color: 'var(--text-muted)', fontSize: '13px', margin: '8px 0 16px' }}>
        Добавьте файлы для разных поставщиков и обработайте их все за один раз.
        До {FILE_CONCURRENCY} файлов обрабатываются параллельно.
      </p>

      <div className="batch-list">
        {queue.map((item, i) => (
          <div key={i} className="batch-item">
            <div className="batch-item-info" style={{ flex: 1 }}>
              <div className="batch-item-file">{item.fileName}</div>
              <select
                className="form-select batch-supplier-select"
                value={item.supplierId}
                onChange={(e) => changeSupplier(i, e.target.value)}
              >
                {state.suppliers.map(s => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </div>
            <button className="btn btn-sm btn-danger" onClick={() => removeFromQueue(i)}>
              &#10005;
            </button>
          </div>
        ))}

        {queue.length === 0 && (
          <div style={{ textAlign: 'center', padding: '30px', color: 'var(--text-muted)' }}>
            Очередь пуста. Добавьте файлы для обработки.
          </div>
        )}
      </div>

      <div style={{ marginTop: '16px', display: 'flex', gap: '12px' }}>
        <button className="btn btn-secondary" onClick={addToQueue}>
          + Добавить файлы
        </button>
        {queue.length > 0 && (
          <button className="btn btn-primary" onClick={startBatch}>
            Обработать все ({queue.length})
          </button>
        )}
      </div>
    </div>
  )
}
