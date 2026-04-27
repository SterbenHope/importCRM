'use strict'
/**
 * backend/start.js — единая точка запуска всего бэкенда
 *
 * Запускает параллельно:
 *   1. server.js        — HTTP API + Mini App + PostgreSQL + notification outbox worker
 *   2. telegramBotWorker.js — Telegram long-polling бот
 *
 * Использование:
 *   node backend/start.js
 *
 * Все настройки берутся из backend/.env
 */

const { spawn } = require('child_process')
const path = require('path')

const ROOT = __dirname

// Цвета для вывода в консоль
const RESET  = '\x1b[0m'
const CYAN   = '\x1b[36m'
const YELLOW = '\x1b[33m'
const RED    = '\x1b[31m'
const GREEN  = '\x1b[32m'
const DIM    = '\x1b[2m'

function timestamp() {
  return new Date().toTimeString().slice(0, 8)
}

function prefixStream(stream, label, color) {
  stream.setEncoding('utf8')
  stream.on('data', (chunk) => {
    const lines = chunk.replace(/\n$/, '').split('\n')
    for (const line of lines) {
      if (line.trim()) {
        process.stdout.write(`${DIM}[${timestamp()}]${RESET} ${color}[${label}]${RESET} ${line}\n`)
      }
    }
  })
}

function startProcess(name, scriptFile, color) {
  const proc = spawn('node', [scriptFile], {
    cwd: ROOT,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe']
  })

  prefixStream(proc.stdout, name, color)
  prefixStream(proc.stderr, name, RED)

  proc.on('error', (err) => {
    console.error(`${RED}[${name}] Failed to start: ${err.message}${RESET}`)
  })

  proc.on('exit', (code, signal) => {
    if (signal) {
      console.log(`${DIM}[${timestamp()}]${RESET} ${color}[${name}]${RESET} stopped (signal: ${signal})`)
    } else if (code !== 0) {
      console.error(`${RED}[${name}] exited with code ${code}${RESET}`)
    } else {
      console.log(`${DIM}[${timestamp()}]${RESET} ${color}[${name}]${RESET} exited cleanly`)
    }
  })

  return proc
}

console.log(`${GREEN}==========================================`)
console.log(` CRM Backend — запуск всех компонентов`)
console.log(`==========================================${RESET}`)
console.log(`${DIM}  server.js        → API + MiniApp + уведомления`)
console.log(`  telegramBotWorker → Telegram long-polling бот${RESET}`)
console.log()

// Сначала загружаем .env чтобы оба процесса видели переменные
require('dotenv').config({ path: path.join(ROOT, '.env') })

const serverProc = startProcess('server', path.join(ROOT, 'server.js'), CYAN)
const botProc    = startProcess('tg-bot', path.join(ROOT, 'telegramBotWorker.js'), YELLOW)

const processes = [serverProc, botProc]

// Graceful shutdown: при Ctrl+C останавливаем оба процесса
function shutdown(signal) {
  console.log(`\n${DIM}[${timestamp()}]${RESET} ${RED}[start]${RESET} Получен ${signal}, останавливаю процессы...`)
  for (const proc of processes) {
    if (!proc.killed) {
      proc.kill('SIGTERM')
    }
  }
  // Если не закрылись за 5 сек — SIGKILL
  setTimeout(() => {
    for (const proc of processes) {
      if (!proc.killed) {
        proc.kill('SIGKILL')
      }
    }
    process.exit(0)
  }, 5000).unref()
}

process.on('SIGINT',  () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))

// Завершаем родителя когда оба дочерних процесса закрылись
let exitedCount = 0
for (const proc of processes) {
  proc.on('exit', () => {
    exitedCount++
    if (exitedCount === processes.length) {
      console.log(`${DIM}[${timestamp()}]${RESET} ${GREEN}[start]${RESET} Все процессы остановлены`)
      process.exit(0)
    }
  })
}
