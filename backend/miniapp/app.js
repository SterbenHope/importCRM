(() => {
  const state = {
    telegramUserId: null,
    telegramUsername: null,
    supplierId: null,
    suppliers: [],
    categories: [],
    selectedCategory: null,
    profile: null,
    catalog: [],
    orders: [],
    cart: new Map(),
    autoRefreshTimer: null,
    eventSource: null,
    realtimeRefreshTimer: null,
    eventsBound: false
  }

  const els = {
    userLine: document.getElementById('userLine'),
    refreshBtn: document.getElementById('refreshBtn'),
    fullNameInput: document.getElementById('fullNameInput'),
    companyNameInput: document.getElementById('companyNameInput'),
    companyInnInput: document.getElementById('companyInnInput'),
    saveProfileBtn: document.getElementById('saveProfileBtn'),
    profileStatus: document.getElementById('profileStatus'),
    supplierSelect: document.getElementById('supplierSelect'),
    searchInput: document.getElementById('searchInput'),
    searchBtn: document.getElementById('searchBtn'),
    categoryFilter: document.getElementById('categoryFilter'),
    catalogInfo: document.getElementById('catalogInfo'),
    catalogList: document.getElementById('catalogList'),
    cartList: document.getElementById('cartList'),
    cartTotals: document.getElementById('cartTotals'),
    reserveBtn: document.getElementById('reserveBtn'),
    ordersList: document.getElementById('ordersList'),
    ordersRefreshBtn: document.getElementById('ordersRefreshBtn'),
    toast: document.getElementById('toast'),
    realtimeStatus: document.getElementById('realtimeStatus')
  }

  function setRealtimeStatus(status) {
    if (!els.realtimeStatus) return
    els.realtimeStatus.className = status === 'connected' ? '' : status
    els.realtimeStatus.title = status === 'connected' ? 'Realtime: подключено' : status === 'disconnected' ? 'Realtime: отключено' : 'Realtime: подключение...'
  }

  function getTelegramContext() {
    const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null
    const params = new URLSearchParams(window.location.search)
    const fallbackId = params.get('tgUserId') || params.get('telegramUserId')

    let user = null
    if (tg?.initDataUnsafe?.user) {
      user = tg.initDataUnsafe.user
    }

    return {
      tg,
      telegramUserId: user?.id ? String(user.id) : (fallbackId ? String(fallbackId) : null),
      telegramUsername: user?.username ? String(user.username) : null,
      fallbackName: [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim() || null
    }
  }

  async function apiRequest(path, options = {}) {
    const method = options.method || 'GET'
    const hasBody = Object.prototype.hasOwnProperty.call(options, 'body')
    const res = await fetch(path, {
      method,
      headers: hasBody ? { 'Content-Type': 'application/json' } : undefined,
      body: hasBody ? JSON.stringify(options.body) : undefined
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok || !json?.success) {
      throw new Error(json?.error || `HTTP ${res.status}`)
    }
    return json
  }

  function escapeHtml(value) {
    return String(value || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;')
  }

  function fmtMoney(value) {
    return `${Number(value || 0).toLocaleString('ru-RU', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    })} ₽`
  }

  function fmtQty(value) {
    return Number(value || 0).toLocaleString('ru-RU', { maximumFractionDigits: 3 })
  }

  function fmtDateTime(value) {
    if (!value) return '—'
    const d = new Date(value)
    if (Number.isNaN(d.getTime())) return String(value)
    return d.toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      year: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    })
  }

  function orderStatusLabel(status) {
    const map = {
      reserved: 'Резерв',
      awaiting_payment: 'Ожидает оплату',
      payment_proof_sent: 'Оплата на проверке',
      paid_confirmed: 'Оплата подтверждена',
      cancelled_by_client: 'Отменен клиентом',
      cancelled_by_manager: 'Отменен менеджером',
      expired: 'Просрочен'
    }
    return map[status] || status
  }

  function showToast(message, isError = false) {
    els.toast.textContent = message
    els.toast.style.borderColor = isError ? '#b91c1c' : '#334155'
    els.toast.classList.remove('hidden')
    clearTimeout(showToast._timer)
    showToast._timer = setTimeout(() => {
      els.toast.classList.add('hidden')
    }, 3500)
  }

  function setBusy(button, busy, busyText) {
    if (!button) return
    if (!button.dataset.baseText) button.dataset.baseText = button.textContent || ''
    button.disabled = !!busy
    button.textContent = busy ? (busyText || '...') : button.dataset.baseText
  }

  function selectedCompanyFromProfile(profile) {
    const companies = Array.isArray(profile?.companies) ? profile.companies : []
    if (!companies.length) return null
    return companies.find((c) => c.is_default) || companies[0]
  }

  function fillProfileInputs(profile, fallbackName) {
    const customer = profile?.customer || null
    const company = selectedCompanyFromProfile(profile)
    els.fullNameInput.value = customer?.full_name || fallbackName || ''
    els.companyNameInput.value = company?.company_name || ''
    els.companyInnInput.value = company?.inn || ''
    els.profileStatus.textContent = customer ? 'Профиль заполнен' : 'Профиль не заполнен'
  }

  function renderSuppliers() {
    const prev = state.supplierId
    els.supplierSelect.innerHTML = ''

    if (!state.suppliers.length) {
      const option = document.createElement('option')
      option.value = ''
      option.textContent = 'Нет поставщиков'
      els.supplierSelect.appendChild(option)
      state.supplierId = null
      return
    }

    for (const s of state.suppliers) {
      const option = document.createElement('option')
      option.value = String(s.id)
      option.textContent = `${s.name}${s.inn ? ` (ИНН ${s.inn})` : ''}`
      els.supplierSelect.appendChild(option)
    }

    const hasPrev = prev && state.suppliers.some((s) => String(s.id) === String(prev))
    state.supplierId = hasPrev ? String(prev) : String(state.suppliers[0].id)
    els.supplierSelect.value = state.supplierId
  }

  function renderCategories() {
    if (!els.categoryFilter) return
    const cats = state.categories
    if (!cats.length) {
      els.categoryFilter.innerHTML = ''
      return
    }

    const allChip = `<button class="category-chip${state.selectedCategory === null ? ' active' : ''}" data-category="">Все категории</button>`
    const chips = cats.map(c =>
      `<button class="category-chip${state.selectedCategory === c ? ' active' : ''}" data-category="${escapeHtml(c)}">${escapeHtml(c)}</button>`
    ).join('')
    els.categoryFilter.innerHTML = allChip + chips
  }

  function renderCatalog() {
    const items = state.catalog || []
    if (!items.length) {
      if (state.categories.length && !state.selectedCategory && !els.searchInput.value.trim()) {
        els.catalogInfo.textContent = 'Выберите категорию или воспользуйтесь поиском.'
      } else {
        els.catalogInfo.textContent = 'Доступных товаров нет.'
      }
      els.catalogList.innerHTML = ''
      return
    }

    els.catalogInfo.textContent = `Найдено ${items.length} товаров`
    els.catalogList.innerHTML = items.map((item) => {
      const noteHtml = item.product_note
        ? `<div class="item-note">${escapeHtml(item.product_note)}</div>`
        : ''
      return `
        <div class="item">
          <div class="title">${escapeHtml(item.product_name)}</div>
          <div class="meta">${escapeHtml(item.category_name || 'Без категории')} | Код: ${escapeHtml(item.product_code || '—')}</div>
          <div class="meta">Доступно: ${fmtQty(item.qty_available)} | Цена: ${fmtMoney(Number(item.unit_price_rub) || 0)}/ед.</div>
          ${noteHtml}
          <div class="actions">
            <input class="qty-input" type="number" min="0.001" step="0.001" value="1" data-role="catalog-qty" data-id="${item.id}" />
            <button class="btn" type="button" data-role="catalog-add" data-id="${item.id}">В резерв</button>
          </div>
        </div>
      `
    }).join('')
  }

  function renderCart() {
    const rows = Array.from(state.cart.values())
    if (!rows.length) {
      els.cartList.innerHTML = '<div class="muted">Корзина пуста.</div>'
      els.cartTotals.textContent = ''
      els.reserveBtn.disabled = true
      return
    }

    let qtyTotal = 0
    let amountTotal = 0
    els.cartList.innerHTML = rows.map((row) => {
      qtyTotal += Number(row.qty)
      amountTotal += Number(row.amountRub || 0)
      return `
        <div class="item">
          <div class="title">${escapeHtml(row.productName)}</div>
          <div class="meta">${fmtQty(row.qty)} ${escapeHtml(row.unit || '')} | ${fmtMoney(row.amountRub)}</div>
          <div class="actions">
            <button class="btn danger" type="button" data-role="cart-remove" data-id="${row.id}">Удалить</button>
          </div>
        </div>
      `
    }).join('')

    els.cartTotals.textContent = `Итого: ${fmtQty(qtyTotal)} шт. / ${fmtMoney(amountTotal)}`
    els.reserveBtn.disabled = false
  }

  function renderOrders() {
    const rows = state.orders || []
    if (!rows.length) {
      els.ordersList.innerHTML = '<div class="muted">Заказов пока нет.</div>'
      return
    }

    els.ordersList.innerHTML = rows.map((order) => {
      const canCancel = ['reserved', 'awaiting_payment', 'payment_proof_sent'].includes(order.status)
      const canMarkPaid = ['awaiting_payment', 'payment_proof_sent'].includes(order.status)
      const dueText = order.payment_due_at ? `Оплатить до: ${fmtDateTime(order.payment_due_at)}` : 'Оплата не требуется'

      return `
        <div class="item">
          <div class="row spread" style="margin-top:0">
            <div class="title">${escapeHtml(order.order_code || '#' + order.id)}</div>
            <span class="badge ${escapeHtml(order.status)}">${escapeHtml(orderStatusLabel(order.status))}</span>
          </div>
          <div class="meta">Поставщик: ${escapeHtml(order.supplier_name || '—')}</div>
          <div class="meta">Сумма: ${fmtMoney(order.total_amount_rub)} | Кол-во: ${fmtQty(order.total_qty)}</div>
          <div class="meta">${escapeHtml(dueText)}</div>
          <div class="actions">
            ${canCancel ? `<button class="btn danger" type="button" data-role="order-cancel" data-id="${order.id}">Отменить</button>` : ''}
            ${canMarkPaid ? `<button class="btn secondary" type="button" data-role="order-paid" data-id="${order.id}">Отметить оплату</button>` : ''}
          </div>
        </div>
      `
    }).join('')
  }

  function saveCart() {
    try {
      const arr = [...state.cart.entries()].map(([k, v]) => [k, v])
      sessionStorage.setItem('miniapp_cart', JSON.stringify(arr))
    } catch { /* ignore */ }
  }

  function loadCart() {
    try {
      const raw = sessionStorage.getItem('miniapp_cart')
      if (!raw) return
      const arr = JSON.parse(raw)
      if (Array.isArray(arr)) {
        state.cart = new Map(arr.map(([k, v]) => [Number(k), v]))
      }
    } catch { /* ignore */ }
  }

  function addToCart(itemId, qty) {
    const item = state.catalog.find((x) => Number(x.id) === Number(itemId))
    if (!item) {
      showToast('Товар не найден в каталоге', true)
      return
    }

    const requestedQty = Number(qty)
    if (!Number.isFinite(requestedQty) || requestedQty <= 0) {
      showToast('Укажите корректное количество', true)
      return
    }

    if (requestedQty > Number(item.qty_available || 0)) {
      showToast('Количество превышает остаток', true)
      return
    }

    // catalog_items.id — BIGSERIAL, pg возвращает как строку. Нормализуем ключ корзины к Number,
    // чтобы совпадал с loadCart() и removeFromCart(), которые тоже приводят к Number.
    const key = Number(item.id)
    const existing = state.cart.get(key)
    const nextQty = (existing ? Number(existing.qty) : 0) + requestedQty
    if (nextQty > Number(item.qty_available || 0)) {
      showToast('Суммарно в корзине больше доступного остатка', true)
      return
    }

    const unitPrice = Number(item.unit_price_rub) || 0
    state.cart.set(key, {
      id: key,
      productName: item.product_name,
      unit: item.unit,
      qty: nextQty,
      unitPrice,
      amountRub: unitPrice * nextQty
    })
    saveCart()
    renderCart()
    showToast('Добавлено в резерв')
  }

  function removeFromCart(itemId) {
    state.cart.delete(Number(itemId))
    saveCart()
    renderCart()
  }

  function validateProfileInputs() {
    const fullName = els.fullNameInput.value.trim()
    const companyName = els.companyNameInput.value.trim()
    const companyInn = els.companyInnInput.value.replace(/\D/g, '')

    if (!fullName || !companyName || !companyInn) {
      throw new Error('Заполните имя, компанию и ИНН')
    }
    if (!/^\d{10}$|^\d{12}$/.test(companyInn)) {
      throw new Error('ИНН должен содержать 10 или 12 цифр')
    }

    return { fullName, companyName, companyInn }
  }

  async function saveProfile() {
    const profileData = validateProfileInputs()
    setBusy(els.saveProfileBtn, true, 'Сохраняем...')
    try {
      const response = await apiRequest('/api/customers/upsert', {
        method: 'POST',
        body: {
          telegramUserId: state.telegramUserId,
          telegramUsername: state.telegramUsername,
          fullName: profileData.fullName,
          companyName: profileData.companyName,
          companyInn: profileData.companyInn
        }
      })
      state.profile = response.data || null
      fillProfileInputs(state.profile, profileData.fullName)
      showToast('Профиль сохранен')
    } finally {
      setBusy(els.saveProfileBtn, false)
    }
  }

  async function loadCategories() {
    if (!state.supplierId) {
      state.categories = []
      state.selectedCategory = null
      renderCategories()
      return
    }
    try {
      const response = await apiRequest(`/api/catalog/categories?supplierId=${encodeURIComponent(state.supplierId)}`)
      state.categories = Array.isArray(response.categories) ? response.categories : []
    } catch (_) {
      state.categories = []
    }
    renderCategories()
  }

  async function loadCatalog() {
    if (!state.supplierId) {
      state.catalog = []
      renderCatalog()
      return
    }

    els.catalogInfo.textContent = 'Загрузка каталога...'
    const search = els.searchInput.value.trim()
    // When a category is selected load up to 1000 items; without category only 100
    // (to avoid rendering thousands of items at once — use category or search to narrow down)
    const limit = (state.selectedCategory || search) ? '1000' : '100'
    const params = new URLSearchParams({
      supplierId: String(state.supplierId),
      onlyAvailable: 'true',
      limit
    })
    if (state.selectedCategory) params.set('category', state.selectedCategory)
    if (search) params.set('search', search)

    const response = await apiRequest(`/api/catalog?${params.toString()}`)
    state.catalog = Array.isArray(response.items) ? response.items : []
    renderCatalog()
  }

  async function loadOrders() {
    if (!state.telegramUserId) return
    const response = await apiRequest(`/api/customers/${encodeURIComponent(state.telegramUserId)}/orders?limit=50`)
    state.orders = Array.isArray(response.orders) ? response.orders : []
    renderOrders()
  }

  function scheduleRealtimeRefresh() {
    if (state.realtimeRefreshTimer) return
    state.realtimeRefreshTimer = setTimeout(async () => {
      state.realtimeRefreshTimer = null
      try {
        await Promise.all([loadCatalog(), loadOrders()])
      } catch (_) {
        // keep UI responsive even if one realtime refresh fails
      }
    }, 350)
  }

  function closeRealtime() {
    if (state.eventSource) {
      try {
        state.eventSource.close()
      } catch (_) {
        // ignore
      }
      state.eventSource = null
    }
  }

  function connectRealtime() {
    if (!state.telegramUserId) return
    closeRealtime()

    const params = new URLSearchParams({ telegramUserId: state.telegramUserId })
    if (state.supplierId) params.set('supplierId', String(state.supplierId))

    setRealtimeStatus('connecting')
    const es = new EventSource(`/api/realtime/stream?${params.toString()}`)
    state.eventSource = es

    es.addEventListener('connected', () => {
      setRealtimeStatus('connected')
    })
    es.addEventListener('order_changed', () => {
      scheduleRealtimeRefresh()
    })
    es.addEventListener('catalog_changed', () => {
      scheduleRealtimeRefresh()
    })
    es.addEventListener('supplier_catalog_updated', () => {
      scheduleRealtimeRefresh()
      showToast('Каталог обновлен, данные перезагружены')
    })
    es.onerror = () => {
      if (es.readyState === EventSource.CONNECTING) {
        setRealtimeStatus('reconnecting')
      } else if (es.readyState === EventSource.CLOSED) {
        setRealtimeStatus('disconnected')
        // Reconnect manually after 5 seconds if fully closed
        setTimeout(() => connectRealtime(), 5000)
      }
    }
    es.onopen = () => {
      setRealtimeStatus('connected')
    }
  }

  async function submitReserve() {
    if (!state.supplierId) {
      showToast('Сначала выберите поставщика', true)
      return
    }

    const cartItems = Array.from(state.cart.values())
    if (!cartItems.length) {
      showToast('Корзина пуста', true)
      return
    }

    const profileData = validateProfileInputs()
    setBusy(els.reserveBtn, true, 'Создаем резерв...')
    try {
      const response = await apiRequest('/api/orders/reserve', {
        method: 'POST',
        body: {
          telegramUserId: state.telegramUserId,
          telegramUsername: state.telegramUsername,
          fullName: profileData.fullName,
          companyName: profileData.companyName,
          companyInn: profileData.companyInn,
          items: cartItems.map((item) => ({ catalogItemId: Number(item.id), qty: Number(item.qty) }))
        }
      })
      state.cart.clear()
      saveCart()
      renderCart()
      showToast(`Резерв создан: ${response.order?.order_code || '#' + response.order?.id}`)
      await Promise.all([loadCatalog(), loadOrders()])
    } finally {
      setBusy(els.reserveBtn, false)
    }
  }

  async function cancelOrder(orderId) {
    const ok = window.confirm(`Отменить заказ #${orderId}?`)
    if (!ok) return

    await apiRequest(`/api/customers/${encodeURIComponent(state.telegramUserId)}/orders/${Number(orderId)}/cancel`, {
      method: 'POST',
      body: {}
    })
    showToast(`Заказ #${orderId} отменен`)
    await Promise.all([loadCatalog(), loadOrders()])
  }

  async function markOrderPaid(orderId) {
    const comment = window.prompt('Комментарий к оплате (необязательно):', '')
    await apiRequest(`/api/customers/${encodeURIComponent(state.telegramUserId)}/orders/${Number(orderId)}/payment-proof`, {
      method: 'POST',
      body: {
        proofComment: comment && comment.trim() ? comment.trim() : null
      }
    })
    showToast(`Оплата по заказу #${orderId} отмечена`)
    await loadOrders()
  }

  async function bootstrap() {
    const tgCtx = getTelegramContext()
    if (!tgCtx.telegramUserId) {
      throw new Error('Нет telegram user id. Откройте Mini App через Telegram.')
    }

    state.telegramUserId = tgCtx.telegramUserId
    state.telegramUsername = tgCtx.telegramUsername

    if (tgCtx.tg) {
      try {
        tgCtx.tg.ready()
        tgCtx.tg.expand()
      } catch (_) {
        // ignore Telegram runtime errors
      }
    }

    const response = await apiRequest(`/api/miniapp/bootstrap?telegramUserId=${encodeURIComponent(state.telegramUserId)}`)
    state.suppliers = Array.isArray(response.suppliers) ? response.suppliers : []
    state.profile = response.profile || null

    renderSuppliers()
    fillProfileInputs(state.profile, tgCtx.fallbackName || null)

    const userLabel = state.telegramUsername ? `@${state.telegramUsername}` : `id=${state.telegramUserId}`
    els.userLine.textContent = `Клиент: ${userLabel}`

    await Promise.all([loadCategories(), loadCatalog(), loadOrders()])
    loadCart()
    renderCart()

    if (!state.profile) {
      showToast('Заполните профиль перед заказом')
    }
  }

  function bindEvents() {
    if (state.eventsBound) return
    state.eventsBound = true

    window.addEventListener('beforeunload', () => {
      if (state.autoRefreshTimer) {
        clearInterval(state.autoRefreshTimer)
        state.autoRefreshTimer = null
      }
      closeRealtime()
    })

    els.refreshBtn.addEventListener('click', async () => {
      try {
        await Promise.all([loadCatalog(), loadOrders()])
        showToast('Данные обновлены')
      } catch (err) {
        showToast(err.message || 'Ошибка обновления', true)
      }
    })

    els.saveProfileBtn.addEventListener('click', async () => {
      try {
        await saveProfile()
      } catch (err) {
        showToast(err.message || 'Ошибка сохранения профиля', true)
      }
    })

    els.supplierSelect.addEventListener('change', async (event) => {
      state.supplierId = String(event.target.value || '')
      state.selectedCategory = null
      try {
        await Promise.all([loadCategories(), loadCatalog()])
        connectRealtime()
      } catch (err) {
        showToast(err.message || 'Ошибка загрузки каталога', true)
      }
    })

    els.categoryFilter && els.categoryFilter.addEventListener('click', async (event) => {
      const chip = event.target.closest('.category-chip')
      if (!chip) return
      state.selectedCategory = chip.dataset.category || null
      renderCategories()
      try {
        await loadCatalog()
      } catch (err) {
        showToast(err.message || 'Ошибка загрузки каталога', true)
      }
    })

    els.searchBtn.addEventListener('click', async () => {
      try {
        await loadCatalog()
      } catch (err) {
        showToast(err.message || 'Ошибка поиска', true)
      }
    })

    els.searchInput.addEventListener('keydown', async (event) => {
      if (event.key !== 'Enter') return
      try {
        await loadCatalog()
      } catch (err) {
        showToast(err.message || 'Ошибка поиска', true)
      }
    })

    els.catalogList.addEventListener('click', (event) => {
      const addBtn = event.target.closest('[data-role="catalog-add"]')
      if (!addBtn) return
      const itemId = Number(addBtn.dataset.id)
      const qtyInput = els.catalogList.querySelector(`[data-role="catalog-qty"][data-id="${itemId}"]`)
      const qty = qtyInput ? Number(qtyInput.value) : 1
      addToCart(itemId, qty)
    })

    els.cartList.addEventListener('click', (event) => {
      const removeBtn = event.target.closest('[data-role="cart-remove"]')
      if (!removeBtn) return
      removeFromCart(removeBtn.dataset.id)
    })

    els.reserveBtn.addEventListener('click', async () => {
      try {
        await submitReserve()
      } catch (err) {
        showToast(err.message || 'Ошибка создания резерва', true)
      }
    })

    els.ordersRefreshBtn.addEventListener('click', async () => {
      try {
        await loadOrders()
        showToast('Заказы обновлены')
      } catch (err) {
        showToast(err.message || 'Ошибка обновления заказов', true)
      }
    })

    els.ordersList.addEventListener('click', async (event) => {
      const cancelBtn = event.target.closest('[data-role="order-cancel"]')
      if (cancelBtn) {
        try {
          await cancelOrder(cancelBtn.dataset.id)
        } catch (err) {
          showToast(err.message || 'Ошибка отмены заказа', true)
        }
        return
      }

      const paidBtn = event.target.closest('[data-role="order-paid"]')
      if (paidBtn) {
        try {
          await markOrderPaid(paidBtn.dataset.id)
        } catch (err) {
          showToast(err.message || 'Ошибка отметки оплаты', true)
        }
      }
    })
  }

  async function init() {
    bindEvents()
    try {
      await bootstrap()
      connectRealtime()
      state.autoRefreshTimer = setInterval(async () => {
        try {
          await Promise.all([loadCatalog(), loadOrders()])
        } catch (_) {
          // silent auto-refresh failure
        }
      }, 60_000)
    } catch (err) {
      els.userLine.textContent = err.message || 'Ошибка инициализации Mini App'
      showToast(err.message || 'Ошибка инициализации Mini App', true)
    }
  }

  init()
})()
