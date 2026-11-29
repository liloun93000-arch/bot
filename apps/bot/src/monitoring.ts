/** Branchement du responsable informatique sur le bot : aucune dépendance à Kimi pour alerter. */
import type Anthropic from "@anthropic-ai/sdk";
import { classifyLlmError, classifyMetaError, createMonitor, createTelegramNotifier, fetchKimiBalance, generic, lastKimiSnap, saveKimiSnap, type Core, type Logger } from "@arbi/core";

export interface MonitoringConfig {
  tontonBotToken: string;
  tontonChatId: string;
  apiKey: string;
  baseUrl: string;
}

const isAbort = (e: unknown): boolean => {
  const n = (e as { name?: string })?.name ?? "";
  return n === "AbortError" || n === "APIUserAbortError";
};

export function setupMonitoring(core: Core, cfg: MonitoringConfig, log: Logger) {
  const tg = cfg.tontonBotToken && cfg.tontonChatId
    ? createTelegramNotifier({ botToken: cfg.tontonBotToken, chatId: cfg.tontonChatId }, log)
    : null;
  const monitor = createMonitor(core, tg ? { send: (t) => tg.notifyAdmin(t) } : null, { info: (m) => log.info(m), warn: (m) => log.warn(m) });
  const spoofLog = (m: string) => log.info(m);
  let onRecharge: (() => void) | null = null;

  const backlog = () => monitor.unanswered();

  return {
    monitor,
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

    /** Contrôle toutes les 5 min. Aucun appel Kimi payant : le solde se lit sur l'API de facturation. */
    async tick(): Promise<void> {
      try {
        // 1. Solde Kimi (lecture gratuite).
        try {
          const before = lastKimiSnap(core);
          const snap = await fetchKimiBalance(cfg.apiKey, cfg.baseUrl);
          saveKimiSnap(core, snap);
          monitor.setState("balance_fail", "0");
          if (snap.available <= 0) {
            await monitor.fail({ ...classifyLlmError({ status: 402, message: "insufficient balance" }), cause: "solde Kimi à zéro (relevé direct du compte)." });
          } else if (before && before.available <= 0 && snap.available > 0) {
            spoofLog("monitor_recharge_detectee");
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
