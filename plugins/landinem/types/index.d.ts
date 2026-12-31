/** Lo que responde `landinem-companion remote on|off|status` (`RemoteStatus` del acompañante). */
export type LandinemStatus = {
  mode: "local" | "remote";
  connected: boolean;
  title: string | null;
  reason?: "sign_in" | "no_mcp" | "no_session" | "unavailable" | "revoked";
  /** El idioma de los textos del mod: el de la cuenta de Landinem o, sin ella, el del sistema. Sin él, español. */
  locale?: "es" | "en";
  /** En remoto y conectado: el socket local del monitor. */
  liveSocket?: string;
  /** En remoto: la declaración del monitor, que el mod pone en el prompt de sistema y en la respuesta al pasar a remoto. */
  declaration?: string;
  /** En remoto: la carpeta de los adjuntos que la persona manda desde la web o el móvil. */
  attachmentsDir?: string;
};

export type LandinemEffort = "low" | "medium" | "high" | "xhigh" | "max";

/** Lo elegido en la web para esta sesión, con lo que usaba la terminal al elegirlo: si la persona lo cambia allí, deja de valer. */
export type LandinemOverride = {
  model: { value: string; base: string } | null;
  effort: { value: LandinemEffort; base: LandinemEffort | null } | null;
};

declare module "claude-code" {
  interface PluginState {
    landinem: { status: LandinemStatus | null; override: LandinemOverride };
  }
}
