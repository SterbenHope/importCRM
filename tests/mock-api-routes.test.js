const test = require('node:test')
const assert = require('node:assert/strict')

const { normalizePath, matchRoute, isAdminRouteHandler } = require('../electron/services/mockApiServer')

test('normalizePath trims trailing slashes', () => {
  assert.equal(normalizePath('/'), '/')
  assert.equal(normalizePath('/api/orders/'), '/api/orders')
  assert.equal(normalizePath('/api/orders///'), '/api/orders')
  assert.equal(normalizePath(''), '/')
})

test('matchRoute resolves new admin/runtime endpoints', () => {
  assert.equal(matchRoute('GET', '/api/runtime/status')?.handler, 'runtimeStatus')
  assert.equal(matchRoute('GET', '/api/jobs')?.handler, 'jobsList')
  assert.equal(matchRoute('GET', '/api/miniapp/bootstrap')?.handler, 'miniAppBootstrap')
  assert.equal(matchRoute('POST', '/api/settings/get')?.handler, 'settingsGet')
  assert.equal(matchRoute('POST', '/api/settings/set')?.handler, 'settingsSet')
  assert.equal(matchRoute('GET', '/api/cache/stats')?.handler, 'cacheStats')
  assert.equal(matchRoute('POST', '/api/cache/clear')?.handler, 'cacheClear')
  assert.equal(matchRoute('POST', '/api/cache/clear-misc')?.handler, 'cacheClearMisc')
  assert.equal(matchRoute('GET', '/api/customers')?.handler, 'customersList')
  assert.equal(matchRoute('GET', '/api/notifications/outbox/stats')?.handler, 'notificationsStats')
  assert.equal(matchRoute('GET', '/api/notifications/outbox')?.handler, 'notificationsList')
  assert.equal(matchRoute('POST', '/api/notifications/outbox/process')?.handler, 'notificationsProcess')
  assert.equal(matchRoute('POST', '/api/notifications/outbox/retry')?.handler, 'notificationsRetry')
  assert.equal(matchRoute('POST', '/api/commerce/auto-cancel')?.handler, 'commerceAutoCancel')
  assert.equal(matchRoute('POST', '/api/catalog/replace-from-job')?.handler, 'catalogReplaceFromJob')
  assert.equal(matchRoute('POST', '/api/suppliers/add')?.handler, 'supplierCreate')
})

test('matchRoute resolves dynamic order and customer routes', () => {
  const miniApp = matchRoute('GET', '/miniapp')
  assert.equal(miniApp?.handler, 'miniAppStatic')
  assert.deepEqual(miniApp?.pathParams, { assetPath: 'index.html' })

  const miniAppJs = matchRoute('GET', '/miniapp/app.js')
  assert.equal(miniAppJs?.handler, 'miniAppStatic')
  assert.deepEqual(miniAppJs?.pathParams, { assetPath: 'app.js' })

  const customer = matchRoute('GET', '/api/customers/12345')
  assert.equal(customer?.handler, 'customerGet')
  assert.deepEqual(customer?.pathParams, { telegramUserId: '12345' })

  const customerOrders = matchRoute('GET', '/api/customers/12345/orders')
  assert.equal(customerOrders?.handler, 'customerOrdersList')
  assert.deepEqual(customerOrders?.pathParams, { telegramUserId: '12345' })

  const customerOrder = matchRoute('GET', '/api/customers/12345/orders/77')
  assert.equal(customerOrder?.handler, 'customerOrderGet')
  assert.deepEqual(customerOrder?.pathParams, { telegramUserId: '12345', orderId: '77' })

  const customerOrderCancel = matchRoute('POST', '/api/customers/12345/orders/77/cancel')
  assert.equal(customerOrderCancel?.handler, 'customerOrderCancel')
  assert.deepEqual(customerOrderCancel?.pathParams, { telegramUserId: '12345', orderId: '77' })

  const customerOrderPaymentProof = matchRoute('POST', '/api/customers/12345/orders/77/payment-proof')
  assert.equal(customerOrderPaymentProof?.handler, 'customerOrderPaymentProof')
  assert.deepEqual(customerOrderPaymentProof?.pathParams, { telegramUserId: '12345', orderId: '77' })

  const order = matchRoute('GET', '/api/orders/77')
  assert.equal(order?.handler, 'orderGet')
  assert.deepEqual(order?.pathParams, { orderId: '77' })

  const cancel = matchRoute('POST', '/api/orders/77/cancel')
  assert.equal(cancel?.handler, 'orderCancel')
  assert.deepEqual(cancel?.pathParams, { orderId: '77' })

  const supplierUpdate = matchRoute('POST', '/api/suppliers/7/update')
  assert.equal(supplierUpdate?.handler, 'supplierUpdate')
  assert.deepEqual(supplierUpdate?.pathParams, { supplierId: '7' })

  const supplierDelete = matchRoute('POST', '/api/suppliers/7/delete')
  assert.equal(supplierDelete?.handler, 'supplierDelete')
  assert.deepEqual(supplierDelete?.pathParams, { supplierId: '7' })
})

test('matchRoute returns null for unknown routes', () => {
  assert.equal(matchRoute('PATCH', '/api/orders/1'), null)
  assert.equal(matchRoute('GET', '/api/unknown'), null)
})

test('isAdminRouteHandler marks protected handlers', () => {
  assert.equal(isAdminRouteHandler('runtimeStatus'), true)
  assert.equal(isAdminRouteHandler('notificationsProcess'), true)
  assert.equal(isAdminRouteHandler('ordersList'), true)
  assert.equal(isAdminRouteHandler('jobsList'), true)
  assert.equal(isAdminRouteHandler('catalogReplaceFromJob'), true)
  assert.equal(isAdminRouteHandler('supplierCreate'), true)
  assert.equal(isAdminRouteHandler('settingsGet'), true)
  assert.equal(isAdminRouteHandler('settingsSet'), true)
  assert.equal(isAdminRouteHandler('cacheStats'), true)
  assert.equal(isAdminRouteHandler('cacheClear'), true)
  assert.equal(isAdminRouteHandler('cacheClearMisc'), true)
  assert.equal(isAdminRouteHandler('customersList'), true)
  assert.equal(isAdminRouteHandler('miniAppBootstrap'), false)
  assert.equal(isAdminRouteHandler('miniAppStatic'), false)
  assert.equal(isAdminRouteHandler('customerOrdersList'), false)
  assert.equal(isAdminRouteHandler('catalog'), false)
  assert.equal(isAdminRouteHandler('orderReserve'), false)
})
