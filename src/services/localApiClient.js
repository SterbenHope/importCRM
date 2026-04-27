// Web-only API client — no Electron dependency

export function getWebAdminToken() {
  try { return localStorage.getItem('crm.adminToken') || '' } catch { return '' }
}

export function setWebAdminToken(token) {
  try { localStorage.setItem('crm.adminToken', token) } catch { /* ignore */ }
}

function resolveApiRuntime() {
  return { base: window.location.origin, adminToken: getWebAdminToken(), source: 'web' }
}

async function fetchJson(url, { method = 'GET', body, timeoutMs = 5000, headers } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      method,
      signal: controller.signal,
      headers,
      body: body ? JSON.stringify(body) : undefined
    })
    const data = await res.json().catch(() => ({}))
    return { ok: res.ok, status: res.status, data }
  } finally {
    clearTimeout(timer)
  }
}

function mapHttpErrorCode(status) {
  if (status === 404) return 'API_HTTP_NOT_FOUND'
  if (status === 501) return 'API_HTTP_NOT_IMPLEMENTED'
  if (status === 502) return 'API_HTTP_BAD_GATEWAY'
  if (status === 503) return 'API_HTTP_UNAVAILABLE'
  if (status === 504) return 'API_HTTP_GATEWAY_TIMEOUT'
  if (status >= 500) return 'API_HTTP_SERVER_ERROR'
  return 'API_HTTP_ERROR'
}

export async function callLocalApi(path, options = {}) {
  const runtime = resolveApiRuntime()

  try {
    const requestHeaders = { ...(options.headers || {}) }
    if (options.body && !requestHeaders['Content-Type']) {
      requestHeaders['Content-Type'] = 'application/json'
    }
    if (options.admin === true && runtime.adminToken) {
      requestHeaders['x-crm-admin-token'] = runtime.adminToken
      requestHeaders.Authorization = requestHeaders.Authorization || `Bearer ${runtime.adminToken}`
    }

    const { headers: _ignoredHeaders, ...requestOptions } = options
    const response = await fetchJson(`${runtime.base}${path}`, { ...requestOptions, headers: requestHeaders })

    if (response.ok) {
      return { ...response.data, _apiSource: runtime.source }
    }

    return {
      success: false,
      error: response.data?.error || `HTTP ${response.status}`,
      status: response.status,
      code: mapHttpErrorCode(response.status),
      _apiSource: runtime.source
    }
  } catch (err) {
    return {
      success: false,
      error: String(err.message || err),
      code: 'LOCAL_API_FETCH_FAILED',
      _apiSource: runtime.source
    }
  }
}

// Fallback is ignored — kept for call-site compatibility during migration
export async function callLocalApiOrFallback(path, options, _fallbackFn) {
  return callLocalApi(path, options)
}

export async function getRuntimeStatusApi() {
  return callLocalApi('/api/runtime/status', { admin: true })
}

export async function getNotificationsOutboxStatsApi() {
  return callLocalApi('/api/notifications/outbox/stats', { admin: true })
}

export async function listNotificationsOutboxApi(filters = {}) {
  const params = new URLSearchParams()
  Object.entries(filters || {}).forEach(([key, value]) => {
    if (value == null || value === '' || value === 'all') return
    params.set(key, String(value))
  })
  const qs = params.toString()
  return callLocalApi(`/api/notifications/outbox${qs ? `?${qs}` : ''}`, { admin: true })
}

export async function processNotificationsOutboxApi(payload = {}) {
  return callLocalApi('/api/notifications/outbox/process', {
    admin: true,
    method: 'POST',
    body: payload
  })
}

export async function retryNotificationsOutboxApi(payload = {}) {
  return callLocalApi('/api/notifications/outbox/retry', {
    admin: true,
    method: 'POST',
    body: payload
  })
}

export async function runCommerceAutoCancelApi(payload = {}) {
  return callLocalApi('/api/commerce/auto-cancel', {
    admin: true,
    method: 'POST',
    body: payload
  })
}

export async function getSuppliersApi() {
  return callLocalApi('/api/suppliers', { admin: true })
}

export async function listJobsApi(filters = {}) {
  const params = new URLSearchParams()
  Object.entries(filters || {}).forEach(([key, value]) => {
    if (value == null || value === '' || value === 'all') return
    params.set(key, String(value))
  })
  const qs = params.toString()
  return callLocalApi(`/api/jobs${qs ? `?${qs}` : ''}`, { admin: true })
}

export async function createSupplierApi(payload = {}) {
  return callLocalApi('/api/suppliers/add', {
    admin: true,
    method: 'POST',
    body: payload
  })
}

export async function updateSupplierApi(supplierId, payload = {}) {
  return callLocalApi(`/api/suppliers/${Number(supplierId)}/update`, {
    admin: true,
    method: 'POST',
    body: payload
  })
}

export async function deleteSupplierApi(supplierId) {
  return callLocalApi(`/api/suppliers/${Number(supplierId)}/delete`, {
    admin: true,
    method: 'POST',
    body: {}
  })
}

export async function replaceCatalogFromJobApi(jobId) {
  return callLocalApi('/api/catalog/replace-from-job', {
    admin: true,
    method: 'POST',
    body: { jobId }
  })
}

export async function getSettingsBatchApi(keys = []) {
  return callLocalApi('/api/settings/get', {
    admin: true,
    method: 'POST',
    body: { keys: Array.isArray(keys) ? keys : [] }
  })
}

export async function setSettingsBatchApi(values = {}) {
  return callLocalApi('/api/settings/set', {
    admin: true,
    method: 'POST',
    body: { values: values && typeof values === 'object' ? values : {} }
  })
}

export async function getCacheStatsApi(supplierId = null) {
  const params = new URLSearchParams()
  if (supplierId != null) params.set('supplierId', String(supplierId))
  const qs = params.toString()
  return callLocalApi(`/api/cache/stats${qs ? `?${qs}` : ''}`, { admin: true })
}

export async function clearCategoryCacheApi(supplierId = null) {
  return callLocalApi('/api/cache/clear', {
    admin: true,
    method: 'POST',
    body: supplierId == null ? {} : { supplierId }
  })
}

export async function clearMiscCacheApi(supplierId = null) {
  return callLocalApi('/api/cache/clear-misc', {
    admin: true,
    method: 'POST',
    body: supplierId == null ? {} : { supplierId }
  })
}

export async function listCatalogItemsAdminApi(filters = {}) {
  const params = new URLSearchParams()
  Object.entries(filters || {}).forEach(([key, value]) => {
    if (value == null || value === '' || value === 'all') return
    params.set(key, String(value))
  })
  const qs = params.toString()
  return callLocalApi(`/api/catalog/items${qs ? `?${qs}` : ''}`, { admin: true })
}

export async function updateCatalogItemStatusApi(itemId, status) {
  return callLocalApi(`/api/catalog/items/${Number(itemId)}/status`, {
    admin: true,
    method: 'POST',
    body: { status }
  })
}
