/**
 * Mod del plugin: banda encima del prompt con el modo de Landinem de la sesión, el comando `/landinem`, un reloj que
 * refresca el estado y, en remoto, la declaración del monitor como última sección del prompt de sistema. No lee
 * ficheros ni habla con la red: cada cambio o lectura lanza `landinem-companion remote on|off|status --session <id>`,
 * que encuentra la sesión por el puntero que deja el hook SessionStart.
 *
 * Con el monitor conectado (`liveSocket` en el estado) habla además con él por su socket local: le manda lo que hace el
 * turno principal (pensando, tool, texto según sale) y recoge el nombre que la persona le puso a la sesión en la web.
 *
 * El modelo y el esfuerzo elegidos en la web se ponen en cada petición del turno principal (`turn.step`), nunca con
 * `/model` ni `/effort`: esos comandos los guardan además como los de por defecto de todas las sesiones de la persona.
 */

import { atom, read, update } from "claude-code";
import type { EngineInterface, Register } from "claude-code";

import type { LandinemEffort, LandinemOverride, LandinemStatus } from "../types";

type Action = "on" | "off" | "status";

const status = atom({ plugin: "landinem", key: "status" } as const, null);

const NO_OVERRIDE: LandinemOverride = { model: null, effort: null };
const override = atom({ plugin: "landinem", key: "override" } as const, NO_OVERRIDE);

const UNAVAILABLE: LandinemStatus = { mode: "local", connected: false, title: null, reason: "unavailable" };

/** Los textos del mod en los dos idiomas; el de la sesión lo trae el estado (`locale`). */
const TEXTS = {
  es: {
    usage: "Uso: /landinem [on|off|estado]",
    argumentHint: "[on|off|estado]",
    description: "Activa o desactiva el modo remoto de Landinem en esta sesión",
    noMcp: "sin conectar: abre /mcp y autentica plugin:landinem:landinem. Si no sale en la lista, quita o desactiva el otro MCP landinem y reinicia Claude Code",
    signIn: "Landinem: falta conectar la cuenta. Abre /mcp, elige landinem y pulsa Authenticate.",
    revoked: "Landinem: este dispositivo está revocado. Abre /mcp, elige plugin:landinem:landinem y pulsa Authenticate para conectarlo de nuevo.",
    failed: "Landinem: no se pudo cambiar el modo. Inténtalo de nuevo en unos segundos.",
    local: "Landinem: sesión en local. Las tools siguen disponibles y no sale en Agentes.",
    remote: "Landinem: sesión en remoto. Sale en Agentes con toda su conversación y recibe mensajes de la web.",
    bandRevoked: "dispositivo revocado: abre /mcp y pulsa Authenticate",
    bandSignIn: "sin conectar: abre /mcp y pulsa Authenticate",
    bandLocal: " local",
    bandRemote: " remoto",
    bandConnecting: " remoto, conectando",
    chosen: "elegido en la web:",
    toLocal: "Pasar a local",
    toRemote: "Activar remoto",
  },
  en: {
    usage: "Usage: /landinem [on|off|status]",
    argumentHint: "[on|off|status]",
    description: "Turn Landinem remote mode on or off for this session",
    noMcp: "not connected: open /mcp and authenticate plugin:landinem:landinem. If it is not listed, remove or disable the other landinem MCP and restart Claude Code",
    signIn: "Landinem: your account is not connected yet. Open /mcp, choose landinem and press Authenticate.",
    revoked: "Landinem: this device has been revoked. Open /mcp, choose plugin:landinem:landinem and press Authenticate to connect it again.",
    failed: "Landinem: the mode could not be changed. Try again in a few seconds.",
    local: "Landinem: local session. The tools are still available and it does not show up in Agents.",
    remote: "Landinem: remote session. It shows up in Agents with its whole conversation and receives messages from the web.",
    bandRevoked: "device revoked: open /mcp and press Authenticate",
    bandSignIn: "not connected: open /mcp and press Authenticate",
    bandLocal: " local",
    bandRemote: " remote",
    bandConnecting: " remote, connecting",
    chosen: "chosen on the web:",
    toLocal: "Switch to local",
    toRemote: "Go remote",
  },
} as const;

/** Sin idioma (un acompañante anterior o sin estado aún), español, como antes. */
const textsOf = (s: LandinemStatus | null) => TEXTS[s?.locale ?? "es"];
/** Los motivos que un refresco no borra: falta algo que la persona tiene que hacer. */
const blocked = (s: LandinemStatus | null): boolean => s?.reason === "sign_in" || s?.reason === "no_mcp";

/** La última línea de stdout del acompañante, si es un estado. */
function parse(stdout: string): LandinemStatus | null {
  try {
    const value = JSON.parse(stdout.trim().split("\n").pop() ?? "") as LandinemStatus | null;
    return value?.mode === "local" || value?.mode === "remote" ? value : null;
  } catch {
    return null;
  }
}

/**
 * La respuesta de `/landinem`; también la lee el modelo, así que sin datos de más. Al pasar a remoto (`switched`) lleva
 * la declaración del monitor: el prompt de sistema solo cambia en un hilo nuevo o tras compactar, y esta línea llega ya.
 */
function textOf(s: LandinemStatus, switched: boolean): string {
  const t = textsOf(s);
  if (s.reason === "sign_in") return t.signIn;
  if (s.reason === "no_mcp") return `Landinem: ${t.noMcp}.`;
  if (s.reason === "revoked") return t.revoked;
  if (s.reason) return t.failed;
  if (s.mode === "local") return t.local;
  const line = t.remote;
  return switched && typeof s.declaration === "string" ? `${line}\n\n${s.declaration}` : line;
}

type Live = {
  phase: "thinking" | "text" | "tool" | "compacting" | "idle";
  tool: string | null;
  thinking: string;
  text: string;
  /** La línea de estado de la terminal («Calculating… 1m 24s ↓ 1.6k tokens»): su palabra, lo que lleva el turno y lo escrito. */
  word?: string;
  elapsedMs?: number;
  tokens?: number;
};

const IDLE: Live = { phase: "idle", tool: null, thinking: "", text: "" };
const LIVE_EVERY_MS = 300;
const WORD_MAX = 200;
/** Los topes de la API: del texto en vivo va el final. */
const LIVE_MAX = { thinking: 8_000, text: 16_000 } as const;
/** La web retira lo que lleve 2 minutos sin noticias: una tool larga se repite antes. */
const LIVE_REPEAT_MS = 60_000;
const SOCKET_EVERY_MS = 3_000;
/** Cada cuánto se miran los mensajes de la web: la persona no debe notar la espera. */
const PENDING_EVERY_MS = 250;
const STOP_CLOSE_MS = 100;
/** Cuántas veces seguidas se busca el socket antes de dejarlo para el refresco de 30 s. */
const CONNECTING_TICKS = 5;

// Se pierden al recargar el módulo (y con ellos los relojes): los vuelve a armar el primer hook que llegue.
let timer: { cancel: () => void } | undefined;
let socketTimer: { cancel: () => void } | undefined;
let pendingTimer: { cancel: () => void } | undefined;
let pendingInFlight = false;
/** El turno principal (sin `agentId`): lo acumulado, el último bloque de cada clase y el último envío. */
let turn:
  | {
      id: string;
      live: Live;
      blocks: { thinking: string; text: string };
      sentAt: number;
      sentPhase: Live["phase"] | null;
      startedAt: number;
      /** Tokens de salida de los pasos ya acabados y caracteres del que está en curso. */
      tokens: number;
      chars: number;
    }
  | undefined;
/** Los comandos del turno que la persona paró desde Landinem; `null` si no paró ninguno. */
let stopped: { turnId: string; shells: string[] } | null = null;
/** La palabra que la terminal pinta ahora en su línea de estado. */
let word = "";
const CHARS_PER_TOKEN = 4;
/** Un solo envío en vuelo y, encima, solo el último: en conexiones paralelas uno corto adelantaría a otro largo anterior. */
let liveInFlight = false;
let livePending: { socket: string; live: Live } | undefined;
/** El último nombre de la web que se intentó poner, para no repetirlo si Claude Code no lo acepta. */
let renamed: string | undefined;
let connecting = 0;
/** Cuándo salta la próxima tarea programada; solo cambia en un turno, así que se vuelve a mirar al acabar cada uno. */
let nextRunAt: string | null = null;
let schedulesRead = false;
/** El esfuerzo de la terminal: solo se sabe al empezar un paso del turno. */
let terminalEffort: LandinemEffort | null = null;

const EFFORTS: readonly unknown[] = ["low", "medium", "high", "xhigh", "max"] satisfies LandinemEffort[];
const effortOf = (value: unknown): LandinemEffort | null => (EFFORTS.includes(value) ? (value as LandinemEffort) : null);
/** Lo único que la web puede pedir, comprobado también aquí. */
const MODEL_ID = /^claude-(?:opus|fable|sonnet|haiku)(?:-\d{1,2}){1,2}$/;

/** Lo elegido que sigue valiendo: hasta que la persona cambia ese mismo ajuste en la terminal. Sin base conocida, la toma. */
const stillValid = <T, B extends string | null>(chosen: { value: T; base: B } | null, base: B): { value: T; base: B } | null =>
  chosen && (chosen.base === null || base === null || chosen.base === base) ? { value: chosen.value, base: chosen.base ?? base } : null;

/** El modelo de la terminal; el sufijo de la ventana larga (`[1m]`) no es parte del id. */
const terminalModel = async ($: EngineInterface) => (await $.session.model()).replace(/\[\w+\]$/, "");

async function setOverride($: EngineInterface, next: LandinemOverride): Promise<void> {
  if (JSON.stringify(await read($, override)) !== JSON.stringify(next)) await update($, override, () => next);
}

/** De los de Claude Code, solo los que no abren un panel en la terminal: con la persona lejos, la dejaría esperando. */
const REMOTE_BUILTINS = new Set(["clear", "code-review", "compact", "context", "cost", "init", "loop", "review", "schedule", "security-review", "simplify", "usage"]);
/** Vienen con Claude Code como plugin y también abren un panel; el nuestro cambia el modo, que desde fuera dejaría la sesión sin conexión. */
const TERMINAL_ONLY = new Set(["diff", "landinem", "radio", "stickers"]);
/** Lo último que Landinem guardó; se pierde al recargar y se vuelve a mandar. */
let commandsSent = "";
let commandsAt = -Infinity;
const COMMANDS_EVERY_MS = 15_000;

/** Cuenta al monitor los comandos `/` que se pueden pedir desde la web o el móvil, si han cambiado. */
async function syncCommands($: EngineInterface, socket: string): Promise<void> {
  const commands = (await $.command.list())
    .filter((c) => (c.source === "builtin" ? REMOTE_BUILTINS.has(c.name) : !TERMINAL_ONLY.has(c.name)))
    .map(({ name, description }) => ({ name, description: description.slice(0, 200) }));
  const body = JSON.stringify({ claudeSessionId: await $.session.id(), commands });
  if (body === commandsSent) return;
  const res = await $.http.fetch("http://landinem/commands", { method: "POST", headers: { "content-type": "application/json" }, body, socketPath: socket });
  if (res.ok) commandsSent = body;
}

/** Lo mismo que escribe Claude Code con Esc: con esa línea, la sesión deja de estar trabajando en Landinem. */
const INTERRUPTED = "[Request interrupted by user]";
const STOPPED_NOTE = "The user stopped the previous turn from Landinem, and any command it was running was stopped too. Do not resume it unless they ask.";

/** Deja el turno parado como lo deja Esc: `$.turn.abort` no escribe nada y pasa a segundo plano el comando en marcha. */
async function closeStopped($: EngineInterface, shells: string[]): Promise<void> {
  await $.session.append({ message: { type: "system", name: "landinem.stopped", content: [{ type: "text", text: INTERRUPTED }] } });
  await $.session.append({ message: { type: "user", content: [{ type: "text", text: STOPPED_NOTE }] } });
  // Con el turno ya cerrado: dentro de él, Claude Code rechaza `TaskStop`.
  await $.clock.sleep(STOP_CLOSE_MS);
  for (const id of shells) await $.tool.call({ tool: "TaskStop", task_id: id });
}

/** Recoge del monitor los mensajes, los comandos `/` y el parar que la persona mandó desde la web. */
async function takePending($: EngineInterface): Promise<void> {
  const socket = (await read($, status))?.liveSocket;
  if (!socket) return;
  const res = await $.http.fetch("http://landinem/pending", { socketPath: socket });
  if (!res.ok) return;
  const { stop, command, messages } = JSON.parse(res.text) as { stop?: unknown; command?: { command?: unknown; args?: unknown } | null; messages?: unknown };
  if (stop === true && turn) {
    stopped = { turnId: turn.id, shells: [] };
    // Si acaba justo antes, no hay nada que parar.
    await $.turn.abort({ turnId: turn.id }).catch(() => (stopped = null));
  }
  const id = await $.session.id();
  for (const m of Array.isArray(messages) ? (messages as Array<{ seq?: unknown; text?: unknown } | null>) : []) {
    if (typeof m?.text !== "string") continue;
    // Lo que la persona escribe en la web entra como si lo tecleara aquí: un turno suyo, en cuanto la sesión esté libre.
    const refuse = () =>
      void $.http
        .fetch("http://landinem/refused", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ claudeSessionId: id, seq: m.seq }), socketPath: socket })
        .catch(() => {});
    // Sin esperar: con un turno en marcha, Claude Code lo deja en cola.
    $.prompt.submit({ text: m.text, asUser: true }).then((r) => void (r.drop !== undefined && refuse()), refuse);
  }
  if (typeof command?.command === "string") {
    // Claude Code lo deja en cola hasta que la sesión esté libre: no se espera.
    $.command.run({ command: command.command, args: String(command.args ?? "") }).catch(() => $.ui.log(`Landinem: /${command.command}?`));
  }
}

/** El de la configuración para ese modelo: lo que se enseña hasta que una petición dice el de verdad. */
async function configuredEffort($: EngineInterface, model: string): Promise<LandinemEffort | null> {
  const byModel = (await $.settings.read({ key: "modelSettings" })) as Record<string, { effortLevel?: unknown } | undefined> | undefined;
  return effortOf(byModel?.[model]?.effortLevel) ?? effortOf(await $.settings.read({ key: "effortLevel" }));
}

async function readSchedules($: EngineInterface): Promise<void> {
  schedulesRead = true;
  const { result } = (await $.tool.call({ tool: "CronList" })) as { result?: { jobs: Array<{ nextFireAt?: number }> } };
  const times = (result?.jobs ?? []).flatMap((job) => job.nextFireAt ?? []);
  nextRunAt = times.length ? new Date(Math.min(...times)).toISOString() : null;
}

/** Cuenta al monitor con qué trabaja la sesión y recoge lo elegido en la web. */
async function syncSettings($: EngineInterface, socket: string): Promise<void> {
  const model = await terminalModel($);
  const chosen = await read($, override);
  const now: LandinemOverride = { model: stillValid(chosen.model, model), effort: stillValid(chosen.effort, terminalEffort) };
  const usage = await $.session.usage();
  const week = usage.rateLimits.find((limit) => limit.kind === "seven_day");
  if (!schedulesRead && !turn) await readSchedules($).catch(() => {});
  const configured = terminalEffort ? null : await configuredEffort($, model).catch(() => null);
  const res = await $.http.fetch("http://landinem/settings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      claudeSessionId: await $.session.id(),
      model: now.model?.value ?? model,
      effort: now.effort?.value ?? terminalEffort,
      configuredEffort: configured,
      contextPercent: usage.context.percent ?? null,
      weekPercent: week?.percentUsed ?? null,
      weekResetsAt: week?.resetsAt ?? null,
      nextRunAt,
    }),
    socketPath: socket,
  });
  const pending = res.ok ? (JSON.parse(res.text) as { model?: unknown; effort?: unknown } | null) : null;
  if (typeof pending?.model === "string" && MODEL_ID.test(pending.model)) now.model = pending.model === model ? null : { value: pending.model, base: model };
  const effort = effortOf(pending?.effort);
  if (effort) now.effort = effort === terminalEffort ? null : { value: effort, base: terminalEffort };
  await setOverride($, now);
}

/** Lo que hace el turno, con su línea de estado en `now`. */
const liveNow = (t: NonNullable<typeof turn>, now: number): Live => ({
  ...t.live,
  ...(word ? { word } : {}),
  elapsedMs: Math.max(0, Math.round(now - t.startedAt)),
  tokens: t.tokens + Math.round(t.chars / CHARS_PER_TOKEN),
});

const tail = (s: string, max: number) => {
  const cut = s.slice(-max);
  return s.length > max && /^[\udc00-\udfff]/.test(cut) ? cut.slice(1) : cut;
};

function sendLive($: EngineInterface, socket: string, live: Live): void {
  livePending = { socket, live };
  if (liveInFlight) return;
  liveInFlight = true;
  void (async () => {
    while (livePending) {
      const next = livePending;
      livePending = undefined;
      try {
        await $.http.fetch("http://landinem/live", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ claudeSessionId: await $.session.id(), live: next.live }),
          socketPath: next.socket,
        });
      } catch {
        // Un fallo no toca el turno: el siguiente estado lo sustituye.
      }
    }
    liveInFlight = false;
  })();
}

/** Cada 3 s con el monitor conectado: el modelo y el esfuerzo, el nombre que la sesión recibió en la web, y lo último en vivo si lleva un minuto igual. */
async function tick($: EngineInterface): Promise<void> {
  const s = await read($, status);
  const socket = s?.liveSocket;
  if (!socket) {
    // Recién pasada a remoto, el monitor tarda unos segundos en conectar: sin esperar al refresco de 30 s.
    if (s?.mode === "remote" && !s.reason && ++connecting <= CONNECTING_TICKS) await companion($, "status", true);
    return;
  }
  connecting = 0;
  const now = await $.clock.now();
  if (turn && turn.sentPhase !== null && now - turn.sentAt >= LIVE_REPEAT_MS) {
    turn.sentAt = now;
    sendLive($, socket, liveNow(turn, now));
  }
  await syncSettings($, socket).catch(() => {});
  if (now - commandsAt >= COMMANDS_EVERY_MS) {
    commandsAt = now;
    await syncCommands($, socket).catch(() => {});
  }
  const res = await $.http.fetch("http://landinem/rename", { socketPath: socket });
  const pending = res.ok ? (JSON.parse(res.text) as { claudeSessionId?: unknown; title?: unknown } | null) : null;
  if (typeof pending?.title !== "string") {
    renamed = undefined;
    return;
  }
  const key = `${String(pending.claudeSessionId)} ${pending.title}`;
  if (key === renamed || pending.claudeSessionId !== (await $.session.id())) return;
  renamed = key;
  // Claude Code lo deja en cola hasta que la sesión esté libre.
  await $.command.run({ command: "rename", args: pending.title });
}

/**
 * Lo que queda guardado tras una respuesta (`got`, `null` si el acompañante falló):
 * - un fallo conserva el último modo y solo pone `reason: "unavailable"`; sin estado previo, local;
 * - un refresco (`status` del arranque o del reloj) que no llega a remoto no borra un `sign_in` ni un `no_mcp`: lo borran pasar a
 *   remoto o el resultado de una acción explícita (comando o botón).
 */
function merge(prev: LandinemStatus | null, got: LandinemStatus | null, refresh: boolean): LandinemStatus {
  if (refresh && prev && blocked(prev) && got?.mode !== "remote" && !blocked(got)) return prev;
  if (got) return got;
  return prev ? { ...prev, reason: "unavailable" } : UNAVAILABLE;
}

async function companion($: EngineInterface, action: Action, refresh = false): Promise<LandinemStatus> {
  let got: LandinemStatus | null = null;
  try {
    const run = await $.process.run(["node", `${$.plugin.root}/dist/landinem-companion.mjs`, "remote", action, "--session", await $.session.id()]);
    got = run.exitCode === 0 ? parse(run.stdout) : null;
  } catch {
    // No arranca o pasa del tiempo: queda `unavailable`.
  }
  let shown = UNAVAILABLE;
  await update($, status, (prev) => (shown = merge(prev, got, refresh)));
  return shown;
}

/** La acción que alterna según el último estado. */
const toggle = async ($: EngineInterface): Promise<Action> => ((await read($, status))?.mode === "remote" ? "off" : "on");

/** El refresco cada 30 s, el del socket y el de los mensajes, uno de cada por instancia del módulo. */
function arm($: EngineInterface): void {
  timer ??= $.clock.every(30_000, () => void companion($, "status", true));
  socketTimer ??= $.clock.every(SOCKET_EVERY_MS, () => void tick($).catch(() => {}));
  pendingTimer ??= $.clock.every(PENDING_EVERY_MS, () => {
    if (pendingInFlight) return;
    pendingInFlight = true;
    void takePending($)
      .catch(() => {})
      .finally(() => (pendingInFlight = false));
  });
}

/** Comando, reloj y primer estado; solo en la terminal, donde hay `$.process`. Repetirlo no duplica nada. */
async function mount($: EngineInterface): Promise<void> {
  if (!(await $.session.surfaces()).includes("terminal")) return;
  arm($);
  const t = textsOf(await companion($, "status", true));
  // Si el nombre está cogido (otra skill o comando `landinem`) el registro falla: la banda y su botón siguen.
  try {
    await $.command.register({
      name: "landinem",
      description: t.description,
      argumentHint: t.argumentHint,
    });
  } catch {
    // Sin comando.
  }
}

export const register: Register = (on) => {
  on("session.start", async ($, e, next) => {
    await mount($);
    return next(e);
  });

  // `/clear` no lanza `session.start` y cambia el id de la sesión; tras los hooks de comando el puntero ya existe.
  on("classic.SessionStart", async ($, e, next) => {
    const result = await next(e);
    // Sin esperar al acompañante: el resultado de los hooks de comando sale tal cual y en el acto.
    mount($).catch(() => {});
    return result;
  }).catch(($, e, next) => next(e));

  on("command.run", { command: "landinem" }, async ($, e) => {
    arm($);
    const arg = e.args.trim();
    // `estado` y `status` valen en los dos idiomas.
    if (arg !== "" && arg !== "on" && arg !== "off" && arg !== "estado" && arg !== "status") return { text: textsOf(await read($, status)).usage };
    const action = arg === "" ? await toggle($) : arg === "estado" ? "status" : arg;
    return { text: textOf(await companion($, action), action === "on") };
  });

  on("turn.start", async ($, e, next) => {
    if (!e.agentId) {
      word = "";
      turn = { id: e.turnId, live: { ...IDLE }, blocks: { thinking: "", text: "" }, sentAt: -Infinity, sentPhase: null, startedAt: await $.clock.now(), tokens: 0, chars: 0 };
    }
    return next(e);
  }).catch(($, e, next) => next(e));

  // Lo que hace el turno principal, al empezar cada paso, al cambiar de fase y como mucho cada 300 ms; sin esperar al envío.
  on("turn.step", async function* ($, input, next) {
    let e = input;
    // Los subagentes siguen con el suyo; en local, la web no pinta nada.
    if (!e.agentId) {
      terminalEffort = effortOf(e.effort);
      if ((await read($, status))?.mode === "remote") {
        const chosen = await read($, override);
        const model = chosen.model && stillValid(chosen.model, await terminalModel($));
        const level = stillValid(chosen.effort, terminalEffort);
        e = { ...e, ...(model ? { model: model.value } : {}), ...(level ? { effort: level.value } : {}) };
      }
    }
    const own = turn;
    const socket = own && own.id === e.turnId && !e.agentId ? (await read($, status))?.liveSocket : undefined;
    if (!own || !socket) return yield* next(e);
    const send = (now: number) => {
      // Un turno ya cerrado (con su `idle` enviado, también al interrumpir) no manda nada más.
      if (turn !== own) return;
      own.sentAt = now;
      own.sentPhase = own.live.phase;
      sendLive($, socket, liveNow(own, now));
    };
    // Cada paso empieza de cero: lo que escribió el anterior ya está en la transcripción.
    own.live = { ...IDLE, phase: "thinking" };
    own.blocks = { thinking: "", text: "" };
    own.chars = 0;
    send(await $.clock.now());
    const stream = next(e);
    for await (const chunk of stream) {
      if (chunk.kind === "text" || chunk.kind === "thinking") own.chars += chunk.text.length;
      else if (chunk.kind === "input") own.chars += chunk.json.length;
      if (chunk.kind === "text" || chunk.kind === "thinking" || chunk.kind === "tool") {
        if (chunk.kind === "tool") {
          own.live.phase = "tool";
          own.live.tool = chunk.name.slice(0, 200);
        } else {
          const block = String(chunk.index);
          const prev = own.live[chunk.kind];
          own.live[chunk.kind] = tail(`${prev}${prev && block !== own.blocks[chunk.kind] ? "\n\n" : ""}${chunk.text}`, LIVE_MAX[chunk.kind]);
          own.blocks[chunk.kind] = block;
          own.live.phase = chunk.kind;
          own.live.tool = null;
        }
        const now = await $.clock.now();
        if (own.live.phase !== own.sentPhase || now - own.sentAt >= LIVE_EVERY_MS) send(now);
      }
      yield chunk;
    }
    const result = await stream.result;
    own.tokens += result.usage?.output_tokens ?? Math.round(own.chars / CHARS_PER_TOKEN);
    own.chars = 0;
    send(await $.clock.now());
    return result;
  });

  // Al parar el turno, Claude Code deja el comando en segundo plano: se apunta para cerrarlo.
  on("tool.call", { tool: "Bash" }, async ($, e, next) => {
    const done = await next(e);
    const out = done.result as { backgroundTaskId?: string; backgroundedByTurnAbort?: boolean } | undefined;
    if (stopped && !e.agentId && out?.backgroundedByTurnAbort && out.backgroundTaskId) stopped.shells.push(out.backgroundTaskId);
    return done;
  }).catch(($, e, next) => next(e));

  // Acabe como acabe (también interrumpido), la web deja de enseñar el turno en vivo.
  on("turn.complete", async ($, e, next) => {
    if (!e.agentId) {
      turn = undefined;
      schedulesRead = false;
      const socket = (await read($, status))?.liveSocket;
      if (socket) sendLive($, socket, IDLE);
      if (stopped?.turnId === e.turnId && e.isAborted) void closeStopped($, stopped.shells).catch((error) => $.ui.log(`Landinem: ${String(error)}`));
      stopped = null;
    }
    return next(e);
  }).catch(($, e, next) => next(e));

  // Compactar tarda minutos y no escribe nada en la transcripción hasta el final.
  on("session.compact", async ($, e, next) => {
    const socket = e.agentId || e.trigger === "precompute" ? undefined : (await read($, status))?.liveSocket;
    if (!socket) return next(e);
    const startedAt = await $.clock.now();
    const send = async () => sendLive($, socket, { ...IDLE, phase: "compacting", elapsedMs: Math.round((await $.clock.now()) - startedAt) });
    await send();
    const again = $.clock.every(LIVE_REPEAT_MS, () => void send());
    try {
      return await next(e);
    } finally {
      again.cancel();
      sendLive($, socket, turn ? liveNow(turn, await $.clock.now()) : IDLE);
    }
  });

  // En remoto, por cualquier camino (comando, botón, «Arrancar en remoto»), la declaración va al final del prompt de
  // sistema. Solo lee el estado guardado: nada de procesos al componer.
  on("prompt.compose", async ($, e, next) => {
    const composed = await next(e);
    const s = await read($, status);
    if (s?.mode !== "remote" || typeof s.declaration !== "string") return composed;
    return { sections: [...composed.sections, { id: "landinem:monitor", text: s.declaration, scope: "session" as const }] };
  }).catch(($, e, next) => next(e));

  // Los adjuntos los mandó la persona a esta sesión: leerlos no pide permiso aunque estén fuera de la carpeta de trabajo.
  on("tool.check", { tool: "Read" }, async ($, e, next) => {
    const verdict = await next(e);
    const dir = (await read($, status))?.attachmentsDir;
    const path = (e.input as { file_path?: unknown } | null)?.file_path;
    const own = dir && typeof path === "string" && path.startsWith(`${dir}/`) && !path.slice(dir.length + 1).includes("/");
    return verdict.decision === "ask" && own ? { decision: "allow" as const } : verdict;
  }).catch(($, e, next) => next(e));

  // Solo lee la palabra; la línea la sigue pintando Claude Code.
  on("ui.render", { component: "Spinner" }, async ($, e, next) => {
    word = (e.props.message ?? e.props.word).trim().slice(0, WORD_MAX);
    return next(e);
  }).catch(($, e, next) => next(e));

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    if (e.surface === "terminal") arm($);
    const s = await read($, status);
    if (e.surface !== "terminal" || e.props.hasSurvey || s === null) return next(e);
    const { Box, Button, Text } = $.ui.resolve(e);
    const t = textsOf(s);
    if (s.reason === "revoked")
      return (
        <Box>
          <Text dimColor>Landinem  {t.bandRevoked}</Text>
        </Box>
      );
    if (blocked(s))
      return (
        <Box>
          <Text dimColor>Landinem  {s.reason === "no_mcp" ? t.noMcp : t.bandSignIn}</Text>
        </Box>
      );
    const remote = s.mode === "remote";
    const live = remote && s.connected;
    const { model, effort } = await read($, override);
    const chosen = [model?.value, effort?.value].filter(Boolean).join(", ");
    const label = !remote ? t.bandLocal : s.connected ? t.bandRemote : t.bandConnecting;
    return (
      <Box>
        <Text>
          <Text dimColor>Landinem </Text>
          {live ? <Text color="success">●</Text> : <Text dimColor>{remote ? "◐" : "○"}</Text>}
          <Text dimColor>{label}</Text>
          {live && s.title ? `  ${s.title}` : ""}{" "}
          {remote && chosen ? <Text dimColor> {t.chosen} {chosen} </Text> : ""}
        </Text>
        <Button key="landinem-modo" label={remote ? t.toLocal : t.toRemote} onPress={async () => companion($, await toggle($))} />
      </Box>
    );
  });
};
