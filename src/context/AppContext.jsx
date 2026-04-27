import React, { createContext, useReducer } from 'react'

const DEFAULT_SS = { view: 'upload', currentJob: null, jobResult: null, selectedFile: null, taskId: null }

function getSS(supplierStates, id) {
  return supplierStates[id] || DEFAULT_SS
}

function withSS(state, id, updates) {
  return {
    ...state,
    supplierStates: {
      ...state.supplierStates,
      [id]: { ...getSS(state.supplierStates, id), ...updates }
    }
  }
}

const initialState = {
  suppliers: [],
  activeSupplier: null,
  supplierStates: {},   // { [supplierId]: { view, currentJob, jobResult, selectedFile, taskId } }
  history: [],
  settings: {
    model: 'claude-haiku-4-5-20251001',
    batchSize: 150,
    ollamaUrl: 'http://localhost:11434',
    ollamaModel: 'qwen3:8b'
  },
  batch: null,
  ui: {
    showSettings: false,
    showSupplierForm: false,
    editingSupplier: null,
    globalView: null,     // 'batch' | 'history' | 'orders' | 'notifications' | 'services' | 'clients' | 'catalog' | null
    error: null
  }
}

function appReducer(state, action) {
  switch (action.type) {
    case 'SET_SUPPLIERS':
      return { ...state, suppliers: action.payload }

    case 'ADD_SUPPLIER':
      return { ...state, suppliers: [...state.suppliers, action.payload] }

    case 'UPDATE_SUPPLIER':
      return {
        ...state,
        suppliers: state.suppliers.map(s =>
          s.id === action.payload.id ? action.payload : s
        ),
        activeSupplier: state.activeSupplier?.id === action.payload.id
          ? action.payload : state.activeSupplier
      }

    case 'DELETE_SUPPLIER': {
      const newSS = { ...state.supplierStates }
      delete newSS[action.payload]
      return {
        ...state,
        suppliers: state.suppliers.filter(s => s.id !== action.payload),
        activeSupplier: state.activeSupplier?.id === action.payload
          ? null : state.activeSupplier,
        supplierStates: newSS
      }
    }

    // Переключение поставщика — НЕ сбрасывает его состояние
    case 'SET_ACTIVE_SUPPLIER':
      return {
        ...state,
        activeSupplier: action.payload,
        ui: { ...state.ui, globalView: null, error: null }
      }

    // Файл — всегда для активного поставщика
    case 'SET_SELECTED_FILE': {
      const sid = state.activeSupplier?.id
      if (!sid) return state
      return withSS(state, sid, { selectedFile: action.payload })
    }

    // Запуск задачи — с указанием supplierId
    case 'START_JOB': {
      const { supplierId, taskId, ...jobData } = action.payload
      if (!supplierId) return state
      return withSS(state, supplierId, {
        view: 'processing',
        currentJob: jobData,
        jobResult: null,
        taskId
      })
    }

    // Прогресс — маршрутизация по supplierId из backend
    case 'UPDATE_PROGRESS': {
      const sid = action.payload.supplierId
      if (!sid) return state
      const prev = getSS(state.supplierStates, sid)
      return withSS(state, sid, {
        currentJob: { ...prev.currentJob, ...action.payload }
      })
    }

    // Завершение — по supplierId
    case 'JOB_COMPLETE': {
      const { supplierId, ...result } = action.payload
      if (!supplierId) return state
      return withSS(state, supplierId, {
        view: 'result',
        currentJob: null,
        jobResult: result,
        taskId: null
      })
    }

    // Ошибка — по supplierId
    case 'JOB_ERROR': {
      const sid = action.payload.supplierId || state.activeSupplier?.id
      if (!sid) return state
      return {
        ...withSS(state, sid, { view: 'upload', currentJob: null, taskId: null }),
        ui: { ...state.ui, error: action.payload.error }
      }
    }

    // Сброс результата — для активного поставщика
    case 'CLEAR_RESULT': {
      const sid = action.payload || state.activeSupplier?.id
      if (!sid) return state
      return {
        ...withSS(state, sid, { view: 'upload', jobResult: null, selectedFile: null }),
        ui: { ...state.ui, error: null }
      }
    }

    // Навигация: batch/history → globalView, остальное → per-supplier
    case 'SET_VIEW':
      if (['batch', 'history', 'orders', 'notifications', 'services', 'clients', 'catalog'].includes(action.payload)) {
        return { ...state, ui: { ...state.ui, globalView: action.payload } }
      }
      if (state.activeSupplier) {
        const nextState = withSS(state, state.activeSupplier.id, { view: action.payload })
        if (state.ui.globalView) {
          return { ...nextState, ui: { ...state.ui, globalView: null } }
        }
        return nextState
      }
      if (state.ui.globalView) {
        return { ...state, ui: { ...state.ui, globalView: null } }
      }
      return state

    case 'CLOSE_GLOBAL_VIEW':
      return { ...state, ui: { ...state.ui, globalView: null } }

    case 'TOGGLE_SETTINGS':
      return { ...state, ui: { ...state.ui, showSettings: !state.ui.showSettings } }

    case 'SHOW_SUPPLIER_FORM':
      return {
        ...state,
        ui: { ...state.ui, showSupplierForm: true, editingSupplier: action.payload || null }
      }

    case 'HIDE_SUPPLIER_FORM':
      return {
        ...state,
        ui: { ...state.ui, showSupplierForm: false, editingSupplier: null }
      }

    case 'SET_SETTINGS':
      return { ...state, settings: { ...state.settings, ...action.payload } }

    case 'SET_HISTORY':
      return { ...state, history: action.payload }

    case 'SET_ERROR':
      return { ...state, ui: { ...state.ui, error: action.payload } }

    case 'CLEAR_ERROR':
      return { ...state, ui: { ...state.ui, error: null } }

    case 'SET_BATCH':
      return { ...state, batch: action.payload }

    case 'UPDATE_BATCH_ITEM':
      if (!state.batch) return state
      return {
        ...state,
        batch: {
          ...state.batch,
          queue: state.batch.queue.map((item, i) =>
            i === action.payload.index ? { ...item, ...action.payload.data } : item
          ),
          currentIndex: action.payload.currentIndex ?? state.batch.currentIndex
        }
      }

    case 'BATCH_COMPLETE':
      return {
        ...state,
        batch: state.batch ? { ...state.batch, isRunning: false } : null
      }

    default:
      return state
  }
}

export const AppContext = createContext()

export function AppProvider({ children }) {
  const [state, dispatch] = useReducer(appReducer, initialState)

  return (
    <AppContext.Provider value={{ state, dispatch }}>
      {children}
    </AppContext.Provider>
  )
}
