const Anthropic = require('@anthropic-ai/sdk')
const crypto = require('crypto')
const { CATEGORY_NAMES } = require('./categories')

function normalizeProductName(name) {
  return name.trim().toUpperCase().replace(/\s+/g, ' ')
}

function hashProductName(name) {
  const normalized = normalizeProductName(name)
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex')
}

function buildPrompt(batch) {
  const productsList = batch.map((p, i) =>
    `${i + 1}. [#${p.rowNumber}] [${p.code}] ${p.name}`
  ).join('\n')

  return `Ты — эксперт по классификации товаров для российских импортных компаний.

Твоя задача: для КАЖДОГО товара из списка выбрать ровно ОДНУ категорию из списка ниже.
Используй ТОЛЬКО точные названия категорий (как в списке). Не добавляй новые категории.
Если сомневаешься — выбирай наиболее близкую категорию по назначению/функции товара.
Категория «Прочее» — ТОЛЬКО если товар действительно невозможно отнести ни к одной категории (цель <5%).

КАТЕГОРИИ (точные названия):
1. Стройматериалы — отделка, напольные покрытия, краски, крепёж/метизы, окна/двери, кровля, трубы, арматура, утеплители, гипсокартон, герметики, профили, замки/петли/ручки.
2. Электрика и освещение — провода, кабели, электромонтаж, выключатели, розетки, щитки, светильники, лампы, гирлянды.
3. Промышленное оборудование — станки, насосы, компрессоры, генераторы, сварочное/паяльное оборудование, узлы и комплектующие для оборудования.
4. Автозапчасти и автокомпоненты — фильтры, тормоза, подвеска, двигатели, электрооборудование авто, кузовные детали, рулевое управление, авто-лампы.
5. Посуда и кухонная утварь — кастрюли, сковороды, тарелки, столовые приборы, кухонные принадлежности, термосы, формы для выпечки.
6. Одежда, головные уборы, аксессуары — одежда, обувь, шапки, перчатки, шарфы, ремни, галантерея, сумки, рюкзаки, очки, бижутерия.
7. Текстиль и ткани — постельное бельё, полотенца, шторы, пледы, ковры, ткани в рулонах, нитки, пряжа, швейная фурнитура.
8. Упаковочные материалы и складское оборудование — пакеты, плёнка, коробки, скотч/стрейч, паллеты, стеллажи, тележки, контейнеры.
9. Детские товары и игрушки — игрушки, конструкторы, куклы, настольные игры, товары для детей, детская мебель.
10. Спортивные товары — тренажёры, спортинвентарь, велосипеды, самокаты, рыболовные снасти, туристическое снаряжение.
11. Электроника и гаджеты — наушники, колонки, камеры, мониторы, клавиатуры/мыши, power bank, зарядки, платы/контроллеры, роутеры, USB/HDMI-кабели.
12. Канцелярские товары — ручки, тетради, блокноты, краски для рисования, книги, раскраски, папки.
13. Бытовая техника — утюги, чайники, блендеры, пылесосы, фены, массажёры, весы, водонагреватели, обогреватели.
14. Инструменты — ручные и электроинструменты, измерительные приборы, абразивы, свёрла/оснастка.
15. Благоустройство и ландшафтный дизайн — садовый инвентарь, шланги, кашпо, горшки, опоры для растений, газонокосилки, искусственная трава.
16. Парфюмерия и косметика — кремы, шампуни, зубные пасты, мыло, парфюмерия, маникюр, декоративная косметика, средства гигиены.
17. Хозяйственные товары — уборка и бытовая химия, щётки, швабры, вёдра, органайзеры, зеркала, сантехника/смесители, клей/скотч/ленты, свечи/декор/освежители.
18. Металлоконструкции — профили, балки, решётки, заборы, ворота, ограждения, листовой металл.
19. Мебель и мебельная фурнитура — столы, стулья, шкафы, кровати, полки, мебельная фурнитура.
20. Зоотовары и товары для животных — корма, лежанки, клетки, аквариумы, ошейники, поводки, миски, игрушки, наполнители, ветеринарные препараты.
21. Сценическое оборудование и музыкальные инструменты — микрофоны, усилители, акустические системы, гитары, клавишные, ударные, световое оборудование, дым-машины, стойки, пульты, аудио-кабели.
22. Товары для интерьера и дизайна помещений — обои, декоративные панели, фотообои, картины, рамки, вазы, свечи, светодекор, настенные часы, статуэтки, декоративные подушки.
23. Прочее — всё, что действительно не подходит ни к одной категории выше.

ПРАВИЛА:
- Читай ПОЛНОЕ описание товара, а не только первое слово.
- Не пропускай ни один товар. Не объединяй позиции.
- Поле cat должно быть ТОЧНЫМ названием категории из списка выше.
- Если товар пограничный — выбери наиболее подходящую категорию, НЕ ставь «Прочее».
- Если в названии есть «для детей», «детский», «игрушка» → Детские товары и игрушки.
- Батарейки/аккумуляторы/зарядки/USB-кабели → Электроника и гаджеты.
- Кабели/провода/электромонтаж → Электрика и освещение.
- Замки/петли/ручки/крепёж/метизы → Стройматериалы.
- Клей/скотч/ленты → Хозяйственные товары.
- Корма/клетки/аквариумы/товары для животных → Зоотовары и товары для животных.
- Микрофоны/гитары/акустика/пульты/световое → Сценическое оборудование и музыкальные инструменты.
- Обои/картины/рамки/вазы/декор → Товары для интерьера и дизайна помещений.

ТОВАРЫ (${batch.length} шт.):
${productsList}

Ответь СТРОГО в JSON формате — массив:
[{"n": 1, "row": <номер_строки_после_символа_#>, "cat": "<название категории>"}]

Критично:
- row = именно номер после # в строке товара (например, для [#4] укажи row: 4).
- n = порядковый номер товара внутри текущего списка (1..${batch.length}).
- Не пропускай позиции. РОВНО ${batch.length} элементов в ответе.
- Только JSON, без markdown и пояснений. Сохраняй порядок как в списке.`
}

/**
 * Парсинг JSON-ответа от модели.
 * Находит первый '[' и последний ']', извлекает массив.
 * Это устойчиво к любым преамбулам, markdown-обёрткам и thinking-блокам.
 */
function parseClassificationResponse(text) {
  // Удалить <think>...</think> блоки (Qwen3 и другие модели с thinking)
  const stripped = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim()

  // Извлечь JSON-массив: от первого '[' до последнего ']'
  const start = stripped.indexOf('[')
  const end = stripped.lastIndexOf(']')

  if (start === -1 || end === -1 || end <= start) {
    const preview = stripped.slice(0, 300)
    throw new Error(`Ответ не содержит JSON-массива. Ответ: ${preview}`)
  }

  const jsonStr = stripped.slice(start, end + 1)

  let parsed
  try {
    parsed = JSON.parse(jsonStr)
  } catch (parseErr) {
    const preview = jsonStr.slice(0, 200) + (jsonStr.length > 200 ? '...' : '')
    throw new Error(`JSON parse error: ${parseErr.message}. Начало: ${preview}`)
  }

  if (!Array.isArray(parsed)) {
    throw new Error('Ответ модели не является массивом')
  }

  return parsed.map(item => {
    let category = item.cat || item.category || 'Прочее'
    if (!CATEGORY_NAMES.includes(category)) {
      const found = CATEGORY_NAMES.find(c =>
        c.toLowerCase().includes(category.toLowerCase()) ||
        category.toLowerCase().includes(c.toLowerCase())
      )
      category = found || 'Прочее'
    }
    const row = item.row ?? item.rowNumber ?? item.r
    const n = item.n ?? item.index ?? item.idx
    return { n, row, cat: category }
  })
}

/**
 * Классификация через Ollama (локальная модель)
 */
async function classifyBatchOllama(batch, ollamaUrl, modelName) {
  const promptText = buildPrompt(batch)
  const url = `${ollamaUrl.replace(/\/$/, '')}/api/chat`

  // Qwen3: отключаем chain-of-thought двумя способами для совместимости со всеми версиями Ollama:
  // 1. /no_think префикс в сообщении — работает во всех версиях Ollama
  // 2. think: false в теле запроса — работает в новых версиях Ollama (0.6+)
  const isQwen3 = modelName.startsWith('qwen3')
  const userContent = isQwen3 ? `/no_think\n\n${promptText}` : promptText

  const requestBody = {
    model: modelName,
    messages: [{ role: 'user', content: userContent }],
    stream: false,
    options: { temperature: 0 }
  }
  if (isQwen3) requestBody.think = false

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody),
    signal: AbortSignal.timeout(600000) // 10 минут на локальную модель
  })

  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`Ollama HTTP ${res.status}: ${body.slice(0, 300)}`)
  }

  const data = await res.json()
  const content = data.message?.content || ''
  if (!content) throw new Error('Ollama вернул пустой ответ')

  return parseClassificationResponse(content)
}

/**
 * Классификация через Claude API
 */
async function classifyBatchClaude(apiKey, batch, model) {
  // timeout 300s — запас для больших батчей; SDK-дефолт 10мин, мы ставим 5мин
  const client = new Anthropic({ apiKey, timeout: 300000 })
  const prompt = buildPrompt(batch)
  const estimatedTokens = Math.max(4096, batch.length * 50 + 512)
  const maxTokens = Math.min(estimatedTokens, 16384)

  const response = await client.messages.create({
    model,
    max_tokens: maxTokens,
    messages: [{ role: 'user', content: prompt }]
  })

  if (response.stop_reason === 'max_tokens') {
    throw new Error('Ответ API обрезан (max_tokens). Уменьшите размер пакета.')
  }

  const text = response.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')

  return parseClassificationResponse(text)
}

/**
 * Единая точка входа — роутит на Claude или Ollama по префиксу модели
 *
 * @param {string} apiKey        — Anthropic API key (не нужен для Ollama)
 * @param {Array}  batch         — [{rowNumber, name, code, ...}]
 * @param {string} model         — 'claude-haiku-4-5-20251001' или 'ollama:qwen2.5:7b'
 * @param {string} ollamaUrl     — базовый URL Ollama, напр. 'http://localhost:11434'
 */
async function classifyBatch(apiKey, batch, model = 'claude-haiku-4-5-20251001', ollamaUrl = null) {
  if (ollamaUrl && model.startsWith('ollama:')) {
    const modelName = model.slice('ollama:'.length)
    return classifyBatchOllama(batch, ollamaUrl, modelName)
  }
  return classifyBatchClaude(apiKey, batch, model)
}

module.exports = { classifyBatch, hashProductName, normalizeProductName, buildPrompt }
