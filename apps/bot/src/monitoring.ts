/** Branchement du responsable informatique sur le bot : aucune dépendance à Kimi pour alerter. */
import { createHash } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { evaluateCredit, classifyLlmError, classifyMetaError, createMonitor, createTelegramNotifier, fetchKimiBalance, generic, lastKimiSnap, saveKimiSnap, type Core, type Logger } from "@arbi/core";

export interface MonitoringConfig {
  tontonBotToken: string;
  tontonChatId: string;
  apiKey: string;
  baseUrl: string;
  /** Vrai quand le bot répond avec OpenAI : le solde Kimi n'est plus surveillé. */
  skipKimiBalance?: boolean;
}

const isAbort = (e: unknown): boolean => {
  const n = (e as { name?: string })?.name ?? "";
  // Le SDK Anthropic lève APIUserAbortError dont le nom reste « Error » : on reconnaît aussi son message.
  return n === "AbortError" || n === "APIUserAbortError" || /^request was aborted\.?$/i.test(String((e as { message?: string })?.message ?? "").trim());
};

/** Code d'appairage (dérivé du jeton, jamais affiché dans une alerte) : « /start aj-xxxxxx ». */
export function pairingCode(token: string): string {
  return `aj-${createHash("sha256").update(`pair:${token}`).digest("hex").slice(0, 6)}`;
}

/**
 * Appairage : Tonton envoie « /start <code> » au bot ; le bot retient SA conversation (une seule fois) et confirme.
 * Tant qu'aucune conversation n'est retenue, personne d'autre ne peut recevoir les alertes sans connaître le code.
 */
let lastPairingSeen = "";
export async function pairWithTelegram(
  core: Core,
  token: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ paired: boolean; chatId?: string }> {
  const get = (k: string): string | null => (core.sqlite.prepare(`SELECT value FROM monitor_state WHERE key = ?`).get(k) as { value: string } | undefined)?.value ?? null;
  const set = (k: string, v: string): void => void core.sqlite.prepare(`INSERT OR REPLACE INTO monitor_state (key, value) VALUES (?, ?)`).run(k, v);
  const existing = get("tg_chat");
  if (existing) return { paired: true, chatId: existing };
  const offset = Number(get("tg_offset") ?? "0");
  const res = await fetchFn(`https://api.telegram.org/bot${token}/getUpdates?timeout=0&offset=${offset}`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`getUpdates HTTP ${res.status} ${(await res.text().catch(() => "")).slice(0, 120)}`);
  const body = (await res.json()) as { result?: Array<{ update_id: number; message?: { text?: string; chat?: { id?: number; type?: string } } }> };
  lastPairingSeen = (body.result ?? []).map((u) => `${u.message?.chat?.type ?? "?"}:${(u.message?.text ?? "").slice(0, 6) === "/start" ? "start" : "autre"}`).join(",") || "aucun";
  const code = pairingCode(token);
  for (const u of body.result ?? []) {
    set("tg_offset", String(u.update_id + 1));
    const text = (u.message?.text ?? "").trim();
    const chat = u.message?.chat;
    if (chat?.type === "private" && chat.id && text.toLowerCase() === `/start ${code}`) {
      set("tg_chat", String(chat.id));
      await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: chat.id, text: "✅ JACOB — SURVEILLANCE ACTIVÉE\n\nCe bot vous préviendra ici dès qu'un problème empêche Jacob de répondre aux clients, et quand le service est rétabli." }),
      }).catch(() => undefined);
      return { paired: true, chatId: String(chat.id) };
    }
  }
  return { paired: false };
}

export function setupMonitoring(core: Core, cfg: MonitoringConfig, log: Logger) {
  // La conversation de Tonton vient de la variable, sinon de l'appairage (/start <code>).
  const chatId = (): string => cfg.tontonChatId || ((core.sqlite.prepare(`SELECT value FROM monitor_state WHERE key = 'tg_chat'`).get() as { value: string } | undefined)?.value ?? "");
  const notifier = cfg.tontonBotToken
    ? {
        send: async (text: string): Promise<boolean> => {
          const id = chatId();
          if (!id) return false;
          return createTelegramNotifier({ botToken: cfg.tontonBotToken, chatId: id }, log).notifyAdmin(text);
        },
      }
    : null;
  const monitor = createMonitor(core, notifier, { info: (m) => log.info(m), warn: (m) => log.warn(m) });
  const spoofLog = (m: string) => log.info(m);
  let onRecharge: (() => void) | null = null;

  const backlog = () => monitor.unanswered();

  return {
    monitor,
    /** Message libre à Tonton (Telegram), sans incident. */
    notifyText(text: string): void { void notifier?.send(text).catch(() => undefined); },
    /** Appelé quand le solde Kimi remonte alors qu'un incident de crédits était ouvert : on rattrape les messages. */
    setOnRecharge(fn: () => void) { onRecharge = fn; },

    wrapLlm(client: Anthropic): Anthropic {
      const original = client.messages.create.bind(client.messages);
      (client.messages as { create: typeof client.messages.create }).create = (async (params: unknown, options?: unknown) => {
        try {
          const r = await original(params as never, options as never);
          monitor.setState("llm_ok_ts", String(Date.now()));
          try {
            const u = ((r as unknown as { usage?: Record<string, number> }).usage ?? {}) as Record<string, number>;
            log.info(`llm_usage in=${u.input_tokens ?? 0} out=${u.output_tokens ?? 0} cache_read=${u.cache_read_input_tokens ?? 0} cache_create=${u.cache_creation_input_tokens ?? 0} stop=${(r as unknown as { stop_reason?: string }).stop_reason ?? "?"}`);
          } catch { /* mesure seulement */ }
          void monitor.resolve("kimi_", backlog, "Kimi répond de nouveau").catch(() => undefined);
          return r;
        } catch (err) {
          if (!isAbort(err)) {
            void monitor.fail(classifyLlmError(err)).catch(() => undefined);
          }
          throw err;
        }
      }) as typeof client.messages.create;
      return client;
    },

    onSendResult(r: { ok: boolean; kind: string; status?: number; metaCode?: number | string; body?: string; network?: boolean }): void {
      if (r.ok) return; // un envoi accepté n'est pas une livraison : la résolution se fait sur les accusés « delivered »
      if (r.network) {
        void monitor.fail({ ...generic("webhook", "réseau", "WhatsApp est injoignable depuis le serveur (erreur réseau).", "alerte"), titre: "JACOB — CONNEXION WHATSAPP" }).catch(() => undefined);
        return;
      }
      let msg = r.body ?? "";
      try { msg = (JSON.parse(r.body ?? "{}") as { error?: { message?: string; error_user_msg?: string } }).error?.error_user_msg ?? (JSON.parse(r.body ?? "{}") as { error?: { message?: string } }).error?.message ?? msg; } catch { /* texte brut */ }
      void monitor.fail(classifyMetaError(r.metaCode, msg)).catch(() => undefined);
    },

    onStatus(s: { status: string; code?: number | undefined; message?: string | undefined }): void {
      if (s.status === "failed") {
        void monitor.fail(classifyMetaError(s.code, s.message)).catch(() => undefined);
      } else if (s.status === "delivered" || s.status === "read") {
        void monitor.resolve("meta_paiement", backlog, "les messages sont de nouveau livrés").catch(() => undefined);
        void monitor.resolve("meta_compte", backlog, "les messages sont de nouveau livrés").catch(() => undefined);
      }
    },

    onBatchError(err: unknown, _waId: string): void {
      const e = err as { status?: number; name?: string; message?: string };
      // Les erreurs Kimi sont déjà classées par l'enveloppe du client ; ici on ne garde que le reste.
      if (typeof e?.status === "number" || /Anthropic|APIError|APIConnection/i.test(String(e?.name))) return;
      const text = String(e?.message ?? err);
      // Coupure volontaire (redémarrage du serveur, ou nouveau message client pendant la rédaction) : pas un incident.
      if (isAbort(err) || /request was aborted|aborted/i.test(text)) return;
      const base = /SQLITE|database|sqlite/i.test(text)
        ? generic("base_de_donnees", "SQLITE", `erreur de base de données (${text.slice(0, 120)}).`, "critique")
        : generic("processus", "exception", `erreur interne : ${text.slice(0, 140)}`);
      void monitor.fail(base).catch(() => undefined);
    },

    installProcessGuards(): void {
      process.on("unhandledRejection", (reason) => {
        void monitor.fail(generic("processus", "unhandledRejection", `erreur interne non gérée : ${String((reason as Error)?.message ?? reason).slice(0, 140)}`)).catch(() => undefined);
      });
      process.on("uncaughtException", (err) => {
        void monitor.fail(generic("processus", "uncaughtException", `arrêt brutal évité : ${String(err?.message ?? err).slice(0, 140)}`, "critique")).catch(() => undefined);
      });
    },

    /** Appairage du bot de Tonton : appelé toutes les 30 s tant qu'aucune conversation n'est retenue. */
    async pairTick(): Promise<void> {
      if (!cfg.tontonBotToken || cfg.tontonChatId) return;
      try {
        const r = await pairWithTelegram(core, cfg.tontonBotToken);
        if (!r.paired && Date.now() % 600_000 < 30_000) log.info(`monitor_pairing_etat messages_vus=${lastPairingSeen || "aucun"} (attendu : /start ${pairingCode(cfg.tontonBotToken)})`);
        if (r.paired && monitor.getState("tg_paired_logged") !== "1") {
          monitor.setState("tg_paired_logged", "1");
          log.info("monitor_telegram_appaire");
        }
      } catch (e) {
        log.warn(`monitor_pairing_failed : ${String(e).replace(/bot\d+:[\w-]+/g, "bot***").slice(0, 200)}`);
      }
    },

    /** Contrôle toutes les 5 min. Aucun appel Kimi payant : le solde se lit sur l'API de facturation. */
    async tick(): Promise<void> {
      try {
        // 1. Solde Kimi (lecture gratuite) — inutile quand le bot tourne sur OpenAI.
        if (!cfg.skipKimiBalance) try {
          const before = lastKimiSnap(core);
          const snap = await fetchKimiBalance(cfg.apiKey, cfg.baseUrl);
          saveKimiSnap(core, snap);
          if (Number(monitor.getState("balance_fail") ?? "0") >= 3) await monitor.resolve("solde_kimi", () => 0, "le solde Kimi est de nouveau lisible");
          monitor.setState("balance_fail", "0");
          // Alertes préventives 10 / 5 USD (sans appel au modèle).
          if (notifier) await evaluateCredit(core, { get: (k) => monitor.getState(k), set: (k, v) => monitor.setState(k, v) }, snap, before, (t) => notifier.send(t));
          if (snap.available <= 0) {
            await monitor.fail({ ...classifyLlmError({ status: 402, message: "insufficient balance" }), cause: "solde Kimi à zéro (relevé direct du compte)." });
          } else if (before && before.available <= 0 && snap.available > 0) {
            spoofLog("monitor_recharge_detectee");
            await monitor.resolve("kimi_credits", () => monitor.unanswered(), "le compte Kimi a été rechargé");
            onRecharge?.();
          }
        } catch (e) {
          // Impossible de lire le solde : à signaler seulement si ça se répète (3 relevés d'affilée).
          const n = Number(monitor.getState("balance_fail") ?? "0") + 1;
          monitor.setState("balance_fail", String(n));
          if (n === 3) await monitor.fail(generic("solde_kimi", "relevé", `le solde Kimi ne peut plus être lu (${String((e as Error)?.message ?? e).slice(0, 80)}).`, "alerte"));
        }

        // 2. Messages reçus mais jamais traités (plusieurs clients, plus de 15 min, hors silences voulus).
        const stuck = monitor.unanswered();
        if (stuck >= 3) {
          await monitor.fail({ ...generic("bloques", "attente", "en cours d'identification.", "critique"), consequence: "Des messages clients sont en attente et ne sont plus traités." }, 0);
          core.sqlite.prepare(`UPDATE incidents SET count = ? WHERE kind = 'bloques' AND status = 'ouvert'`).run(stuck);
        } else {
          await monitor.resolve("bloques", () => stuck, "les messages en attente sont traités");
        }
        monitor.setState("last_tick", String(Date.now()));
        await monitor.housekeeping();
      } catch (e) {
        log.error({ err: String(e) }, "monitor_tick_failed");
      }
    },
  };
}
