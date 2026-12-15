import { runAuditDump } from "./audit-dump";
import { autoCreateLeads } from "./auto-leads";
import { deregisterNumber } from "./deregister-number";
import {
  createCore,
  refreshKimiBalance,
  createGate,
  createLlmClient,
  createLogger,
  ensureStripePaymentLink,
  pollStripePayments,
  processInboundMedia,
  describeImage,
  pushApiInvoiceItems,
  recordUsage,
  reviewExample,
  WhatsAppClient,
  withUsageMetering,
  type AlertDeps,
  reclassifyQuestions,
  ensureRelanceTemplate,
  ensureAlertTemplateV2,
  ALERT_TEMPLATE_V2,
  ensureAlertTemplateV3,
  notifyAdmins,
  ALERT_TEMPLATE_V3,
  listPhoneNumbers,
  isDirector,
  RELANCE_TEMPLATE_NAME,
} from "@arbi/core";
import { readFile } from "node:fs/promises";
import { cleanupSmallTalkAlerts, installCatalogues, installScript, fixCasquettesPrice, auditCasquettes } from "./catalog-seed";
import { patchAppleNoMoq, patchCatalogue, patchOgFactory } from "./catalog-patches";
import { seedKnowledgeBase } from "./kb-seed";
import { relanceTick } from "./relance";
import { resendFailedMessages } from "./resend-failed";
import { answerUnanswered } from "./catchup";
import { setupMonitoring, pairingCode } from "./monitoring";
import { templateCatchup } from "./template-catchup";
import { dirname, join } from "node:path";
import { SalesAgent } from "./agent";
import { applyJacobSettings } from "./jacob-settings";
import { prospectsTick } from "./prospects-job";
import { relanceFichesTick } from "./relance-fiches";
import { loadConfig } from "./config";
import { createHandler } from "./handler";
import { DebounceQueue } from "./queue";
import { buildServer } from "./server";
import { createSophia } from "./sophia";
import { createOpenAiCreate, installFailover } from "./openai-shim";
import { transcribeSelftest } from "./transcribe-selftest";
import { readFileSync } from "node:fs";
import { join as joinPath } from "node:path";

/** Numéro sur lequel chaque client a écrit, quand ce n'est pas le numéro configuré (ex. ancien numéro de Jacob). */
const replyNumbers = new Map<string, string>();
let runTemplateCatchup: () => void = () => undefined;

async function main(): Promise<void> {
  const config = loadConfig();
  const log = createLogger(config.LOG_LEVEL, "wa-agent");

  const core = createCore({
    dbPath: config.DB_PATH,
    catalogueSeedPath: config.CATALOGUE_PATH,
    adminWhatsappNumber: config.ADMIN_WHATSAPP_NUMBER,
    dashboardUrl: config.DASHBOARD_URL,
  });

  // Catalogues PDF China Access : installés automatiquement dans « Fichiers du bot ».
  await installScript(core, config.CATALOGUE_PATH, log);
  fixCasquettesPrice(core, log);
  patchCatalogue(core, log);
  patchOgFactory(core, log);
  patchAppleNoMoq(core, log);

  // Responsable informatique : détection des pannes réelles + alertes Telegram (aucun appel à Kimi).
  const onOpenAi = ((): boolean => {
    if (!config.OPENAI_API_KEY) return false;
    if (config.LLM_PROVIDER.toLowerCase() === "openai") return true;
    try { return (core.sqlite.prepare(`SELECT value FROM monitor_state WHERE key = 'llm_provider_actif'`).get() as { value: string } | undefined)?.value === "openai"; } catch { return false; }
  })();
  const mon = setupMonitoring(
    core,
    { skipKimiBalance: onOpenAi, tontonBotToken: config.TONTON_TG_BOT_TOKEN, tontonChatId: config.TONTON_TG_CHAT_ID, apiKey: config.ANTHROPIC_API_KEY, baseUrl: config.ANTHROPIC_BASE_URL },
    log,
  );
  mon.installProcessGuards();
  // Comptage ponctuel des messages d'une journée : DAILY_STATS=<début ISO UTC>/<fin ISO UTC>.
  if (process.env.DAILY_STATS) {
    const [a = "", b = ""] = process.env.DAILY_STATS.split("/");
    setTimeout(() => {
      try {
        const t0 = Date.parse(a), t1 = Date.parse(b);
        if (!Number.isFinite(t0) || !Number.isFinite(t1)) return;
        const rows = core.sqlite.prepare(`SELECT role, CASE WHEN contenu LIKE '[%' THEN 'auto' ELSE 'texte' END AS k, COUNT(*) AS n, COUNT(DISTINCT wa_id) AS c FROM messages WHERE ts >= ? AND ts < ? GROUP BY role, k`).all(t0, t1) as Array<{ role: string; k: string; n: number; c: number }>;
        const del = core.sqlite.prepare(`SELECT d.status AS st, COUNT(*) AS n FROM messages m JOIN message_delivery d ON d.wamid = m.wamid WHERE m.ts >= ? AND m.ts < ? AND m.role = 'assistant' GROUP BY d.status`).all(t0, t1) as Array<{ st: string; n: number }>;
        log.info(`stats_jour ${rows.map((r) => `${r.role}/${r.k}=${r.n} msgs (${r.c} clients)`).join(" ; ")} | livraison_bot ${del.map((r) => `${r.st}=${r.n}`).join(" ")}`);
      } catch (e) { log.warn(`stats_jour_echec ${String(e).slice(0, 200)}`); }
    }, 20_000);
  }
  // Désactivation ponctuelle d'un numéro du compte (sur demande du propriétaire) : DEREGISTER_PHONE_ID=<id>:<fin du numéro>.
  if (process.env.DEREGISTER_PHONE_ID && process.env.WABA_ID) {
    const [id = "", tail = ""] = process.env.DEREGISTER_PHONE_ID.split(":");
    setTimeout(() => {
      void deregisterNumber({ token: config.WHATSAPP_TOKEN, wabaId: process.env.WABA_ID!, mainPhoneNumberId: config.PHONE_NUMBER_ID, ...(process.env.GRAPH_API_BASE ? { apiBase: process.env.GRAPH_API_BASE } : {}) }, { id, tail }, log).catch((e) => log.warn(`deregister_echec ${String(e).slice(0, 200)}`));
    }, 30_000);
  }
  // Audit commercial ponctuel (lecture seule, anonymisé, sans Kimi) : seulement si AUDIT_DUMP=1.
  if (process.env.AUDIT_DUMP === "1") {
    setTimeout(() => {
      void runAuditDump(core, log).catch((e) => log.error(`audit_echec ${String(e).slice(0, 200)}`));
    }, 40_000);
  }
  // Templates WhatsApp (relance hors fenêtre 24 h) : retrouve le compte WABA, journalise l'état réel chez Meta et
  // soumet le template de relance s'il n'existe pas. En arrière-plan : ne retarde jamais le démarrage.
  void (async () => {
    try {
      const env = { token: config.WHATSAPP_TOKEN, wabaId: process.env.WABA_ID, phoneNumberId: process.env.PHONE_NUMBER_ID, apiBase: process.env.GRAPH_API_BASE };
      const out = await ensureRelanceTemplate(env);
      log.info(
        `meta_templates_check action=${out.action} waba=${out.wabaId ?? "?"} detail=${String(out.detail ?? "").slice(0, 900)} templates=[${out.templates.map((t) => `${t.name}|${t.language}|${t.status}|${t.category ?? ""}`).join(", ")}]`,
      );
      void listPhoneNumbers(env).then((r) => log.info(`numeros_whatsapp ${r}`));
      // Modèle d'alerte administrateur : vérifie que le nom réglé existe réellement chez Meta (lecture seule, aucun envoi).
      const aName = String(core.settings.get("alert_template_name") ?? "");
      const aLang = String(core.settings.get("alert_template_lang") ?? "fr");
      const okTpl = (n: string) => out.templates.find((t) => t.name === n && t.status === "APPROVED" && t.language.startsWith(aLang.slice(0, 2)));
      const cur = okTpl(aName);
      const cand = okTpl("gl_alerte_admin");
      const desc = (t?: { bodyVars?: number; buttons?: string[]; language?: string; status?: string }) => (t ? `${t.language}|${t.status}|variables=${t.bodyVars}|boutons=${(t.buttons ?? []).join("+") || "aucun"}` : "introuvable");
      log.info(`alert_template_check reglage=${aName}(${aLang}) chez_meta=${desc(cur)} gl_alerte_admin=${desc(cand)}`);
      if (!cur && cand && cand.bodyVars === 6 && (cand.buttons ?? []).includes("URL")) {
        core.settings.set("alert_template_name", "gl_alerte_admin");
        log.info(`alert_template_corrige ${aName} -> gl_alerte_admin (6 variables + bouton URL, approuvé)`);
      }
      // Bouton « Ouvrir la conversation » : l'ancien modèle pointe vers un ancien domaine Railway. On fait valider
      // une copie dont le bouton ouvre le tableau de bord actuel, et on bascule dessus dès que Meta l'approuve.
      if (out.wabaId) {
        const wabaId = out.wabaId;
        const checkV2 = async (): Promise<boolean> => {
          const v2 = await ensureAlertTemplateV2(env, wabaId, process.env.ALERT_DASHBOARD_BASE || "https://www.arbijacob.com");
          log.info(`alert_template_v2 action=${v2.action} detail=${v2.detail.slice(0, 300)}`);
          if (v2.action === "approuve" && String(core.settings.get("alert_template_name") ?? "") === "gl_alerte_admin") {
            core.settings.set("alert_template_name", ALERT_TEMPLATE_V2);
            log.info(`alert_template_corrige gl_alerte_admin -> ${ALERT_TEMPLATE_V2} (bouton vers le tableau de bord actuel)`);
          }
          // Modèle à deux boutons (« Contacter le client »), demandé par Jacob le 10 décembre 2026.
          const v3 = await ensureAlertTemplateV3(env, wabaId, process.env.ALERT_DASHBOARD_BASE || "https://www.arbijacob.com");
          log.info(`alert_template_v3 action=${v3.action} detail=${v3.detail.slice(0, 300)}`);
          if (v3.action === "approuve") {
            const cur = String(core.settings.get("alert_template_name") ?? "");
            if (cur === "gl_alerte_admin" || cur === ALERT_TEMPLATE_V2) {
              core.settings.set("alert_template_name", ALERT_TEMPLATE_V3);
              log.info(`alert_template_corrige ${cur} -> ${ALERT_TEMPLATE_V3} (bouton « Contacter le client »)`);
            }
            return true;
          }
          return v3.action === "refuse" || v3.action === "source_introuvable";
        };
        // Meta valide en quelques minutes à quelques heures : on revérifie toutes les 30 min jusqu'à la décision.
        if (!(await checkV2())) {
          const timer = setInterval(() => {
            void checkV2().then((done) => { if (done) clearInterval(timer); }).catch(() => {});
          }, 30 * 60_000);
          timer.unref?.();
        }
      }
      const usable = out.action === "deja_approuve" || out.action === "en_attente" || out.action === "soumis";
      if (usable && !String(core.settings.get("relance_template_name") ?? "").trim()) {
        core.settings.set("relance_template_name", RELANCE_TEMPLATE_NAME);
        log.info({ nom: RELANCE_TEMPLATE_NAME }, "relance_template_name_set");
      }
    } catch (err) {
      log.error({ err: String(err) }, "meta_templates_check_failed");
    }
  })();
  // Recalcul unique des anciennes demandes (catégories + exclusion des politesses), sans IA ni suppression.
  if (core.settings.get("demandes_recalcul_v1") !== true) {
    const r = reclassifyQuestions(core);
    core.settings.set("demandes_recalcul_v1", true);
    log.info(r, "demandes_reclassified");
  }
  seedKnowledgeBase(core, join(dirname(config.CATALOGUE_PATH), "knowledge", "llc-ltd-source.txt"), log);
  auditCasquettes(core, log);
  cleanupSmallTalkAlerts(core, log);
  await installCatalogues(core, join(dirname(config.CATALOGUE_PATH), "catalogues"), config.MEDIA_DIR, log);
  applyJacobSettings(core, log);

  const gate = createGate({
    getContact: (waId) => {
      const contact = core.contacts.get(waId);
      return contact ? { optOut: contact.optOut } : undefined;
    },
    lastInboundTs: (waId) => core.messages.lastInboundTs(waId),
  });
  core.sqlite.prepare(`CREATE TABLE IF NOT EXISTS reply_numbers (wa_id TEXT PRIMARY KEY, phone_number_id TEXT NOT NULL, ts INTEGER NOT NULL)`).run();
  for (const r of core.sqlite.prepare(`SELECT wa_id, phone_number_id FROM reply_numbers`).all() as Array<{ wa_id: string; phone_number_id: string }>) replyNumbers.set(r.wa_id, r.phone_number_id);
  const wa = new WhatsAppClient(
    {
      apiBase: config.GRAPH_API_BASE,
      token: config.WHATSAPP_TOKEN,
      phoneNumberId: config.PHONE_NUMBER_ID,
      onSendResult: (r) => mon.onSendResult(r),
      resolvePhoneNumberId: (waId) => replyNumbers.get(waId),
    },
    gate,
    log,
  );

  // Chaque appel LLM est compté et facturé au client (montant = coût interne × marge).
  const rawLlm = createLlmClient({
    apiKey: config.ANTHROPIC_API_KEY,
    baseUrl: config.ANTHROPIC_BASE_URL || undefined,
    model: config.ANTHROPIC_MODEL,
  });
  if (config.OPENAI_API_KEY) {
    const state = (): string | null => (core.sqlite.prepare(`SELECT value FROM monitor_state WHERE key = 'llm_provider_actif'`).get() as { value: string } | undefined)?.value ?? null;
    installFailover(rawLlm, {
      openai: createOpenAiCreate({ apiKey: config.OPENAI_API_KEY, model: config.OPENAI_MODEL, baseUrl: config.OPENAI_BASE_URL, reasoningEffort: config.OPENAI_REASONING_EFFORT }),
      mode: config.LLM_PROVIDER,
      getState: state,
      setState: (v) => void core.sqlite.prepare(`INSERT OR REPLACE INTO monitor_state (key, value) VALUES ('llm_provider_actif', ?)`).run(v),
      log,
      notify: (t) => mon.notifyText(t),
    });
    log.info(`openai_secours actif modele=${config.OPENAI_MODEL} mode=${config.LLM_PROVIDER || "auto"} bascule_deja_faite=${state() === "openai"}`);
    // Vérification gratuite du modèle (aucun jeton consommé).
    void fetch(`${(config.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "")}/models/${encodeURIComponent(config.OPENAI_MODEL)}`, { headers: { Authorization: `Bearer ${config.OPENAI_API_KEY}` } })
      .then((r) => log.info(`openai_verification modele=${config.OPENAI_MODEL} http=${r.status}`))
      .catch((e) => log.warn(`openai_verification_echec ${String(e).slice(0, 120)}`));
  }
  const llm = mon.wrapLlm(withUsageMetering(
    rawLlm,
    {
      inputCentsPerMTok: config.LLM_COST_INPUT_CENTS_PER_MTOK,
      outputCentsPerMTok: config.LLM_COST_OUTPUT_CENTS_PER_MTOK,
      markup: config.LLM_MARKUP,
    },
    (usage) => recordUsage(core, usage),
  ));

  // Plus aucune notion d'abonnement : le service n'est jamais suspendu et aucun débit n'est généré.
  const billingEnforced = false;

  const alertDeps: AlertDeps = {
    core,
    wa,
    llm,
    model: config.ANTHROPIC_MODEL,
    log,
    resendApiKey: config.RESEND_API_KEY || undefined,
    emailFrom: config.ALERT_EMAIL_FROM || undefined,
  };

  const agent = new SalesAgent({
    core,
    client: llm,
    model: config.ANTHROPIC_MODEL,
    wa,
    alertDeps,
    log,
    // Les fichiers envoyables vivent sur le même volume que les médias reçus.
    // Le nom vient de la base, jamais du modèle : aucune traversée possible.
    readBotFile: async (fichier: string) => {
      try {
        return await readFile(join(config.MEDIA_DIR, fichier));
      } catch (err) {
        log.error({ err: String(err), fichier }, "bot_file_read_failed");
        return null;
      }
    },
  });

  // Lecture d'un média archivé (photos clients) : nécessaire pour transmettre une photo à Jacob.
  const readMedia = async (fichier: string): Promise<Buffer | null> => {
    try {
      return await readFile(join(config.MEDIA_DIR, fichier));
    } catch (err) {
      log.error({ err: String(err), fichier }, "media_read_failed");
      return null;
    }
  };
  const visionOn = config.VISION_ENABLED.toLowerCase() !== "false";
  // Kimi ne lit pas les images : si une clé OpenAI existe, les photos passent toujours par OpenAI (même s'il reste du solde Kimi).
  const visionLlm = config.OPENAI_API_KEY
    ? ({ messages: { create: createOpenAiCreate({ apiKey: config.OPENAI_API_KEY, model: config.OPENAI_MODEL, baseUrl: config.OPENAI_BASE_URL, reasoningEffort: config.OPENAI_REASONING_EFFORT }) } } as unknown as typeof llm)
    : llm;
  if (config.OPENAI_API_KEY) log.info(`vision_via_openai modele=${config.OPENAI_MODEL}`);

  const handler = createHandler({
    core,
    wa,
    agent,
    alertDeps,
    log,
    billingEnforced,
    llm,
    model: config.ANTHROPIC_MODEL,
    readMedia,
    // Rythme humain (script V9.1) : indicateur « en train d'écrire » + délai proportionnel.
    pace: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  });
  // Panne de réponse (décision de Jacob, 15 décembre 2026 : « règle pourquoi il ne répond pas ») :
  // 1) on retente UNE fois après 3 min (le secours OpenAI / Kimi a pu basculer entre-temps) ;
  // 2) si ça échoue encore, Jacob est prévenu tout de suite sur WhatsApp, avec le bouton pour contacter le client.
  const onReplyFailure = async (waId: string, err: unknown): Promise<void> => {
    try {
      const last = core.sqlite
        .prepare(`SELECT id, contenu FROM messages WHERE wa_id = ? AND role = 'user' ORDER BY id DESC LIMIT 1`)
        .get(waId) as { id: number; contenu: string } | undefined;
      if (!last) return;
      if (core.sends.claim(`reply-retry:${last.id}`)) {
        setTimeout(() => {
          const answered = core.sqlite
            .prepare(`SELECT 1 FROM messages WHERE wa_id = ? AND id > ? AND role <> 'user' LIMIT 1`)
            .get(waId, last.id);
          if (answered) return;
          const texts = core.sqlite
            .prepare(
              `SELECT contenu FROM messages WHERE wa_id = ? AND role = 'user'
                 AND id > COALESCE((SELECT MAX(id) FROM messages WHERE wa_id = ? AND role <> 'user'), 0) ORDER BY id`,
            )
            .all(waId, waId) as Array<{ contenu: string }>;
          const text = texts.map((t) => t.contenu).join("\n").trim();
          if (text) queue.push(waId, { text });
        }, 3 * 60_000).unref?.();
        return;
      }
      // Deuxième échec pour le même message : Jacob est prévenu (au plus une notification par client et par message).
      if (!core.sends.claim(`reply-failed-notify:${last.id}`)) return;
      const contact = core.contacts.get(waId);
      await notifyAdmins(alertDeps, {
        waId,
        clientLabel: contact?.nom ? `${contact.nom} (+${waId})` : `+${waId}`,
        categorie: "🚨 PANNE BOT",
        intention: "réponse impossible",
        resume: `Pourquoi : le bot n'arrive pas à répondre à ce client (erreur technique : ${String((err as Error)?.message ?? err).slice(0, 120)}). À faire : réponds-lui toi-même et préviens Lilou.`,
        motif: "Le bot n'a pas pu répondre",
        dernierMessage: last.contenu.slice(0, 200),
        logRef: `panne-${last.id}`,
      });
    } catch (e) {
      log.error({ waId, err: String(e) }, "reply_failure_handler_failed");
    }
  };
  const queue = new DebounceQueue(
    config.DEBOUNCE_MS,
    handler,
    (err, waId) => {
      mon.onBatchError(err, waId);
      log.error({ waId, err: String(err) }, `batch_processing_error wa=${waId} err=${String(err).slice(0, 400)} stack=${String((err as Error)?.stack ?? "").split("\n").slice(1, 4).join(" | ").slice(0, 400)}`);
      void onReplyFailure(waId, err);
    },
    // Un message qui arrive pendant que le bot rédige rend sa réponse
    // obsolète : on coupe, et la reprise repart avec le fil complet.
    (waId) => agent.interrupt(waId),
  );

  const sophia = process.env.SOPHIA_TG_BOT_TOKEN
    ? createSophia({ core, log, token: process.env.SOPHIA_TG_BOT_TOKEN, llm: visionLlm, model: config.ANTHROPIC_MODEL, auto: process.env.SOPHIA_AUTO === "1" })
    : null;
  void sophia?.diagnose().then((ok) => { if (ok) sophia.start(); else log.warn("sophia_non_demarree (jeton ou accès Telegram invalide)"); });

  const app = buildServer({
    config: { VERIFY_TOKEN: config.VERIFY_TOKEN, APP_SECRET: config.APP_SECRET },
    core,
    queue,
    log,
    onInboundNumber: (waId, pid) => {
      if (process.env.REPLY_FROM_RECEIVING_NUMBER === "0") return;
      if (pid === config.PHONE_NUMBER_ID) {
        if (replyNumbers.delete(waId)) core.sqlite.prepare(`DELETE FROM reply_numbers WHERE wa_id = ?`).run(waId);
        return;
      }
      if (replyNumbers.get(waId) !== pid) {
        replyNumbers.set(waId, pid);
        core.sqlite.prepare(`INSERT OR REPLACE INTO reply_numbers (wa_id, phone_number_id, ts) VALUES (?, ?, ?)`).run(waId, pid, Date.now());
        log.info(`reponse_depuis_numero_recepteur client=…${waId.slice(-4)} numero=${pid} (le client a écrit sur un autre numéro du compte)`);
      }
    },
    onMediaProcessed: (info) => {
      if (!sophia || info.type !== "image" || !info.file) return;
      try {
        const data = readFileSync(joinPath(config.MEDIA_DIR, info.file));
        void sophia.onClientImage(info.waId, info.text, { data, mime: info.mime || "image/jpeg" }).catch((e) => log.warn(`sophia_client_echec ${String(e).slice(0, 160)}`));
      } catch { /* fichier illisible : rien à rapprocher */ }
    },
    onStatus: (st) => {
      mon.onStatus(st);
      if (st.status === "failed" && (st.code === 131047 || st.code === 131042)) setTimeout(() => runTemplateCatchup(), 20_000);
    },
    processMedia: (input) =>
      processInboundMedia(
        {
          media: {
            apiBase: config.GRAPH_API_BASE,
            token: config.WHATSAPP_TOKEN,
            dir: config.MEDIA_DIR,
          },
          transcription: {
            apiUrl: config.TRANSCRIBE_API_URL,
            apiKey: config.TRANSCRIBE_API_KEY,
            model: config.TRANSCRIBE_MODEL,
            costCentsPerMinute: config.TRANSCRIBE_COST_CENTS_PER_MIN,
          },
          log,
          // Vision : le bot « voit » la photo (description factuelle injectée dans la conversation).
          // Si le modèle n'accepte pas les images, renvoie null → repli : la photo est transmise à Jacob.
          vision: visionOn
            ? (image, caption) => describeImage(visionLlm, config.ANTHROPIC_MODEL, image, caption, log)
            : undefined,
          // La transcription est un coût API : facturée comme les appels LLM.
          onTranscriptionCost: (costCentimes, seconds, model) =>
            recordUsage(core, {
              model: `transcription:${model}`,
              inputTokens: Math.round(seconds),
              outputTokens: 0,
              costCentimes,
              billedCentimes: costCentimes * config.LLM_MARKUP,
            }),
        },
        input,
      ),
  });
  await app.listen({ port: config.PORT, host: "0.0.0.0" });
  log.info(
    { port: config.PORT, model: config.ANTHROPIC_MODEL },
    "Agent commercial WhatsApp v2 démarré",
  );

  // Relevé du solde Kimi réel toutes les 10 min (page « Consommation Kimi »).
  const kimiTick = (): void => {
    void refreshKimiBalance(core, config.ANTHROPIC_API_KEY, config.ANTHROPIC_BASE_URL, 60_000).then((r) => {
      if (!r.ok) log.warn({ err: r.error }, "kimi_balance_failed");
    });
  };
  if (!onOpenAi) kimiTick();
  const kimiTimer = setInterval(() => { if (!onOpenAi) kimiTick(); }, 10 * 60 * 1000);
  // Surveillance technique toutes les 5 min (gratuite : aucun appel IA).
  mon.setOnRecharge(() => {
    void answerUnanswered({ core, push: (waId, item) => queue.push(waId, item), isDirector: (waId) => isDirector(core, waId), log: { info: (m) => log.info(m) } }).catch(() => undefined);
  });
  // Sur OpenAI : plus de surveillance du solde Kimi (on ne s'en sert plus), les anciens incidents Kimi sont clos,
  // et les clients restés sans réponse sont rattrapés une seule fois (fenêtre fermée → relance par modèle).
  if (onOpenAi) {
    setTimeout(() => {
      for (const k of ["kimi_", "solde_kimi", "traitement"]) void mon.monitor.resolve(k, () => 0, "Jacob répond maintenant avec OpenAI").catch(() => undefined);
    }, 60_000);
    setTimeout(() => {
      if (!core.sends.claim("catchup-complet-2026-12-11b")) return;
      // Les tentatives du 10 et du 11 ont échoué (erreur OpenAI) mais ont posé leur verrou : on les libère une fois.
      core.sqlite.prepare(`DELETE FROM outbound_dedupe WHERE key LIKE 'catchup:%'`).run();
      void answerUnanswered({ core, push: (waId, item) => queue.push(waId, item), isDirector: (waId) => isDirector(core, waId), log: { info: (m) => log.info(m) }, includeClosedWindow: true }).catch(() => undefined);
    }, 90_000);
  }
  setTimeout(() => void transcribeSelftest({ apiUrl: config.TRANSCRIBE_API_URL, apiKey: config.TRANSCRIBE_API_KEY, model: config.TRANSCRIBE_MODEL }, { info: (m) => log.info(m) }), 120_000);
  const monitorTimer = setInterval(() => void mon.tick(), 5 * 60 * 1000);
  monitorTimer.unref?.();
  setTimeout(() => void mon.tick(), 45_000);
  // Appairage Telegram (Tonton envoie « /start <code> ») : vérifié toutes les 30 s tant qu'il n'est pas fait.
  if (config.TONTON_TG_BOT_TOKEN && !config.TONTON_TG_CHAT_ID) {
    log.info(`monitor_appairage_attendu : envoyer « /start ${pairingCode(config.TONTON_TG_BOT_TOKEN)} » au bot de Tonton`);
    const pairTimer = setInterval(() => void mon.pairTick(), 30_000);
    pairTimer.unref?.();
  }
  kimiTimer.unref?.();

  // Réactivation automatique du bot après inactivité en mode humain.
  const releaseTimer = setInterval(() => {
    const delayH = core.settings.get("reactivation_delay_h");
    const released = core.contacts.releaseStaleHumanMode(delayH * 60 * 60 * 1000);
    if (released > 0) {
      log.info({ released, delayH }, "human_mode_auto_released");
    }
  }, 10 * 60 * 1000);

  // Auto-amélioration (§6) : revue des exemples appris en_attente, au plus 10
  // par passe, FIFO (les plus anciens d'abord — évite qu'un exemple récent ne
  // double un ancien indéfiniment). Un échec technique (exception LLM) laisse
  // la ligne en_attente pour retry à la passe suivante, jamais un rejet
  // silencieux (voir packages/core/src/learning.ts:reviewExample).
  const learningTimer = setInterval(() => {
    void (async () => {
      const pending = core.examples.list("en_attente", { limit: 10, order: "asc" });
      if (pending.length === 0) return;
      const pricingLabels = core.pricing.active().map((row) => row.label);
      for (const example of pending) {
        try {
          const result = await reviewExample(llm, config.ANTHROPIC_MODEL, example, pricingLabels, log);
          core.examples.update(example.id, {
            question: result.question,
            reponse: result.reponse,
            theme: result.theme,
          });
          core.examples.setStatut(example.id, result.garder ? "actif" : "rejete", result.motif);
        } catch (err) {
          log.error({ id: example.id, err: String(err) }, "review_example_failed");
          // Plafond de tentatives (§6) : au-delà, la ligne est rejetée
          // automatiquement plutôt que de rester en_attente et de bloquer la
          // file FIFO (10 places) pour tout nouvel exemple valide.
          core.examples.recordFailedAttempt(example.id);
        }
      }
    })();
  }, 15 * 60 * 1000);

  // Relance automatique des clients silencieux (désactivée par défaut, réglée dans Réglages).
  // Renvoi unique des messages refusés par Meta pour cause de paiement (code 131042), une fois le paiement réglé.
  setTimeout(() => {
    void resendFailedMessages({
      core,
      sendText: (waId, text) => wa.sendText(waId, text),
      log: { info: (m) => log.info(m), warn: (m) => log.warn(m) },
    }).catch((err) => log.error({ err: String(err) }, "resend_failed_crashed"));
  }, 60_000);
  // Rattrapage unique : répondre aux clients restés sans réponse pendant la panne de l'IA (fenêtre 24 h ouverte).
  setTimeout(() => {
    void answerUnanswered({
      core,
      push: (waId, item) => queue.push(waId, item),
      isDirector: (waId) => isDirector(core, waId),
      log: { info: (m) => log.info(m) },
    }).catch((err) => log.error({ err: String(err) }, "catchup_crashed"));
  }, 90_000);
  // Relance par modèle approuvé des clients dont la dernière réponse n'a pas pu être livrée (fenêtre de 24 h fermée
  // ou paiement refusé) : exécutée au démarrage, toutes les 3 minutes, et dès qu'un échec 131047/131042 est signalé.
  let tplRunning = false;
  runTemplateCatchup = () => {
    if (tplRunning) return;
    tplRunning = true;
    void templateCatchup({
      core,
      sendTemplate: (waId, name, lang, comps) => wa.sendTemplate(waId, name, lang, comps),
      templateName: String(core.settings.get("relance_template_name") ?? ""),
      isDirector: (waId) => isDirector(core, waId),
      log: { info: (m) => log.info(m), warn: (m) => log.warn(m) },
    })
      .catch((err) => log.error(`template_catchup_crashed ${String(err).slice(0, 200)}`))
      .finally(() => { tplRunning = false; });
  };
  setTimeout(() => runTemplateCatchup(), 150_000);
  const tplTimer = setInterval(() => runTemplateCatchup(), 3 * 60 * 1000);
  tplTimer.unref?.();
  // Fiches commerciales : une fiche dès qu'une prestation est identifiée et un prix annoncé (statuts posés ensuite par le moteur existant).
  const leadsTick = () => { try { const n = autoCreateLeads(core); if (n > 0) log.info(`auto_leads_crees n=${n}`); } catch (e) { log.warn(`auto_leads_echec ${String(e).slice(0, 150)}`); } };
  setTimeout(leadsTick, 100_000);
  const leadsTimer = setInterval(leadsTick, 10 * 60 * 1000);
  leadsTimer.unref?.();
  const relanceTimer = setInterval(() => {
    void relanceTick({ core, wa, llm, model: config.ANTHROPIC_MODEL, log });
  }, 5 * 60 * 1000);
  relanceTimer.unref?.();
  // Suivi des prospects : tri quotidien + relances demandées par les clients (voir prospects-job.ts).
  setTimeout(() => void prospectsTick({ core, wa, llm, model: config.ANTHROPIC_MODEL, log }), 150_000);
  const prospectsTimer = setInterval(() => void prospectsTick({ core, wa, llm, model: config.ANTHROPIC_MODEL, log }), 10 * 60 * 1000);
  // « Gère les 91 » : relance unique de toutes les fiches clients (10 h-20 h, quelques clients par passage).
  const fichesTimer = setInterval(() => void relanceFichesTick({ core, wa, llm, model: config.ANTHROPIC_MODEL, log }), 10 * 60 * 1000);
  fichesTimer.unref?.();
  setTimeout(() => void relanceFichesTick({ core, wa, llm, model: config.ANTHROPIC_MODEL, log }), 200_000);
  prospectsTimer.unref?.();

  let stripeTimer: NodeJS.Timeout | undefined;
  if (config.STRIPE_SECRET_KEY) {
    const key = config.STRIPE_SECRET_KEY;
    // La création du lien est une étape du poll : un échec Stripe transitoire
    // au boot est retenté toutes les 15 min au lieu d'être perdu jusqu'au
    // prochain redémarrage.
    const poll = async () => {
      try {
        // Toujours appelé : vérifie aussi que les références mémorisées
        // appartiennent bien au compte de la clé courante (auto-réparation
        // après un changement de compte Stripe).
        await ensureStripePaymentLink(core, key, log);
        await pollStripePayments(core, key, log);
        await pushApiInvoiceItems(core, key, log);
      } catch (err) {
        log.error({ err: String(err) }, "stripe_poll_failed");
      }
    };
    void poll();
    stripeTimer = setInterval(() => void poll(), 15 * 60 * 1000);
  }

  const shutdown = async (signal: string) => {
    log.info({ signal }, "Arrêt en cours");
    clearInterval(releaseTimer);
    clearInterval(relanceTimer);
    clearInterval(learningTimer);
    if (stripeTimer) clearInterval(stripeTimer);
    await app.close();
    core.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error("Démarrage impossible :", err);
  process.exit(1);
});
