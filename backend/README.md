# PostgreSQL Backend

This backend is a standalone API service for CRM/Telegram/Mini App flows.

## Deployment model

- Run backend + PostgreSQL on server (24/7).
- Run Telegram bot worker on server (24/7).
- CRM desktop apps (Electron `.exe`) can be installed on multiple manager PCs.
- All CRM clients are synchronized when they use the same backend URL + admin token.

## Run

```bash
set DATABASE_URL=postgres://user:password@localhost:5432/crm_import
set API_ADMIN_TOKEN=your_admin_token
npm run backend:start
```

Telegram bot worker (optional, separate process):

```bash
set TELEGRAM_BOT_TOKEN=123456:ABCDEF
set BACKEND_API_BASE=http://127.0.0.1:8788
set TELEGRAM_MINIAPP_URL=https://your-domain/miniapp
npm run backend:bot
```

Optional:

- `PORT` (default `8788`)
- `HOST` (default `0.0.0.0`)
- `CORS_ORIGIN` (default `*`)
- `NOTIFICATIONS_ENABLED` (`true` by default)
- `NOTIFICATIONS_DRY_RUN` (`true` by default)
- `NOTIFICATIONS_BATCH_SIZE` (`20` by default)
- `NOTIFICATIONS_TICK_MS` (`10000` by default)
- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_MANAGER_CHAT_IDS` (comma-separated)
- `TELEGRAM_ADMIN_CHAT_IDS` (comma-separated)
- `TELEGRAM_WORK_CHAT_IDS` or `TELEGRAM_WORK_CHAT_ID`

## Main Endpoints

- `GET /health`
- `GET /api/suppliers`
- `POST /api/suppliers/add` (admin)
- `POST /api/suppliers/:id/update` (admin)
- `POST /api/suppliers/:id/delete` (admin)
- `GET /api/catalog`
- `POST /api/orders/reserve`
- `GET /api/customers/:telegramUserId/orders`
- `POST /api/customers/:telegramUserId/orders/:orderId/cancel`
- `POST /api/customers/:telegramUserId/orders/:orderId/payment-proof`
- `GET /api/realtime/stream` (SSE)
- `POST /api/admin/catalog/replace` (admin token required)
- `GET /api/customers` (admin)
- `GET /api/orders` (admin)
- `POST /api/orders/:id/confirm` (admin)
- `POST /api/orders/:id/cancel` (admin)
- `POST /api/orders/:id/confirm-payment` (admin)
- `POST /api/commerce/auto-cancel` (admin)
- `GET /api/notifications/outbox` (admin)
- `GET /api/notifications/outbox/stats` (admin)
- `POST /api/notifications/outbox/process` (admin)
- `POST /api/notifications/outbox/retry` (admin)

Admin token is accepted via:

- `x-crm-admin-token`
- `Authorization: Bearer <token>`
