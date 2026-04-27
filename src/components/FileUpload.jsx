import React, { useContext, useState, useRef, useCallback } from 'react'
import { AppContext } from '../context/AppContext'
import { getWebAdminToken } from '../services/localApiClient'

function subscribeJobProgress(jobId, { onProgress, onComplete, onError }) {
  const sse = new EventSource(`/api/categorization/${jobId}/progress`)
  let fatalErrorTimer = null

  sse.onmessage = (e) => {
    // Any message resets the fatal error timer
    clearTimeout(fatalErrorTimer)
    fatalErrorTimer = null
    try {
      const data = JSON.parse(e.data)
      if (data.type === 'connected') return
      if (data.type === 'progress') { onProgress(data); return }
      if (data.type === 'complete') { sse.close(); onComplete(data); return }
      if (data.type === 'error') { sse.close(); onError(data.error || 'Unknown error'); return }
    } catch { /* ignore */ }
  }
  // onerror fires on transient disconnects too — EventSource auto-reconnects.
  // Only treat as fatal if no recovery within 30s.
  sse.onerror = () => {
    if (fatalErrorTimer) return
    fatalErrorTimer = setTimeout(() => {
      sse.close()
      onError('Ошибка подключения к серверу')
    }, 30000)
  }
  return () => { clearTimeout(fatalErrorTimer); sse.close() }
}

export default function FileUpload() {
  const { state, dispatch } = useContext(AppContext)
  const [dragging, setDragging] = useState(false)
  const [starting, setStarting] = useState(false)
  const fileInputRef = useRef(null)

  const ss = state.supplierStates[state.activeSupplier?.id]
  const selectedFile = ss?.selectedFile

  const handleDragOver = (e) => { e.preventDefault(); setDragging(true) }
  const handleDragLeave = () => setDragging(false)

  const MAX_FILE_SIZE = 50 * 1024 * 1024 // 50MB

  const handleDrop = (e) => {
    e.preventDefault()
    setDragging(false)
    const files = e.dataTransfer?.files
    if (files && files.length > 0) {
      const file = files[0]
      if (!file.name.match(/\.xlsx?$/i)) {
        dispatch({ type: 'SET_ERROR', payload: 'Неверный формат файла. Загрузите .xlsx' })
      } else if (file.size > MAX_FILE_SIZE) {
        dispatch({ type: 'SET_ERROR', payload: `Файл слишком большой (${(file.size / 1024 / 1024).toFixed(1)} МБ). Максимум 50 МБ.` })
      } else {
        dispatch({ type: 'SET_SELECTED_FILE', payload: { name: file.name, path: null, size: file.size, _file: file } })
      }
    }
  }

  const handleBrowse = () => { fileInputRef.current?.click() }

  const handleFileInputChange = (e) => {
    const file = e.target.files?.[0]
    if (!file) return
    e.target.value = ''
    if (!file.name.match(/\.xlsx?$/i)) {
      dispatch({ type: 'SET_ERROR', payload: 'Неверный формат файла. Загрузите .xlsx' })
      return
    }
    if (file.size > MAX_FILE_SIZE) {
      dispatch({ type: 'SET_ERROR', payload: `Файл слишком большой (${(file.size / 1024 / 1024).toFixed(1)} МБ). Максимум 50 МБ.` })
      return
    }
    dispatch({ type: 'SET_SELECTED_FILE', payload: { name: file.name, path: null, size: file.size, _file: file } })
  }

  const handleClearFile = () => dispatch({ type: 'SET_SELECTED_FILE', payload: null })

  const handleStart = useCallback(async () => {
    if (!selectedFile || !state.activeSupplier) return
    const supplierId = state.activeSupplier.id
    const taskId = `web_${Date.now()}_${supplierId}`
    const file = selectedFile._file

    if (!file) {
      dispatch({ type: 'SET_ERROR', payload: 'Файл не найден. Выберите файл заново.' })
      return
    }

    setStarting(true)
    dispatch({ type: 'CLEAR_ERROR' })
    dispatch({
      type: 'START_JOB',
      payload: { supplierId, taskId, phase: 'starting', total: 0, cacheHits: 0, batchesDone: 0, batchesTotal: 0, categorized: 0 }
    })

    try {
      const resp = await fetch('/api/categorization/start', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'x-crm-admin-token': getWebAdminToken(),
          'x-filename': encodeURIComponent(file.name),
          'x-supplier-id': String(supplierId),
          'x-supplier-name': encodeURIComponent(state.activeSupplier.name || ''),
          'x-model': state.settings.model,
          'x-batch-size': String(state.settings.batchSize),
          'x-task-id': taskId,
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
      setStarting(false)

      dispatch({ type: 'UPDATE_PROGRESS', payload: { supplierId, _jobId: jobId } })

      subscribeJobProgress(jobId, {
        onProgress: (data) => dispatch({ type: 'UPDATE_PROGRESS', payload: { supplierId, ...data } }),
        onComplete: (data) => {
          dispatch({
            type: 'JOB_COMPLETE',
            payload: {
              supplierId,
              jobId,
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
      setStarting(false)
      dispatch({ type: 'JOB_ERROR', payload: { supplierId, error: err.message } })
    }
  }, [selectedFile, state.activeSupplier, state.settings, dispatch])

  return (
    <div className="dropzone-container">
      <input ref={fileInputRef} type="file" accept=".xlsx,.xls" style={{ display: 'none' }} onChange={handleFileInputChange} />
      <div
        className={`dropzone ${dragging ? 'active' : ''}`}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        onClick={handleBrowse}
      >
        <div className="dropzone-icon">&#128206;</div>
        <div className="dropzone-text">Перетащите файл сюда или нажмите для выбора</div>
        <div className="dropzone-hint">Поддерживаются файлы .xlsx</div>
      </div>

      {selectedFile && (
        <div className="selected-file">
          <span>&#128196;</span>
          <span className="selected-file-name">{selectedFile.name}</span>
          <span className="selected-file-clear" onClick={handleClearFile}>&#10005;</span>
        </div>
      )}

      {selectedFile && (
        <div className="start-btn-container">
          <button className="btn btn-primary" onClick={handleStart} disabled={starting || !state.activeSupplier}>
            {starting ? <><span className="spinner" />Запуск...</> : 'Начать обработку'}
          </button>
        </div>
      )}

      {!selectedFile && state.activeSupplier && (
        <div style={{ marginTop: '16px', color: 'var(--text-muted)', fontSize: '13px' }}>
          Поставщик: <strong style={{ color: 'var(--accent-text)' }}>{state.activeSupplier.name}</strong>
        </div>
      )}
    </div>
  )
}
