# Headless API SillyTavern

Документ составлен по исходному коду репозитория (источник истины — код, не устаревшие фрагменты документации).

---

## 1. Назначение

Headless API — набор REST-эндпоинтов под префиксом `/api/headless`, позволяющий работать с персонажами и чатами SillyTavern **без веб-интерфейса**: читать карточки персонажей, создавать и загружать чаты, добавлять сообщения пользователя, собирать упрощённый промпт и вызывать внешний LLM-провайдер в формате OpenAI-compatible.

Маршруты зарегистрированы в `setupPrivateEndpoints()` (`src/server-startup.js`) как `app.use('/api/headless', headlessRouter)` и проходят через те же middleware сессии и авторизации, что и остальные приватные `/api/*` маршруты.

Хранение чатов делегируется абстракции `ChatStore` (`getChatStore()`), а не прямой записи в файлы из обработчиков. Формат данных совместим с JSONL-чатами UI SillyTavern, поэтому чаты, созданные через API, видны в интерфейсе и наоборот.

Генерация ответов **не** использует полный клиентский PromptManager UI; применяется упрощённый серверный сборщик `buildSimpleHeadlessPrompt()` (`src/endpoints/headless/prompt.js`, режим `simple-headless-v1`).

---

## 2. Общий сценарий работы

Ниже — полный поток с учётом **реально существующих** возможностей.

### 1. Создание или открытие чата

**Создание:** `POST /api/headless/characters/:characterId/chats` с опциональным `title`. Сервер создаёт чат через `createHeadlessCharacterChat()` → `getChatStore().createChat()`, при наличии `first_mes` у персонажа добавляет первое сообщение ассистента. Возвращается внешний `chatId` (base64url JSON `{ characterId, chatFile }`).

**Открытие существующего:** `GET /api/headless/characters/:characterId/chats` — список чатов; `GET /api/headless/chats/:chatId` — полная загрузка.

Отдельного эндпоинта «открыть чат без загрузки» нет: идентификатор берётся из списка или из ответа создания.

### 2. Отправка пользовательского сообщения

`POST /api/headless/chats/:chatId/messages` с телом `{ "message": "..." }` — только сохранение, без LLM.

Альтернатива: передать `message` в `POST .../generate` или `POST .../generate-stream` — сообщение сохранится как часть генерации.

### 3. Запуск генерации ответа

- **Без сохранения:** `POST /api/headless/chats/:chatId/generate-dry-run` — вызов LLM, чат на диске не меняется.
- **С сохранением (синхронно):** `POST /api/headless/chats/:chatId/generate`.
- **С сохранением (поток):** `POST /api/headless/chats/:chatId/generate-stream` (SSE).

Перед вызовом LLM строится промпт `buildSimpleHeadlessPrompt()`. Провайдер — OpenAI-compatible `POST {baseUrl}/chat/completions` (`src/endpoints/headless/generation.js`).

Для отладки промпта без LLM: `POST /api/headless/chats/:chatId/debug-prompt`.

### 4. Сохранение ответа

При `generate` и `generate-stream` ассистентское сообщение записывается через `appendHeadlessAssistantMessageUnlocked()` → `getChatStore().appendMessages()` **после** успешного ответа провайдера.

При `generate-dry-run` и `debug-prompt` ничего не сохраняется.

При обрыве SSE-потока частичный ответ ассистента **не** сохраняется.

### 5. Чтение истории

`GET /api/headless/chats/:chatId` — заголовок (`metadata`) и нормализованные `messages` с полем `raw` (исходный объект JSONL).

### 6. Переименование и удаление чата

**Не реализовано** в `/api/headless/*`. В headless-роутере нет обработчиков rename/delete.

Переименование и удаление доступны только через legacy UI API (`POST /api/chats/rename`, `POST /api/chats/delete` в `src/endpoints/chats.js`), которые **не** входят в headless API.

---

## 3. Эндпоинты

Всего **12** маршрутов. Базовый URL по умолчанию: `http://127.0.0.1:8000`.

Общие правила ошибок хранилища (через `respondHeadlessStorageFailure()` / `headlessStorageHttpStatus()`):

| HTTP-код | Условие |
|----------|---------|
| 400 | `ChatValidationError`, невалидные id/параметры |
| 404 | `ChatNotFoundError`, отсутствующий персонаж/чат |
| 409 | `ChatAlreadyExistsError`, `ChatConflictError`, `ChatDuplicateRequestError` |
| 503 | `ChatStorageUnavailableError` |
| 500 | прочие необработанные ошибки хранилища |

Формат ошибки JSON: `{ "ok": false, "error": "<текст>" }`.

---

### `GET /api/headless/health`

**Назначение:** проверка доступности headless-режима.

**Файл:** `src/endpoints/headless/index.js` — обработчик `router.get('/health', ...)`.

**Параметры запроса:** нет.

**Тело запроса:** нет.

**Успешный ответ:** `200`, `Content-Type: application/json`

```json
{
  "ok": true,
  "mode": "headless"
}
```

**HTTP-коды:** `200`.

**Ошибки:** не обрабатываются явно (всегда успех).

**Пример curl:**

```bash
curl -s http://127.0.0.1:8000/api/headless/health
```

**Примечание:** в `HEADLESS.md` указано поле `version` из `package.json` — в коде (`index.js:48-49`) оно **отсутствует**.

---

### `GET /api/headless/provider/status`

**Назначение:** статус конфигурации провайдера LLM из переменных окружения `HEADLESS_PROVIDER_*` без сетевых вызовов.

**Файл:** `src/endpoints/headless/index.js`; логика — `getHeadlessProviderStatusFromEnv()` в `src/endpoints/headless/generation.js`.

**Параметры запроса:** нет.

**Успешный ответ (настроено):** `200`

```json
{
  "ok": true,
  "configured": true,
  "provider": {
    "type": "openai-compatible",
    "baseUrl": "http://127.0.0.1:1234/v1",
    "model": "local-model",
    "hasApiKey": false
  }
}
```

**Успешный ответ (не настроено):** `200`

```json
{
  "ok": true,
  "configured": false,
  "provider": null,
  "missing": ["HEADLESS_PROVIDER_BASE_URL", "HEADLESS_PROVIDER_MODEL"]
}
```

**HTTP-коды:** `200`, `500` (`{ "ok": false, "error": "Failed to read provider status" }`).

**Пример curl:**

```bash
curl -s http://127.0.0.1:8000/api/headless/provider/status
```

---

### `GET /api/headless/characters`

**Назначение:** список персонажей текущего пользователя (PNG в каталоге `directories.characters`).

**Файл:** `src/endpoints/headless/index.js` → `listHeadlessCharacters()` в `src/endpoints/headless/characters.js`.

**Успешный ответ:** `200`

```json
{
  "ok": true,
  "characters": [
    {
      "id": "Seraphina.png",
      "name": "Seraphina",
      "avatar": "Seraphina.png",
      "description": "",
      "personality": "",
      "scenario": "",
      "first_mes": "",
      "mes_example": "",
      "tags": []
    }
  ]
}
```

**HTTP-коды:** `200`, `500` (`Failed to list characters`).

**Пример curl:**

```bash
curl -s http://127.0.0.1:8000/api/headless/characters
```

---

### `GET /api/headless/characters/:characterId`

**Назначение:** одна нормализованная карточка персонажа по имени PNG-файла.

**Файл:** `src/endpoints/headless/index.js` → `assertSafeCharacterId()`, `getHeadlessCharacter()`.

**Параметры пути:**

| Поле | Тип | Обязательное | Описание |
|------|-----|:------------:|----------|
| `characterId` | string | да | Имя файла аватара, должно заканчиваться на `.png`; допускается URL-encoding |

**Успешный ответ:** `200` — `{ "ok": true, "character": { ... } }` (та же структура, что элемент `characters[]` выше).

**HTTP-коды:** `200`, `400` (`Invalid character id`), `404` (`Character not found`), `500`.

**Пример curl:**

```bash
curl -s 'http://127.0.0.1:8000/api/headless/characters/Seraphina.png'
```

---

### `GET /api/headless/characters/:characterId/chats`

**Назначение:** список чатов персонажа (read-only).

**Файл:** `src/endpoints/headless/index.js` → `listHeadlessCharacterChats()` в `src/endpoints/headless/chats.js`.

**Параметры пути:**

| Поле | Тип | Обязательное | Описание |
|------|-----|:------------:|----------|
| `characterId` | string | да | PNG-имя персонажа |

**Успешный ответ:** `200`

```json
{
  "ok": true,
  "characterId": "Seraphina.png",
  "chats": [
    {
      "id": "eyJjaGFyYWN0ZXJJZCI6...",
      "fileName": "Seraphina - 2026-05-20@19h59m05s790ms.jsonl",
      "title": "Seraphina - 2026-05-20@19h59m05s790ms",
      "messageCount": 12,
      "lastModified": "2026-05-20T19:59:05.790Z"
    }
  ]
}
```

Сортировка: по `lastModified` убыванию. Пустая папка чатов при существующем персонаже → `chats: []`.

**HTTP-коды:** `200`, `400`, `404`, `500` (`Failed to list chats`).

**Пример curl:**

```bash
curl -s 'http://127.0.0.1:8000/api/headless/characters/Seraphina.png/chats'
```

---

### `POST /api/headless/characters/:characterId/chats`

**Назначение:** создание нового чата для персонажа.

**Файл:** `src/endpoints/headless/index.js` → `createHeadlessCharacterChat()` (с блокировкой `withHeadlessLock` на уровне персонажа).

**Параметры пути:**

| Поле | Тип | Обязательное | Описание |
|------|-----|:------------:|----------|
| `characterId` | string | да | PNG-имя персонажа |

**Тело запроса (JSON):**

| Поле | Тип | Обязательное | Описание |
|------|-----|:------------:|----------|
| `title` | string | нет | Префикс имени файла чата; если пусто — имя персонажа или basename PNG |

**Формат тела:**

```json
{
  "title": "Headless test"
}
```

Имя файла: `{title} - {humanizedDateTime()}.jsonl` с дедупликацией через `getUniqueChatBasename()`.

**Успешный ответ:** `201`

```json
{
  "ok": true,
  "chat": {
    "id": "eyJjaGFyYWN0ZXJJZCI6...",
    "characterId": "Seraphina.png",
    "fileName": "Headless test - 2026-05-25@15h00m00s000ms.jsonl",
    "title": "Headless test - 2026-05-25@15h00m00s000ms",
    "metadata": {
      "chat_metadata": { "integrity": "...", "tainted": true },
      "user_name": "unused",
      "character_name": "unused"
    },
    "messages": []
  }
}
```

**HTTP-коды:** `201`, `400`, `404`, `409`, `500` (`Failed to create chat`).

**Требует CSRF** для POST (если не `start:no-csrf`).

**Пример curl:**

```bash
curl -s -X POST 'http://127.0.0.1:8000/api/headless/characters/Seraphina.png/chats' \
  -H 'Content-Type: application/json' \
  -d '{"title":"Headless test"}'
```

---

### `GET /api/headless/chats/:chatId`

**Назначение:** загрузка одного чата по внешнему `chatId`.

**Файл:** `src/endpoints/headless/index.js` → `loadHeadlessChat()`.

**Параметры пути:**

| Поле | Тип | Обязательное | Описание |
|------|-----|:------------:|----------|
| `chatId` | string | да | base64url(JSON `{ characterId, chatFile }`), может быть URL-encoded |

**Успешный ответ:** `200` — `{ "ok": true, "chat": { ... } }`.

**HTTP-коды:** `200`, `400` (`Invalid chat id`), `404`, `500` (`Failed to load chat`).

**Пример curl:**

```bash
curl -s "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}"
```

---

### `POST /api/headless/chats/:chatId/messages`

**Назначение:** добавить сообщение пользователя без вызова LLM.

**Файл:** `src/endpoints/headless/index.js` → `appendHeadlessUserMessage()` (с `withHeadlessLock`).

**Параметры пути:**

| Поле | Тип | Обязательное | Описание |
|------|-----|:------------:|----------|
| `chatId` | string | да | Внешний id чата |

**Тело запроса:**

| Поле | Тип | Обязательное | Описание |
|------|-----|:------------:|----------|
| `message` | string | да | Непустая после `.trim()`; в файл пишется исходная строка без обрезки |

**Успешный ответ:** `200`

```json
{
  "ok": true,
  "message": {
    "role": "user",
    "name": "User",
    "content": "Yes, I can follow orders.",
    "sendDate": "2026-05-25T15:30:00.000Z"
  },
  "chat": { }
}
```

Поле `message` в ответе **без** `raw`; в `chat.messages` поле `raw` присутствует.

**HTTP-коды:** `200`, `400`, `404`, `500` (`Failed to append message`).

**Пример curl:**

```bash
curl -s -X POST "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}/messages" \
  -H 'Content-Type: application/json' \
  -d '{"message":"Yes, I can follow orders."}'
```

---

### `POST /api/headless/chats/:chatId/debug-prompt`

**Назначение:** построить промпт `simple-headless-v1` без LLM и без записи на диск.

**Файл:** `src/endpoints/headless/index.js` → `loadHeadlessChat()`, `buildSimpleHeadlessPrompt()`.

**Тело запроса:**

| Поле | Тип | Обязательное | Описание |
|------|-----|:------------:|----------|
| `message` | string | нет | Если непустое — добавляется в промпт как несохранённый user-turn |

**Успешный ответ:** `200` — `{ "ok": true, "prompt": { "mode", "messages" }, "debug": { ... } }`.

**HTTP-коды:** `200`, `400`, `404`, `500` (`Failed to build prompt`).

**Пример curl:**

```bash
curl -s -X POST "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}/debug-prompt" \
  -H 'Content-Type: application/json' \
  -d '{"message":"Test"}'
```

---

### `POST /api/headless/chats/:chatId/generate-dry-run`

**Назначение:** вызов LLM без сохранения сообщений.

**Файл:** `src/endpoints/headless/index.js` → `resolveHeadlessProvider()`, `generateOpenAICompatibleChatCompletion()`.

**Тело запроса:**

| Поле | Тип | Обязательное | Описание |
|------|-----|:------------:|----------|
| `message` | string | нет | Несохранённый user-turn в промпте |
| `provider` | object | нет* | OpenAI-compatible провайдер; *обязателен, если нет env `HEADLESS_PROVIDER_*` |
| `provider.type` | string | да** | Должен быть `"openai-compatible"` |
| `provider.baseUrl` | string | да** | Корень API (http/https) |
| `provider.model` | string | да** | Id модели |
| `provider.apiKey` | string | нет | Bearer-токен; не возвращается в ответе |
| `settings` | object | нет | `temperature`, `top_p`, `max_tokens` |

**Успешный ответ:** `200` — `ok`, `reply`, `prompt`, `settings`, `provider`, `debug`.

**HTTP-коды:** `200`, `400`, `404`, `502` (`LLM provider request failed`), `500`.

**Пример curl:**

```bash
curl -s -X POST "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}/generate-dry-run" \
  -H 'Content-Type: application/json' \
  -d '{"message":"What is my next order?","settings":{"temperature":0.9,"top_p":0.9,"max_tokens":512}}'
```

---

### `POST /api/headless/chats/:chatId/generate`

**Назначение:** полный цикл: опционально сохранить user-сообщение → LLM → сохранить ответ ассистента.

**Файл:** `src/endpoints/headless/index.js` (блокировка `withHeadlessLock(getChatLockKey(chatId))`).

**Тело запроса:** как у `generate-dry-run`, плюс семантика `message`:

| Поле | Тип | Обязательное | Описание |
|------|-----|:------------:|----------|
| `message` | string | нет | Если ключ **присутствует** в JSON (`Object.hasOwn`) — должен быть непустым после trim и будет сохранён; если ключ отсутствует — генерация по текущей истории |

**Успешный ответ:** `200`

```json
{
  "ok": true,
  "userMessage": null,
  "assistantMessage": { "role": "assistant", "name": "...", "content": "...", "sendDate": "..." },
  "chat": { },
  "provider": { "type": "openai-compatible", "baseUrl": "...", "model": "..." },
  "settings": { "temperature": 0.9, "top_p": 0.9, "max_tokens": 512 },
  "debug": {
    "saved": true,
    "stream": false,
    "promptMode": "simple-headless-v1",
    "limitations": [ ]
  }
}
```

**HTTP-коды:** `200`, `400`, `404`, `502`, `500` (`Generation failed`).

**Пример curl:**

```bash
curl -s -X POST "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}/generate" \
  -H 'Content-Type: application/json' \
  -d '{"message":"What is my next order?","settings":{"max_tokens":512}}'
```

---

### `POST /api/headless/chats/:chatId/generate-stream`

**Назначение:** потоковая генерация через SSE с сохранением ассистента после завершения потока.

**Файл:** `src/endpoints/headless/index.js`; SSE — `src/endpoints/headless/sse.js`.

**Тело запроса:** как у `generate`.

**Успешный ответ:** `200`, `Content-Type: text/event-stream`

| Событие SSE | Данные |
|-------------|--------|
| `meta` | `{"ok":true,"stream":true,"saved":false}` |
| `token` | `{"content":"<delta>"}` |
| `done` | `{"ok":true,"saved":true,"assistantMessage":{...},"chat":{...}}` |
| `error` | `{"ok":false,"error":"..."}` |

До начала SSE возможны JSON-ошибки с кодами `400`/`404`/`500`. После начала потока ошибки провайдера — событие `error`.

**Пример curl:**

```bash
curl -N -X POST "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}/generate-stream" \
  -H 'Content-Type: application/json' \
  -d '{"message":"Hello"}'
```

---

## 4. Модели данных

### Внешний идентификатор чата (`chatId`)

Кодируется функциями `encodeChatId()` / `decodeChatId()` (`src/endpoints/headless/chats.js`):

```json
{ "characterId": "Seraphina.png", "chatFile": "Title - 2026-05-25@15h00m00s000ms.jsonl" }
```

→ base64url (допускается URL-encoding в пути).

### Объект `chat` в ответах API

| Поле | Тип | Описание |
|------|-----|----------|
| `id` | string | Внешний `chatId` |
| `characterId` | string | PNG-имя персонажа |
| `fileName` | string | Имя `.jsonl` файла (логическое, не абсолютный путь) |
| `title` | string | Basename файла без `.jsonl` |
| `metadata` | object | JSONL line 0: `chat_metadata`, `user_name`, `character_name` |
| `messages` | array | Нормализованные сообщения |

Функция сборки: `snapshotToHeadlessChat()`.

### Сообщение (нормализованное)

| Поле | Тип | Описание |
|------|-----|----------|
| `role` | string | `user` \| `assistant` \| `system` (из `is_user` / `is_system`) |
| `name` | string | Имя говорящего |
| `content` | string | Текст из поля `mes` |
| `sendDate` | string \| number | `send_date` или `sendDate` из raw |
| `raw` | object | Полный объект JSONL (в ответах `append`/`generate` для одного сообщения `raw` удаляется) |

Сохранение user: `buildHeadlessUserMessage()`. Сохранение assistant: `buildHeadlessAssistantMessage()` (поля `gen_started`, `gen_finished`, `swipes`, `extra.api`, `extra.model`).

### Snapshot (`ChatSnapshot`)

Внутренний тип `ChatStore` (`src/chat-storage/chat-store.js`):

| Поле | Тип | Описание |
|------|-----|----------|
| `header` | object | Метаданные чата (line 0) |
| `messages` | object[] | Сообщения |
| `integrityToken` | string | UUID из `chat_metadata.integrity` |
| `version` | string \| number \| null | Версия бэкенда; для JSONL всегда `null` |

**Headless API не экспонирует `version` и `integrityToken`** в HTTP-ответах.

### Owner / user

- `handle` берётся из `req.user.profile.handle` или `DEFAULT_USER.handle` (`default-user`) — `src/constants.js`.
- Каталоги данных: `req.user.directories` (`chats`, `characters`, …).
- Логическая ссылка в хранилище: `ChatRef` — `{ handle, scope: 'character', scopeId, chatId }` через `buildHeadlessCharacterChatRef()` (`src/endpoints/headless/chat-refs.js`).

### Metadata (заголовок чата)

При создании: `buildHeadlessChatHeader()` — `chat_metadata.integrity` (UUID), `tainted: true`, `user_name`/`character_name`: `"unused"`.

### Timestamps

- `send_date` в ISO при записи сообщений.
- `lastModified` в списке чатов — из `last_mes` записи листинга.
- `gen_started` / `gen_finished` на сообщениях ассистента при генерации.

### Optimistic locking и `version`

На уровне `ChatStore` поле `version` поддерживается бэкендами с `optimisticConcurrency: true` (MongoDB). Параметр записи `expectedVersion` в `ChatWriteOptions` позволяет отклонять конфликтующие записи (`ChatConflictError` → HTTP 409).

**Headless API всегда вызывает `appendMessages` / `createChat` с `force: true`** и **не передаёт `expectedVersion`**, поэтому optimistic locking **не используется** на уровне HTTP-клиента headless. Для JSONL `version` всегда `null`, блокировки — только in-process (`withHeadlessLock`).

---

## 5. Хранение данных

### Поддерживаемые адаптеры

| Драйвер | Статус runtime | Модуль |
|---------|----------------|--------|
| `jsonl` | **активен по умолчанию** | `src/chat-storage/providers/jsonl-chat-store.js` |
| `mongo` | активируется при `chatStorage.driver: mongo` | `src/chat-storage/providers/mongo-chat-store.js` |
| `postgres` | **отложен** (`POSTGRES_RUNTIME_ACTIVATION_ENABLED = false` в `src/chat-storage/index.js`) | `src/chat-storage/providers/postgres-chat-store.js` |

### Выбор MongoDB или PostgreSQL

Конфигурация: `chatStorage.driver` (или legacy `chatStorage.primary`) в `config.yaml` / env — `loadChatStorageConfig()` (`src/chat-storage/chat-storage-config.js`).

Инициализация: `initChatStorage()` при старте сервера (`src/server-main.js`). Регистрация драйверов в `ChatStoreRegistry`; выбор одного активного провайдера через `selectActiveChatStore()`.

- `jsonl` — без доп. env.
- `mongo` — `prepareMongoRuntime()`, нужен replica set для транзакций (`docs/chat-storage-mongo.md`).
- `postgres` — startup падает с ошибкой deferred activation, пока флаг не включён.

### Интерфейс `ChatStore`

Базовый класс `ChatStore` (`src/chat-storage/chat-store.js`): `createChat`, `getChat`, `getChatHeader`, `saveSnapshot`, `appendMessages`, `listChats`, `getChatInfo`, `searchChats`, `renameChat`, `deleteChat`, свойство `capabilities`.

Headless использует: `createChat`, `getChat`, `getChatHeader`, `appendMessages`, `listChats`.

### Операции через общий контракт

| Headless маршрут | Метод ChatStore |
|------------------|-----------------|
| `GET .../characters/:id/chats` | `listChats(scopeRef)` |
| `POST .../characters/:id/chats` | `createChat(ref, header, { force, initialMessages })` |
| `GET .../chats/:chatId` | `getChat(ref)` |
| `POST .../messages` | `getChatHeader` + `appendMessages(..., { force, returnSnapshot })` |
| `POST .../generate*` | `appendMessages` (user и/или assistant) |
| `POST .../debug-prompt`, `generate-dry-run` | `getChat` (read-only) |

### Различия MongoDB и PostgreSQL vs JSONL

- **JSONL:** полная перезапись файла при append; `version: null`; нет распределённой блокировки.
- **MongoDB:** документ `chat_sessions.version`, optimistic concurrency; headless обходит её через `force: true`.
- **PostgreSQL:** реализован, но runtime activation отключён в текущей ветке.

Внешний `chatId` и HTTP-контракт headless **не зависят** от драйвера.

---

## 6. Авторизация и безопасность

### Требуется ли авторизация

Да, маршруты подключены **после** `requireLoginMiddleware` (`src/server-main.js:249`).

- **Режим без учётных записей** (`enableUserAccounts: false`): `setUserDataMiddleware` всегда выставляет `req.user` = `default-user` — отдельный логин не нужен.
- **Мультипользовательский режим:** нужна сессия (cookie после логина). Без `req.user` → **403**.

Отдельной headless-авторизации нет.

### `HEADLESS_API_KEY`

**Не реализовано** в коде. Упоминается только в `docs/headless/TODO.md` и скриптах как планируемая функция (`Authorization: Bearer <HEADLESS_API_KEY>`).

### CSRF

При включённой защите (`cliArgs.disableCsrf === false`, по умолчанию) все **POST** к `/api/headless/*` требуют заголовок `X-CSRF-Token` из `GET /csrf-token` (`csrf-sync` в `src/server-main.js`).

Исключение CSRF для headless **не** реализовано (`skipCsrfProtection` только для `/proxy/*` при `enableCorsProxy`).

GET-запросы headless CSRF не требуют.

### Нужен ли `npm run start:no-csrf`

Для **локального curl без сессии и CSRF-токена** на POST — **да**, это эквивалент `node server.js --disableCsrf` (`package.json`: `"start:no-csrf"`).

Скрипт `scripts/start-headless-local.ps1` намеренно запускает `start:no-csrf`.

Альтернатива: получить cookie сессии + `X-CSRF-Token` (пример в `HEADLESS.md`).

### Безопасно ли открывать API во внешнюю сеть

**Нет**, в текущем виде:

- нет API key auth;
- POST без CSRF возможен при `disableCsrf`;
- те же права, что у залогиненного пользователя SillyTavern (чтение/запись чатов и персонажей);
- провайдер LLM может принимать `apiKey` в теле запроса клиента.

### Нереализованные меры безопасности

- `HEADLESS_API_KEY` и освобождение от CSRF при валидном ключе (TODO).
- Rate limiting для headless.
- Аудит/логирование токенов (apiKey провайдера не логируется в ответах, но передаётся клиентом в body).
- Распределённые блокировки для multi-instance.

---

## 7. Быстрый старт

Предполагается: персонаж `Seraphina.png` существует, режим без учётных записей или есть сессия, для POST используется `start:no-csrf`.

### 1. Запуск SillyTavern

```bash
export HEADLESS_PROVIDER_BASE_URL=http://127.0.0.1:1234/v1
export HEADLESS_PROVIDER_MODEL=local-model
export HEADLESS_PROVIDER_API_KEY=
npm run start:no-csrf
```

Или PowerShell: `scripts/start-headless-local.ps1`.

### 2. Создание чата

```bash
curl -s -X POST 'http://127.0.0.1:8000/api/headless/characters/Seraphina.png/chats' \
  -H 'Content-Type: application/json' \
  -d '{"title":"API test"}'
```

Сохраните `chat.id` из ответа в переменную `CHAT_ID`.

### 3. Отправка сообщения

```bash
curl -s -X POST "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}/messages" \
  -H 'Content-Type: application/json' \
  -d '{"message":"Hello"}'
```

### 4. Получение истории

```bash
curl -s "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}"
```

### 5. Переименование чата

**Не поддерживается** headless API. Используйте UI или legacy `POST /api/chats/rename` (вне scope headless).

### 6. Удаление чата

**Не поддерживается** headless API. Используйте UI или legacy `POST /api/chats/delete` (вне scope headless).

### Дополнительно: генерация

```bash
curl -s -X POST "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}/generate" \
  -H 'Content-Type: application/json' \
  -d '{"message":"Continue the story","settings":{"max_tokens":256}}'
```

Полный smoke-тест: `scripts/headless-smoke-test.ps1` (`-SkipLlm` без LLM).

---

## 8. Ограничения и технический долг

### Незавершённые части

- API key auth (`HEADLESS_API_KEY`) — только в TODO.
- Переименование/удаление чатов через headless.
- Групповые чаты.
- Полный PromptManager (world info, memory, macros, token budget).
- Отмена in-flight `generate-stream` / частичное сохранение при обрыве.
- Транзакционный rollback при ошибке LLM после append user.
- Обновление поля `chat` на карточке персонажа при создании чата.
- PostgreSQL как активный runtime-драйвер (deferred).
- Распределённая блокировка для нескольких процессов.

### TODO / FIXME в коде headless

| Файл | Текст |
|------|-------|
| `src/endpoints/headless/chats.js:499` | Resolve active SillyTavern persona name for UI parity |
| `src/endpoints/headless/prompt.js:103` | Context budget / middle-out / summary trimming |

Полный список планов: `docs/headless/TODO.md`.

### Расхождения документации и кода

| Документация | Код |
|--------------|-----|
| `HEADLESS.md`: `GET /health` возвращает `version` | `index.js` возвращает только `ok` и `mode` |
| `HEADLESS_PLAN.md`: маршруты вида `/chats/:avatar/:file` | Реализован единый `/chats/:chatId` (base64url) |
| TODO: exempt headless from CSRF with API key | Не реализовано |

### Небезопасные временные решения

- `start:no-csrf` в локальных скриптах — отключает CSRF глобально.
- Передача `provider.apiKey` в теле POST от клиента.
- In-memory locks не защищают при горизонтальном масштабировании.

### Отсутствующие проверки

- Нет валидации длины/содержимого `message` сверх «непустая строка».
- Нет проверки health LLM-провайдера (только env status).
- Нет rate limit на генерацию.

### Совместимость

- Чаты совместимы с UI при драйвере `jsonl`.
- При переключении на `mongo` нужна миграция и replica set; headless HTTP не меняется.
- `first_mes` сохраняется как сырой текст карточки (без regex UI).

---

## 9. Использованные файлы

### Исходный код

- `src/server-startup.js`
- `src/server-main.js`
- `src/users.js`
- `src/constants.js`
- `src/command-line.js`
- `src/endpoints/headless/index.js`
- `src/endpoints/headless/chats.js`
- `src/endpoints/headless/characters.js`
- `src/endpoints/headless/chat-refs.js`
- `src/endpoints/headless/generation.js`
- `src/endpoints/headless/prompt.js`
- `src/endpoints/headless/locks.js`
- `src/endpoints/headless/storage-errors.js`
- `src/endpoints/headless/sse.js`
- `src/chat-storage/index.js`
- `src/chat-storage/chat-store.js`
- `src/chat-storage/chat-storage-config.js`
- `src/chat-storage/providers/jsonl-chat-store.js`
- `src/chat-storage/providers/mongo-chat-store.js`
- `src/chat-storage/providers/postgres-chat-store.js`

### Документация

- `HEADLESS.md`
- `HEADLESS_PLAN.md`
- `docs/headless/README.md`
- `docs/headless/TODO.md`
- `docs/headless/DEMO_CLIENT.md`
- `docs/headless/LOCAL_TESTS.md`
- `docs/headless/FLOW_TRACE.md`
- `docs/headless/STORAGE_TRACE.md`
- `docs/chat-storage-abstraction.md`
- `docs/chat-storage-mongo.md`
- `docs/chat-storage-audit.md`

### Скрипты и тесты

- `package.json`
- `scripts/start-headless-local.ps1`
- `scripts/headless-smoke-test.ps1`
- `scripts/headless-demo-chat.mjs`
- `tests/headless-chat-storage.test.js`
- `tests/chat-storage-route-audit.test.js`
