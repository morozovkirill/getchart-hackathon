---
name: getchart-visualization
description: Навык выбора и создания графиков в GetChart по данным пользователя (React-редактор + API состояния на Cloud Run + MCP-сервер): анализ набора данных → выбор типа графика → `create_chart`/`update_chart` через очередь Redux-действий → проверка результата. Использовать, когда пользователь передаёт данные (JSON, CSV, массив объектов) и `clientId` вкладки и просит построить/перекрасить/подписать график, поменять тип или оси, применить стиль проекта (чёрно-серый + красный акцент #EE4444), а также при диагностике «изменения не применились».
---

# GetChart: работа с графиками

## 1. Как устроена система

```
React-редактор (браузер)  ──POST /api/state────────▶  API (Cloud Run)
        ▲                  GET  /api/state/pending         │  Map<clientId, snapshot>
        └──────────────────  каждые 1.5 с, dispatch ◀───────┘  Map<clientId, actions[]>
                                                                  ▲
                                            MCP-сервер ───────────┘ (get/update/create)
```

- **Источник истины — `chartUI`** (полное состояние контролов). `chartSettings` — производное, только для чтения/проверки.
- Изменения = действия в очередь: `UPDATE_CHART_SETTINGS` (`name` = путь, `value`), `UPDATE_CHART_TYPE` (`value` = тип), `UPDATE_DATA_TYPE_TO_NUMBER`.
- Применяет **браузер**: опрос раз в 1.5 с → `dispatch(action)` → новый snapshot уходит в API.
- Состояние живёт **в памяти инстанса**: редеплой/рестарт и лишние инстансы обнуляют его.

## 2. Золотой алгоритм

1. **Найти вкладку.** `clientId` — это id **вкладки**, не графика.
   `GET {API}/clients` (если есть) или явный id от пользователя.
2. **Прочитать состояние.** `GET {API}/state?clientId=...` → `currentChartType`, `chartUI`.
3. **Сформировать действия** по путям из `chartUI` (см. §4).
4. **Отправить пачкой.** `POST {API}/state/actions` `{clientId, actions:[...]}` → ответ `{ok, queued, total}`.
5. **Проверить.** Подождать ≥ 2–5 с (в фоне вкладка может тормозить до ~60 с), перечитать state, сверить `chartUI` **и** `chartSettings`.

Базовая отправка:

```bash
API="https://<api-host>/api"; CID="<clientId>"
curl -s -X POST "$API/state/actions" -H 'Content-Type: application/json' \
  -d "{\"clientId\":\"$CID\",\"actions\":[{\"type\":\"UPDATE_CHART_SETTINGS\",\"name\":\"title.text\",\"value\":\"Заголовок\"}]}"
```

Проверка (python3, без node):

```bash
curl -s "$API/state?clientId=$CID" > /tmp/s.json
python3 -c "import json;s=json.load(open('/tmp/s.json'));print(s['currentChartType'], s['chartUI']['title'])"
```

## 3. Правила по вкладкам

- Без активной вкладки очередь **не применяется**: `pending` растёт, snapshot старый. Признак: `updatedAt` не меняется ≥ 1 мин.
- Фоновые вкладки браузер душит (таймер раз в минуту) — ждать дольше или попросить активировать.
- Несколько вкладок = несколько `clientId`; действия одной не влияют на другие.
- Список вкладок: тип, `currentChartId`, `ageMs`, `pending` — если эндпоинта `/clients` нет, работать только с известными id.
- Клиенты старше TTL (30 мин) удаляются вместе с очередью.

## 4. Пути `chartUI` по типам

| Тип                                   | Категории (X)         | Значения (Y)                        | Оформление серий                        |
| ------------------------------------- | --------------------- | ----------------------------------- | --------------------------------------- |
| `Line`                                | `dataItems.items[]`   | `dataSeries.items[i].value.lines[]` | `lines.items[i].value.*`                |
| `Area` / `AreaStacked` / `Stream`     | `dataItems.items[]`   | `dataSeries.items[i].value.areas[]` | `areas.items[i].value.*`                |
| `Bars` / `BarsGroups` / `BarsStacked` | `dataItems.items[]`   | `dataSeries.items[i].value.bars[]`  | `bars.items[i].value.*`                 |
| `Scatter`                             | `dataItems` (X число) | `dataSeries.items[i].value.{X,Y,Z}` | `scatters.items[i].value.*`             |
| `Hierarchy*`                          | —                     | дерево внутри типа                  | `links.color`, `branches.*`, `leaves.*` |

Правила путей:

- Элемент коллекции всегда обёрнут: `areas.items.0.**value**.areaColor` (у некоторых типов добавляются `hidden`, `collapsed`).
- Шаблоны из схемы `items[].value` **нельзя** передавать в действие — заменяйте `[]` на индекс (`items.0`).
- Проверка типа пути: `GET {API}/chart-schema/{Type}` → плоский список `{path, type, title, options?, min?, max?, hidden?}`. Схему в этот кэш кладут **живые вкладки** (`POST /api/chart-schema/:type`), поэтому до первого открытия вкладки такого типа эндпоинт отвечает `Schema not yet synced`, и `create_chart` / `update_chart` / `create_chart_doc` **молча пропускают валидацию** — неверный путь применится и уронит рендер. Для редкого типа схему брать из `propertyControls` компонента или сначала открыть вкладку этого типа у пользователя.
- Данные серий — массивы объектов `{id, value, hidden}`; категории тоже.

## 5. Карта оформления

| Задача            | Путь                                                                                                                                                                                                                             |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Заголовок         | `title.text`, **`title.isVisible`**, `title.fontSize`, `title.align`, `title.txtColor`                                                                                                                                           |
| Описание/источник | `caption.items[0].value.text`, **`caption.isVisible`**, `...fontSize`, `...align`                                                                                                                                                |
| Легенда           | `legend.isVisible`, `legend.fontSize`, `legend.iconSize`, `legend.align`                                                                                                                                                         |
| Оси               | `xAxis/yAxis`: `isVisible`, `labelText`, `isLabelVisible`, `color`, `labelColor`, `tickFontSize`, `tickSize`, `tickOrder` (=`reversed`), `domain`, `domainMin/Max(+Value)`, `isTicksAuto`, `tickCountValue`, `tickCountAccuracy` |
| Сетка             | `grid.gridHoriz`, `grid.gridVert`, `grid.gridColor`                                                                                                                                                                              |
| Отступы           | `chartSettings.margin.isPerSide` + `top/right/bottom/left`                                                                                                                                                                       |
| Аннотации         | `refDots.items[i].value.*` (точка + подпись), `refLines`, `refAreas`                                                                                                                                                             |

## 6. Предпочтения пользователя (обязательно)

- **Отступы ≥ 40 px со всех сторон**: `margin.isPerSide = true`, `top/right/bottom/left ≥ 40`. Справа больше, если там подписи серий.
- **«Добавь заголовок/описание» = включить видимость** (`title.isVisible` / `caption.isVisible = true`), а текст — дополнительно.
- **Заголовок, описание и легенда — по центру по умолчанию**: `title.align = "center"`, `caption.items[0].value.align = "center"`, `legend.align = "center"`. Левое выравнивание — только по явной просьбе.
- Проверять результат в `chartSettings`, а не только в `chartUI`.
- Не использовать node для разбора ответов: `curl` + `python3`.
- **Исходный код проекта не изменять** (`src/**`): работать только через действия редактора/API. Если в коде приложения есть баг, мешающий визуализации, — сообщить о нём и подобрать обходной путь, а не править файлы.

## 7. Визуальный стиль проекта

База — **чёрный и серый**, выделение — **красный `#EE4444`**. Сильный контраст, минимум цвета.

Палитра:

| Роль                                 | Цвет                                                   |
| ------------------------------------ | ------------------------------------------------------ |
| Текст, подписи, тики                 | `#000000` / `#111111`                                  |
| Основные данные (линии/бары/области) | `#111111`                                              |
| Контекст                             | `#666666` (medium grey), `#999999` для второстепенного |
| Акцент / выделение                   | **`#EE4444`** (`rgba(238, 68, 68, 1)`)                 |
| Hairline сетки и рамок               | `#eeeeee` / `#dddddd`                                  |
| Фон                                  | `#FFFFFF`                                              |

Правила:

- **Красный — только для выделения** смыслового подмножества (улучшившиеся, аномалия, ключевая серия), не для декора. Не более 1–2 акцентных элементов на график.
- Иерархия — **толщиной + цветом**: акцент `3 px` и `#EE4444`, контекст `1 px` и серый/чёрный. Цвет без толщины не использовать.
- Смысл не должен держаться на одном цвете: у выделенной серии всегда есть подпись или положение, объясняющее выделение.
- **Direct labels вместо легенды**: подписи серий у последней точки, легенда выключена.
- Заголовок — **утверждение** (≈ ≤ 40 знаков), не «Динамика…»/«Revenue Chart». Выравнивание — **по центру** (см. §6).
- Сетка — hairline, только горизонталь; никаких градиентов, декоративных линий, иконок, теней.
- Источник данных — в `caption`.
- Честные шкалы; для осей рангов `tickOrder: true` (инверсия), честная подпись.
- Кегль читаемый: подписи ≥ 14–16 px, примечания ≥ 12–13 px; контраст текста к фону — не ниже WCAG AA
- Используем нашу палитру только при создании нового графика, все цвета по умолчанию меняем даже если элементы не обвновились или не видны
- При смене типа графика или обновлении существующего стараемся сохранить палитру, которая уже используется

### 7.1 Инвентарь цветов — проходить ВСЕГДА (и при создании, и при перекраске)

У каждого контрола свой цвет; «поменял цвет оси» ≠ «поменял подпись оси». Проверять и менять все существующие в `chartUI`.

**Сначала сверять наличие пути со схемой** (`GET /api/chart-schema/{Type}`): если контрола нет — цвет ему не назначать (иначе `createChartSettings` падает, см. §8 п.11). Например, у `Scatter` есть `zAxis.dotsMinSize/dotsMaxSize/labelText/units/useLocale`, но **нет** `zAxis.labelColor`.

| Где                        | Пути                                                                                                                            |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----- | ------------------------------------------------------------------------------------------------------------ |
| Фон                        | `layoutSettings.background`                                                                                                     |
| Оси                        | `xAxis.color` (тики), `xAxis.labelColor` (заголовок оси); `yAxis.color`, `yAxis.labelColor`; у `Scatter` ещё `zAxis.labelColor` |
| Сетка                      | `grid.gridColor`                                                                                                                |
| Серии (Line/Area/Bars/…)\* | `lines                                                                                                                          | areas | bars.items[i].value.lineColor / areaColor / barColor / dotsColor / labelsColor / titleColor / titleDotColor` |
| Серии (Scatter)            | `scatters.items[i].value.dotsColor / lineColor / labelsColor`                                                                   |
| Подписи значений (Bars)    | `chartSettings.labelsColor`, `chartSettings.summaryLabelsColor`, `chartSettings.bgColor`                                        |
| Аннотации                  | `refDots…dotColor / labelColor / labelLineColor`, `refLines…lineColor / labelColor`, `refAreas…fillColor / strokeColor`         |
| Текст                      | `title.txtColor`, `caption.items[0].value.txtColor`, `legend.txtColor`, `tooltip.txtColor / bgColor / cursorColor`              |

\* Цвета серий лежат в коллекциях оформления (`lines`/`areas`/`bars`/`scatters`), даже если элемент скрыт или не отрисован.

**Проверка результата:** после правок в `chartUI` не должно остаться ни одного дефолтного голубого `rgba(17, 153, 238, …)` (и `#1199EE`). Дешёвый способ — пройти по JSON и посчитать вхождения строки `17, 153, 238`; должно быть `0`.

## 8. Грабли и лекарства

1. **`[]` в пути** → «Укажите конкретный индекс»: заменить на `items.0`.
2. **Путь без `.value.`** → «не содержит .value.»: обернуть (`areas.items.0.value.areaColor`).
3. **Действие «применено», а данных нет** — reducer бросил исключение (путь в несуществующем узле) и `dispatch` проглотил ошибку. Проверять `updatedAt`: если не обновился — путь неверный.
4. **Подписи серий у `Line` — это `showTitle`** (`lines.items[i].value.showTitle = true`, `titleColor`, `titleFontSize`, `showTitleDot: false`), подпись ставится справа от последней точки. Если подписей «не видно» — почти всегда **не хватает `margin.right`** (нужно ≈ 150–200): текст уходит за край SVG и обрезается. `refDots` для подписей не нужны.
   Проверено экспериментом: `showTitle = false` → подписи исчезают; `true` → появляются. У `CustomizedDotLabel` есть `defaultProps = { isX: true, isY: true, xCenter: 0, yCenter: 0 }`, поэтому координаты берутся из `viewBox` точки. **Урок:** прежде чем делать выводы о поведении компонента, дочитывать файл до `defaultProps`/`displayName` и проверять гипотезу переключением настройки, а не только чтением кода.
5. **Подписи обрезаются справа** — это не баг координат: нужен `margin.right` (≈ 150–200) или `labelPosition: "L"`.
6. **Сетка «не на всех тиках»** — тики авто (`d3.ticks` даёт круглые значения). Для целочисленной шкалы: `domain: false`, `domainMin/Max: "custom"` + значения, `isTicksAuto: false`, `tickCountValue`, `tickCountAccuracy: true`.
7. **`dimensions.*` через `update_chart`** запрещены (нужен `UPDATE_DATA_TYPE_TO_NUMBER`); через прямой API — можно, но помнить про конвертацию данных.
8. **Много инстансов API / редеплой** → состояние «мигает» или пропадает: адресовать конкретный `clientId`, не полагаться на «последнюю» вкладку.
9. **`chartSettings` может отстать на один цикл** от `chartUI` — перечитать состояние через 2–3 с (снапшот дебаунсится 200 мс), это нормально.
10. **Батчи действий.** До фикса (2026-12) из 10–32 действий терялся хвост: снапшоты `POST /api/state` уходили на каждый `dispatch` асинхронно и приходили не по порядку (last-write-wins). После добавления дебаунса снапшота (200 мс) проверено: батчи **10 и 25 действий применяются целиком**. Упавшее действие изолировано per-action `try/catch` (пишется `console.error`), остальные применяются.
11. **НИКОГДА не добавлять в `chartUI` ключи, которых нет в контролах типа.** `createChartSettings` (utils.tsx, ветка Group) делает `groupPropertyControl[k].type`; для несуществующего ключа это `TypeError: Cannot read properties of undefined (reading 'type')` → **пустой экран** и падение каждого `dispatch` (в т.ч. служебного `updateChartSize`). Проверено на `zAxis.labelColor` у `Scatter`: у `zAxis` есть только `dotsMinSize`, `dotsMaxSize`, `labelText`, `units`, `useLocale`. Правило: любой цветовой/настроечный путь сначала сверить со схемой (`GET /api/chart-schema/{Type}`) или `propertyControls` в коде; не «додумывать» имена по аналогии с другими осями. Лечение: убрать лишний ключ из состояния (`POST /api/state`) и перезагрузить вкладку — сам браузер из этого состояния не выйдет.
12. **Сервер сам фильтрует невалидные пути (с 2026-12).** `POST /api/state` сверяет `chartUI` со схемой и **отбрасывает** листья, которых в схеме нет, возвращая `{ok, stripped:[...]}`; клиент пишет их в консоль как `[agent-sync] сервер отбросил неизвестные пути chartUI`. `POST /api/state/actions` не ставит в очередь действия с несуществующим путём, а возвращает `{queued, total, rejected:[{name, reason}]}`. Непустой `stripped` при обычной работе — признак рассинхрона схемы (проверить §8 п.9/§4), а не повод игнорировать. Исключение — дублирующийся ключ `FusedNumber`: `createUISettings` сам генерирует `chartSettings.<key>.<key>` (например `barRadius.barRadius`, `margin.margin`), которого в схеме нет, сервер его штатно отбрасывает. Такой `stripped` — шум, а не рассинхрон.
13. **Ответ `create_chart`/`update_chart` — это отчёт, а не «готово».** Формат: примененные изменения + `rejected[]`, где у каждого отклонённого есть `reason` и `validSiblings` (реальные контролы той же группы). Действовать так: **переотправлять только `rejected`**, пути брать из `validSiblings` или `get_chart_schema`, никогда не «исправлять» их придумыванием новых имён. Если применено 0 — не зацикливаться: прочитать `validSiblings`, при их отсутствии запросить схему, при повторном отказе того же пути — сообщить пользователю, а не повторять попытку.

## 9. Чек-лист перед ответом

- [ ] Тип графика и `clientId` названы; действие адресовано нужной вкладке.
- [ ] `chartUI` **и** `chartSettings` показывают новое значение.
- [ ] `updatedAt` свежий (< 10 с) — значит приложение применило.
- [ ] **Пройден инвентарь цветов (§7.1)**: в `chartUI` осталось `0` вхождений `17, 153, 238` / `#1199EE` (даже в скрытых контролах), палитра — чёрный/серый + `#EE4444` только на акценте.
- [ ] Отступы ≥ 40 px; заголовок/описание включены, если просили.
- [ ] Нет легенды при direct labels; цвета соответствуют палитре; сетка hairline.
- [ ] Если что-то не применилось — сообщить причину (вкладка неактивна / путь неверный), а не «готово».

## 10. Рецепты

**Создать Line по таблице «категории × серии»**

1. `UPDATE_CHART_TYPE` = `Line` → дождаться применения;
2. `dataSeries.items` = `[{value:{lines:[{id,value,hidden}…]}, hidden:false, collapsed:false}…]`;
3. `dataItems.items` = категории; 4) `lines.items` = стили (имя + цвета) по числу серий.

**Перекрасить «весь голубой» в другой цвет** — обойти `chartUI` рекурсивно, собрать пути со значениями `rgba(17, 153, 238, …)`, заменить, сохранив альфу (`rgba(0,0,0,<alpha>)`).

**Подписать серии** — `refDots.items` = по одному на серию: `{xCoordinateCategory: <последняя категория>, yCoordinateNumber: <значение>, showLabel: true, name, labelPosition: "R", labelFontSize: 16, labelColor: black, dotSize: 4}` + `refDots.isVisible: true`.

**Инверсия оси рангов** — `yAxis.tickOrder: true`.

---

# Часть II. Выбор типа графика по данным и `create_chart`

Основано на анализе `src/components/charts/charts.tsx` и `applyPropertyControls` каждого компонента (актуально на 2026-12).
Важно: API работает не с «xKey/yKeys», а с **путями `chartUI`** — данные раскладываются по коллекциям конкретного типа.

## 11. Реестр типов (ground truth)

| Группа в меню | Ключи `Charts` (значение для `create_chart.type`)                                                                                   |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Line & Area   | `Area`, `AreaStacked`, `Line`, `Stream`                                                                                             |
| Bars          | `Bars`, `BarsGroups`, `BarsStacked`, `Bullet`, `Waterfall`                                                                          |
| Hierarchy     | `HierarchyForceDirected`, `HierarchySunburst`, `HierarchyTree`, `HierarchyTreeRadial`, `HierarchyTreemap`, `HierarchyTreemapNested` |
| Scatter       | `Scatter`                                                                                                                           |
| Other         | `Heatmap`, `Lollipops`, `ProgressCircle`, `Radar`, `Range`, `Sankey`, `Venn`                                                        |
| Examples      | `ExampleHeatmap`, `ExampleScatter`, `ExampleSunburst` (готовые демо-данные, для реальных данных не использовать)                    |

**Чего в проекте нет:** `Pie`, `Donut`, `Bubble`, `Gauge`, `Column` (горизонтальность задаётся `chartSettings.chartLayout`), `Spline` (тип интерполяции — `chartSettings.lineType`/`areaType`).

## 12. Контракты данных по семействам

Категориальные/числовые оси — `dimensions`; элементы массивов всегда в обёртке `{id, value, hidden}`; элементы коллекций — `{value: {...}, hidden, collapsed}`.

### 12.1 Ось категорий + ряды значений (Area, AreaStacked, Line, Stream, Bars, BarsGroups, BarsStacked, Bullet, Waterfall, Lollipops, Radar)

| Что                | Путь                                                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------- |
| Категории оси X    | `dataItems.items[i].value`                                                                                                                             |
| Значения j-й серии | `dataSeries.items[j].value.<key>[i].value`, где `key` = `lines` (Line) / `areas` (Area*, Stream, Radar) / `bars` (BarsGroups, BarsStacked, Bullet, Waterfall, Lollipops). **У `Bars` форма плоская:** значения лежат в `dataSeries.bars[i]` (без `items[j].value`), а стили серии — не в коллекции, а в `chartSettings` (`barColor`, `barGap`, `barRadius`, `showLabels`, `labelsColor`, `bgColor`); коллекции `bars.items` у этого типа нет. |
| Типы осей          | `dimensions = {items: "string"                                                                                                                         | "number", <key>: "number"}` |
| Оформление серии   | `lines.items[j].value.*` / `areas.items[j].value.*` / `bars.items[j].value.*` (имя серии — `.name`)                                                    |

```json
// «год / две школы»
dataItems.items = ["2024","2025","2026"]
dataSeries.items = [
  { "value": { "lines": [ {"id":0,"value":1,"hidden":false}, {"id":1,"value":1,"hidden":false}, {"id":2,"value":1,"hidden":false} ] }, "hidden": false, "collapsed": false },
  { "value": { "lines": [ {"id":0,"value":2,"hidden":false}, {"id":1,"value":2,"hidden":false}, {"id":2,"value":2,"hidden":false} ] }, "hidden": false, "collapsed": false }
]
lines.items = [ { "value": { "name": "СУНЦ МГУ", "lineColor": "rgba(17,17,17,1)", "lineStrokeWidth": 1, ... } }, ... ]
```

Правила: длина каждой серии = длине `dataItems.items`; `BarsGroups` осмыслен на 2+ сериях; `BarsStacked`/`AreaStacked`/`Stream` — для частей целого по категориям/времени.

### 12.2 Min–max по категориям (`Range`)

Две группы значений на категорию (не коллекции — без `items[j].value`):

```json
dataItems.items   = [ {"id":0,"value":"A","hidden":false}, … ]
dataSeries.bars   = [ {"id":0,"value":10,"hidden":false}, … ]   // нижняя граница
dataSeries2.bars2 = [ {"id":0,"value":25,"hidden":false}, … ]   // верхняя граница
dimensions        = { "items": "string", "bars": "number", "bars2": "number" }
```

### 12.3 Две числа + размер (`Scatter`)

| Что        | Путь                                                                            |
| ---------- | ------------------------------------------------------------------------------- | --------------------------------------- |
| Ряды       | `dataSeries.items[j].value.X[]`, `.Y[]`, `.Z[]` (пузырёк = размер), `.Labels[]` |
| Типы       | `dimensions = {X:"number", Y:"number"                                           | "string", Z:"number", Labels:"string"}` |
| Оформление | `scatters.items[j].value.*` (`dotsColor`, `dotsSize`, `showLabels`…)            |

`dataItems` у Scatter **нет** — обе оси живут в `dataSeries`.

```json
dataSeries.items[0].value = {
  "X": [{"id":0,"value":12,"hidden":false}, {"id":1,"value":80,"hidden":false}],
  "Y": [{"id":0,"value":5,"hidden":false},  {"id":1,"value":44,"hidden":false}],
  "Z": [{"id":0,"value":10,"hidden":false}, {"id":1,"value":90,"hidden":false}],
  "Labels": [{"id":0,"value":"A","hidden":false}, {"id":1,"value":"B","hidden":false}]
}
```

### 12.4 Плоская матрица (`Heatmap`)

```json
dataX.X        = [1,2,3, 1,2,3, …]     // длина = строки × столбцы, построчно
dataY.Y        = [1,1,1, 2,2,2, …]
dataWeights.Weights = [0.1,0.9,0.4, …] // та же длина
dimensions = {X:"number", Y:"number", Weights:"number"}
```

### 12.5 Поток (`Sankey`)

| Что   | Путь                                                                                         |
| ----- | -------------------------------------------------------------------------------------------- |
| Узлы  | `nodes.items[i].value` (`name`, цвет) + `nodesValues.items[i].value`                         |
| Связи | `linksValues.items[k].value = {value, nodesIdSource, nodesIdTarget}` (id — из `nodesValues`) |
| Типы  | `dimensions = {source:"string", target:"string", value:"number"}`                            |

```json
linksValues.items = [
 {"value":{"value":10,"nodesIdSource":"A","nodesIdTarget":"B"},"hidden":false,"collapsed":false},
 {"value":{"value":5, "nodesIdSource":"B","nodesIdTarget":"C"},"hidden":false,"collapsed":false}
]
```

### 12.6 Иерархии (`Hierarchy*`)

| Что                        | Путь                                                  |
| -------------------------- | ----------------------------------------------------- |
| Уровни (по строке на лист) | `dataSeries.items[j].value.Hierarchy[i]`              |
| Веса                       | `dataWeights.Weights[i].value`                        |
| Типы                       | `dimensions = {Hierarchy:"string", Weights:"number"}` |

Формат нетипичный (транспонирование колонок уровней + веса), поэтому для реальных данных **надёжнее задать через UI/схему**, а не собирать вручную.

### 12.7 Пересечения множеств (`Venn`)

| Что         | Путь                                                                                                                        |
| ----------- | --------------------------------------------------------------------------------------------------------------------------- |
| Круги       | `circles.items[i].value` (цвет/подпись) + `circlesValues.items[i].value = {id, name, value}`                                |
| Пересечения | `intersections.items[i].value` (цвет) + `intersectionsValues.items[i].value = {circleIdFirst, circleIdSecond, value, name}` |

### 12.8 Одно число (`ProgressCircle`)

```json
value = 72            // 0…100, отображается как доля
markValue = 80        // опциональная «цель»
```

## 13. Алгоритм выбора типа

1. **Временная колонка** (год, месяц, дата):
   - 1–3 ряда → `Line`; «площадная» подача → `Area`;
   - части целого во времени → `AreaStacked` / `Stream`.
2. **Категория + число**:
   - сравнение → `Bars` (1 ряд), `BarsGroups` (несколько рядом), `BarsStacked` (сумма и состав);
   - ранжирование по одному значению с акцентом → `Lollipops`;
   - цель/факт или интервалы → `Bullet`, `Range`;
   - накопление/изменение (мост) → `Waterfall`.
3. **Две числовые колонки** → `Scatter` (третья числовая — размер, `Z`).
4. **Доли целого без времени** → `HierarchyTreemap` (площади), `BarsStacked` (100%), `ProgressCircle` (одна доля).
5. **Иерархия (родитель → потомок)** → `HierarchyTree`, `HierarchyTreemap` / `HierarchyTreemapNested`, `HierarchySunburst`, `HierarchyForceDirected` / `HierarchyTreeRadial` (сеть/радиальная подача).
6. **Источник → цель → значение** → `Sankey`.
7. **Матрица «категория × категория»** → `Heatmap`.
8. **Многомерный профиль по категориям** → `Radar`.
9. **Пересечения/общие элементы** → `Venn`.

## 14. Формирование `create_chart`

```
create_chart(clientId, type, overrides: {path, value}[])
```

Порядок применения: `SELECT_CHART` (вход в редактор + сброс на дефолты типа) → затем `overrides` по порядку. Поэтому **всё содержимое данных передаётся в overrides** — иначе останутся демо-данные типа.

Минимальный набор для «категории + ряды»:

```json
[
 {"path":"dataSeries.items","value":[ …серии… ]},
 {"path":"dataItems.items","value":[ {"id":0,"value":"2024","hidden":false}, … ]},
 {"path":"lines.items","value":[ …стили с .name… ]},
 {"path":"title.text","value":"Утверждение, не описание"},
 {"path":"title.isVisible","value":true},
 {"path":"chartSettings.margin.isPerSide","value":true},
 {"path":"chartSettings.margin.top","value":40},
 {"path":"chartSettings.margin.right","value":180},
 {"path":"chartSettings.margin.bottom","value":40},
 {"path":"chartSettings.margin.left","value":40}
]
```

Обязательные оговорки:

- Пути с `[]` заменять на индекс; `dimensions.*` через MCP `create_chart`/`update_chart` запрещены — типы осей выставляются отдельно (`UPDATE_DATA_TYPE_TO_NUMBER` или прямым действием в API).
- `create_chart` сам открывает редактор (`SELECT_CHART`) и валидирует пути по схеме типа — руками `SELECT_CHART` отправлять не нужно.
- Длина массивов должна совпадать: `dataItems.items` ↔ каждая серия ↔ элементы оформления (`lines/areas/bars.items`).
- После `create_chart` обязательно перечитать состояние: `create_chart` только ставит действия в очередь, а приложение применяет их через 1.5 с (в фоне — дольше).
- Не подошёл ни один тип или данных мало — задать один уточняющий вопрос («сравнить или показать тренд?»), а не строить «на глаз».

# Часть III. Презентации (колоды)

Колода — это данные на API, а не файл сборки. Приложение рендерит её в режиме `?deck=<id>`: графики на слайдах — те же компоненты, что в редакторе (`getChart`), без iframe. Ни сборок, ни деплоев при правках.

## 15. Инструменты

| Инструмент           | Что делает                                                                                                                                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `get_deck`           | читает колоду из Firestore: заголовок, число слайдов, по каждому — `headline`, `subheadline`, `source`, `chartRef`, тип графика, владелец и число точек. `chartUI` — только по `includeChartUI: true`        |
| `set_deck`           | публикует колоду целиком (`deckId`, `title`, `slides[]`). Слайд рисует либо график по `chartRef`, либо произвольный `html`; инлайновых графиков нет. Новую колоду помечает `createdBy: "agent"`              |
| `patch_slide`        | правит один слайд: `headline`, `subheadline`, `html`, `body`, `source`, `height`. Слайд ищется по `index` или `match`                                                                                         |
| `attach_chart`       | берёт состояние вкладки (`clientId`), сохраняет в `charts` как агентский график и ставит `chartRef` в слайд                                                                                                  |
| `create_chart_doc`   | создаёт документ графика **без вкладки**: из полного `chartUI` или из шаблона `base` (chartRef существующего графика) + `changes`                                                                           |
| `get_chart_by_ref`   | читает график по `chartRef` без вкладки: тип, владелец, число точек, по флагу — полный `chartUI`                                                                                                              |
| `patch_chart`        | правит график по `chartRef` без вкладки: `changes: [{path, value}]`, пути валидируются по схеме типа                                                                                                          |
| `remove_slide_chart` | убирает график со слайда: агентский удаляется и из `charts`, пользовательский — только теряет ссылку                                                                                                          |
| `delete_slide`       | удаляет слайд из агентской колоды; осиротевший агентский график удаляется                                                                                                                                    |
| `delete_chart`       | удаляет агентский график; ссылки в агентских колодах снимаются, при использовании в чужой колоде удаление отменяется                                                                                        |
| `delete_deck`        | удаляет агентскую колоду вместе с её агентскими графиками                                                                                                                                                    |
| `read_sheet`         | читает Google-таблицу: заголовки, строки, период, числовые колонки, deep-ссылку с диапазоном                                                                                                                 |

Ссылка для просмотра: `https://getchart-online.web.app/?deck=<deckId>` (+ `#<index>` или `&slide=<index>`). `clientId` для колоды не нужен — она лежит в Firestore.

**Нумерация слайдов.** В URL/API и в `get_deck` индекс **0-based** (`&slide=0` — первый слайд), а вьюер показывает **1-based** («1 / 8»). Если пользователь говорит «убери слайды 3 и 5», это скорее номера из подвала — сверить с `get_deck` и переспросить, если выбор неочевиден.

`claim_legacy_deck(deckId)` — разово проставляет `createdBy: "agent"` колоде, созданной до учёта авторства (только если авторство пустое и все её графики агентские). Нужно, чтобы агент мог дальше править такую колоду; чужие колоды не захватывает.

### 15.2 Контент слайда — произвольный HTML

Контентная часть слайда — поле `html`: любая разметка, которую генерирует агент. Схемы нет и не будет (`stats`, колонки, «ключевые цифры» — не поля данных). Вьюер рисует только каркас: заголовок, подзаголовок, подвал с источником и счётчиком, а также выбор между `chartRef` и `html`.

- `html` и `chartRef` взаимоисключающие: либо график, либо разметка.
- **Счётчики слайдов:** в `html` работают плейсхолдеры `{{slide}}` (номер текущего слайда) и `{{count}}` (всего слайдов); подстановка идёт на рендере, поэтому цифра не расходится при добавлении/удалении слайдов. Нумерация — с 1 и с ведущим нулём: `{{slide}} / {{count}}` → `03 / 08`. Не хардкодить «01 / 06».
- Оформление задаёт сам HTML — инлайн-стили или `<style>` прямо в `html`. Классы лучше префиксовать по колоде (`.oct-kpi__value`), чтобы не пересечься с приложением.
- Перед вставкой HTML прогоняется через санитайзер: `script`, `iframe`, `object`, `embed`, `link`, `meta`, `base`, `form`, `input`, `button`, `textarea`, `select`, `on*`-атрибуты и `javascript:`-ссылки вырезаются; `<style>` и инлайн-стили сохраняются.
- Шрифты и цвета берём из палитры проекта (чёрный `#111111`, серый `#666666`, акцент `#EE4444`), размеры — через `clamp()`, чтобы слайд жил на любом экране.

**Шаблон презентации — это работа агента, а не поле данных.** В рамках одной колоды слайды должны выглядеть одинаково, поэтому агент держит свой шаблон сам: один раз придумывает набор классов/структуру и переиспользует их в `html` каждого слайда. Если шаблон нужно передать другому агенту или восстановить в новой сессии — он живёт в скилле (редкий случай), а не в схеме документа.

### 15.1 Владение: что агенту можно

| Объект   | Признак «создал агент» | Что разрешено                                                         |
| -------- | ---------------------- | --------------------------------------------------------------------- |
| Колода   | `createdBy: "agent"`   | `set_deck`, `patch_slide`, `attach_chart`, `delete_slide`, `delete_deck` |
| График   | `userId: "agent"`      | `patch_chart`, `delete_chart`, `remove_slide_chart`                    |

Чужие колоды и графики агент **не меняет и не удаляет** — инструменты возвращают ошибку с причиной (`createdBy`/`userId`). Если нужно поправить пользовательскую презентацию, это делает пользователь (редактор → «Save») или он создаёт копию.

## 16. Порядок работы

Основной путь — без вкладки редактора:

1. `set_deck(deckId, title, [{ headline: "Презентация готовится…" }])` — пользователь сразу видит слайд.
2. `read_sheet` — прочитать таблицу: колонки, период, deep-ссылку.
3. График: `create_chart_doc({type, base: <chartRef шаблона>, changes})` — документ в `charts`.
4. `set_deck` с настоящими слайдами; в слайде — `chartRef` из шага 3.
5. `patch_slide` / `get_deck` — точечные правки и проверка результата.
6. Правка самого графика — `patch_chart(chartRef, changes)`.

Путь через вкладку (когда нужна визуальная доводка в редакторе):

1. `create_chart` во вкладке — обычный путь из §2.
2. `attach_chart` — вложить готовый график в нужный слайд.
3. `patch_slide` — поправить вывод-заголовок.

## 17. Размер графика на слайде

Размером управляет **сам график**, колода только выделяет область:

- `layoutSettings.isFullscreen: true` → заполняет область слайда по обеим осям;
- `isWidthAuto` / `isHeightAuto` → заполняет соответствующую ось;
- иначе → рендерится ровно в `width`×`height` из настроек (если больше области — рамка прокручивается).

Поэтому «график не растянулся» — это не баг колоды, а `isWidthAuto/isHeightAuto/isFullscreen = false` в самом графике.

## 18. Провенанс и вывод

- `headline` слайда — **вывод** («Девушки берут 43% первых степеней при 28% всех»), а не название метрики.
- `source` — ссылка на источник: `{file, rows: [от, до], period, url}`. Показывается под слайдом со ссылкой, чтобы цифру можно было проверить за один клик.
- `chartUI` графика лучше очищать от `sourceData`/`fileData` — они на слайде не нужны и раздувают колоду.

## 19. Ограничения

- Колоды хранятся в Firestore (`decks/{id}` проекта `getchart-online`). Пишет только сервер — MCP под сервисным аккаунтом `decks-writer` (`roles/datastore.user`); клиенты читают документ по id без логина (`allow get: if true`, `list` и `write` закрыты). Поэтому редеплой API колоды больше не теряет.
- Правка через Firestore видна в браузере мгновенно (`onSnapshot`, без перезагрузки).
- Лимиты Firestore: документ ≤ 1 МиБ (наша колода ~2–10 КБ), ~1 запись/с на документ, free tier 50k чтений / 20k записей в сутки.

## 20. Данные из Google Sheets

`read_sheet(url, sheet?, gid?, limit?)` — читает лист и отдаёт `headers`, `rows`, `period`, `numericColumns` и `deepLink` вида `…/edit#gid=<gid>&range=A1:E32`.

- Ссылку на лист ставить в `source.url` слайда — рядом с `file`, `rows`, `period`.
- `gid` резолвится сам (по `htmlview`); имя листа должно совпадать точно.
- Обязательное условие: доступ «всем, у кого есть ссылка», иначе 401/403.
- Значения отдаются в том виде, как их хранит Sheets: `1.4.0` превращается в `1.4.2000`. Версию/дату в тексте слайда брать из соседних колонок или просить хранить как текст.

Сборка графика из листа: категории — `dataItems.items`, значения — `dataSeries.items.0.value.lines`, оба массива ставятся одним `UPDATE_CHART_SETTINGS` (сервер принимает их как листья, содержимое не трогает).

## 21. Грабли именно слайдов

- **Фоновая вкладка не применяет действия.** Если вкладка с графиком неактивна, `UPDATE_CHART_SETTINGS` приходит в очередь, но состояние не меняется. Проверять по `/api/state` и переключаться на вкладку — либо править `chartUI` локально и публиковать колоду через `set_deck`.
- **В режиме слайда ось Y всегда от нуля.** При `isFullscreen`/`chartLayout` компонент передаёт в Recharts `domain={false}`, поэтому `yAxis.domainMin` не действует. Для «плоских» рядов (1248 → 1901) это нормально, но вывод в заголовке должен объяснять масштаб.
- **Много категорий.** 31 подпись «01.10» сливается: подписи делать короткими (`1`…`31`), расшифровку — в `subheadline`/`xAxis.labelText`.
- **Подпись оси Y и заголовок ряда** наезжают на деления и обрезаются у правого края. Проще выключить (`yAxis.isLabelVisible: false`, `lines.items.0.value.showTitle: false`) — смысл уже есть в заголовке слайда.
- **Текстовый слайд** скроллится внутри рамки (`overflow: auto`), поэтому длинный `body` не обрезается, но и не «ужимается» — текст держать короче 5–6 строк.

## 22. Где живёт график

Колода **не хранит данные графиков** — только ссылки:

```json
// decks/{id}.slides[1]
{ "headline": "…", "chartRef": "<id документа charts>" }
```

- Графики — в общей коллекции `charts`: `{chartName, userId, updated, chart: {chartType, chartSettings?, chartUI}}`.
- **Только `chartUI`** — полное состояние как в редакторе. Компактного формата (`spec`, `categories/series`) больше нет: ни на слайде, ни в документе графика.
- Агентские графики помечены `userId: "agent"`, колоды — `createdBy: "agent"`; по этим признакам отличаем своё от пользовательского (§15.1).
- Если документа нет или `chartRef` битый — на слайде «Chart not found — the link is invalid».
- Документ без `chartUI` считается невалидным: вьюер и панель правки пишут «chart document has no saved state».

## 23. Как положить график на слайд

Три способа, все заканчиваются одним — в слайде появляется `chartRef`:

1. **Из вкладки:** `attach_chart(deckId, clientId, index|match)` — берёт живое состояние графика и сохраняет его документом (`userId: "agent"`).
2. **Без вкладки, из шаблона:** `create_chart_doc({type, base: "<chartRef шаблона>", changes: [{path, value}], name})` — копирует `chartUI` существующего графика и применяет правки. Так собирается новый график, когда вкладки нет: шаблоном берётся любой агентский график **того же типа** (например, график слайда `october`). Если тип шаблона другой, инструмент вернёт `В chartUI неизвестные контролы для «Type»` — переносить данные между типами нужно вручную (§12).
3. **Готовым `chartUI`:** `create_chart_doc({type, chartUI})` — если состояние уже есть целиком; неизвестные контролы отклоняются с перечнем.

Дальше — `set_deck` со ссылкой:

```json
{ "headline": "…", "source": {…}, "chartRef": "<id из create_chart_doc>" }
```

Правки самого графика после создания — `patch_chart(chartRef, [{path, value}])`; пути и значения те же, что в `update_chart` (§4, §5), проверяются по схеме типа. Новый график из листа: `create_chart_doc({type, base})` → `patch_chart` с `dataItems.items` и `dataSeries.items.0.value.<коллекция>` (§20).

**Копия колоды / дубликат слайда.** Графики вместе с колодой не копируются — у копии должен быть свой документ, иначе правки в одной колоде затронут другую:

1. `get_deck` — взять текущие слайды (headline, subheadline, html, source, chartRef).
2. Для каждого `chartRef` — `create_chart_doc({type: <chartType из get_deck>, base: <chartRef>, name})`.
3. Собрать новый массив: ненужные слайды выбросить, копируемые — вставить в нужное место, у всех подменить `chartRef` на новые.
4. `set_deck` с новым `deckId` и `title`. Исходная колода и её графики не меняются; счётчики `{{count}}` на обложке пересчитаются сами.

- Слайд открывается в режиме колоды: `←`/`→`/`Space`, `f` — полный экран, `#<index>` — номер слайда.
- `chartUI` перед сохранением полезно чистить от `sourceData`/`fileData` — они на слайде не нужны и раздувают документ.

## 24. Грабли слайдов

- **Много категорий.** 31 подпись «01.10» сливается: подписи делать короткими (`1`…`31`), расшифровку — в `subheadline`/`xAxis.labelText`.
- **В режиме слайда ось Y всегда от нуля.** При `isFullscreen`/`chartLayout` компонент передаёт в Recharts `domain={false}`, поэтому `yAxis.domainMin` не действует.
- **Подпись оси Y и заголовок ряда** наезжают на деления и обрезаются у правого края — выключать (`yAxis.isLabelVisible: false`, `lines.items.0.value.showTitle: false`).
- **Аннотации на плотных бар-чартах.** `refDots` с подписями (31 столбец) перекрывают бары и обрезаются сверху/снизу. Для таких графиков держать вертикальные `refLines` (даты релизов), а `refDots.isVisible: false`.
- **Текстовый слайд** скроллится внутри рамки (`overflow: auto`): длинный `body` не обрезается, но и не ужимается — держать короче 5–6 строк.
- **Цифры из CSV в кавычках.** `"1248"` при грубом `split(",")` превращается в `NaN` и на слайде получаются нули: данные брать только через `read_sheet`, а не парсить таблицу руками.

## 25. Правка графика из презентации (сценарий «в редакторе»)

В подвале слайда с графиком есть ссылка **«Edit chart»**:

```
https://getchart-online.web.app/?deckEdit=<deckId>&slide=<index>
```

Что происходит:

1. Вкладка читает `decks/{id}` и `charts/{chartRef}` и кладёт полное состояние (`chartUI`) в редактор через `LOAD_CHART_SETTINGS_FROM_DB`. Документ без `chartUI` открыть нельзя.
2. Дальше это обычная вкладка редактора со своим `clientId`: работают и панели интерфейса, и агент (`create_chart` / `update_chart`).
3. Кнопка **«Save»** в панели слайда зовёт `POST /api/deck/<id>/slides/<n>/chart` с `{clientId, chartRef}`; сервер берёт живое состояние вкладки, обновляет `charts/{chartRef}` (пишет `chartUI`) и оставляет `chartRef` на слайде. Зрители видят правку сразу (`onSnapshot`).
4. **Статус кнопки честный:** `Save` неактивна, пока в `chartUI`/`chartSettings` нет правок (`firebase.isCurrentChartSaved`), и зажигается после первого изменения; успешное сохранение снова её гасит.
5. **Подтверждения:** смена типа графика в режиме `deckEdit` **всегда** спрашивает подтверждение (`Deck change type`) — новый тип начинается с дефолтов, данные и настройки текущего графика теряются; «View on slide» спрашивает, если есть несохранённые правки. Оба диалога — общий `Save chart alert`.
6. **Смена типа** сохраняет `chartRef` слайда (связь не рвётся) и помечает состояние изменённым, чтобы новый тип можно было записать в слайд кнопкой `Save`.
7. **Выход из аккаунта** в режиме `deckEdit` график не сбрасывает: меняется только `isSignedIn`. Библиотечный блок (название графика, «Save changes», «New») в этом режиме скрыт, вместо него — обычная выпадашка типа.

Когда выбирать этот путь: пользователь говорит «хочу покрутить сам» или нужна тонкая настройка, которой нет в готовом шаблоне. Точечные правки («сделай красным», «поменяй тип») дешевле делать `patch_chart` — вкладка для них не нужна.

Ограничения:

- Сохранить может любой, у кого открыта вкладка с этим `deckId` — `clientId` играет роль capability, отдельной авторизации нет.
- Конфликт версий не отслеживается: последний сохранивший выигрывает. Если нужно, сравнивайте `charts/{id}.updated` до и после.
- `patch_chart` и вкладка могут разойтись: если у пользователя открыта вкладка с тем же графиком, её «Save» перезапишет правки агента. Предупреждайте об этом.
