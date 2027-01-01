import type { On } from "claude-code";
import { expect, mock, test } from "claude-code/testing";
import type { Engine } from "claude-code/testing";

type Reply = { mode: "local" | "remote"; connected: boolean; title: string | null; reason?: string; declaration?: string; liveSocket?: string; locale?: "es" | "en" };

const SESSION = "0b6f2d3e-sesion";
const BAND = {
  plugin: "landinem",
  component: "AbovePrompt",
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const;

/** El motor bajo el mod: sesión, comando y un acompañante de mentira que anota cada `argv`. */
function engine(on: On, answer: (action: string) => Reply | "fail" | "deny" | "garbage", surfaces: Array<"terminal" | "desktop"> = ["terminal"], nameTaken = false) {
  const calls: string[][] = [];
  const registered: unknown[] = [];
  const clock = mock.clock(on);
  on("session.surfaces", () => ({ value: surfaces }));
  on("session.id", () => ({ value: SESSION }));
  on("command.register", (_, e) => {
    registered.push(e);
    return nameTaken ? { deny: "nombre cogido" } : { value: { command: "landinem" } };
  });
  on("session.start", (_, e) => ({ cwd: e.cwd }));
  on("prompt.compose", () => ({ sections: [{ id: "intro", text: "INTRO", scope: "shared" }] }));
  on("process.run", (_, e) => {
    calls.push([...e.argv]);
    const reply = answer(e.argv[3] ?? "");
    const out = { stderr: "", isStdoutTruncated: false, isStderrTruncated: false };
    if (reply === "deny") return { deny: "node no arranca" };
    if (reply === "fail") return { value: { ...out, exitCode: 1, stdout: "", stderr: "boom" } };
    if (reply === "garbage") return { value: { ...out, exitCode: 0, stdout: "{not json\n[1,2]\n" } };
    return { value: { ...out, exitCode: 0, stdout: `aviso\n${JSON.stringify(reply)}\n` } };
  });
  return { calls, clock, registered };
}

/** El acompañante con estado: `on` pasa a remoto conectado, `off` a local; en remoto trae la declaración. */
const companion = () => {
  let remote = false;
  return (action: string): Reply => {
    if (action === "on") remote = true;
    if (action === "off") remote = false;
    return remote
      ? { mode: "remote", connected: true, title: "prueba-name", declaration: "DECLARACION" }
      : { mode: "local", connected: false, title: null };
  };
};

/** Cuántas veces lleva el prompt de sistema la declaración, y en qué sección. */
const FACTS = { model: "m", promptModel: "m", surfaces: ["terminal"], tools: [], outputStyle: null, traits: [] } as const;
const compose = ($: Engine) => $.prompt.compose(FACTS);
const declared = async ($: Engine) => (await compose($)).sections.filter((sec) => sec.text.includes("DECLARACION"));

const start = ($: Engine) => $.session.start({ cwd: "/", surface: "terminal", isInteractive: true });
const landinem = async ($: Engine, args: string) =>
  (await $.command.run({ command: "landinem", args, origin: { kind: "composer" }, presentation: { layout: "main", columns: 80 } } as never)).text;

test("con la cuenta en inglés, la banda, el botón, el comando y sus respuestas salen en inglés", async ($, on) => {
  const { registered } = engine(on, (action) => {
    const reply = companion()(action);
    return { ...reply, locale: "en" as const, ...(action === "on" ? { mode: "remote" as const, connected: true, title: "t", declaration: "DECLARACION" } : {}) };
  });
  await start($);
  expect(registered).toContainEqual(expect.objectContaining({ description: "Turn Landinem remote mode on or off for this session", argumentHint: "[on|off|status]" }));
  const ui = await $.ui.mount({ ...BAND, surface: "terminal" });
  expect(await ui.find({ type: "Button", text: "Go remote" })).toBeDefined();
  await ui.unmount();
  expect(await landinem($, "status")).toBe("Landinem: local session. The tools are still available and it does not show up in Agents.");
  expect(await landinem($, "x")).toBe("Usage: /landinem [on|off|status]");
  expect(await landinem($, "on")).toBe("Landinem: remote session. It shows up in Agents with its whole conversation and receives messages from the web.\n\nDECLARACION");
  const remote = await $.ui.mount({ ...BAND, surface: "terminal" });
  expect(await remote.find({ type: "Text", text: /● remote/ })).toBeDefined();
  expect(await remote.find({ type: "Button", text: "Switch to local" })).toBeDefined();
  await remote.unmount();
});

test("con la cuenta en español, /landinem status también pide el estado", async ($, on) => {
  const { calls } = engine(on, (action) => ({ ...companion()(action), locale: "es" }));
  await start($);
  expect(await landinem($, "status")).toBe("Landinem: sesión en local. Las tools siguen disponibles y no sale en Agentes.");
  expect(calls.map((argv) => argv[3])).toEqual(["status", "status"]);
});

test("al cargar pide el estado y la banda dice local con Activar remoto", async ($, on) => {
  const { calls } = engine(on, companion());
  await start($);
  expect(calls).toEqual([["node", expect.stringMatching(/\/dist\/landinem-companion\.mjs$/), "remote", "status", "--session", SESSION]]);
  const ui = await $.ui.mount({ ...BAND, surface: "terminal" });
  expect((await ui.find({ type: "Text", text: /○ local/ }))?.text).toContain("Landinem");
  expect(await ui.find({ type: "Button", text: "Activar remoto" })).toBeDefined();
  await ui.unmount();
});

test("el botón pasa a remoto y la banda enseña el título", async ($, on) => {
  const { calls } = engine(on, companion());
  await start($);
  const ui = await $.ui.mount({ ...BAND, surface: "terminal" });
  await ui.press({ key: "landinem-modo" });
  expect(calls.map((argv) => argv[3])).toEqual(["status", "on"]);
  expect((await ui.find({ type: "Text", text: /● remoto/ }))?.text).toMatch(/^Landinem ● remoto {2}prueba-name\s*$/);
  expect(await ui.find({ type: "Button", text: "Pasar a local" })).toBeDefined();
  await ui.unmount();
});

test("/landinem alterna, estado pide status y otro argumento responde el uso", async ($, on) => {
  const { calls } = engine(on, companion());
  await start($);
  expect(await landinem($, "")).toBe("Landinem: sesión en remoto. Sale en Agentes con toda su conversación y recibe mensajes de la web.\n\nDECLARACION");
  expect(await landinem($, "")).toBe("Landinem: sesión en local. Las tools siguen disponibles y no sale en Agentes.");
  expect(await landinem($, "estado")).toBe("Landinem: sesión en local. Las tools siguen disponibles y no sale en Agentes.");
  expect(calls.map((argv) => argv[3])).toEqual(["status", "on", "off", "status"]);
  expect(await landinem($, "x")).toBe("Uso: /landinem [on|off|estado]");
  expect(calls).toHaveLength(4);
});

test("al pasar a remoto con /landinem la respuesta lleva la declaración del monitor, sin título ni nada más", async ($, on) => {
  engine(on, companion());
  await start($);
  expect(await landinem($, "on")).toBe("Landinem: sesión en remoto. Sale en Agentes con toda su conversación y recibe mensajes de la web.\n\nDECLARACION");
  expect(await landinem($, "estado")).toBe("Landinem: sesión en remoto. Sale en Agentes con toda su conversación y recibe mensajes de la web.");
});

test("en remoto el prompt de sistema lleva la declaración una vez, al final y por sesión; en local no", async ($, on) => {
  engine(on, companion());
  await start($);
  expect(await declared($)).toEqual([]);
  await landinem($, "on");
  expect(await declared($)).toEqual([{ id: "landinem:monitor", text: "DECLARACION", scope: "session" }]);
  const { sections } = await compose($);
  expect(sections.map((sec) => sec.id)).toEqual(["intro", "landinem:monitor"]);
  await landinem($, "off");
  expect(await declared($)).toEqual([]);
  expect((await compose($)).sections).toEqual([{ id: "intro", text: "INTRO", scope: "shared" }]);
});

test("al pasar a remoto con el botón (sin comando) el prompt de sistema también la lleva", async ($, on) => {
  engine(on, companion());
  await start($);
  const ui = await $.ui.mount({ ...BAND, surface: "terminal" });
  await ui.press({ key: "landinem-modo" });
  expect(await declared($)).toHaveLength(1);
  await ui.press({ key: "landinem-modo" });
  expect(await declared($)).toEqual([]);
  await ui.unmount();
});

test("con Arrancar en remoto y la cuenta sin conectar la banda dice sin conectar y lo quita al conectar el monitor", async ($, on) => {
  let signedIn = false;
  const { clock } = engine(on, () => ({ mode: "remote", connected: signedIn, title: "prueba-name", ...(signedIn ? {} : { reason: "sign_in" }) }));
  await start($);
  const ui = await $.ui.mount({ ...BAND, surface: "terminal" });
  expect(await ui.find({ type: "Text", text: /sin conectar: abre \/mcp y pulsa Authenticate/ })).toBeDefined();
  signedIn = true;
  await clock.advance(30_000);
  expect((await ui.find({ type: "Text", text: /● remoto/ }))?.text).toMatch(/^Landinem ● remoto {2}prueba-name\s*$/);
  await ui.unmount();
});

test("sin la cuenta conectada la banda y el comando mandan a /mcp, sin botón, y el reloj no lo borra", async ($, on) => {
  // Como el acompañante real: `on` falla con sign_in; `status` solo dice local.
  const { clock } = engine(on, (action) => ({ mode: "local", connected: false, title: null, ...(action === "on" ? { reason: "sign_in" } : {}) }));
  await start($);
  expect(await landinem($, "on")).toBe("Landinem: falta conectar la cuenta. Abre /mcp, elige landinem y pulsa Authenticate.");
  const ui = await $.ui.mount({ ...BAND, surface: "terminal" });
  expect(await ui.find({ type: "Text", text: /sin conectar: abre \/mcp y pulsa Authenticate/ })).toBeDefined();
  expect(await ui.find({ type: "Button" })).toBeUndefined();
  await clock.advance(30_000);
  expect(await ui.find({ type: "Text", text: /sin conectar: abre \/mcp y pulsa Authenticate/ })).toBeDefined();
  // Una acción explícita sí lo borra.
  expect(await landinem($, "estado")).toBe("Landinem: sesión en local. Las tools siguen disponibles y no sale en Agentes.");
  expect(await ui.find({ type: "Text", text: /○ local/ })).toBeDefined();
  await ui.unmount();
});

test("si el MCP del plugin no ha conectado en el proceso la banda y el comando dicen cómo arreglarlo, sin botón", async ($, on) => {
  engine(on, (action) => ({ mode: "local", connected: false, title: null, ...(action === "on" ? { reason: "no_mcp" } : {}) }));
  await start($);
  expect(await landinem($, "on")).toBe(
    "Landinem: sin conectar: abre /mcp y autentica plugin:landinem:landinem. Si no sale en la lista, quita o desactiva el otro MCP landinem y reinicia Claude Code.",
  );
  const ui = await $.ui.mount({ ...BAND, surface: "terminal" });
  expect(await ui.find({ type: "Text", text: /autentica plugin:landinem:landinem\. Si no sale en la lista, quita o desactiva el otro MCP landinem/ })).toBeDefined();
  expect(await ui.find({ type: "Button" })).toBeUndefined();
  await ui.unmount();
});

test("si el comando no se puede registrar la banda sale igual desde el arranque", async ($, on) => {
  const { calls } = engine(on, companion(), ["terminal"], true);
  await start($);
  expect(calls.map((argv) => argv[3])).toEqual(["status"]);
  const ui = await $.ui.mount({ ...BAND, surface: "terminal" });
  expect(await ui.find({ type: "Text", text: /○ local/ })).toBeDefined();
  await ui.unmount();
});

test("si el acompañante falla queda unavailable y la banda sigue en local", async ($, on) => {
  engine(on, () => "fail");
  await start($);
  expect(await landinem($, "on")).toBe("Landinem: no se pudo cambiar el modo. Inténtalo de nuevo en unos segundos.");
  const ui = await $.ui.mount({ ...BAND, surface: "terminal" });
  expect(await ui.find({ type: "Text", text: /○ local/ })).toBeDefined();
  await ui.unmount();
});

test("fuera de la terminal la banda no se dibuja", async ($, on) => {
  engine(on, companion());
  on("ui.render", ($, e) => {
    const { Text } = $.ui.resolve(e);
    return <Text>motor</Text>;
  });
  await start($);
  const ui = await $.ui.mount({ ...BAND, surface: "desktop" });
  expect(await ui.find({ type: "Text", text: /Landinem/ })).toBeUndefined();
  expect(await ui.find({ type: "Text", text: /motor/ })).toBeDefined();
  await ui.unmount();
});

test("en una sesión sin terminal no lanza el acompañante", async ($, on) => {
  const { calls } = engine(on, companion(), ["desktop"]);
  await $.session.start({ cwd: "/", surface: "desktop", isInteractive: true });
  expect(calls).toEqual([]);
});

test("tras /clear vuelve a pedir el estado y el resultado de los hooks de comando sale intacto", async ($, on) => {
  const { calls, clock } = engine(on, companion());
  on("classic.SessionStart", () => ({ additionalContext: ["CTX"] }));
  await start($);
  expect(await $.classic.SessionStart({ source: "clear" })).toEqual({ additionalContext: ["CTX"] });
  await clock.settle();
  expect(calls.map((argv) => argv[3])).toEqual(["status", "status"]);
});

test("H40: con el dispositivo revocado la banda y el comando lo dicen y mandan a /mcp, Authenticate", async ($, on) => {
  engine(on, () => ({ mode: "remote", connected: false, title: "prueba-name", reason: "revoked" }));
  await start($);
  expect(await landinem($, "estado")).toBe(
    "Landinem: este dispositivo está revocado. Abre /mcp, elige plugin:landinem:landinem y pulsa Authenticate para conectarlo de nuevo.",
  );
  const ui = await $.ui.mount({ ...BAND, surface: "terminal" });
  expect((await ui.find({ type: "Text", text: /revocado/ }))?.text).toMatch(/^Landinem {2}dispositivo revocado: abre \/mcp y pulsa Authenticate\s*$/);
  expect(await ui.find({ type: "Text", text: /conectando/ })).toBeUndefined();
  await ui.unmount();
});

test("en remoto sin monitor conectado la banda dice conectando", async ($, on) => {
  engine(on, () => ({ mode: "remote", connected: false, title: "prueba-name" }));
  await start($);
  const ui = await $.ui.mount({ ...BAND, surface: "terminal" });
  expect((await ui.find({ type: "Text", text: /◐/ }))?.text).toMatch(/^Landinem ◐ remoto, conectando\s*$/);
  expect(await ui.find({ type: "Button", text: "Pasar a local" })).toBeDefined();
  await ui.unmount();
});

test("cada 30 s pide el estado una vez, con un solo reloj aunque arranque dos veces", async ($, on) => {
  const { calls, clock } = engine(on, companion());
  await start($);
  await start($);
  expect(calls.map((argv) => argv[3])).toEqual(["status", "status"]);
  await clock.advance(30_000);
  expect(calls.map((argv) => argv[3])).toEqual(["status", "status", "status"]);
  await clock.advance(30_000);
  expect(calls).toHaveLength(4);
});

for (const failure of ["deny", "garbage"] as const) {
  test(`un acompañante que ${failure === "deny" ? "no arranca" : "responde basura"} deja unavailable y conserva el modo`, async ($, on) => {
    let broken = false;
    const ok = companion();
    engine(on, (action) => (broken ? failure : ok(action)));
    await start($);
    expect(await landinem($, "on")).toBe("Landinem: sesión en remoto. Sale en Agentes con toda su conversación y recibe mensajes de la web.\n\nDECLARACION");
    broken = true;
    expect(await landinem($, "estado")).toBe("Landinem: no se pudo cambiar el modo. Inténtalo de nuevo en unos segundos.");
    const ui = await $.ui.mount({ ...BAND, surface: "terminal" });
    expect(await ui.find({ type: "Text", text: /● remoto/ })).toBeDefined();
    expect(await ui.find({ type: "Button", text: "Pasar a local" })).toBeDefined();
    await ui.unmount();
  });
}

const SOCKET = "/datos/run/x.sock";

/** Una sesión en remoto con el monitor conectado, cuyo turno emite `chunks`; `sent` son los estados en vivo que recibe el socket. */
async function liveSession($: Engine, on: On, chunks: unknown[], rename: () => unknown = () => null, pending: () => unknown = () => ({ model: null, effort: null }), waiting: () => unknown = () => ({ command: null, messages: [] })) {
  const sent: Array<{ claudeSessionId: string; live: { phase: string; tool: string | null; thinking: string; text: string; word?: string; elapsedMs?: number; tokens?: number } }> = [];
  const renamed: string[] = [];
  /** Lo que cuenta el mod en cada latido, y el modelo y el esfuerzo de cada petición. */
  const told: Array<Record<string, unknown>> = [];
  const steps: Array<{ model: string; effort: unknown }> = [];
  const terminal = { model: "claude-opus-5-6[1m]", mode: "remote" as "remote" | "local" };
  const e = engine(on, (action) => {
    if (action === "off") terminal.mode = "local";
    return { mode: terminal.mode, connected: terminal.mode === "remote", title: "t", ...(terminal.mode === "remote" ? { liveSocket: SOCKET } : {}) };
  });
  on("session.model", () => ({ value: terminal.model }));
  on("session.usage", () => ({ value: { startedAt: 0, context: { percent: 41 }, rateLimits: [] } }) as never);
  on("http.fetch", (_, r) => {
    expect(r.init?.socketPath).toBe(SOCKET);
    if (r.url.endsWith("/rename")) return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(rename()) } };
    if (r.url.endsWith("/pending")) return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(waiting()) } };
    if (r.url.endsWith("/settings")) {
      told.push(JSON.parse(String(r.init?.body ?? "")));
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(pending()) } };
    }
    sent.push(JSON.parse(String(r.init?.body ?? "")));
    return { value: { status: 204, ok: true, headers: {}, text: "" } };
  });
  on("command.run", { command: "rename" }, (_, c) => {
    renamed.push(c.args);
    return { text: "" };
  });
  on("turn.start", (_, t) => ({ turnId: t.turnId }) as never);
  on("turn.complete", (_, t) => ({ text: t.answer }));
  on("turn.step", async function* (_, t) {
    steps.push({ model: t.model, effort: t.effort });
    for (const c of chunks) yield c as never;
    return { turnId: t.turnId, index: t.index, answer: "", toolUses: [], stopReason: "end_turn", usage: null } as never;
  });
  await start($);
  return { ...e, sent, renamed, told, steps, terminal };
}

test("en remoto, el turno principal sale en vivo por el socket: pensando, texto, tool y al final nada", async ($, on) => {
  const t = await liveSession($, on, [
    { kind: "thinking", index: 0, text: "a ver" },
    { kind: "text", index: 1, text: "Miro " },
    { kind: "text", index: 1, text: "los tests" },
    { kind: "tool", index: 2, id: "x", name: "Bash" },
  ]);
  await $.turn.start({ turnId: "t1", text: "hola" });
  for await (const _ of $.turn.step({ turnId: "t1", index: 0, model: "m", messageCount: 1 } as never));
  await $.turn.complete({ turnId: "t1", answer: "" } as never);
  await t.clock.settle();
  expect(t.sent.every((s) => s.claudeSessionId === SESSION)).toBe(true);
  expect(t.sent.map((s) => s.live.phase)).toContain("tool");
  const tool = t.sent.find((s) => s.live.phase === "tool")!;
  expect(tool.live).toMatchObject({ phase: "tool", tool: "Bash", thinking: "a ver", text: "Miro los tests", tokens: 5 });
  expect(tool.live.elapsedMs).toBeGreaterThanOrEqual(0);
  expect(t.sent.at(-1)!.live).toEqual({ phase: "idle", tool: null, thinking: "", text: "" });
});

test("en vivo va la línea de estado: su palabra, el tiempo del turno y los tokens de todos sus pasos", async ($, on) => {
  const t = await liveSession($, on, [{ kind: "text", index: 0, text: "x".repeat(400) }]);
  await $.turn.start({ turnId: "t1", text: "hola" });
  const ui = await $.ui.mount({ plugin: "landinem", component: "Spinner", props: { word: "Calculating", message: null, suffix: "…", mode: "thinking" }, surface: "terminal" } as never);
  for await (const _ of $.turn.step({ turnId: "t1", index: 0, model: "m", messageCount: 1 } as never));
  await t.clock.advance(84_000);
  for await (const _ of $.turn.step({ turnId: "t1", index: 1, model: "m", messageCount: 3 } as never));
  await t.clock.settle();
  expect(t.sent.at(-1)!.live).toMatchObject({ word: "Calculating", elapsedMs: 84_000, tokens: 200 });
  await ui.unmount();
});

test("el turno de un subagente no sale en vivo", async ($, on) => {
  const t = await liveSession($, on, [{ kind: "text", index: 0, text: "x" }]);
  await $.turn.start({ turnId: "s1", text: "hola", agentId: "a1" });
  for await (const _ of $.turn.step({ turnId: "s1", index: 0, model: "m", messageCount: 1, agentId: "a1" } as never));
  await $.turn.complete({ turnId: "s1", agentId: "a1", answer: "" } as never);
  expect(t.sent).toEqual([]);
});

test("el nombre puesto en la web se aplica una vez con /rename, y solo a su sesión", async ($, on) => {
  let pending: unknown = { claudeSessionId: "otra", title: "Ajena" };
  const t = await liveSession($, on, [], () => pending);
  await t.clock.advance(3_000);
  expect(t.renamed).toEqual([]);
  pending = { claudeSessionId: SESSION, title: "Informe de ventas" };
  await t.clock.advance(3_000);
  await t.clock.advance(3_000);
  expect(t.renamed).toEqual(["Informe de ventas"]);
});

/** Un turno de un paso con el modelo y el esfuerzo de la terminal. */
const step = async ($: Engine, turnId: string, effort: string | undefined = "medium", agentId?: string) => {
  await $.turn.start({ turnId, text: "hola", agentId } as never);
  for await (const _ of $.turn.step({ turnId, index: 0, model: "claude-opus-5-6", effort, messageCount: 1, agentId } as never));
};

test("cuenta el modelo, el esfuerzo y el contexto; hasta el primer turno, el esfuerzo configurado para ese modelo", async ($, on) => {
  on("settings.read", () => ({ value: { effortLevel: "low", modelSettings: { "claude-opus-5-6": { effortLevel: "xhigh" } } } }) as never);
  const t = await liveSession($, on, []);
  await t.clock.advance(3_000);
  expect(t.told).toEqual([{ claudeSessionId: SESSION, model: "claude-opus-5-6", effort: null, configuredEffort: "xhigh", contextPercent: 41, weekPercent: null, weekResetsAt: null, nextRunAt: null }]);
  await step($, "t1", "high");
  await t.clock.advance(3_000);
  expect(t.told.at(-1)).toMatchObject({ model: "claude-opus-5-6", effort: "high", configuredEffort: null });
});

test("cuenta la próxima tarea programada y la vuelve a mirar al acabar cada turno", async ($, on) => {
  let jobs = [{ nextFireAt: Date.parse("2027-01-01T05:41:00Z") }, { nextFireAt: Date.parse("2027-01-01T04:17:00Z") }];
  let reads = 0;
  on("tool.call", { tool: "CronList" }, () => (reads++, { result: { jobs } }) as never);
  const t = await liveSession($, on, []);
  await t.clock.advance(6_000);
  expect(t.told.at(-1)).toMatchObject({ nextRunAt: "2027-01-01T04:17:00.000Z" });
  expect(reads).toBe(1);
  jobs = [];
  await step($, "t1");
  await $.turn.complete({ turnId: "t1", answer: "" } as never);
  await t.clock.advance(3_000);
  expect(t.told.at(-1)).toMatchObject({ nextRunAt: null });
});

test("lo elegido en la web va en las peticiones del turno principal, sin comandos ni tocar a los subagentes", async ($, on) => {
  let pending: unknown = { model: "claude-sonnet-5-6", effort: "high" };
  const t = await liveSession($, on, [], undefined, () => pending);
  await step($, "t1");
  await t.clock.advance(3_000);
  pending = { model: null, effort: null };
  await step($, "t2");
  await step($, "s1", "low", "a1");
  expect(t.steps).toEqual([
    { model: "claude-opus-5-6", effort: "medium" },
    { model: "claude-sonnet-5-6", effort: "high" },
    { model: "claude-opus-5-6", effort: "low" },
  ]);
  await t.clock.advance(3_000);
  expect(t.told.at(-1)).toMatchObject({ model: "claude-sonnet-5-6", effort: "high" });
  const ui = await $.ui.mount({ ...BAND, surface: "terminal" });
  expect(await ui.find({ type: "Text", text: /elegido en la web: claude-sonnet-5-6, high/ })).toBeDefined();
  await ui.unmount();
});

test("cambiarlo en la terminal manda sobre lo elegido en la web, cada ajuste por su lado", async ($, on) => {
  let pending: unknown = { model: "claude-sonnet-5-6", effort: "high" };
  const t = await liveSession($, on, [], undefined, () => pending);
  await step($, "t1");
  await t.clock.advance(3_000);
  pending = null;
  // Vale desde la primera petición, sin esperar al siguiente latido.
  t.terminal.model = "claude-haiku-5-5";
  await step($, "t2");
  expect(t.steps.at(-1)).toEqual({ model: "claude-opus-5-6", effort: "high" });
  await step($, "t3", "low");
  expect(t.steps.at(-1)).toEqual({ model: "claude-opus-5-6", effort: "low" });
  await t.clock.advance(3_000);
  expect(t.told.at(-1)).toMatchObject({ model: "claude-haiku-5-5", effort: "low" });
});

test("volver a elegir en la web lo de la terminal quita el cambio, y en local no se aplica", async ($, on) => {
  let pending: unknown = { model: "claude-sonnet-5-6", effort: null };
  const t = await liveSession($, on, [], undefined, () => pending);
  await t.clock.advance(3_000);
  await landinem($, "off");
  await step($, "t1");
  expect(t.steps.at(-1)).toMatchObject({ model: "claude-opus-5-6" });
  t.terminal.mode = "remote";
  await landinem($, "on");
  await step($, "t2");
  expect(t.steps.at(-1)).toMatchObject({ model: "claude-sonnet-5-6" });
  pending = { model: "claude-opus-5-6", effort: null };
  await t.clock.advance(3_000);
  await step($, "t3");
  expect(t.steps.at(-1)).toMatchObject({ model: "claude-opus-5-6" });
});

test("nada que no sea un id de Claude o un nivel conocido llega a la petición", async ($, on) => {
  const t = await liveSession($, on, [], undefined, () => ({ model: "claude-opus-5-6\n/permissions", effort: "bypassPermissions" }));
  await t.clock.advance(3_000);
  await step($, "t1");
  expect(t.steps).toEqual([{ model: "claude-opus-5-6", effort: "medium" }]);
});

test("un mensaje de la web entra como un turno de la persona; el que Claude Code no admite vuelve al monitor", async ($, on) => {
  let waiting: unknown = { command: null, messages: [{ seq: 7, text: "hola\ndesde la web" }, { seq: 8, text: "parado" }, { seq: 9 }] };
  const submitted: Array<{ text: string; origin: unknown }> = [];
  on("prompt.submit", (_, e) => {
    submitted.push({ text: e.text, origin: e.origin });
    return e.text === "parado" ? { drop: "no" } : { text: e.text };
  });
  const t = await liveSession($, on, [], undefined, undefined, () => {
    const now = waiting;
    waiting = { command: null, messages: [] };
    return now;
  });
  await t.clock.advance(250);
  await t.clock.settle();
  expect(submitted).toEqual([
    { text: "hola\ndesde la web", origin: { kind: "plugin", name: "landinem", asUser: true } },
    { text: "parado", origin: { kind: "plugin", name: "landinem", asUser: true } },
  ]);
  expect(t.sent).toContainEqual({ claudeSessionId: SESSION, seq: 8 });
});

test("parar desde la web corta el turno, deja la marca de Esc y cierra solo el comando que corría", async ($, on) => {
  let waiting: unknown = { stop: false, command: null, messages: [] };
  const rows: Array<{ type: string; text: string }> = [];
  const aborted: string[] = [];
  const closed: unknown[] = [];
  on("turn.abort", (_, a) => {
    aborted.push(a.turnId);
    return { value: undefined } as never;
  });
  on("session.append", (_, a, next) => {
    rows.push({ type: a.message.type, text: String(a.message.content[0]?.text) });
    return next(a);
  });
  on("tool.call", { tool: "TaskStop" }, (_, c) => {
    closed.push((c as { task_id?: string }).task_id);
    return { result: { message: "", task_id: "b1", task_type: "local_bash" } } as never;
  });
  on("tool.call", { tool: "Bash" }, (_, c) => ({ result: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: (c as { command: string }).command, backgroundedByTurnAbort: (c as { command: string }).command === "b1" } }) as never);
  const t = await liveSession($, on, [], undefined, undefined, () => waiting);
  const ask = async () => {
    waiting = { stop: true, command: null, messages: [] };
    await t.clock.advance(250);
    waiting = { stop: false, command: null, messages: [] };
  };
  // Sin turno no hay nada que parar.
  await ask();
  expect(aborted).toEqual([]);

  await $.turn.start({ turnId: "t1", text: "hola" } as never);
  await ask();
  expect(aborted).toEqual(["t1"]);
  await $.tool.call({ tool: "Bash", command: "b1" } as never);
  await $.tool.call({ tool: "Bash", command: "lanzado-a-proposito" } as never);
  await $.turn.complete({ turnId: "t1", answer: "", durationMs: 1, isAborted: true, reason: "aborted" } as never);
  await t.clock.advance(200);
  expect(rows).toEqual([
    { type: "system", text: "[Request interrupted by user]" },
    { type: "user", text: expect.stringContaining("stopped the previous turn from Landinem") },
  ]);
  expect(closed).toEqual(["b1"]);

  // Un Esc en la terminal ya deja su marca.
  await $.turn.start({ turnId: "t2", text: "otra" } as never);
  await $.turn.complete({ turnId: "t2", answer: "", durationMs: 1, isAborted: true, reason: "aborted" } as never);
  await t.clock.advance(200);
  expect(rows).toHaveLength(2);
});
