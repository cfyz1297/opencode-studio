# Android-приложение OpenCode Studio

Нативная Android-оболочка для OpenCode Studio: **WebView + foreground service + встроенный PRoot с Ubuntu 24.04 arm64**, внутри которого лежат Node 24.22.3, OpenCode 2.6.7 и сам Studio. Termux, root и отдельная установка Node/OpenCode на телефоне не нужны.

## Что внутри APK

- `classes.dex` — Java-код оболочки (`MainActivity`, `StudioService`, `RuntimeInstaller`), а также Apache Commons Compress 1.27.1, Commons IO 2.16.1, Commons Lang 3.18.0, Commons Codec 1.17.1 и XZ for Java 1.10.
- `assets/runtime/rootfs-arm64.tar.xz` (~149 МБ) — Ubuntu Base 24.04.5 arm64 + Node 24.22.3 + OpenCode 2.6.7 + Studio 0.1.0 + git/openssl/ripgrep и их библиотеки. Внутри rootfs есть `/tmp/opencode`, иначе OpenCode не стартует.
- `assets/runtime/manifest.json` — версии, ожидаемые размер и SHA-256 rootfs.
- `assets/runtime/proot/*` — PRoot, loader, libtalloc, libandroid-shmem (Termux-сборка).
- `lib/arm64-v8a/*.so` — те же PRoot-библиотеки для запуска из `nativeLibraryDir` (запасные режимы запуска).

Пакет: `io.github.cfyz1297.opencodestudio`, версия 0.1.0 (versionCode 1), minSdk 26 (Android 8.0), targetSdk 28, arm64-v8a. targetSdk 28 выбран намеренно: на Android 10+ приложения с targetSdk < 29 могут исполнять файлы из своего каталога данных, что нужно PRoot и гостевому окружению.

## Как это работает

1. `MainActivity` показывает экран прогресса и запускает `StudioService` через `startForegroundService`.
2. Сервис (foreground + PARTIAL_WAKE_LOCK) проверяет манифест и SHA-256 rootfs, при первом запуске распаковывает `tar.xz` в `filesDir/runtime/rootfs` (с сохранением symlink/hardlink и прав на запуск), копирует PRoot в `filesDir/runtime/proot`, создаёт `filesDir/studio-home` (bind на `/root` в госте).
3. Сервис пишет DNS из `ConnectivityManager` в `rootfs/etc/resolv.conf`, выбирает свободный loopback-порт и запускает PRoot:
   `--link2symlink -0 --kill-on-exit -r rootfs -b /dev -b /proc -b /sys -b <home>:/root -w /root/workspace`,
   затем `/usr/bin/env -i ... /opt/node/bin/node /opt/opencode-studio/bin/opencode-studio.mjs start --no-open --port N --home /root/.local/share/opencode-studio`.
4. Если режим запуска не сработал, сервис пробует четыре комбинации: PRoot из каталога данных или из `nativeLibraryDir`, напрямую или через `/system/bin/linker64`. Удачный режим запоминается.
5. Как только `/studio/api/health` отвечает, `MainActivity` читает `host-token` из `filesDir/studio-home/.local/share/opencode-studio/host-token`, запрашивает одноразовую ссылку `POST /studio/api/auth/local-link` и открывает её в WebView. Studio сам поднимает OpenCode 2 из `/usr/local/bin/opencode`.
6. Foreground-уведомление показывает состояние и содержит действие **Stop**. При сворачивании приложения сервис продолжает работу; `onDestroy` сервиса останавливает PRoot (гостевые процессы завершаются по `--kill-on-exit`).
7. WebView-мост `OpenCodeStudioAndroid` сохраняет blob-загрузки Studio (экспорт чата, резервные копии, файлы): на Android 10+ через MediaStore в `Downloads`, на Android 8–9 — в `Android/data/<пакет>/files/Download`. Выбор файлов для вложений и загрузки работает через системный `ACTION_OPEN_DOCUMENT`; внешние ссылки открываются в браузере.

## Интерфейс в WebView

- На телефоне и планшете (ширина до 920 px) показываются нижние вкладки **Чаты / Файлы / Терминал / Настройки / Ещё** и верхняя панель с меню, поиском (палитра команд) и кнопкой нового чата. В активном чате нижние вкладки скрыты, а в шапке доступны меню, название сессии, информация, новый чат и дополнительные действия (включая палитру команд).
- Боковое меню открывается кнопкой-гамбургером, закрывается крестиком или тапом по затемнению; в нём две колонки разделов, крупные строки чатов и всегда видимая кнопка удаления.
- Модальные окна (модели, выбор рабочей папки, настройки, предпросмотр файлов, подтверждения) на телефоне превращаются в нижние шторки с крупными кнопками и отступами под системную навигацию. Вкладки настроек, агентов и сессии переносятся на несколько строк вместо горизонтальной прокрутки, поэтому все кнопки видны.
- Композер: микрофон скрывается, если Web Speech API недоступен (в Android WebView его нет); модель, агент, вложение и отправка остаются в одной строке. Высота оболочки привязана к `visualViewport` и `interactive-widget=resizes-content`, поэтому при открытии клавиатуры поле ввода и кнопка отправки остаются над ней. Настройки «Desktop notifications» и «Keyboard shortcuts» скрываются на touch-устройствах/без поддержки API.
- Копирование кода и сообщений доступно по тапу (кнопки Copy всегда видимы), а не только по наведению. Длинные списки провайдеров сворачиваются до 12 карточек с кнопкой «Показать всех провайдеров», настроенные провайдеры показываются первыми.
- JS-мост `OpenCodeStudioAndroid` умеет `saveBase64` (скачивание в Downloads), `setTheme` (синхронизация цвета строки состояния и навигационной панели), `copyText`/`getClipboardText` (буфер обмена) и `openExternal` (внешние ссылки и OAuth); стандартные `alert`/`confirm`/`prompt` показываются нативными диалогами.
- При ошибке запуска показывается короткое сообщение и кнопки «Повторить»/«Подробнее» с прокручиваемым логом и копированием, без гигантской простыни на весь экран. Сервис сам перезапускает хост при падении/зависании, а установщик чистит хвосты прерванной распаковки и использует уникальный staging-каталог.

| Чат | Модели | Настройки | Светлая тема |
| --- | --- | --- | --- |
| ![Чат](screenshots/23-mobile-chat.png) | ![Модели](screenshots/24-mobile-models.png) | ![Настройки](screenshots/25-mobile-settings.png) | ![Светлая тема](screenshots/27-mobile-light.png) |

## Автообновление OpenCode

Встроенный OpenCode 2.6.7 можно обновлять без пересборки APK. В **Настройки → О программе** есть переключатель **«Автообновление OpenCode»** (включён по умолчанию). Хост Studio после запуска (через ~10 секунд) и далее каждые 6 часов проверяет последний официальный релиз `anomalyco/opencode`, сверяет SHA-256 и, если движок запущен и нет активных сессий, скачивает и устанавливает новый бинарник в управляемый каталог внутри гостя (`~/.local/share/opencode-studio/engine/bin/opencode`), после чего перезапускает движок. При активных сессиях обновление откладывается на 15 минут. Скачанный бинарник сохраняется в `studio-home` и переживает обновления APK; при отсутствии сети или ошибке проверки продолжает работать встроенная версия. Ручные кнопки «Проверить обновления» и «Обновить OpenCode» остаются в «О программе», «Подключениях» и «Диагностике».

## Данные и логи

Всё лежит в приватном каталоге приложения `/data/data/io.github.cfyz1297.opencodestudio/files/`:

- `studio-home/.local/share/opencode-studio` — настройки, подключения, сессии Studio, `host-token`;
- `studio-home/.local/share/opencode`, `studio-home/.config/opencode` — конфигурация и данные OpenCode;
- `studio-home/workspace` — рабочая папка (в госте `/root/workspace`);
- `runtime/rootfs`, `runtime/proot` — распакованное окружение;
- `studio-host.log` — stdout/stderr хоста Studio и сообщения WebView-консоли.

Локальный порт хоста сохраняется между запусками (и перезапусками), поэтому настройки интерфейса в `localStorage` (тема, акцент, язык, недавние папки, избранные модели) и офлайн-кэш WebView не сбрасываются. Если порт занят посторонним процессом, сервис автоматически выбирает новый.

При удалении приложения эти данные удаляются. Резервные копии Studio можно экспортировать в `Downloads` через интерфейс.

## Сборка APK

Требуется Ubuntu 24.04 на архитектуре цели (arm64 для телефона, x86_64 для эмулятора) с:

- `openjdk-21-jdk-headless`, `aapt` (даёт `aapt2`), `zipalign`, `apksigner`, `python3`, `curl`, `unzip`;
- Node 24 и бинарник OpenCode 2.6.7 (скрипт возьмёт `/opt/node/bin/node` и `/root/workspace/.research/opencode-2.6.7/opencode`, либо `--node`/`--opencode`/`OPENCODE_BIN`, либо скачает официальный релиз с проверкой SHA-256);
- установленные в системе `git`, `openssl`, `ripgrep` (копируются в rootfs вместе с библиотеками);
- PRoot-бинарники Termux в `android/runtime/prebuilt/<abi>/` (`arm64-v8a` и `x86_64` уже лежат в проекте).

Команды из корня проекта:

```bash
# 1. Пересобрать веб-клиент (если менялся src/client) и rootfs (~5 минут на xz -6)
npm run build
python3 android/runtime/build-runtime.py
# для эмулятора x86_64:
python3 android/runtime/build-runtime.py --arch x86_64 --node "$(command -v node)"

# 2. Скомпилировать Java, собрать dex, упаковать assets/libs, подписать
bash android/build-apk.sh
# -> release/opencode-studio-0.1.0-android-arm64.apk (+ .sha256)
# для x86_64: release/opencode-studio-0.1.0-android-x86_64.apk
# debug-сборка с WebView remote debugging: OPENCODE_STUDIO_DEBUGGABLE=1 bash android/build-apk.sh

# Только APK, без пересборки rootfs:
# bash android/build-apk.sh
```

Первый запуск скрипта скачивает в `android/.toolchain/` `android.jar` (platform 34), R8/D8 8.13.17, commons-compress, commons-io, commons-lang3, commons-codec и xz; SHA-256 этих файлов закреплены в скрипте. Подпись выполняется локальным ключом `android/.keys/release.keystore` (генерируется автоматически, пароль по умолчанию `opencodestudio`; каталог `.keys` не попадает в git и переживает пересборки, поэтому следующие APK ставятся поверх). Для своего ключа задайте `OPENCODE_STUDIO_KEYSTORE`, `OPENCODE_STUDIO_STORE_PASSWORD`, `OPENCODE_STUDIO_KEY_ALIAS`, `OPENCODE_STUDIO_KEY_PASSWORD`. Ключ и `.toolchain` в git не попадают.

Сборка APK не использует Gradle/Android SDK: `aapt2 compile/link` собирает ресурсы и манифест, `javac` — классы, `d8` — `classes.dex`, Python-скрипт добавляет assets/dex/native-libs в ZIP, `zipalign` выравнивает, `apksigner` подписывает APK Signature Scheme v2/v3.

## Установка на телефон

1. Скопируйте `release/opencode-studio-0.1.0-android-arm64.apk` на телефон или выполните `adb install -r ...`.
2. Разрешите установку из неизвестных источников для файлового менеджера/ADB.
3. При первом запуске приложение распакует окружение (обычно 15–60 секунд, зависит от накопителя; на JVM-тесте распаковка заняла ~15 секунд). Нужно около 1 ГБ свободного места.
4. Дождитесь загрузки интерфейса Studio, выберите провайдера/модель и работайте. В шторке уведомлений виден статус и кнопка Stop.
5. Чтобы телефон не выгружал foreground-сервис, по желанию отключите оптимизацию батареи для OpenCode Studio.

## Проверка

### GitHub Actions и эмулятор

CI (`.github/workflows/ci.yml`) собирает arm64 APK на Ubuntu 24.04 arm64 и проверяет его тестом `tests/android.test.mjs`. В отдельной задаче на x86_64 собирается эмуляторный runtime/APK (`ANDROID_ABI=x86_64`, debug-сборка), запускается Android-эмулятор API 34 x86_64, устанавливается APK и выполняется `scripts/android-emulator-smoke.mjs`. Скрипт ждёт появления `runtime.json` в приватных файлах приложения, проверяет `/studio/api/health` и корневой HTML по `adb forward`, затем подключается к WebView через Chrome DevTools Protocol (`webview_devtools_remote_<pid>`) и проверяет, что React-интерфейс отрендерился. Скриншот публикуется артефактом `android-emulator-screenshot`.

Debug-сборка включает `WebView.setWebContentsDebuggingEnabled(true)` только когда установлен `ApplicationInfo.FLAG_DEBUGGABLE` (через `aapt2 link --debug-mode` в `build-apk.sh`). Продакшн-APK не включает отладочный WebView.

На x86_64 Android seccomp запрещает legacy-вызов `rename(2)` (glibc x86_64 использует его и получает `ENOSYS`). Поэтому `build-runtime.py --arch x86_64` собирает из `android/runtime/renameat-shim.c` библиотеку `/opt/opencode-studio/lib/librenameat.so` с `LD_PRELOAD`-перехватом `rename()` → `renameat(2)`; `StudioService` выставляет `LD_PRELOAD` только если файл есть в rootfs. В arm64-rootfs shim отсутствует. Prebuilt-бинарники PRoot в `android/runtime/prebuilt/<abi>/` имеют RUNPATH `$ORIGIN`; JNI-копии `libproot.so`/`libtalloc.so` дополнительно используют SONAME `libtalloc.so`, чтобы работал fallback-запуск из `nativeLibraryDir`.

- `npm test` включает `tests/android.test.mjs`: проверяет манифест, SHA-256 rootfs, наличие ключевых файлов в tar.xz, Android-мост в веб-сборке, исходники/скрипты и, если APK собран, подпись и содержимое APK.
- Собранный rootfs проверялся через `chroot`: `node --version`, `opencode --version` (с библиотеками rootfs), `git --version`, запуск Studio-хоста и ответ `/studio/api/health`. Алгоритм распаковки проверен отдельным JVM-тестом на реальном `commons-compress`/XZ.
- Мобильный интерфейс проверен Playwright-аудитом на 390×844 (тёмная) и 360×780 (светлая): все маршруты, отсутствие горизонтального переполнения, размеры кнопок, уменьшение viewport до половины высоты (эмуляция клавиатуры), плюс полный e2e-сценарий с проверкой нижней навигации, шапки страниц и палитры команд.
- **На физическом Android-устройстве APK в этой среде не устанавливался**: сборка и проверка выполнялись в Ubuntu 24.04 proot на Android-телефоне. PRoot-запуск и работа OpenCode в нём зависят от WebView/ROM; при проблемах смотрите `studio-host.log` и перечень режимов запуска в логе (`launch mode N`).

## Ограничения и риски

- Только arm64-v8a; Android 8.0+; для работы нужен системный Android System WebView (Chromium).
- Первый запуск и обновление версии приложения требуют повторной распаковки rootfs; обновление встроенных Node/OpenCode без пересборки APK не предусмотрено (Studio может обновить OpenCode внутри guest-окружения при наличии сети).
- Уведомления браузера/PWA внутри WebView не работают (используется foreground-уведомление сервиса); установка PWA и офлайн-режим service worker зависят от версии WebView.
- APK подписан локальным ключом; для публикации нужен собственный ключ и, при необходимости, targetSdk выше (но тогда PRoot из каталога данных может потребовать других способов запуска).
- Большие вложения/файлы передаются через WebView и JS-мост base64, поэтому очень большие экспорты могут быть медленными.
- Некоторые прошивки агрессивно убивают фоновые процессы; foreground-сервис и PARTIAL_WAKE_LOCK снижают риск, но не исключают его.
