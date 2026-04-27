import React, { useContext, useEffect } from 'react'
import { AppContext } from './context/AppContext'
import Sidebar from './components/Sidebar'
import FileUpload from './components/FileUpload'
import ProcessingView from './components/ProcessingView'
import ResultView from './components/ResultView'
import HistoryView from './components/HistoryView'
import BatchProcessView from './components/BatchProcessView'
import OrdersView from './components/OrdersView'
import NotificationsView from './components/NotificationsView'
import ServicesView from './components/ServicesView'
import ClientsView from './components/ClientsView'
import CatalogView from './components/CatalogView'
import SettingsModal from './components/SettingsModal'
import SupplierForm from './components/SupplierForm'
import { callLocalApi } from './services/localApiClient'

export default function App() {
  const { state, dispatch } = useContext(AppContext)

  useEffect(() => {
    // Загружаем поставщиков
    callLocalApi('/api/suppliers', { admin: true })
      .then((response) => {
        if (!response?.success) {
          dispatch({ type: 'SET_ERROR', payload: response?.error || 'Не удалось загрузить список поставщиков' })
          return
        }
        dispatch({ type: 'SET_SUPPLIERS', payload: response?.suppliers || [] })
      })
      .catch((err) => {
        dispatch({ type: 'SET_ERROR', payload: err.message || 'Не удалось загрузить список поставщиков' })
      })

    // Загружаем настройки
    callLocalApi('/api/settings/get', { admin: true, method: 'POST', body: { keys: ['model', 'batchSize'] } })
      .then((response) => {
        const values = response?.values || {}
        dispatch({
          type: 'SET_SETTINGS',
          payload: {
            model: values.model || 'claude-haiku-4-5-20251001',
            batchSize: values.batchSize || 150
          }
        })
      })
      .catch(() => {
        dispatch({ type: 'SET_SETTINGS', payload: { model: 'claude-haiku-4-5-20251001', batchSize: 150 } })
      })

    // Проверяем наличие API ключа — при первом запуске открываем настройки
    callLocalApi('/api/settings/has-api-key', { admin: true })
      .then((response) => {
        if (response?.success && !response.hasApiKey) {
          dispatch({ type: 'TOGGLE_SETTINGS' })
        }
      })
      .catch(() => {})
  }, [dispatch])

  const renderMainContent = () => {
    if (state.ui.globalView === 'batch') return <BatchProcessView />
    if (state.ui.globalView === 'history') return <HistoryView />
    if (state.ui.globalView === 'orders') return <OrdersView />
    if (state.ui.globalView === 'notifications') return <NotificationsView />
    if (state.ui.globalView === 'services') return <ServicesView />
    if (state.ui.globalView === 'clients') return <ClientsView />
    if (state.ui.globalView === 'catalog') return <CatalogView />

    if (!state.activeSupplier) {
      return (
        <div className="no-supplier">
          <div className="no-supplier-icon">&#128203;</div>
          <div className="no-supplier-text">Выберите поставщика из списка справа</div>
        </div>
      )
    }

    const ss = state.supplierStates[state.activeSupplier.id]
    const view = ss?.view || 'upload'

    switch (view) {
      case 'processing': return <ProcessingView />
      case 'result': return <ResultView />
      case 'upload':
      default: return <FileUpload />
    }
  }

  return (
    <div className="app-layout">
      <main className="main-content">
        {state.ui.error && (
          <div className="error-banner">
            <span>&#9888;</span>
            <span>{state.ui.error}</span>
            <span className="error-banner-close" onClick={() => dispatch({ type: 'CLEAR_ERROR' })}>
              &#10005;
            </span>
          </div>
        )}
        {renderMainContent()}
      </main>
      <Sidebar />
      {state.ui.showSettings && <SettingsModal />}
      {state.ui.showSupplierForm && <SupplierForm />}
    </div>
  )
}
