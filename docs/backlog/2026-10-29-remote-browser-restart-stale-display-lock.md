---
name: remote-browser-restart-stale-display-lock
date: 2026-10-29
source: сессия 2026-10-29, приёмка T01a на новом стенде (канарейка Rutube)
area: infra
status: promoted
jira: не заведена
worth: "yes"
triaged: 2026-12-19
---

# После перезапуска контейнера remote-browser не открывает страницы, а healthcheck зелёный

## Что не так
`apps/remote-browser/start.sh` запускает `Xvfb :99` в фоне и не проверяет, что он поднялся. При перезапуске того же
контейнера (`docker restart` или `restart: unless-stopped` после падения процесса) в файловой системе остаётся
`/tmp/.X99-lock` от прошлого запуска, Xvfb сразу завершается, а Node-сервис стартует без дисплея. Каждая сессия
падает на запуске Chromium: room-state получает 500, клиент видит `executor_crashed`. Healthcheck в
`infra/docker/compose.staging.yml` проверяет только `/health` Node-процесса и остаётся `healthy`.

## Почему всплыло
На стенде 2026-10-29 контейнер remote-browser перезапустили после смены DNS подсети. Канарейка Rutube в Staging
Deploy 40892003049 (вторая попытка) упала с `executor_crashed`; в контейнере не было процесса Xvfb, был лок
от 14:01 и зомби-процессы chrome. Пересоздание через `compose up --force-recreate` исправило.

## Почему не сейчас
Приёмка T01a не касается remote-browser; правка start.sh и healthcheck требует своего прогона на стенде.

## Что сделать
В start.sh удалять устаревшие `/tmp/.X99-lock` и `/tmp/.X11-unix/X99` перед запуском Xvfb и дождаться готовности
дисплея (или завершиться с ошибкой). Healthcheck или `/health` должны отражать, что браузер может запуститься.

## Стоимость и эффект
Не оценено; правка небольшая. Эффект — падение процесса remote-browser не оставляет стенд или установку с
неработающим браузером при зелёном health.

## Оценка актуальности
Подтверждено на стенде 2026-10-29: после `docker restart` нет Xvfb, есть лок от предыдущего старта, сессии падают;
после пересоздания контейнера Xvfb и pulseaudio запущены.

## Исправление
- `apps/remote-browser/start.sh` переведён с фиксированного `:99` на `Xvfb -displayfd` (без удаления чужих локов в `/tmp`), ждёт валидный номер дисплея и проверяет готовность `DISPLAY` через `xdpyinfo` в пределах ограниченного таймаута; при раннем выходе или таймауте останавливает только собственный `Xvfb` и завершается с ошибкой, не запуская Node.
- `apps/remote-browser/src/display-health.ts` и `apps/remote-browser/src/index.ts`: `/health` и `/health/ready` проверяют доступность X11-дисплея через `xdpyinfo`, когда сервис включён и работает в headed X11-режиме (возвращают `503` и `displayReady: false` при потере дисплея, а `/health/live` остаётся `200`). Docker `HEALTHCHECK` и compose-конфигурации уже опрашивают `/health` и теперь отражают потерю дисплея.
- Покрыто unit/integration тестами `apps/remote-browser/src/start-script.test.ts`, `apps/remote-browser/src/display-health.test.ts` и `apps/remote-browser/src/index.test.ts`. Повторный запуск контейнера (`docker restart`) и открытие реальной сессии на стенде проверяются при штатной поставке.
