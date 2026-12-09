// mcp-server/src/index.ts
import express, { Request, Response } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as z from "zod/v4";
import { randomUUID } from "crypto";
import { Firestore } from "@google-cloud/firestore";

const API_BASE = process.env.API_BASE;

// ---------- HTTP-хелперы ----------

async function getState(clientId: string): Promise<any> {
  const res = await fetch(
    `${API_BASE}/state?clientId=${encodeURIComponent(clientId)}`,
  );
  if (!res.ok) {
    if (res.status === 404) {
      throw new Error(
        `Вкладка ${clientId.slice(0, 8)}… не найдена или ещё не отправила состояние. Убедитесь, что приложение открыто.`,
      );
    }
    throw new Error(`getState failed: ${await res.text()}`);
  }
  return res.json();
}

async function emitActions(
  clientId: string,
  actions: any[],
): Promise<{ queued: number; total: number; rejected: any[] }> {
  const res = await fetch(`${API_BASE}/state/actions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientId, actions }),
  });
  if (!res.ok) throw new Error(`emitActions failed: ${await res.text()}`);
  const data = await res.json();
  return {
    queued: typeof data.queued === "number" ? data.queued : actions.length,
    total: typeof data.total === "number" ? data.total : actions.length,
    rejected: Array.isArray(data.rejected) ? data.rejected : [],
  };
}

async function getSchema(type: string): Promise<any[]> {
  const res = await fetch(
    `${API_BASE}/chart-schema/${encodeURIComponent(type)}`,
  );
  if (!res.ok) throw new Error(await res.text());
  const controls = await res.json();
  if (!Array.isArray(controls)) return [];
  return controls.map((c: any) => ({
    ...c,
    type: String(c.type ?? "unknown").toLowerCase(),
  }));
}

/** items.0 / items.7 -> items.# — индексы не должны мешать сравнению путей */
const normPath = (path: string) => path.replace(/\.items\.\d+/g, ".items.#");

/**
 * Допустимые пути типа по опубликованной схеме.
 * null — схемы нет, проверить нельзя (fail-open, работу не блокируем).
 */
async function getAllowedPaths(type: string): Promise<Set<string> | null> {
  try {
    const schema = await getSchema(type);
    if (!schema.length) return null;
    const allowed = new Set(schema.map((c: any) => normPath(String(c.path))));
    return allowed.size ? allowed : null;
  } catch {
    return null;
  }
}

/**
 * Соседние контролы той же группы. Нужны для отказа: агент должен выбирать
 * из реальных путей, а не достраивать по аналогии с соседней осью.
 */
function siblingsFor(allowed: Set<string>, path: string): string[] {
  const parent = path.split(".").slice(0, -1).join(".");
  const prefix = parent ? `${parent}.` : "";
  const siblings: string[] = [];
  for (const candidate of allowed) {
    if (parent && !candidate.startsWith(prefix)) continue;
    const rest = candidate.slice(prefix.length);
    if (!rest || rest.includes(".")) continue; // только прямые дети группы
    siblings.push(candidate);
  }
  return siblings.slice(0, 12);
}

// ---------- Проверки путей ----------

function isCollectionItemPathWrong(path: string): boolean {
  return /\.items\.\d+\.(?!value(?:\.|$))/.test(path);
}

function suggestCollectionPath(path: string): string {
  return path.replace(/\.items\.(\d+)\./, ".items.$1.value.");
}

function isArrayTemplatePath(path: string): boolean {
  return path.includes("[]");
}

function suggestIndexedPath(path: string): string {
  return path.replace("[]", ".0");
}

/**
 * Проверяет, что путь реально существует в объекте.
 * Поддерживает числовые индексы массивов (например, "items.0.value").
 * Возвращает true, если по пути можно пройти до конца.
 */
function pathExists(obj: any, path: string): boolean {
  if (obj == null) return false;
  const parts = path.split(".");
  let current = obj;
  for (const part of parts) {
    if (current == null || typeof current !== "object") return false;
    if (!(part in current)) return false;
    current = current[part];
  }
  return true;
}

function validatePath(path: string): string | null {
  if (path.startsWith("dimensions.")) {
    return `Путь "${path}" требует действия UPDATE_DATA_TYPE_TO_NUMBER и не поддерживается в update_chart/create_chart.`;
  }
  if (isArrayTemplatePath(path)) {
    return `Путь "${path}" содержит шаблон "[]". Укажите конкретный индекс, например "${suggestIndexedPath(path)}".`;
  }
  if (isCollectionItemPathWrong(path)) {
    return `Путь "${path}" не содержит ".value.". Правильный путь: "${suggestCollectionPath(path)}".`;
  }
  return null;
}

function queueMessage(
  action: string,
  queued: number,
  total: number,
  clientId: string,
): string {
  return `${action} (вкладка ${clientId.slice(0, 8)}…): поставлено в очередь ${queued} изменений (всего в очереди: ${total}). Если вкладка не активна, изменения применятся, когда вы переключитесь на неё.`;
}

// ---------- Сервер ----------

function createServer(): McpServer {
  const server = new McpServer({ name: "getchart-agent", version: "3.1.0" });

  // 1. get_chart — состояние конкретной вкладки
  server.registerTool(
    "get_chart",
    {
      title: "Get Chart",
      description:
        "Возвращает текущий редактируемый график вкладки (clientId): id, type, chartSettings, chartUI, isSaved. clientId ОБЯЗАТЕЛЕН — это ID вкладки, который пользователь копирует из плашки в левом нижнем углу приложения.",
      inputSchema: z.object({
        clientId: z
          .string()
          .min(1)
          .describe(
            "ID вкладки (clientId). Обязателен. Пользователь копирует его из плашки в приложении.",
          ),
        id: z
          .string()
          .optional()
          .describe("ID сохранённого графика (опционально)"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ clientId, id }) => {
      try {
        const state = await getState(clientId);

        if (!state.isChartSelected) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    clientId,
                    isChartSelected: false,
                    message:
                      "Пользователь ещё не выбрал график. Используйте create_chart, чтобы построить график по данным. Доступные типы: см. список в галерее.",
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        if (!state || !state.currentChartType) {
          return {
            content: [
              {
                type: "text",
                text: `Вкладка ${clientId.slice(0, 8)}… ещё не отправила состояние. Убедитесь, что приложение открыто и useAgentSync подключён.`,
              },
            ],
            isError: true,
          };
        }
        if (
          id &&
          state.firebase?.currentChartId &&
          id !== state.firebase.currentChartId
        ) {
          return {
            content: [
              {
                type: "text",
                text: `В этой вкладке сейчас график id="${state.firebase.currentChartId}", а не "${id}".`,
              },
            ],
            isError: true,
          };
        }
        const result = {
          clientId,
          id: state.firebase?.currentChartId ?? null,
          name: state.firebase?.currentChartName ?? null,
          type: state.currentChartType,
          chartSettings: state.chartSettings,
          chartUI: state.chartUI,
          isSaved: state.firebase?.isCurrentChartSaved ?? null,
        };
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: `Ошибка: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  // 2. get_chart_schema — не зависит от вкладки
  server.registerTool(
    "get_chart_schema",
    {
      title: "Get Chart Schema",
      description:
        'Возвращает плоский список контролов для типа графика. type всегда в нижнем регистре. Каждый элемент содержит path, type, title, hidden, hiddenHint, options/min/max. hidden=true означает, что контрол скрыт в текущем состоянии, но его можно менять. Пути с "[]" — шаблоны; при передаче в update_chart заменяйте "[]" на конкретный индекс (0, 1, …).',
      inputSchema: z.object({
        type: z.string().describe('Тип графика: "Area", "Bar", "Pie" и т.д.'),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ type }) => {
      try {
        const controls = await getSchema(type);
        if (controls.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: "Схема пуста или ещё не отправлена React-приложением. Убедитесь, что приложение запущено и useAgentSync подключён.",
              },
            ],
            isError: true,
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify(controls, null, 2) }],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: `Ошибка: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  // 3. create_chart — создаёт график в указанной вкладке
  server.registerTool(
    "create_chart",
    {
      title: "Create Chart",
      description:
        'Создаёт график во вкладке (clientId): сначала UPDATE_CHART_TYPE (сброс на дефолты типа), затем переопределения как UPDATE_CHART_SETTINGS. clientId ОБЯЗАТЕЛЕН. Пути берите из get_chart_schema. Пути dimensions.* не поддерживаются. Пути с "[]" заменяйте на конкретный индекс. Пути проверяются на существование в дефолтном chartUI для выбранного типа.',
      inputSchema: z.object({
        clientId: z
          .string()
          .min(1)
          .describe("ID вкладки (clientId). Обязателен."),
        type: z.string().describe('Тип графика: "Area", "Bar", "Pie" и т.д.'),
        overrides: z
          .array(
            z.object({
              path: z.string(),
              value: z.any(),
            }),
          )
          .optional()
          .describe("Переопределения свойств поверх дефолтов"),
      }),
      annotations: { destructiveHint: true },
    },
    async ({ clientId, type, overrides = [] }) => {
      try {
        // Убедимся, что вкладка жива
        await getState(clientId);

        // Получим схему для валидации путей (для create — по схеме, не по state)
        const allowed = await getAllowedPaths(type);

        const actions: any[] = [{ type: "SELECT_CHART", value: type }];
        const rejected: any[] = [];

        for (const { path, value } of overrides) {
          const syntaxErr = validatePath(path);
          if (syntaxErr) {
            rejected.push({ path, reason: syntaxErr });
            continue;
          }
          // Для create проверяем наличие пути в схеме (в state ещё нет нового
          // графика)
          if (allowed && !allowed.has(normPath(path))) {
            rejected.push({
              path,
              reason: `в типе "${type}" нет такого контрола`,
              validSiblings: siblingsFor(allowed, path),
            });
            continue;
          }
          actions.push({ type: "UPDATE_CHART_SETTINGS", name: path, value });
        }

        const result = await emitActions(clientId, actions);
        const allRejected = [...rejected, ...result.rejected];
        const appliedCount = actions.length - 1;

        const rejectedNote = allRejected.length
          ? `\n\nНе применено ${allRejected.length} (исправьте только их):\n${JSON.stringify(
              allRejected,
              null,
              2,
            )}`
          : "";

        return {
          content: [
            {
              type: "text",
              text:
                queueMessage(
                  `График типа "${type}" создан (${appliedCount} переопределений)`,
                  result.queued,
                  result.total,
                  clientId,
                ) + rejectedNote,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: `Ошибка: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  // 4. update_chart — обновляет график в указанной вкладке
  server.registerTool(
    "update_chart",
    {
      title: "Update Chart",
      description:
        'Обновляет график во вкладке (clientId): массив {path, value}, path — путь в chartUI из get_chart_schema. clientId ОБЯЗАТЕЛЕН. Пути dimensions.* не поддерживаются. Пути с "[]" заменяйте на конкретный индекс. Каждый путь проверяется: если он не существует в текущем chartUI — вернётся ошибка без постановки в очередь (защита от "тихих" изменений).',
      inputSchema: z.object({
        clientId: z
          .string()
          .min(1)
          .describe("ID вкладки (clientId). Обязателен."),
        changes: z
          .array(
            z.object({
              path: z.string(),
              value: z.any(),
            }),
          )
          .min(1),
      }),
      annotations: { destructiveHint: true },
    },
    async ({ clientId, changes }) => {
      try {
        const state = await getState(clientId);
        const ageMs = Date.now() - (state.updatedAt || 0);
        if (ageMs > 60_000) {
          return {
            content: [
              {
                type: "text",
                text: `Вкладка ${clientId.slice(0, 8)}… не активна ${Math.round(ageMs / 1000)} с. Изменения могут не примениться, пока вы не переключитесь на неё. Пожалуйста, откройте вкладку и повторите запрос.`,
              },
            ],
            isError: true,
          };
        }

        const actions: any[] = [];
        // Проверяем по схеме типа — это источник правды. Проверка «есть ли путь
        // в chartUI» одна не годится: ключ, однажды влитый в состояние, прошёл
        // бы её как валидный.
        const allowed = await getAllowedPaths(state.currentChartType);
        const rejected: any[] = [];

        for (const { path, value } of changes) {
          const syntaxErr = validatePath(path);
          if (syntaxErr) {
            rejected.push({ path, reason: syntaxErr });
            continue;
          }

          if (allowed && !allowed.has(normPath(path))) {
            rejected.push({
              path,
              reason: `в типе "${state.currentChartType}" нет такого контрола`,
              validSiblings: siblingsFor(allowed, path),
            });
            continue;
          }

          if (!pathExists(state.chartUI, path)) {
            rejected.push({
              path,
              reason:
                "путь отсутствует в текущем графике (проверьте индекс items или сначала примените изменения)",
            });
            continue;
          }

          actions.push({ type: "UPDATE_CHART_SETTINGS", name: path, value });
        }

        let queued = 0;
        let total = 0;
        let serverRejected: any[] = [];

        if (actions.length) {
          const result = await emitActions(clientId, actions);
          queued = result.queued;
          total = result.total;
          serverRejected = result.rejected;
        }

        const allRejected = [...rejected, ...serverRejected];

        if (!actions.length) {
          return {
            content: [
              {
                type: "text",
                text: `Ни одно изменение не применено. Не повторяйте эти пути — выберите из validSiblings или запросите get_chart_schema("${state.currentChartType}").\n${JSON.stringify(
                  { applied: 0, rejected: allRejected },
                  null,
                  2,
                )}`,
              },
            ],
            isError: true,
          };
        }

        const rejectedNote = allRejected.length
          ? `\n\nНе применено ${allRejected.length} (исправьте только их):\n${JSON.stringify(allRejected, null, 2)}`
          : "";

        return {
          content: [
            {
              type: "text",
              text:
                queueMessage(
                  `Применено ${actions.length} изменений`,
                  queued,
                  total,
                  clientId,
                ) + rejectedNote,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: `Ошибка: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  // ---------- Google Sheets: источник данных для слайдов ----------
  // Читаем при сборке презентации, а не в рантайме: слайд хранит снимок данных
  // и ссылку на лист. CORS у Google нет, но запрос идёт с сервера — не мешает.

  function spreadsheetIdFrom(urlOrId: string): string {
    const match = urlOrId.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
    const found = match?.[1];
    return found ?? urlOrId.trim();
  }

  function gidFrom(url: string): string | undefined {
    const match = url.match(/[#&?]gid=(\d+)/);
    return match ? match[1] : undefined;
  }

  /**
   * gid по названию листа: htmlview-страница таблицы содержит карту
   * {name: "...", pageUrl: "...gid=123..."}. Нужен только для ссылки с
   * диапазоном — данные читаются по имени листа.
   */
  async function resolveGid(
    spreadsheetId: string,
    sheetName: string | undefined,
  ): Promise<string | null> {
    if (!sheetName) return null;
    try {
      const res = await fetch(
        `https://docs.google.com/spreadsheets/d/${spreadsheetId}/htmlview`,
      );
      if (!res.ok) return null;
      const html = await res.text();
      const pattern =
        /items\.push\(\{name: "([^"]+)",\s*pageUrl: "[^"]*?gid=(-?\d+)"/g;
      let found: string | null = null;
      for (const match of html.matchAll(pattern)) {
        if (match[1] === sheetName) {
          found = match[2] ?? null;
          break;
        }
      }
      return found;
    } catch {
      return null;
    }
  }

  /** CSV с кавычками, разделителем `;` и десятичной запятой. */
  function parseCsv(text: string): string[][] {
    const firstLine = text.split(/\r?\n/, 1)[0] || "";
    const semicolons = (firstLine.match(/;/g) || []).length;
    const commas = (firstLine.match(/,/g) || []).length;
    const delimiter = semicolons > commas ? ";" : ",";
    const rows: string[][] = [];
    let row: string[] = [];
    let field = "";
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            i++;
          } else {
            quoted = false;
          }
        } else {
          field += ch;
        }
      } else if (ch === '"') {
        quoted = true;
      } else if (ch === delimiter) {
        row.push(field);
        field = "";
      } else if (ch === "\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      } else if (ch !== "\r") {
        field += ch;
      }
    }
    if (field.length || row.length) {
      row.push(field);
      rows.push(row);
    }
    return rows.filter((cells) => cells.some((cell) => cell.trim() !== ""));
  }

  function toNumber(raw: string): number | null {
    const cleaned = raw.trim().replace(/\s/g, "").replace(",", ".");
    if (cleaned === "") return null;
    const value = Number(cleaned);
    return Number.isFinite(value) ? value : null;
  }

  server.registerTool(
    "read_sheet",
    {
      title: "Read Google Sheet",
      description:
        "Читает лист Google Sheets и отдаёт заголовки, строки, период и ссылку с диапазоном. Используется при сборке презентации: сначала прочитать источник, потом строить графики и подписывать слайды ссылкой на этот лист. Требует доступ «всем, у кого есть ссылка» — иначе Google отвечает 401/403. Разделитель `;` и десятичная запятая поддерживаются.",
      inputSchema: z.object({
        url: z.string().min(1).describe("Ссылка на таблицу (или её id)"),
        sheet: z
          .string()
          .optional()
          .describe("Название листа; по умолчанию первый"),
        gid: z
          .string()
          .optional()
          .describe("gid листа — для точной ссылки с диапазоном"),
        limit: z
          .number()
          .int()
          .optional()
          .describe("Сколько строк вернуть в ответе (по умолчанию 20)"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ url, sheet, gid, limit }) => {
      try {
        const spreadsheetId = spreadsheetIdFrom(url);
        const csvUrl =
          `https://docs.google.com/spreadsheets/d/${spreadsheetId}/gviz/tq?tqx=out:csv` +
          (sheet ? `&sheet=${encodeURIComponent(sheet)}` : "");
        const res = await fetch(csvUrl);
        if (res.status === 401 || res.status === 403) {
          throw new Error(
            "Google не отдал лист: откройте доступ «всем, у кого есть ссылка» (Файл → Настройки доступа).",
          );
        }
        if (!res.ok) throw new Error(`Google ответил ${res.status}`);
        const table = parseCsv(await res.text());
        if (!table.length) {
          throw new Error(
            `Лист${sheet ? ` «${sheet}»` : ""} пуст или не найден.`,
          );
        }

        const headerRow = table[0] ?? [];
        const headers = headerRow.map((header) => header.trim());
        const dataRows = table.slice(1);
        const objects = dataRows.map((cells) => {
          const item: any = {};
          headers.forEach((header, i) => {
            item[header] = (cells[i] ?? "").trim();
          });
          return item;
        });

        const dateKey = headers.find((header) => /date|дата/i.test(header));
        let period: { from: string; to: string } | null = null;
        if (dateKey) {
          const dates = objects
            .map((item) => item[dateKey])
            .filter(Boolean)
            .sort();
          if (dates.length) {
            const from = dates[0];
            const to = dates[dates.length - 1];
            if (from && to) period = { from, to };
          }
        }

        const resolvedGid =
          gid ||
          gidFrom(url) ||
          (await resolveGid(spreadsheetId, sheet)) ||
          "0";
        const lastRow = dataRows.length + 1;
        const lastColumn = String.fromCharCode(
          64 + Math.min(headers.length, 26),
        );
        const gidResolved = resolvedGid !== "0" || !sheet;
        const numericColumns = headers.filter((header) => {
          const values = objects
            .map((item) => item[header])
            .filter((v) => v !== "");
          return values.length > 0 && values.every((v) => toNumber(v) !== null);
        });

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  spreadsheetId,
                  sheet: sheet ?? null,
                  gid: resolvedGid,
                  headers,
                  rowCount: dataRows.length,
                  period,
                  numericColumns,
                  deepLink: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit#gid=${resolvedGid}&range=A1:${lastColumn}${lastRow}`,
                  gidResolved,
                  rows: objects.slice(0, limit ?? 20),
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: `Ошибка: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  // ---------- Колоды (презентации) ----------
  // Колода хранится в Firestore (коллекция decks) и рендерится режимом
  // приложения ?deck=<id>. Графики на слайдах — компонентами, без iframe.

  const DECK_VIEWER =
    process.env.DECK_VIEWER_BASE || "https://getchart-online.web.app/?deck=";

  // Колоды живут в Firestore проекта Firebase. Запись — под сервисным
  // аккаунтом Cloud Run (ADC, без ключей), клиенты читают документ по id.
  const DECKS_PROJECT = process.env.DECKS_PROJECT || "getchart-online";
  let decksDb: Firestore | null = null;
  function decksCollection() {
    if (!decksDb) {
      decksDb = new Firestore({ projectId: DECKS_PROJECT });
    }
    return decksDb.collection("decks");
  }

  // Графики лежат в общей коллекции charts. Агентские помечаем userId "agent" —
  // по этому признаку их можно отличать от пользовательских и удалять вместе
  // со ссылкой на слайде.
  const AGENT_USER_ID = "agent";
  function chartsCollection() {
    if (!decksDb) {
      decksDb = new Firestore({ projectId: DECKS_PROJECT });
    }
    return decksDb.collection("charts");
  }

  /** Кладёт график в charts и возвращает id документа. */
  async function saveChart(doc: {
    chartType: string;
    chartUI: any;
    chartSettings?: any;
    name?: string;
  }): Promise<string> {
    const id = randomUUID();
    await chartsCollection()
      .doc(id)
      .set({
        chartName: doc.name || doc.chartType,
        userId: AGENT_USER_ID,
        updated: Date.now(),
        chart: {
          chartType: doc.chartType,
          ...(doc.chartSettings ? { chartSettings: doc.chartSettings } : {}),
          chartUI: doc.chartUI,
        },
      });
    return id;
  }

  /** Читает график по ссылке; null — если документа нет. */
  async function fetchChart(chartId: string): Promise<any | null> {
    const snap = await chartsCollection().doc(chartId).get();
    return snap.exists ? { id: chartId, ...snap.data() } : null;
  }

  function isAgentChart(chart: any): boolean {
    return chart?.userId === AGENT_USER_ID;
  }

  /** Карта допустимых контролов типа: нормализованный путь -> тип. */
  async function getAllowedControls(
    type: string,
  ): Promise<Map<string, string> | null> {
    try {
      const schema = await getSchema(type);
      if (!schema.length) return null;
      const controls = new Map<string, string>();
      for (const control of schema) {
        controls.set(
          normPath(String(control.path)),
          String(control.type || ""),
        );
      }
      return controls.size ? controls : null;
    } catch {
      return null;
    }
  }

  /** Листья chartUI; внутрь контролов типа array не спускаемся (это данные). */
  function flattenLeafPaths(
    obj: any,
    controls: Map<string, string> | null,
    prefix = "",
    out: string[] = [],
  ): string[] {
    if (obj === null || typeof obj !== "object") {
      if (prefix) out.push(normPath(prefix));
      return out;
    }
    if (controls && controls.get(normPath(prefix)) === "array") {
      if (prefix) out.push(normPath(prefix));
      return out;
    }
    if (Array.isArray(obj)) {
      const hasObjects = obj.some((i) => i !== null && typeof i === "object");
      if (!hasObjects) {
        if (prefix) out.push(normPath(prefix));
        return out;
      }
      obj.forEach((item, i) =>
        flattenLeafPaths(
          item,
          controls,
          `${prefix ? `${prefix}.` : ""}${i}`,
          out,
        ),
      );
      return out;
    }
    for (const key of Object.keys(obj)) {
      const path = prefix ? `${prefix}.${key}` : key;
      flattenLeafPaths(obj[key], controls, path, out);
    }
    return out;
  }

  const INTERNAL_FIELDS = new Set([
    "hidden",
    "collapsed",
    "isVisible",
    "id",
    "margin",
  ]);

  function unknownControlPaths(
    chartUI: any,
    controls: Map<string, string> | null,
  ): string[] {
    if (!controls) return [];
    const unknown = new Set<string>();
    for (const path of flattenLeafPaths(chartUI, controls)) {
      const last = path.split(".").pop() || "";
      if (INTERNAL_FIELDS.has(last)) continue;
      if (!controls.has(path)) unknown.add(path);
    }
    return [...unknown];
  }

  /** Сколько точек данных в графике — для краткого отчёта. */
  function countChartPoints(chart: any): number | null {
    try {
      // Компактная запись: данные лежат в series[].
      if (Array.isArray(chart?.series)) {
        return chart.series.reduce((sum: number, one: any) => {
          const size = Array.isArray(one?.values)
            ? one.values.length
            : Array.isArray(one?.x)
              ? one.x.length
              : 0;
          return sum + size;
        }, 0);
      }
      const series = chart?.chartUI?.dataSeries?.items;
      if (Array.isArray(series)) {
        return series.reduce((sum: number, item: any) => {
          const value = item?.value || {};
          const firstArray = ["X", "Y", "Z", "values", "bars", "lines", "areas"]
            .map((key) => value[key])
            .find((candidate: any) => Array.isArray(candidate));
          return sum + (Array.isArray(firstArray) ? firstArray.length : 0);
        }, 0);
      }
      const cats = chart?.chartUI?.dataItems?.items;
      return Array.isArray(cats) ? cats.length : null;
    } catch {
      return null;
    }
  }

  async function fetchDeck(deckId: string): Promise<any> {
    const snap = await decksCollection().doc(deckId).get();
    if (!snap.exists) {
      throw new Error(`Колода «${deckId}» не найдена.`);
    }
    return { id: deckId, ...snap.data() };
  }

  async function publishDeck(
    deckId: string,
    payload: { title?: string | undefined; slides: any[] },
  ): Promise<any> {
    const ref = decksCollection().doc(deckId);
    const prev = await ref.get();
    const createdAt = prev.exists
      ? (prev.get("createdAt") ?? Date.now())
      : Date.now();
    await ref.set(
      {
        title: payload.title ?? null,
        slides: payload.slides,
        // createdBy — единственный признак, по которому агент понимает,
        // что колоду создал он и может её менять/удалять.
        createdBy: prev.exists
          ? (prev.get("createdBy") ?? AGENT_USER_ID)
          : AGENT_USER_ID,
        createdAt,
        updatedAt: Date.now(),
      },
      { merge: false },
    );
    return { ok: true, id: deckId, slides: payload.slides.length };
  }

  async function patchSlideOnServer(
    deckId: string,
    index: number,
    patch: any,
  ): Promise<any> {
    const deck = await fetchDeck(deckId);
    const slides = [...(deck.slides || [])];
    const slide = { ...(slides[index] || {}), ...patch };
    slides[index] = slide;
    await decksCollection()
      .doc(deckId)
      .update({ slides, updatedAt: Date.now() });
    return { ok: true, slide };
  }

  /**
   * Слайд хранит только ссылку `chartRef` на charts/{id}. Инлайн-графиков и
   * компактного формата (spec) больше нет: график создаётся отдельно —
   * attach_chart или create_chart_doc, — а слайд получает ссылку.
   */
  function withoutInlineCharts(slides: any[]): any[] {
    return slides.map((slide) => {
      if (!slide || typeof slide !== "object") return slide;
      const { chart: _inline, ...rest } = slide;
      return rest;
    });
  }

  /** Ставит ссылку на график в слайд, убирая inline-данные. */
  async function setSlideChart(
    deckId: string,
    index: number,
    chartId: string,
  ): Promise<any> {
    const deck = await fetchDeck(deckId);
    const slides = [...(deck.slides || [])];
    const { chart: _inline, ...rest } = slides[index] || {};
    slides[index] = { ...rest, chartRef: chartId };
    await decksCollection()
      .doc(deckId)
      .update({ slides, updatedAt: Date.now() });
    return { ok: true, slide: slides[index] };
  }

  /**
   * Убирает график со слайда. Агентский график удаляется и из charts,
   * пользовательский — только теряет ссылку (сам документ остаётся у владельца).
   */
  async function removeChartFromSlide(deckId: string, index: number) {
    const deck = await fetchDeck(deckId);
    const slides = [...(deck.slides || [])];
    const slide = slides[index] || {};
    const chartRef = slide.chartRef;
    if (!chartRef) {
      return { removed: false, reason: "на слайде нет графика" as const };
    }
    const chart = await fetchChart(chartRef);
    const agentOwned = !!chart && isAgentChart(chart);
    if (agentOwned) {
      await chartsCollection().doc(chartRef).delete();
    }
    const { chartRef: _ref, ...rest } = slide;
    slides[index] = rest;
    await decksCollection()
      .doc(deckId)
      .update({ slides, updatedAt: Date.now() });
    return {
      removed: true as const,
      chartId: chartRef,
      chartType: chart?.chart?.chartType ?? null,
      chartOwner: chart?.userId ?? null,
      deletedFromCharts: agentOwned,
      chartMissing: !chart,
    };
  }

  /** Агент меняет только то, что создал сам. */
  function assertAgentDeck(deck: any, allowLegacy = false): void {
    const owner = deck?.createdBy;
    if (owner === AGENT_USER_ID) return;
    if (allowLegacy && (owner === undefined || owner === null)) return;
    throw new Error(
      `Колода «${deck?.id}» принадлежит не агенту (${
        owner ? `createdBy=${owner}` : "авторство не записано"
      }): менять и удалять её агент не может.`,
    );
  }

  /** Список chartRef, на которые ссылаются слайды колоды. */
  function deckChartRefs(deck: any): string[] {
    const refs: string[] = (deck?.slides || [])
      .map((slide: any) => slide?.chartRef)
      .filter((ref: any) => typeof ref === "string" && ref.trim());
    return [...new Set(refs)];
  }

  /** Ставит значение по пути chartUI (a.b.0.c). */
  function setAtPath(root: any, path: string, value: any): void {
    const parts = String(path).split(".");
    const last = parts[parts.length - 1] as string;
    if (!last) throw new Error("пустой путь");
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const key = parts[i] as string;
      const next = parts[i + 1] as string;
      if (node[key] === null || typeof node[key] !== "object") {
        node[key] = /^\d+$/.test(next) ? [] : {};
      }
      node = node[key];
    }
    node[last] = value;
  }

  /** Слайд ищется по индексу или по фрагменту заголовка. */
  function resolveSlideIndex(
    deck: any,
    index?: number,
    match?: string,
  ): number {
    const slides = deck?.slides || [];
    if (typeof index === "number") {
      if (!Number.isInteger(index) || index < 0 || index >= slides.length) {
        throw new Error(
          `Нет слайда ${index}: в колоде ${slides.length} слайдов.`,
        );
      }
      return index;
    }
    if (match) {
      const needle = match.toLowerCase();
      const found = slides.findIndex((slide: any) =>
        String(slide?.headline || "")
          .toLowerCase()
          .includes(needle),
      );
      if (found === -1) {
        throw new Error(
          `Слайд с заголовком, содержащим «${match}», не найден. Доступные: ${slides
            .map((s: any, i: number) => `${i}: ${s.headline}`)
            .join(" | ")}`,
        );
      }
      return found;
    }
    throw new Error("Укажите index или match (фрагмент заголовка слайда).");
  }

  /** Проверка слайда «ключевые цифры» — удалена: контент теперь произвольный HTML. */

  /** Проверка одного слайда перед публикацией. */
  async function validateSlide(
    slide: any,
    position: number,
  ): Promise<string | null> {
    if (!slide || typeof slide !== "object") {
      return `слайд ${position}: должен быть объектом`;
    }
    if (typeof slide.headline !== "string" || !slide.headline.trim()) {
      return `слайд ${position}: поле headline обязательно`;
    }
    if (slide.source !== undefined) {
      if (!slide.source || typeof slide.source !== "object") {
        return `слайд ${position}: source должен быть объектом {file, rows, period, url}`;
      }
      if (slide.source.rows !== undefined) {
        const rows = slide.source.rows;
        if (
          !Array.isArray(rows) ||
          rows.length !== 2 ||
          rows.some((n: any) => typeof n !== "number")
        ) {
          return `слайд ${position}: source.rows — массив из двух чисел [от, до]`;
        }
      }
    }
    if (slide.chart !== undefined) {
      return `слайд ${position}: инлайн-график больше не поддерживается — создайте график (attach_chart или create_chart_doc) и передайте chartRef`;
    }
    if (slide.html !== undefined) {
      if (typeof slide.html !== "string") {
        return `слайд ${position}: html — строка с разметкой`;
      }
      if (slide.html.length > 50000) {
        return `слайд ${position}: html длиннее 50 000 символов`;
      }
      if (slide.chartRef !== undefined) {
        return `слайд ${position}: html и chartRef вместе не используются — выберите один тип контента`;
      }
    }
    if (slide.chartRef !== undefined) {
      if (typeof slide.chartRef !== "string" || !slide.chartRef.trim()) {
        return `слайд ${position}: chartRef — id документа charts (строка)`;
      }
      const chart = await fetchChart(slide.chartRef);
      if (!chart) {
        return `слайд ${position}: графика charts/${slide.chartRef} нет`;
      }
      if (!chart?.chart?.chartType || !chart?.chart?.chartUI) {
        return `слайд ${position}: у графика charts/${slide.chartRef} нет chartType/chartUI`;
      }
      return null;
    }
    return null;
  }

  server.registerTool(
    "get_deck",
    {
      title: "Get Deck",
      description:
        "Возвращает колоду-презентацию по deckId: заголовок, число слайдов и по каждому слайду headline, subheadline, source, наличие графика и его тип. Полное состояние графика (chartUI) по умолчанию не отдаётся — передайте includeChartUI=true и slideIndex, если оно нужно. Ссылка для просмотра: <viewer>?deck=<deckId>&slide=<index>. Отдельный clientId не нужен: колода хранится в Firestore.",
      inputSchema: z.object({
        deckId: z.string().min(1).describe("ID колоды, например demo"),
        includeChartUI: z
          .boolean()
          .optional()
          .describe("Вернуть полное состояние графика (большой JSON)"),
        slideIndex: z
          .number()
          .int()
          .optional()
          .describe("С какого слайда брать chartUI при includeChartUI"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ deckId, includeChartUI, slideIndex }) => {
      try {
        const deck = await fetchDeck(deckId);
        const rawSlides = deck.slides || [];
        const slides = [];
        for (let index = 0; index < rawSlides.length; index++) {
          const slide: any = rawSlides[index];
          const chartRef: string | undefined = slide.chartRef;
          const chart = chartRef ? await fetchChart(chartRef) : null;
          const chartType = chart?.chart?.chartType ?? null;
          const chartUI = chart?.chart?.chartUI ?? null;
          const wantUI =
            includeChartUI === true &&
            (slideIndex === undefined || slideIndex === index);
           slides.push({
            index,
            headline: slide.headline,
            subheadline: slide.subheadline,
            source: slide.source,
            hasHtml: typeof slide.html === "string" && !!slide.html.trim(),
            html: slide.html ?? null,
            hasChart: !!chartRef,
            chartRef: chartRef ?? null,
            chartType,
            chartOwner: chart?.userId ?? null,
            chartMissing: !!chartRef && !chart,
            chartPoints: chartType ? countChartPoints({ chartUI }) : null,
            ...(wantUI ? { chartUI } : {}),
          });
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  deckId,
                  title: deck.title,
                  count: rawSlides.length,
                  updatedAt: deck.updatedAt,
                  url: `${DECK_VIEWER}${encodeURIComponent(deckId)}`,
                  slides,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: `Ошибка: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    "set_deck",
    {
      title: "Publish Deck",
      description:
        "Публикует колоду целиком (deckId, title, slides[]): так собирается новая презентация и делаются структурные правки — вставить, переставить, удалить слайд. Слайд: {headline (обязателен), subheadline?, html?, body?, source? {file, rows:[от,до], period, url}, chartRef?}. html — контентная часть слайда: произвольная разметка, которую генерит агент; схемы нет, оформление задаёт сам HTML (в т.ч. через <style>). Заголовок, подзаголовок и подвал рисует вьюер. html и chartRef вместе не используются. Публикация атомарная: при ошибке в любом слайде колода не меняется. Для точечной правки одного слайда есть patch_slide, для вложения уже собранного графика — attach_chart.",
      inputSchema: z.object({
        deckId: z.string().min(1).describe("ID колоды"),
        title: z.string().optional().describe("Заголовок колоды"),
        slides: z
          .array(z.any())
          .min(1)
          .describe("Массив слайдов; порядок = порядок показа"),
      }),
      annotations: { destructiveHint: true },
    },
    async ({ deckId, title, slides }) => {
      try {
        const existing = await decksCollection().doc(deckId).get();
        if (existing.exists) {
          assertAgentDeck({ id: deckId, ...existing.data() });
        }
        const problems: string[] = [];
        for (let i = 0; i < slides.length; i++) {
          const problem = await validateSlide(slides[i], i);
          if (problem) problems.push(problem);
        }
        if (problems.length) {
          return {
            content: [
              {
                type: "text",
                text: `Колода не опубликована, ничего не изменилось:\n- ${problems.join(
                  "\n- ",
                )}`,
              },
            ],
            isError: true,
          };
        }
        await publishDeck(deckId, {
          title,
          slides: withoutInlineCharts(slides),
        });
        return {
          content: [
            {
              type: "text",
              text: `Колода «${deckId}» опубликована: ${slides.length} слайдов. Просмотр: ${DECK_VIEWER}${encodeURIComponent(
                deckId,
              )}`,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: `Ошибка: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    "patch_slide",
    {
      title: "Patch Slide",
      description:
        "Правит один слайд, не перезаписывая колоду целиком. Слайд выбирается по index или по match (фрагмент заголовка). Меняются только: headline, subheadline, html, body, source, height. html — произвольная разметка контентной части (без схемы), рисуется вместо body; вместе с chartRef не используется. График этим инструментом не меняется — для него attach_chart. Ответ подтверждает новый текст слайда и ссылку для просмотра.",
      inputSchema: z.object({
        deckId: z.string().min(1),
        index: z.number().int().optional().describe("Номер слайда с нуля"),
        match: z
          .string()
          .optional()
          .describe("Фрагмент текущего заголовка слайда"),
        patch: z
          .object({
            headline: z.string().optional(),
            subheadline: z.string().optional(),
            body: z.string().optional(),
            html: z.string().optional(),
            source: z.any().optional(),
            height: z.number().optional(),
          })
          .describe("Какие поля слайда изменить"),
      }),
      annotations: { destructiveHint: true },
    },
    async ({ deckId, index, match, patch }) => {
      try {
        const fields = Object.keys(patch || {});
        if (!fields.length) {
          return {
            content: [{ type: "text", text: "Пустой patch: нечего менять." }],
            isError: true,
          };
        }
        const deck = await fetchDeck(deckId);
        assertAgentDeck(deck);
        const slideIndex = resolveSlideIndex(deck, index, match);
        const merged = {
          ...((deck.slides || [])[slideIndex] || {}),
          ...patch,
        };
        const problem = await validateSlide(merged, slideIndex);
        if (problem) {
          return {
            content: [{ type: "text", text: `Слайд не изменён: ${problem}` }],
            isError: true,
          };
        }
        const result = await patchSlideOnServer(deckId, slideIndex, patch);
        return {
          content: [
            {
              type: "text",
              text: `Слайд ${slideIndex} обновлён: «${result?.slide?.headline}». Просмотр: ${DECK_VIEWER}${encodeURIComponent(
                deckId,
              )}&slide=${slideIndex}`,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: `Ошибка: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    "attach_chart",
    {
      title: "Attach Chart To Slide",
      description:
        "Берёт текущее состояние графика из вкладки (clientId) и вкладывает его в слайд колоды как {type, chartUI}. Это шаг «построил график → положил на слайд»: не нужно вручную переносить JSON. Состояние проверяется по схеме типа — неизвестные контролы не попадут в колоду. Слайд выбирается по index или match.",
      inputSchema: z.object({
        deckId: z.string().min(1),
        clientId: z
          .string()
          .min(1)
          .describe("ID вкладки, в которой открыт готовый график"),
        index: z.number().int().optional(),
        match: z.string().optional(),
      }),
      annotations: { destructiveHint: true },
    },
    async ({ deckId, clientId, index, match }) => {
      try {
        const state = await getState(clientId);
        const chartType = state?.currentChartType;
        const chartUI = state?.chartUI;
        if (!chartType || !chartUI) {
          return {
            content: [
              {
                type: "text",
                text: `Во вкладке ${clientId.slice(0, 8)}… нет графика: сначала create_chart.`,
              },
            ],
            isError: true,
          };
        }
        const controls = await getAllowedControls(chartType);
        const unknown = unknownControlPaths(chartUI, controls);
        if (unknown.length) {
          return {
            content: [
              {
                type: "text",
                text: `Состояние вкладки содержит неизвестные контролы для «${chartType}»: ${unknown
                  .slice(0, 5)
                  .join(
                    ", ",
                  )}. График не вложен — сначала исправьте состояние вкладки.`,
              },
            ],
            isError: true,
          };
        }

        const deck = await fetchDeck(deckId);
        assertAgentDeck(deck);
        const slideIndex = resolveSlideIndex(deck, index, match);
        const chartId = await saveChart({
          chartType,
          chartUI,
          chartSettings: state?.chartSettings,
          name: deck?.slides?.[slideIndex]?.headline,
        });
        await setSlideChart(deckId, slideIndex, chartId);

        return {
          content: [
            {
              type: "text",
              text: `График «${chartType}» вложен в слайд ${slideIndex} (charts/${chartId.slice(
                0,
                8,
              )}…): ${countChartPoints({ chartUI }) ?? 0} точек. Просмотр: ${DECK_VIEWER}${encodeURIComponent(
                deckId,
              )}&slide=${slideIndex}`,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: `Ошибка: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    "remove_slide_chart",
    {
      title: "Remove Chart From Slide",
      description:
        'Убирает график со слайда. Агентский график (userId = "agent") удаляется и из коллекции charts; пользовательский (userId — uid владельца) только теряет ссылку, сам документ остаётся у пользователя. В ответе явно сказано, что именно удалено — это и есть предупреждение для пользователя.',
      inputSchema: z.object({
        deckId: z.string().min(1),
        index: z.number().int().optional().describe("Номер слайда с нуля"),
        match: z
          .string()
          .optional()
          .describe("Фрагмент текущего заголовка слайда"),
      }),
      annotations: { destructiveHint: true },
    },
    async ({ deckId, index, match }) => {
      try {
        const deck = await fetchDeck(deckId);
        assertAgentDeck(deck);
        const slideIndex = resolveSlideIndex(deck, index, match);
        const result = await removeChartFromSlide(deckId, slideIndex);
        if (!result.removed) {
          return {
            content: [
              { type: "text", text: `Слайд ${slideIndex}: ${result.reason}.` },
            ],
            isError: true,
          };
        }
        const detail = result.chartMissing
          ? "документ графика уже отсутствует"
          : result.deletedFromCharts
            ? `агентский график (charts/${result.chartId.slice(0, 8)}…) удалён из базы`
            : `пользовательский график (userId ${String(
                result.chartOwner,
              ).slice(0, 8)}…) остался в charts — удалена только ссылка`;
        return {
          content: [
            {
              type: "text",
              text: `Со слайда ${slideIndex} убран график${result.chartType ? ` «${result.chartType}»` : ""}: ${detail}. Просмотр: ${DECK_VIEWER}${encodeURIComponent(
                deckId,
              )}&slide=${slideIndex}`,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: `Ошибка: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  // ---------- Графики по ссылке: чтение и правка без вкладки ----------

  /** Где используется график: список колод и слайдов. */
  async function chartReferences(
    chartRef: string,
  ): Promise<{ deckId: string; index: number; createdBy: string | null }[]> {
    const snap = await decksCollection().get();
    const uses: { deckId: string; index: number; createdBy: string | null }[] =
      [];
    snap.forEach((docSnap: any) => {
      const deck = docSnap.data() || {};
      (deck.slides || []).forEach((slide: any, index: number) => {
        if (slide?.chartRef === chartRef) {
          uses.push({
            deckId: docSnap.id,
            index,
            createdBy: deck.createdBy ?? null,
          });
        }
      });
    });
    return uses;
  }

  server.registerTool(
    "get_chart_by_ref",
    {
      title: "Get Chart By Ref",
      description:
        "Читает график из коллекции charts по chartRef (без вкладки и clientId): тип, владелец (userId), краткая сводка и, если includeChartUI=true, полное состояние chartUI. Используйте, чтобы посмотреть график презентации перед правкой patch_chart или взять его как основу для create_chart_doc.",
      inputSchema: z.object({
        chartRef: z.string().min(1).describe("id документа коллекции charts"),
        includeChartUI: z
          .boolean()
          .optional()
          .describe("Вернуть полный chartUI (большой JSON)"),
      }),
    },
    async ({ chartRef, includeChartUI }) => {
      try {
        const chart = await fetchChart(chartRef);
        if (!chart) {
          return {
            content: [
              { type: "text", text: `Графика charts/${chartRef} нет.` },
            ],
            isError: true,
          };
        }
        const stored = chart.chart || {};
        const summary = {
          chartRef,
          type: stored.chartType ?? null,
          owner: chart.userId ?? null,
          isAgentChart: isAgentChart(chart),
          updated: chart.updated ?? null,
          points: countChartPoints(stored),
        };
        const payload: any = summary;
        if (includeChartUI) payload.chartUI = stored.chartUI ?? null;
        return {
          content: [{ type: "text", text: JSON.stringify(payload, null, 1) }],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: `Ошибка: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    "patch_chart",
    {
      title: "Patch Chart By Ref",
      description:
        "Правит график прямо в коллекции charts по chartRef — без вкладки и clientId. changes: [{path, value}], пути как в update_chart (из get_chart_schema); каждый проверяется по схеме типа. Менять можно только графики агента (userId = \"agent\"); пользовательские возвращают ошибку. Зрители видят правку сразу: вьюер слушает документ.",
      inputSchema: z.object({
        chartRef: z.string().min(1),
        changes: z
          .array(
            z.object({
              path: z.string(),
              value: z.any(),
            }),
          )
          .min(1),
      }),
      annotations: { destructiveHint: true },
    },
    async ({ chartRef, changes }) => {
      try {
        const chart = await fetchChart(chartRef);
        if (!chart) {
          return {
            content: [
              { type: "text", text: `Графика charts/${chartRef} нет.` },
            ],
            isError: true,
          };
        }
        if (!isAgentChart(chart)) {
          return {
            content: [
              {
                type: "text",
                text: `График charts/${chartRef} принадлежит пользователю (userId ${
                  chart.userId ?? "—"
                }): агент правит только свои графики.`,
              },
            ],
            isError: true,
          };
        }
        const type = chart?.chart?.chartType;
        const chartUI = chart?.chart?.chartUI;
        if (!type || !chartUI) {
          return {
            content: [
              {
                type: "text",
                text: `У графика charts/${chartRef} нет chartType/chartUI — сначала соберите его заново.`,
              },
            ],
            isError: true,
          };
        }
        const allowed = await getAllowedPaths(type);
        const next = JSON.parse(JSON.stringify(chartUI));
        const applied: string[] = [];
        const rejected: { path: string; reason: string }[] = [];
        for (const { path, value } of changes) {
          const syntax = validatePath(path);
          if (syntax) {
            rejected.push({ path, reason: syntax });
            continue;
          }
          const last = String(path).split(".").pop() || "";
          const isInternal = ["hidden", "collapsed", "isVisible", "id", "margin"]
            .includes(last);
          if (allowed && !allowed.has(normPath(path)) && !isInternal) {
            rejected.push({
              path,
              reason: `в типе "${type}" нет такого контрола`,
            });
            continue;
          }
          setAtPath(next, path, value);
          applied.push(path);
        }
        if (!applied.length) {
          return {
            content: [
              {
                type: "text",
                text: `Ничего не применено: ${JSON.stringify(rejected)}`,
              },
            ],
            isError: true,
          };
        }
        await chartsCollection()
          .doc(chartRef)
          .update({
            updated: Date.now(),
            "chart.chartUI": next,
          });
        return {
          content: [
            {
              type: "text",
              text: `График charts/${chartRef} («${type}») обновлён: применено ${applied.length}${
                rejected.length
                  ? `, отклонено ${rejected.length}: ${JSON.stringify(rejected)}`
                  : ""
              }. Пути: ${applied.slice(0, 8).join(", ")}${applied.length > 8 ? "…" : ""}`,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: `Ошибка: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    "create_chart_doc",
    {
      title: "Create Chart Doc",
      description:
        "Создаёт документ графика в charts (userId = \"agent\") без вкладки. Нужно передать либо полный chartUI, либо base — chartRef существующего графика, у которого копируется состояние (обычно копия агентского графика как шаблон). changes применяются поверх копии, как в patch_chart. Вернёт chartRef для слайда.",
      inputSchema: z.object({
        type: z.string().min(1).describe("Тип графика: Line, Bars, …"),
        name: z.string().optional().describe("Имя графика"),
        chartUI: z.any().optional().describe("Полное состояние графика"),
        base: z
          .string()
          .optional()
          .describe("chartRef-шаблон: скопировать его chartUI"),
        changes: z
          .array(z.object({ path: z.string(), value: z.any() }))
          .optional()
          .describe("Правки поверх шаблона"),
      }),
      annotations: { destructiveHint: true },
    },
    async ({ type, name, chartUI, base, changes }) => {
      try {
        let ui: any = null;
        if (chartUI && typeof chartUI === "object") {
          ui = JSON.parse(JSON.stringify(chartUI));
        } else if (base) {
          const template = await fetchChart(base);
          if (!template) {
            return {
              content: [
                { type: "text", text: `Графика-шаблона charts/${base} нет.` },
              ],
              isError: true,
            };
          }
          const stored = template?.chart || {};
          if (!stored.chartUI) {
            return {
              content: [
                {
                  type: "text",
                  text: `У шаблона charts/${base} нет chartUI — копировать нечего.`,
                },
              ],
              isError: true,
            };
          }
          ui = JSON.parse(JSON.stringify(stored.chartUI));
        } else {
          return {
            content: [
              {
                type: "text",
                text: "Нужен chartUI или base (chartRef шаблона): компактного формата больше нет.",
              },
            ],
            isError: true,
          };
        }

        const controls = await getAllowedControls(type);
        const unknown = unknownControlPaths(ui, controls);
        if (unknown.length) {
          return {
            content: [
              {
                type: "text",
                text: `В chartUI неизвестные контролы для «${type}»: ${unknown
                  .slice(0, 5)
                  .join(", ")}${unknown.length > 5 ? ` и ещё ${unknown.length - 5}` : ""}`,
              },
            ],
            isError: true,
          };
        }

        if (changes?.length) {
          const allowed = await getAllowedPaths(type);
          const rejected: { path: string; reason: string }[] = [];
          for (const { path, value } of changes) {
            const syntax = validatePath(path);
            if (syntax) {
              rejected.push({ path, reason: syntax });
              continue;
            }
            const last = String(path).split(".").pop() || "";
            const isInternal = [
              "hidden",
              "collapsed",
              "isVisible",
              "id",
              "margin",
            ].includes(last);
            if (allowed && !allowed.has(normPath(path)) && !isInternal) {
              rejected.push({
                path,
                reason: `в типе "${type}" нет такого контрола`,
              });
              continue;
            }
            setAtPath(ui, path, value);
          }
          if (rejected.length) {
            return {
              content: [
                {
                  type: "text",
                  text: `График не создан, отклонены пути: ${JSON.stringify(rejected)}`,
                },
              ],
              isError: true,
            };
          }
        }

        const chartId = await saveChart({
          chartType: type,
          chartUI: ui,
          ...(name ? { name } : {}),
        });
        return {
          content: [
            {
              type: "text",
              text: `График «${type}» создан: charts/${chartId} (${
                countChartPoints({ chartUI: ui }) ?? 0
              } точек). Передайте этот chartRef в set_deck или attach_chart-подобный шаг.`,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: `Ошибка: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    "delete_chart",
    {
      title: "Delete Chart",
      description:
        "Удаляет агентский график (userId = \"agent\") из charts. Если на него ссылаются слайды агентских колод — ссылки снимаются; если график используется в пользовательской колоде, удаление отменяется с перечислением таких колод. Пользовательские графики не удаляются никогда.",
      inputSchema: z.object({
        chartRef: z.string().min(1),
      }),
      annotations: { destructiveHint: true },
    },
    async ({ chartRef }) => {
      try {
        const chart = await fetchChart(chartRef);
        if (!chart) {
          return {
            content: [
              {
                type: "text",
                text: `Графика charts/${chartRef} уже нет — ничего не меняем.`,
              },
            ],
          };
        }
        if (!isAgentChart(chart)) {
          return {
            content: [
              {
                type: "text",
                text: `График charts/${chartRef} принадлежит пользователю (userId ${
                  chart.userId ?? "—"
                }): агент удаляет только свои графики.`,
              },
            ],
            isError: true,
          };
        }
        const uses = await chartReferences(chartRef);
        const foreign = uses.filter((use) => use.createdBy !== AGENT_USER_ID);
        if (foreign.length) {
          return {
            content: [
              {
                type: "text",
                text: `График используется в чужих колодах — удаление отменено: ${foreign
                  .map((use) => `${use.deckId}#${use.index}`)
                  .join(", ")}`,
              },
            ],
            isError: true,
          };
        }
        // Снимаем ссылки с агентских слайдов.
        for (const deckId of [...new Set(uses.map((use) => use.deckId))]) {
          const deck = await fetchDeck(deckId);
          const slides = (deck.slides || []).map((slide: any) => {
            if (slide?.chartRef !== chartRef) return slide;
            const { chartRef: _ref, ...rest } = slide;
            return rest;
          });
          await decksCollection()
            .doc(deckId)
            .update({ slides, updatedAt: Date.now() });
        }
        await chartsCollection().doc(chartRef).delete();
        return {
          content: [
            {
              type: "text",
              text: `График charts/${chartRef} удалён${
                uses.length
                  ? `; ссылки сняты со слайдов: ${uses
                      .map((use) => `${use.deckId}#${use.index}`)
                      .join(", ")}`
                  : ""
              }.`,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: `Ошибка: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    "delete_slide",
    {
      title: "Delete Slide",
      description:
        "Удаляет слайд из агентской колоды (по index или match). Если на слайде был агентский график и на него больше никто не ссылается — документ графика тоже удаляется; пользовательский график остаётся в charts. В пользовательских колодах слайды не удаляются.",
      inputSchema: z.object({
        deckId: z.string().min(1),
        index: z.number().int().optional(),
        match: z.string().optional(),
      }),
      annotations: { destructiveHint: true },
    },
    async ({ deckId, index, match }) => {
      try {
        const deck = await fetchDeck(deckId);
        assertAgentDeck(deck);
        const slideIndex = resolveSlideIndex(deck, index, match);
        const slides = [...(deck.slides || [])];
        const [removed] = slides.splice(slideIndex, 1);
        await decksCollection()
          .doc(deckId)
          .update({ slides, updatedAt: Date.now() });

        const chartRef = removed?.chartRef;
        let chartNote = "";
        if (chartRef) {
          const uses = await chartReferences(chartRef);
          if (!uses.length) {
            const chart = await fetchChart(chartRef);
            if (chart && isAgentChart(chart)) {
              await chartsCollection().doc(chartRef).delete();
              chartNote = `, график charts/${chartRef} удалён`;
            } else if (chart) {
              chartNote = `, пользовательский график charts/${chartRef} остался в charts`;
            }
          }
        }
        return {
          content: [
            {
              type: "text",
              text: `Слайд ${slideIndex} («${removed?.headline ?? "—"}») удалён${chartNote}. Осталось слайдов: ${slides.length}. Просмотр: ${DECK_VIEWER}${encodeURIComponent(
                deckId,
              )}`,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: `Ошибка: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    "delete_deck",
    {
      title: "Delete Deck",
      description:
        "Удаляет агентскую колоду целиком вместе с её агентскими графиками, на которые больше никто не ссылается. Пользовательская колода (createdBy не \"agent\") не удаляется — вернётся ошибка. Старые колоды без createdBy удаляются только с allowLegacy: true — по явной команде пользователя. Пользовательские графики внутри колоды остаются в charts.",
      inputSchema: z.object({
        deckId: z.string().min(1),
        allowLegacy: z
          .boolean()
          .optional()
          .describe(
            "Удалить старую колоду без createdBy (только по явной просьбе пользователя)",
          ),
      }),
      annotations: { destructiveHint: true },
    },
    async ({ deckId, allowLegacy }) => {
      try {
        const deck = await fetchDeck(deckId);
        assertAgentDeck(deck, allowLegacy === true);
        const refs = deckChartRefs(deck);
        await decksCollection().doc(deckId).delete();

        const deleted: string[] = [];
        const kept: string[] = [];
        for (const chartRef of refs) {
          const uses = await chartReferences(chartRef);
          if (uses.length) {
            kept.push(chartRef);
            continue;
          }
          const chart = await fetchChart(chartRef);
          if (chart && isAgentChart(chart)) {
            await chartsCollection().doc(chartRef).delete();
            deleted.push(chartRef);
          } else if (chart) {
            kept.push(chartRef);
          }
        }
        return {
          content: [
            {
              type: "text",
              text: `Колода «${deckId}» удалена (${(deck.slides || []).length} слайдов). Графиков удалено: ${deleted.length}${
                kept.length ? `, оставлено чужих/используемых: ${kept.length}` : ""
              }.`,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: `Ошибка: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    "claim_legacy_deck",
    {
      title: "Claim Legacy Deck",
      description:
        'Проставляет createdBy: "agent" колоде, созданной до учёта авторства, — только если авторство не записано И все графики на её слайдах агентские (userId = "agent"). Нужно один раз, чтобы агент мог дальше править такие колоды. Чужие колоды не захватывает.',
      inputSchema: z.object({
        deckId: z.string().min(1),
      }),
      annotations: { destructiveHint: true },
    },
    async ({ deckId }) => {
      try {
        const deck = await fetchDeck(deckId);
        if (deck.createdBy) {
          return {
            content: [
              {
                type: "text",
                text: `У колоды «${deckId}» уже записано авторство: createdBy=${deck.createdBy}.`,
              },
            ],
            isError: true,
          };
        }
        const refs = deckChartRefs(deck);
        const foreign: string[] = [];
        for (const chartRef of refs) {
          const chart = await fetchChart(chartRef);
          if (chart && !isAgentChart(chart)) foreign.push(chartRef);
        }
        if (foreign.length) {
          return {
            content: [
              {
                type: "text",
                text: `Не помечаю: в колоде есть пользовательские графики — ${foreign.join(
                  ", ",
                )}.`,
              },
            ],
            isError: true,
          };
        }
        await decksCollection()
          .doc(deckId)
          .update({ createdBy: AGENT_USER_ID, updatedAt: Date.now() });
        return {
          content: [
            {
              type: "text",
              text: `Колода «${deckId}» помечена как агентская (createdBy=agent): теперь доступны set_deck / patch_slide / delete_deck.`,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: `Ошибка: ${msg}` }],
          isError: true,
        };
      }
    },
  );

  return server;
}

// ---------- HTTP-точка входа (Cloud Run) ----------

const app = express();
app.use(express.json({ limit: "10mb" }));

app.get("/", (_req: Request, res: Response) => {
  res.json({ status: "ok", service: "getchart-mcp" });
});

const transports = new Map<string, StreamableHTTPServerTransport>();

app.post("/mcp", async (req, res) => {
  try {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;

    if (sessionId && transports.has(sessionId)) {
      const transport = transports.get(sessionId)!;
      await transport.handleRequest(req, res, req.body);
      return;
    }

    if (!sessionId && req.body?.method === "initialize") {
      const server = createServer();
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (newSessionId) => {
          transports.set(newSessionId, transport);
        },
      });

      transport.onclose = () => {
        const sid = transport.sessionId;
        if (sid && transports.has(sid)) {
          transports.delete(sid);
        }
      };

      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      return;
    }

    res.status(400).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Bad Request: No valid session or initialize request",
      },
      id: null,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error("[mcp] error:", msg);
    if (!res.headersSent) {
      res.status(500).json({ error: msg });
    }
  }
});

const PORT = Number(process.env.PORT) || 8080;
app.listen(PORT, () => {
  console.error(
    `GetChart MCP server (HTTP + sessions + path validation) listening on port ${PORT}`,
  );
});
