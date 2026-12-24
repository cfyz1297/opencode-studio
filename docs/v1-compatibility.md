# Совместимость с OpenCode V1 (1.x)

Локальный движок Studio всегда V2 (OpenCode 2.x). Удалённые подключения определяют поколение API через `/api/info` (V2, JSON с version/urls/pid/capabilities/hostname) или `/global/health` (V1, JSON healthy/version); HTML-ответы никогда не считаются API. Тип можно задать вручную (`api: "v1" | "v2" | "auto"`). Если стоит `auto`, определение выполняется лениво при первом проксируемом запросе и сохраняется.

Для V1 запросы на `/studio/api/conn/:id/oc/api/*` обслуживает `src/server/v1-adapter.mjs`: он вызывает V1-эндпоинты с сохранёнными Basic-credentials и отдаёт фронтенду формы данных V2.6. SSE `/api/event` транслирует события V1 в события V2.6.

## Что поддерживается

| Область | V2-эндпоинт Studio | Используемый V1-эндпоинт | Примечания |
| --- | --- | --- | --- |
| Информация | GET /api/info | /global/health | версия, healthy |
| Расположение | GET /api/location | /path, /project/current | directory/worktree/project |
| Сессии | GET/POST /api/session | /experimental/session (fallback /session), POST /session | фильтрация roots/archived/search, сортировка, limit — на стороне адаптера; пагинации V1 нет |
| Сессия | GET/PATCH/DELETE /api/session/:id | /session/:id | archived передаётся как time.archived |
| Сообщения | GET /api/session/:id/message | /session/:id/message?limit=100000 | V1 message{info,parts} → V2.6 user/assistant content (text/reasoning/tool/image/file); сортировка по времени |
| Отправка | POST /api/session/:id/prompt | POST /session/:id/prompt_async | text → parts[text], files → parts[file data URL]; модель/агент/вариант — из выбора сессии (POST model/agent) |
| Команды | POST /api/session/:id/command | POST /session/:id/command | command + arguments + parts |
| Прерывание/сжатие | interrupt, compact | /abort, /summarize | |
| Fork | POST /api/session/:id/fork | POST /session/:id/fork | before → messageID |
| Revert | POST revert/stage, revert/commit, DELETE revert | /revert, /unrevert | commit на V1 — no-op |
| Diff сессии | GET /api/session/:id/diff | /session/:id/diff | |
| Активные сессии | GET /api/session/active | — | V1 не отдаёт; пустой объект, статус приходит из SSE |
| Inbox/очередь | GET/DELETE/PATCH inbox | — | V1 не поддерживает; пустой список, отправка идёт сразу (delivery игнорируется) |
| Разрешения | GET session permission, global request/saved, POST reply | GET /permission, POST /permission/:id/reply | once/always/reject; saved-правила V1 не отдаёт (пустой список) |
| Вопросы | GET session form, global /api/form; POST reply; DELETE | GET /question; POST /question/:id/reply {answers:string[][]}; POST /question/:id/reject | V1 questions → поля формы q0..qN с options/custom; single → string, multiple → multiselect |
| Модели/провайдеры | GET /api/model, /api/model/default, /api/provider, /api/agent, /api/command | /provider, /agent, /command | V1 provider.all/default/connected → каталог моделей с вариантами; /api/skill — пустой список |
| Интеграции | GET /api/integration, POST .../connect/key, GET/DELETE /api/credential | GET /provider, PUT/DELETE /auth/:providerID | доступно подключение по API-ключу и удаление; OAuth/command/external возвращают статус unsupported |
| Файлы | GET /api/fs/list, GET /api/fs/read/:rel | /file?path=, /file/content?path= | только чтение; запись возвращает 501; поиск пустой |
| Git | GET /api/vcs, /vcs/status, /vcs/branch, /vcs/diff | /vcs, /vcs/status, /vcs/diff?mode=git|branch | ветки: только текущая; worktree — пустой список |
| MCP | GET /api/mcp | /mcp | только чтение списка |
| Экспорт | GET /api/experimental/session/:id/export | session + messages | формат opencode-v1-session-export |
| Context usage | GET .../context/usage | — | null |

## События SSE

V1 `/global/event` (или `payload`-обёртка) нормализуется в `{type, properties}`, затем переводится в V2.6-события:

- `session.status` (busy/retry/idle) и `session.idle` → `session.execution.started` / `session.execution.succeeded` (retry → `session.retry.scheduled`).
- `session.error` → `session.execution.failed`.
- `message.updated` (assistant) → `session.step.started` / `session.step.ended` (и failed при ошибке).
- `message.part.updated`:
  - text/reasoning → `session.text.*` / `session.reasoning.*` с ordinal; дельты вычисляются из накопленного `part.text` (или `delta` из события);
  - tool → `session.tool.input.started/ended`, `session.tool.called` (pending/running), `session.tool.success` / `session.tool.failed`; output конвертируется в content-части.
- `session.updated` → `session.renamed` / `session.archived`; `session.created` / `session.deleted` → одноимённые события.
- `permission.asked`, `permission.updated`, `permission.v2.asked` → `permission.asked` (с дедупликацией; поля permission/action/patterns|resources → action/resources); `permission.replied`, `permission.v2.replied` → `permission.replied`.
- `question.asked` → `form.created`; `question.replied` / `question.rejected` → `form.replied` / `form.cancelled`.
- При подключении отправляются `server.connected` и синтетические catalog-события, чтобы клиент обновил каталоги.

## Ограничения V1

- Нет терминала/PTY, worktrees, автоматизаций, управления MCP (создание/подключение), редактирования файлов, OAuth/командных методов интеграций, очереди сообщений, глобальных saved-разрешений, пагинации сессий/сообщений, активных сессий при загрузке страницы.
- Неподдерживаемые V2-эндпоинты возвращают HTTP 501 JSON `{error:{code:"unsupported_v1",...}}`; адаптер никогда не пропускает запрос к SPA-fallback V1 (HTML 200).
- V1 prompt_async не возвращает созданное сообщение — Studio не показывает оптимистичный inbox-элемент; лента обновляется по событиям/завершению.
- Выбор модели/агента хранится в памяти хоста до перезапуска; после рестарта V1 использует свои значения по умолчанию до следующего переключения в UI.
- Ответы об ошибках V1 401 транслируются как `UnauthorizedError` (401), чтобы клиент не путал их с истечением сессии Studio.

## Проверка

`tests/v1.integration.test.mjs` поднимает реальный OpenCode 1.18.3 (при наличии бинарника, путь `OPENCODE_V1_TEST_BIN` или `V1_TEST_URL`), mock OpenAI-совместимый провайдер и Studio-хост; проверяет определение API, каталоги, SSE-стриминг, permissions, вопросы/формы, файлы, Git, экспорт, удаление сессии и явный 501 для PTY. Тест проходит локально (см. docs/security-audit.md).
