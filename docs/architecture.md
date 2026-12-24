# Архитектура OpenCode Studio

## Обзор

```
Браузер / PWA ── HTTP+SSE+WS ──► Host (Node >=22, без runtime-зависимостей)
                                  ├─ статика dist/ + SPA fallback + CSP
                                  ├─ /studio/api/* (auth, settings, backups, диагностика, LAN)
                                  ├─ /studio/api/conn/:id/oc/* ──► OpenCode V2 (прокси, Basic auth)
                                  │                              └► V1-адаптер (трансляция API/SSE)
                                  └─ /studio/ws/conn/:id/pty/:ptyId ──► WebSocket PTY OpenCode
OpenCode 2 (дочерний процесс на loopback, случайный пароль)
```

### Сервер (`src/server`)

- `cli.mjs` — команды start/open/status/stop/logs/install/update/pair/diagnostics/doctor, foreground и detach-режим, runtime.json.
- `host-server.mjs` — HTTP/HTTPS-хост, маршрутизация, проверки Host/Origin, CSRF, выдача статики, LAN-сервер, WebSocket-upgrade, резервные копии, настройки, редактор opencode.json, диагностика.
- `auth.mjs` — одноразовые коды входа/привязки (TTL, rate limit), сессии в cookie (хеши в sessions.json), устройства, Bearer host-token.
- `engine.mjs` — жизненный цикл локального OpenCode: поиск/установка/обновление бинарника, запуск с loopback и случайным паролем, health-check, авто-перезапуск, SSE-трансляция логов, сериализация операций.
- `opencode-installer.mjs` — GitHub Releases API, выбор ассета под платформу/Termux, SHA-256SUMS, скачивание, распаковка, проверка версии, поиск встроенного (`runtime/opencode/`) и системного бинарника.
- `connections.mjs` — подключения, шифрование паролей AES-256-GCM, SSRF-фильтр URL, определение API V1/V2 по JSON-ответу `/api/info` или `/global/health`, публичные представления без секретов.
- `proxy.mjs` — валидация пути (`/api/`, запрет `..`, encoded slash, NUL/CR/LF), HTTP/SSE-проксирование, инъекция Basic auth, WebSocket-мост PTY с connect-token.
- `v1-adapter.mjs` — трансляция V1↔V2-совместимых запросов/событий (см. docs/v1-compatibility.md).
- `archive.mjs` — безопасная распаковка tar/tar.gz/zip (лимиты, запрет обхода путей/ссылок, проверка CRC) и сборка архивов для релизов.
- `settings.mjs` — значения по умолчанию, слияние и строгая валидация патчей.
- `backup.mjs`, `crypto-util.mjs`, `diagnostics.mjs`, `logger.mjs`, `http-client.mjs`, `http-util.mjs`, `browser.mjs`, `app-paths.mjs`, `fsutil.mjs`.

### Общие модули (`src/shared`)

`sse.mjs` (инкрементальный SSE-парсер), `transcript.mjs` (чистая проекция событий V2.6 в состояние ленты: текст/reasoning/tool-события, inbox, компактизация), `forms.mjs` (валидация форм-вопросов), `diff.mjs`, `redact.mjs`, `versions.mjs`.

### Веб-клиент (`src/client`)

React 19 + TypeScript + Zustand + Vite. `api.ts` — обёртка fetch (`/studio/api/...`), SSE-клиент, обработка 401. `appStore.ts` — настройки/темы/уведомления/тосты/маршрутизация по hash, `chatStore.ts` — подключения, сессии, каталоги, лента, разрешения/формы, inbox, обработка событий батчами по 24 мс, офлайн-кэш сессий. Компоненты: `ChatView`, `MessageView`, `ToolCard`, `DiffView`, `PermissionCard`, `FormCard`, `Composer`, `ModelPicker`, `SessionPanel`, `TerminalView`, `Sidebar` и др. Страницы: Demo, Connections, Settings, Diagnostics, Models, Permissions, Agents, MCP, Automations, Files, Terminal, Git.

## Поток запроса

1. Браузер открывает `http://127.0.0.1:<port>/#login=<code>`. `App` меняет код на cookie-сессию через `POST /studio/api/auth/login`, затем `GET /studio/api/bootstrap` отдаёт приложение, настройки (без env-значений), подключения (без паролей), состояние движка и LAN.
2. `chatStore` выбирает активное подключение, загружает локацию, модели/провайдеров/агентов/команды/навыки, сессии, глобальные разрешения/формы, открывает SSE `/studio/api/conn/:id/oc/api/event`.
3. Сообщение пользователя: `POST .../session/:sid/prompt` (или создание сессии), SSE-события `session.text.delta`, `session.reasoning.*`, `session.tool.*`, `permission.asked`, `form.created`, `session.execution.*` проектируются в ленту; при завершении/ошибке выполняется merge/replace-перезагрузка сообщений с сервера.
4. V1-подключения: хост обнаруживает API, дальше каждый запрос и SSE-поток проходят через `v1-adapter.mjs`, который возвращает фронтенду формы данных и имена событий V2.6.

## Авторизация

- `host-token` (файл 0600) используется CLI и локальными скриптами через `Authorization: Bearer`.
- `local-link` выдаёт одноразовый код (5 минут), только с host-token.
- `login` меняет код на cookie `ocstudio_session` (HttpOnly, SameSite=Strict, Secure на HTTPS, срок 30 дней); в файле хранится только SHA-256 токена.
- Мутации с cookie требуют заголовок `x-ocstudio-request: 1`; Origin обязан совпадать с Host (или `publicUrl`).
- LAN-привязка: код создаётся авторизованным владельцем, устройство получает сессию и запись в devices.json; отзыв удаляет все его сессии.

## LAN и TLS

LAN-сервер слушает `0.0.0.0` (порт из настроек, по умолчанию 4780) с TLS 1.2+. Сертификат самоподписанный, генерируется через `openssl req` с SAN для текущих LAN-адресов; при смене адресов перегенерируется. Hostname-валидация допускает LAN-адреса только при включённом LAN. WebSocket-upgrade для PTY проверяет Host/Origin и сессию.

## Хранилище

- `settings.json` — настройки (env только как ключи для клиента), `connections.json` — зашифрованные подключения, `sessions.json` — хеши сессий, `devices.json` — устройства.
- `master.key` — 32 случайных байта (0600), `host-token` — bearer-токен (0600).
- `backups/` — зашифрованные резервные копии; `lan/` — сертификат/ключ; `engine/` — установленный OpenCode.
- На клиенте: localStorage — тема, язык, избранные/скрытые модели, последние рабочие папки, активная сессия на подключение, а также кэш последних 60 сессий и 30 лент на подключение. При ошибке загрузки списка/ленты (движок остановлен, удалённый сервер недоступен) используются кэшированные данные, а в ленте показывается баннер «Showing cached messages…» с кнопкой Retry.

## PWA

`public/sw.js` кеширует только оболочку (index.html, manifest, иконки, assets) и никогда — `/studio/` (API/SSE/терминал). Навигация network-first с офлайн-fallback на index.html; демо-страница работает без сервера.
