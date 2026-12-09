// server/api.js
const express = require("express");
const cors = require("cors");
const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json({ limit: "10mb" }));

// ---------- Хранилище по clientId ----------

/** clientId -> snapshot */
const stateSnapshots = new Map();
/** clientId -> actions[] */
const pendingActions = new Map();
/** clientId -> timestamp последнего обращения (для очистки старых) */
const lastSeen = new Map();

const CLIENT_TTL_MS = 30 * 60 * 1000; // 30 минут

// Периодическая очистка мёртвых клиентов
setInterval(
  () => {
    const now = Date.now();
    for (const [clientId, ts] of lastSeen.entries()) {
      if (now - ts > CLIENT_TTL_MS) {
        stateSnapshots.delete(clientId);
        pendingActions.delete(clientId);
        lastSeen.delete(clientId);
        console.log(`[cleanup] removed client ${clientId}`);
      }
    }
  },
  5 * 60 * 1000,
);

function touch(clientId) {
  lastSeen.set(clientId, Date.now());
}

function requireClientId(req, res) {
  const clientId = req.body?.clientId || req.query?.clientId;
  if (!clientId || typeof clientId !== "string") {
    res.status(400).json({ error: "clientId is required (body or query)" });
    return null;
  }
  touch(clientId);
  return clientId;
}

// ---------- Валидация путей по опубликованной схеме ----------
// Клиент публикует плоский список контролов типа в /api/chart-schema/:type.
// Это источник правды: любой путь chartUI, которого там нет, — ошибка агента,
// и он не должен попасть ни в состояние, ни в очередь действий.

/** type -> schema (плоский массив контролов), публикуется клиентом */
const schemaCache = {};

/** items.0 / items.7 -> items.# — чтобы индексы не мешали сравнению */
const normPath = (p) => String(p).replace(/\.items\.\d+/g, ".items.#");

/**
 * Служебные флаги элементов UI. Контролами не являются, в схеме их нет,
 * но они легитимны: hidden/collapsed — видимость серии, isVisible — видимость
 * коллекции, id — идентификатор элемента, margin — вложенный объект в группах
 * отступов, который создаёт сам createUISettings.
 */
const INTERNAL_KEYS = new Set([
  "hidden",
  "collapsed",
  "isVisible",
  "id",
  "margin",
]);

function isInternalPath(path) {
  const parts = String(path).split(".");
  return INTERNAL_KEYS.has(parts[parts.length - 1]);
}

/**
 * Карта допустимых путей для типа: нормализованный путь -> тип контрола.
 * null — схемы ещё нет, проверить нельзя (fail-open).
 */
function getAllowedControls(type) {
  const schema = type && schemaCache[type];
  if (!Array.isArray(schema) || schema.length === 0) return null;
  const controls = new Map();
  for (const control of schema) {
    if (control && typeof control.path === "string") {
      controls.set(normPath(control.path), String(control.type || ""));
    }
  }
  return controls.size ? controls : null;
}

function getAllowedPaths(type) {
  const controls = getAllowedControls(type);
  if (!controls) return null;
  return new Set(controls.keys());
}

/**
 * Листья дерева chartUI в плоском виде (индексы нормализованы).
 * Проверяем только листья: узлы вроде items/items.0/value — обёртки,
 * которых в схеме нет по построению. Внутрь контролов типа array
 * не спускаемся: там данные, а не другие контролы.
 */
function flattenPaths(obj, controls, prefix = "", out = []) {
  if (obj === null || typeof obj !== "object") {
    if (prefix) out.push(normPath(prefix));
    return out;
  }
  if (controls && controls.get(normPath(prefix)) === "array") {
    out.push(normPath(prefix));
    return out;
  }
  if (Array.isArray(obj)) {
    const hasObjects = obj.some((i) => i !== null && typeof i === "object");
    if (!hasObjects) {
      if (prefix) out.push(normPath(prefix));
      return out;
    }
    obj.forEach((item, i) =>
      flattenPaths(item, controls, `${prefix ? prefix + "." : ""}${i}`, out),
    );
    return out;
  }
  for (const key of Object.keys(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    flattenPaths(obj[key], controls, path, out);
  }
  return out;
}

/** Пути chartUI, которых нет в схеме. Пустой массив — всё чисто. */
function findUnknownPaths(type, chartUI) {
  const controls = getAllowedControls(type);
  if (!controls || !chartUI || typeof chartUI !== "object") return [];
  const unknown = new Set();
  for (const path of flattenPaths(chartUI, controls)) {
    if (isInternalPath(path)) continue;
    if (!controls.has(path)) unknown.add(path);
  }
  return [...unknown];
}

/**
 * Копия chartUI без листьев, отсутствующих в схеме.
 * Промежуточные узлы (items, value, группы) и содержимое контролов типа
 * array сохраняются как есть.
 */
function stripUnknownPaths(obj, controls, prefix = "") {
  if (obj === null || typeof obj !== "object") {
    if (isInternalPath(prefix)) return obj;
    return controls.has(normPath(prefix)) ? obj : undefined;
  }
  if (controls.get(normPath(prefix)) === "array") return obj;
  if (Array.isArray(obj)) {
    const hasObjects = obj.some((i) => i !== null && typeof i === "object");
    if (!hasObjects) {
      if (isInternalPath(prefix)) return obj;
      return controls.has(normPath(prefix)) ? obj : undefined;
    }
    return obj
      .map((item, i) =>
        stripUnknownPaths(item, controls, `${prefix ? prefix + "." : ""}${i}`),
      )
      .filter((item) => item !== undefined);
  }
  const result = {};
  for (const key of Object.keys(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    const value = stripUnknownPaths(obj[key], controls, path);
    if (value !== undefined) result[key] = value;
  }
  return result;
}

// ---------- Старое хранилище графиков (для обратной совместимости) ----------

let charts = [];

app.get("/api/charts", (_req, res) => res.json(charts));

app.post("/api/charts", (req, res) => {
  const spec = req.body;
  if (!spec.id || !spec.type) {
    return res.status(400).json({ error: "Missing id or type" });
  }
  if (charts.find((c) => c.id === spec.id)) {
    return res.status(409).json({ error: "Chart with this ID already exists" });
  }
  charts.push(spec);
  res.status(201).json({ message: "Chart created", chart: spec });
});

app.put("/api/charts/:id", (req, res) => {
  const { id } = req.params;
  const idx = charts.findIndex((c) => c.id === id);
  if (idx === -1) return res.status(404).json({ error: "Chart not found" });
  charts[idx] = { ...charts[idx], ...req.body, id };
  res.json({ message: "Chart updated", chart: charts[idx] });
});

// ---------- Синхронизация состояния по clientId ----------

// React отправляет snapshot
app.post("/api/state", (req, res) => {
  const clientId = requireClientId(req, res);
  if (!clientId) return;
  const { clientId: _omit, ...snapshot } = req.body;

  // Не даём состоянию отравиться: ключи chartUI, которых нет в схеме типа,
  // отбрасываем. Падение createChartSettings на таком ключе роняло весь экран.
  let stripped = [];
  const controls = getAllowedControls(snapshot.currentChartType);
  if (controls && snapshot.chartUI) {
    stripped = findUnknownPaths(snapshot.currentChartType, snapshot.chartUI);
    if (stripped.length) {
      console.warn(
        `[state] ${clientId}: dropped ${stripped.length} unknown path(s)`,
        stripped,
      );
      snapshot.chartUI = stripUnknownPaths(snapshot.chartUI, controls);
    }
  }

  stateSnapshots.set(clientId, { ...snapshot, updatedAt: Date.now() });
  res.json({ ok: true, stripped });
});

// MCP читает snapshot конкретного клиента
app.get("/api/state", (req, res) => {
  const clientId = requireClientId(req, res);
  if (!clientId) return;
  const snap = stateSnapshots.get(clientId);
  if (!snap) {
    return res.status(404).json({
      error: "No state for this clientId. React must POST /api/state first.",
    });
  }
  res.json(snap);
});

// MCP кладёт actions в очередь конкретного клиента
app.post("/api/state/actions", (req, res) => {
  const clientId = requireClientId(req, res);
  if (!clientId) return;
  const { actions } = req.body;
  if (!Array.isArray(actions)) {
    return res.status(400).json({ error: "actions must be an array" });
  }

  // Валидные действия ставим в очередь, невалидные не отправляем вовсе,
  // но перечисляем в ответе — чтобы агент знал, что именно не применилось.
  let targetType = stateSnapshots.get(clientId)?.currentChartType;
  const accepted = [];
  const rejected = [];

  for (const action of actions) {
    const actionType = action?.type;

    // Смена типа меняет и набор допустимых контролов
    if (actionType === "SELECT_CHART" || actionType === "UPDATE_CHART_TYPE") {
      targetType = action.value;
      accepted.push(action);
      continue;
    }

    const isSettingsUpdate =
      actionType === "UPDATE_CHART_SETTINGS" &&
      typeof action.name === "string" &&
      !action.name.startsWith("dimensions.");

    if (isSettingsUpdate) {
      const allowed = getAllowedPaths(targetType);
      const known =
        allowed &&
        (allowed.has(normPath(action.name)) || isInternalPath(action.name));
      if (allowed && !known) {
        rejected.push({
          name: action.name,
          reason: `в типе "${targetType}" нет такого контрола`,
        });
        continue;
      }
    }

    accepted.push(action);
  }

  const queue = pendingActions.get(clientId) || [];
  queue.push(...accepted);
  pendingActions.set(clientId, queue);

  if (rejected.length) {
    console.warn(`[actions] ${clientId}: rejected`, rejected);
  }

  res.json({
    ok: true,
    queued: accepted.length,
    total: queue.length,
    rejected,
  });
});

// React забирает очередь
app.get("/api/state/pending", (req, res) => {
  const clientId = requireClientId(req, res);
  if (!clientId) return;
  const actions = pendingActions.get(clientId) || [];
  pendingActions.set(clientId, []);
  res.json(actions);
});

// ---------- Сохранение графика из редактора в презентацию ----------
// Редактор вкладки (?deckEdit=<deck>&slide=<n>) собирает график руками или
// через агента; эта ручка берёт его живое состояние и записывает в charts/,
// сохраняя ссылку на слайде. Правила Firestore закрывают прямую запись
// из браузера, поэтому пишет сервер под сервисным аккаунтом.

const { Firestore } = require("@google-cloud/firestore");
const DECKS_PROJECT = process.env.DECKS_PROJECT || "getchart-online";
let decksDb = null;
function decksStore() {
  if (!decksDb) decksDb = new Firestore({ projectId: DECKS_PROJECT });
  return decksDb;
}

app.post("/api/deck/:id/slides/:index/chart", async (req, res) => {
  try {
    const deckId = req.params.id;
    const index = Number(req.params.index);
    const { clientId, chartRef, expectedUpdated } = req.body || {};

    if (!clientId) {
      return res.status(400).json({ error: "clientId обязателен" });
    }
    if (!Number.isInteger(index) || index < 0) {
      return res.status(400).json({ error: "index должен быть целым числом" });
    }

    const snapshot = stateSnapshots.get(clientId);
    if (!snapshot) {
      return res.status(404).json({
        error: "нет состояния для этого clientId — редактор не отправил снимок",
      });
    }
    const chartType = snapshot.currentChartType;
    const chartUI = snapshot.chartUI;
    if (!chartType || !chartUI) {
      return res.status(400).json({ error: "во вкладке нет графика" });
    }

    const db = decksStore();
    const deckRef = db.collection("decks").doc(deckId);
    const deckSnap = await deckRef.get();
    if (!deckSnap.exists) {
      return res.status(404).json({ error: `колода «${deckId}» не найдена` });
    }
    const deck = deckSnap.data() || {};
    const slides = [...(deck.slides || [])];
    const slide = slides[index];
    if (!slide) {
      return res.status(400).json({ error: `нет слайда ${index}` });
    }

    const currentRef = chartRef || slide.chartRef;
    if (!currentRef) {
      return res.status(400).json({ error: "у слайда нет ссылки на график" });
    }

    const chartDocRef = db.collection("charts").doc(currentRef);
    const chartSnap = await chartDocRef.get();
    if (!chartSnap.exists) {
      return res.status(404).json({ error: "график не найден" });
    }
    const stored = chartSnap.data() || {};
    if (
      expectedUpdated &&
      stored.updated &&
      Number(stored.updated) !== Number(expectedUpdated)
    ) {
      return res.status(409).json({
        error:
          "график изменился с момента открытия редактора — перезагрузите страницу",
      });
    }

    await chartDocRef.update({
      updated: Date.now(),
      chart: {
        chartType,
        chartSettings: snapshot.chartSettings,
        chartUI,
      },
    });

    const { chart: _inline, ...rest } = slide;
    slides[index] = { ...rest, chartRef: currentRef };
    await deckRef.update({ slides, updatedAt: Date.now() });

    res.json({ ok: true, deckId, slide: index, chartId: currentRef });
  } catch (e) {
    res.status(500).json({ error: String((e && e.message) || e) });
  }
});

// ---------- Схемы контролов (по типу, не по клиенту) ----------

app.post("/api/chart-schema/:type", (req, res) => {
  schemaCache[req.params.type] = req.body;
  res.json({
    ok: true,
    count: Array.isArray(req.body) ? req.body.length : 0,
  });
});

app.get("/api/chart-schema/:type", (req, res) => {
  const schema = schemaCache[req.params.type];
  if (!schema) return res.status(404).json({ error: "Schema not yet synced" });
  res.json(schema);
});

app.get("/", (_req, res) => {
  res.json({
    status: "ok",
    service: "getchart-api",
    clients: stateSnapshots.size,
  });
});

app.listen(PORT, () => {
  console.log(
    `Chart API + clientId-only state sync on http://localhost:${PORT}`,
  );
});
