import React, { useContext, useState, useEffect } from 'react'
import { AppContext } from '../context/AppContext'
import { callLocalApi } from '../services/localApiClient'

export default function SupplierForm() {
  const { state, dispatch } = useContext(AppContext)
  const editing = state.ui.editingSupplier

  const [name, setName] = useState('')
  const [inn, setInn] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (editing) {
      setName(editing.name || '')
      setInn(editing.inn || '')
    }
  }, [editing])

  const validateInn = (value) => {
    return /^\d{10}$|^\d{12}$/.test(value)
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    setError('')

    if (!name.trim()) {
      setError('Введите название поставщика')
      return
    }

    if (inn.trim() && !validateInn(inn.trim())) {
      setError('ИНН должен содержать 10 или 12 цифр')
      return
    }

    setSaving(true)

    try {
      let result
      if (editing) {
        result = await callLocalApi(`/api/suppliers/${editing.id}/update`, {
          admin: true,
          method: 'POST',
          body: { name: name.trim(), inn: inn.trim() }
        })
        if (result.success) {
          dispatch({ type: 'UPDATE_SUPPLIER', payload: result.supplier })
        }
      } else {
        result = await callLocalApi('/api/suppliers/add', {
          admin: true,
          method: 'POST',
          body: { name: name.trim(), inn: inn.trim() }
        })
        if (result.success) {
          dispatch({ type: 'ADD_SUPPLIER', payload: result.supplier })
        }
      }

      if (result.success) {
        dispatch({ type: 'HIDE_SUPPLIER_FORM' })
      } else {
        setError(result.error || 'Ошибка сохранения')
      }
    } catch (err) {
      setError('Ошибка сохранения: ' + err.message)
    } finally {
      setSaving(false)
    }
  }

  const handleClose = () => {
    dispatch({ type: 'HIDE_SUPPLIER_FORM' })
  }

  return (
    <div className="modal-overlay" onClick={handleClose}>
      <div className="modal" onClick={e => e.stopPropagation()}>
        <h2 className="modal-title">
          {editing ? 'Редактировать поставщика' : 'Добавить поставщика'}
        </h2>

        <form onSubmit={handleSubmit}>
          <div className="form-group">
            <label className="form-label">Название</label>
            <input
              className="form-input"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="ООО Компания"
              autoFocus
            />
          </div>

          <div className="form-group">
            <label className="form-label">ИНН <span style={{ color: 'var(--text-muted)', fontWeight: 'normal' }}>(необязательно)</span></label>
            <input
              className="form-input"
              type="text"
              value={inn}
              onChange={(e) => setInn(e.target.value.replace(/\D/g, '').slice(0, 12))}
              placeholder="1234567890"
              maxLength={12}
            />
          </div>

          {error && <div className="form-error">{error}</div>}

          <div className="modal-actions">
            <button type="button" className="btn btn-secondary" onClick={handleClose}>
              Отмена
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? 'Сохранение...' : (editing ? 'Сохранить' : 'Добавить')}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
