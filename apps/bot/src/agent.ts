import { isCallRequest, recordPayRequest } from "./pay-request";
import type Anthropic from "@anthropic-ai/sdk";
import {
  allowedAmounts,
  isRealQuestion,
  amountsIn,
  bestMatches,
  checkStyleRules,
  formatKnowledgeForPrompt,
  thresholdsFrom,
  findForeignPrices,
  kbContext,
  logDecision,
  registerMarkers,
  triggerAlert,
  PAYMENT_OUTBOUND_RE,
  type AlertDeps,
  type ConversationStateData,
  type Core,
  type Logger,
  type WhatsAppClient,
  qualificationHint,
  clearOfftopic,
  isOfftopicMuted,
} from "@arbi/core";
import type { Analysis } from "./brain";
import { buildDynamicContext, buildStaticPrompt } from "./prompt";
import { executeTool, exposedTools, type ToolContext } from "./tools";
import { knowledgeIndex, planPreload, renderSections, splitKnowledge, sqliteConsultStore, type ConsultStore, type KnowledgeSplit } from "./knowledge-sections";
import { stripMarkdown } from "./format";
import { claimsHandoffToJacob, escalateAndAck, isPaymentStage,
  isPaymentReply, looksLikeNoAnswer, stripJacobNumbers } from "./escalation";

interface HistoryRow {
  role: string;
  contenu: string;
}

// Filet déterministe anti-encaissement : déplacé dans @arbi/core (packages/core/src/pricing.ts)
// pour que packages/core/src/learning.ts puisse aussi s'en servir (rejet des
// exemples appris) sans dépendance circulaire vers apps/bot. Ré-exporté ici
// pour ne rien casser côté appelants existants de ce module.
export { PAYMENT_OUTBOUND_RE };

/** Qualificatifs acceptés autour d'un prix « dès » (jamais présenté comme final). */
const FROM_QUALIFIER_RE =
  /(à partir de|a partir de|d[èe]s\s|commenc|d[ée]marr|d[ée]but|minimum|entre\s|prix de d[ée]part|selon (le|ton) projet)/i;

/**
 * Convertit l'historique en messages Anthropic : rôles consécutifs fusionnés,
 * premier tour "user", tout tour assistant final tronqué (prefill interdit —
 * défense en profondeur : generate() refuse déjà un historique ne se terminant
 * pas par un tour client). Les messages de Jacob (role human) apparaissent
 * côté assistant, préfixés.
 */
export function toAnthropicMessages(history: HistoryRow[]): Anthropic.Messages.MessageParam[] {
  const messages: Anthropic.Messages.MessageParam[] = [];
  for (const row of history) {
    const role: "user" | "assistant" = row.role === "user" ? "user" : "assistant";
    const contenu = row.role === "human" ? `[Réponse de Jacob] ${row.contenu}` : row.contenu;
    if (messages.length === 0 && role !== "user") continue;
    const last = messages.at(-1);
    if (last && last.role === role && typeof last.content === "string") {
      last.content = `${last.content}\n${contenu}`;
    } else {
      messages.push({ role, content: contenu });
    }
  }
  while (messages.at(-1)?.role === "assistant") {
    messages.pop();
  }
  return messages;
}

export interface AgentDeps {
  core: Core;
  client: Anthropic;
  model: string;
  wa: WhatsAppClient;
  alertDeps: AlertDeps;
  log: Logger;
  maxTokens?: number;
  maxIterations?: number;
  /** Lecture d'un fichier de la bibliothèque (accès disque injecté). */
  readBotFile?: (fichier: string) => Promise<Buffer | null>;
}

export interface AgentResult {
  text: string | null;
  alertFired: boolean;
  niveau4Sent: boolean;
  /** Une escalade vers Jacob a été créée et le client prévenu (un seul message) : rien d'autre à envoyer. */
  escalated?: boolean;
  /**
   * Dernier message client couvert par cette réponse. Marqué en base une fois
   * la réponse réellement ENVOYÉE, pour qu'un message arrivé entre-temps
   * obtienne la sienne au lieu d'être pris pour un doublon.
   */
  coveredMessageId?: number;
  /**
   * Persistance de l'état (marqueurs de style, flags groupe/cross-sell,
   * replyCount) — appelée par respond() UNIQUEMENT quand la réponse est
   * retenue, pour qu'une réponse jetée par la régénération ne pollue pas
   * l'état de la conversation.
   */
  commit?: () => void;
}

/**
 * Nombre de reprises quand le client continue d'écrire pendant que le bot
 * rédige. Chaque nouveau message coupe la génération et relance ; au-delà, le
 * batch suivant prendra le relais, pour qu'un client qui écrit sans arrêt
 * n'empêche jamais une réponse de partir.
 */
const MAX_REGENERATIONS = 8;

/** « sections » (défaut) ou « full » (ancien fonctionnement : script complet à chaque appel). */
function knowledgeMode(): "sections" | "full" {
  return (process.env.KNOWLEDGE_MODE ?? "sections").trim().toLowerCase() === "full" ? "full" : "sections";
}

export class SalesAgent {
  private staticPrompt = "";
  private allowed = new Set<string>();
  private fromOnlyAmounts = new Set<string>();
  private versionStamp = "";
  /** Mode « sections » : script permanent + sections consultables à la demande (null = script complet, ancien fonctionnement). */
  private knowledge: KnowledgeSplit | null = null;
  private consultStore: ConsultStore | null = null;
  /** Générations en cours, par contact : permet de les couper à la volée. */
  private readonly inFlight = new Map<string, AbortController>();
  private readonly maxTokens: number;
  private readonly maxIterations: number;

  /**
   * Coupe la génération en cours pour ce contact. Appelée dès qu'un nouveau
   * message arrive : la réponse en préparation est déjà obsolète.
   */
  interrupt(waId: string): void {
    const controller = this.inFlight.get(waId);
    if (!controller) return;
    controller.abort();
    this.inFlight.delete(waId);
  }

  constructor(private readonly deps: AgentDeps) {
    // 3 000 et non 1 024 : une réponse (réflexion comprise) qui dépassait 1 024 était jetée puis refaite en entier,
    // soit un second appel facturé avec tout le script. Seuls les jetons réellement produits sont facturés.
    this.maxTokens = deps.maxTokens ?? 3000;
    this.maxIterations = deps.maxIterations ?? 6;
    this.refreshKnowledge();
  }

  /** Recharge prompt statique + montants autorisés si catalogue/tarifs/documents/exemples/guide de style ont changé. */
  private refreshKnowledge(): void {
    const { core } = this.deps;
    const pricingStampRow = core.sqlite
      .prepare(`SELECT COUNT(*) AS n, COALESCE(MAX(updated_at), 0) AS m FROM pricing`)
      .get() as { n: number; m: number };
    // Un document désactivé ou un exemple encore en_attente ne compte pas dans
    // ces stamps (documents.stamp()/examples.stamp() ne portent que sur les
    // lignes réellement injectées) : pas de réécriture de cache pour rien.
    const docStamp = core.documents.stamp();
    const exStamp = core.examples.stamp();
    const styleGuideRow = core.sqlite
      .prepare(`SELECT updated_at AS m FROM settings WHERE key = 'style_guide_appris'`)
      .get() as { m: number } | undefined;
    const botFileStamp = core.sqlite
      .prepare(`SELECT COUNT(*) AS n, COALESCE(MAX(id), 0) AS m FROM bot_files WHERE actif = 1`)
      .get() as { n: number; m: number };
    // `bot_autonomie` fait partie de l'empreinte : sans lui, changer le réglage
    // au back-office ne régénérerait pas le prompt en cache.
    const stamp =
      `${core.catalogue.currentVersionId()}:${pricingStampRow.n}:${pricingStampRow.m}` +
      `:${docStamp.n}:${docStamp.m}:${exStamp.n}:${exStamp.m}:${styleGuideRow?.m ?? 0}` +
      `:${core.settings.get("bot_autonomie")}` +
      // Sans ça, un fichier ajouté ou désactivé n'apparaîtrait pas dans le
      // prompt tant que le bot n'a pas redémarré.
      `:${botFileStamp.n}:${botFileStamp.m}` +
      `:mia${core.settings.get("manager_ia_actif") ? 1 : 0}` +
      `:km${knowledgeMode()}`;
    if (stamp === this.versionStamp) return;
    const catalogue = core.catalogue.current().contenu;
    const rows = core.pricing.active();
    // Retour immédiat à l'ancien fonctionnement : variable Railway KNOWLEDGE_MODE=full (script complet à chaque appel).
    const split = knowledgeMode() === "sections" ? splitKnowledge(catalogue) : null;
    this.knowledge = split;
    if (split && !this.consultStore) this.consultStore = sqliteConsultStore(core.sqlite);
    const promptCatalogue = split ? split.core + knowledgeIndex(split) : catalogue;
    this.deps.log.info(`knowledge_mode mode=${split ? "sections" : "full"} demande=${knowledgeMode()} script_complet=${catalogue.length} car. envoyé_à_chaque_appel=${promptCatalogue.length} car.`);
    this.staticPrompt = buildStaticPrompt(
      promptCatalogue,
      rows,
      core.documents.actifs(),
      core.examples.actifs(20),
      core.settings.get("style_guide_appris"),
      core.settings.get("bot_autonomie"),
      core.botFiles.actifs(),
      Boolean(core.settings.get("manager_ia_actif")),
    );
    // INVARIANT §0.1 : allowedAmounts ne prend QUE pricing + catalogue — jamais
    // les documents/exemples appris, qui n'élargissent JAMAIS les montants
    // autorisés en sortie (garde-fou vérifié par test dédié).
    this.allowed = allowedAmounts(rows, catalogue);

    // Montants qui n'existent QUE comme prix de départ (FROM) : ils devront
    // toujours être accompagnés d'un qualificatif « à partir de » / « dès ».
    const fixedAmounts = new Set<string>();
    const fromAmounts = new Set<string>();
    for (const row of rows) {
      const target = row.type === "FROM" ? fromAmounts : fixedAmounts;
      if (row.prixMin != null) target.add(String(row.prixMin));
      if (row.prixMax != null) target.add(String(row.prixMax));
      if (row.affichage) for (const a of amountsIn(row.affichage)) target.add(a);
    }
    this.fromOnlyAmounts = new Set([...fromAmounts].filter((a) => !fixedAmounts.has(a)));

    this.versionStamp = stamp;
    logDecision(this.deps.log, "knowledge_reloaded", { stamp });
  }

  /**
   * Manager IA : connaissances validées par Jacob qui correspondent au message
   * (avec niveau de confiance configurable) + demande éventuellement déjà en
   * attente chez Jacob pour ce client. Contexte DYNAMIQUE : jamais mis en cache.
   */
  private managerContext(waId: string, analysis: Analysis): string {
    const { core } = this.deps;
    if (!core.settings.get("manager_ia_actif")) return "";
    const thresholds = thresholdsFrom(core);
    const matches = bestMatches(
      core.knowledge.entries.active(),
      analysis.combinedText,
      { serviceKey: analysis.serviceKey ?? null },
      5,
    );
    const parts = [formatKnowledgeForPrompt(matches, thresholds)];
    const pending = core.knowledge.escalations.openFor(waId);
    if (pending) {
      parts.push(
        `# Demande en attente chez Jacob\nUne demande est DÉJÀ ouverte chez Jacob pour ce client (« ${pending.question.slice(0, 200)} ») et le client a déjà été prévenu automatiquement. Ne la reposte pas, n'appelle pas ask_director pour la même question, et N'ENVOIE AUCUN message d'attente ni de relance à ce sujet. Réponds uniquement aux AUTRES questions que tu maîtrises. Si le client te demande explicitement où ça en est, une seule phrase courte suffit (Jacob a été prévenu, tu reviens dès que tu as sa réponse) — sans numéro.`,
      );
    }
    // Base spécialisée (LLC / LTD…) : uniquement les extraits pertinents, uniquement ceux que Jacob a rendus visibles aux clients.
    if (core.settings.get("kb_clients_actif") === true) {
      const kb = kbContext(core, analysis.combinedText, { clientOnly: true, maxChars: 1800, limit: 3 });
      if (kb) {
        parts.push(
          `# Base de connaissances spécialisée (information générale, jamais un conseil personnalisé)\nCite-la prudemment, sans promesse fiscale ni garantie ; en cas de doute, renvoie vers un professionnel ou vers Jacob. Ne la contredis pas avec le catalogue : pour les prix, le catalogue prime.\n\n${kb}`,
        );
      }
    }
    return parts.join("\n\n");
  }

  /**
   * Prix « dès » cités comme prix fermes : pour chaque phrase contenant un
   * montant FROM, exige un qualificatif de prix de départ.
   */
  private fromViolations(reply: string): string[] {
    const violations: string[] = [];
    for (const sentence of reply.split(/(?<=[.!?\n])/)) {
      const cited = amountsIn(sentence).filter((a) => this.fromOnlyAmounts.has(a));
      if (cited.length === 0) continue;
      if (!FROM_QUALIFIER_RE.test(sentence)) violations.push(...cited);
    }
    return [...new Set(violations)];
  }

  /**
   * Garde-fou déterministe de sortie. Il ne reste QUE le filet
   * anti-encaissement : aucun IBAN, RIB, lien de paiement ou adresse crypto ne
   * doit partir à un client, même halluciné — c'est un risque de fraude, pas
   * un confort de rédaction.
   *
   * Les blocages tarifaires ont été retirés sur décision de Jacob : ils
   * remplaçaient la réponse par un renvoi vers lui et cassaient des
   * conversations que le bot menait correctement. Le bot répond maintenant
   * sur sa base de connaissance.
   */
  async guardReply(
    waId: string,
    reply: string,
    analysis: Analysis,
  ): Promise<{ text: string; blocked: boolean }> {
    const { core, log } = this.deps;

    const payment = reply.match(PAYMENT_OUTBOUND_RE);
    if (payment) {
      logDecision(log, "payment_guard_blocked", { waId, match: payment[0] });
      await triggerAlert(this.deps.alertDeps, {
        waId,
        motif: "coordonnées/lien de paiement détectés dans la réponse sortante (garde-fou)",
        intention: analysis.intent,
        categorie: analysis.categorie,
        dernierMessage: analysis.combinedText.slice(0, 300),
      });
      const contact = core.settings.get("contact_direct");
      return {
        text: `Pour tout ce qui touche au paiement, c'est Jacob qui gère en direct : écris-lui au ${contact}. Il a été prévenu de ton message.`,
        blocked: true,
      };
    }

    // Les blocages tarifaires (service sur devis chiffré, montant hors grille)
    // ont été RETIRÉS sur décision explicite de Jacob : ils remplaçaient la
    // réponse par un renvoi vers lui, y compris quand le bot citait un prix
    // parfaitement officiel, et coupaient des conversations qu'il maîtrisait.
    // Le bot répond désormais sur sa base de connaissance. Les prix restent
    // cadrés côté prompt (grille = seule source) et le garde FROM continue de
    // faire régénérer un « dès X » présenté comme prix ferme — sans jamais
    // renvoyer le client ailleurs. Un montant hors grille est simplement
    // journalisé, pour rester visible sans bloquer.
    const foreign = findForeignPrices(reply, this.allowed);
    if (foreign.length > 0) {
      logDecision(log, "price_out_of_grid", { waId, foreign });
    }

    // Le numéro de Jacob n'est JAMAIS donné hors parcours de paiement (celui-ci passe par le
    // garde-fou ci-dessus ou par le message niveau 4) : toute phrase qui le contient est retirée.
    const numbers = [
      core.settings.get("contact_direct"),
      ...((core.settings.get("admin_numbers") as Array<{ number: string; actif: boolean }>) ?? [])
        .filter((a) => a.actif)
        .map((a) => a.number),
    ];
    // Script V9.1, section 11 : le numéro de Jacob est permis au moment du PAIEMENT (paiement autrement
    // que par carte, offre personnelle hors boutique). Partout ailleurs, il est retiré.
    if (isPaymentStage(analysis.combinedText) || isPaymentReply(reply) || isCallRequest(analysis.combinedText)) return { text: reply, blocked: false };
    const cleaned = stripJacobNumbers(reply, numbers);
    if (cleaned.stripped) {
      logDecision(log, "jacob_number_stripped", { waId });
      return { text: cleaned.text, blocked: false };
    }

    return { text: reply, blocked: false };
  }

  async respond(waId: string, analysis: Analysis): Promise<AgentResult> {
    this.refreshKnowledge();
    // Un client qui écrit par rafales envoie souvent un 2e, un 3e message
    // pendant que le bot rédige. À chaque nouveau message : la génération en
    // cours est COUPÉE (`interrupt`), et on repart avec tout le fil — le bot
    // répond une seule fois, en tenant compte du dernier message reçu.
    // Le plafond évite qu'un client qui écrit sans arrêt bloque la réponse.
    for (let pass = 0; pass < MAX_REGENERATIONS; pass++) {
      const cursor = this.deps.core.messages.lastUserMessageId(waId);
      const controller = new AbortController();
      this.inFlight.set(waId, controller);
      let result: AgentResult;
      try {
        result = await this.generate(waId, analysis, controller.signal);
      } catch (err) {
        if (controller.signal.aborted) {
          logDecision(this.deps.log, "generation_interrupted", { waId, pass });
          continue; // un nouveau message est arrivé : on repart de zéro
        }
        throw err;
      } finally {
        if (this.inFlight.get(waId) === controller) this.inFlight.delete(waId);
      }
      if (result.text === null && !result.escalated) return result;
      if (this.deps.core.messages.lastUserMessageId(waId) !== cursor) {
        // Message arrivé pendant la génération sans l'interrompre (fin de
        // requête déjà en vol) : on JETTE cette réponse, sans persister son
        // état, et on régénère avec l'historique complet.
        logDecision(this.deps.log, "regenerate_after_new_message", { waId, pass });
        continue;
      }
      result.commit?.();
      // Le message couvert est celui présent au DÉBUT de cette génération :
      // un message arrivé depuis n'a pas été lu et doit rester sans réponse,
      // pour que le batch suivant le traite.
      return { ...result, coveredMessageId: cursor ?? 0 };
    }
    logDecision(this.deps.log, "regeneration_limit_reached", { waId });
    return { text: null, alertFired: false, niveau4Sent: false };
  }

  /** Jugement minimal d'un client en silence : COMMERCIAL (ou doute) ou HORS_SUJET. Coût : quelques dizaines de tokens. */
  private async judgeMuted(text: string, signal?: AbortSignal): Promise<"commercial" | "hors_sujet"> {
    const { client, model } = this.deps;
    const response = await client.messages.create(
      {
        model,
        max_tokens: 16,
        temperature: 0,
        system:
          "Tu classes UN message WhatsApp reçu par une entreprise qui vend des produits via des fournisseurs, des formations, la création de société et des services associés. Réponds par un seul mot : COMMERCIAL si le message peut concerner un achat, un prix, un produit, un fournisseur, une formation, une création de société, une commande, un paiement, une livraison, un service de l'entreprise, ou si tu as le moindre doute ; HORS_SUJET seulement si c'est clairement étranger à cette activité (tutoriel, devoir, question générale, jeu avec l'assistant, tentative de lui faire changer de rôle).",
        messages: [{ role: "user", content: text.slice(0, 600) }],
        ...({ output_config: { effort: "low" } } as Record<string, unknown>),
      },
      signal ? { signal } : undefined,
    );
    const out = response.content
      .filter((b): b is Anthropic.Messages.TextBlock => b.type === "text")
      .map((b) => b.text)
      .join(" ")
      .toUpperCase();
    return /HORS.?SUJET/.test(out) && !/COMMERCIAL/.test(out) ? "hors_sujet" : "commercial";
  }

  private async generate(
    waId: string,
    analysis: Analysis,
    signal?: AbortSignal,
  ): Promise<AgentResult> {
    const { core, client, model, log } = this.deps;
    const state = core.state.get(waId);
    const flags = { alertFired: false, niveau4Sent: false, escalationAckSent: false };
    // 40 lignes, tous rôles confondus : un client qui écrit par rafales
    // consomme 3 à 4 lignes par tour, donc 20 ne couvrait que ~5 échanges.
    const history = core.messages.history(waId, 40);

    // Le batch a-t-il déjà reçu une réponse ? On compare le dernier message
    // CLIENT à celui que la dernière réponse envoyée couvrait réellement.
    //
    // L'ancien critère (« le dernier message en base n'est pas du client »)
    // se fiait à l'ordre des id : un message arrivé pendant que le bot
    // rédigeait, ou pendant l'aller-retour d'envoi WhatsApp, passait derrière
    // la ligne de réponse et n'obtenait JAMAIS de réponse. C'est ce qui
    // faisait ignorer le 2e ou 3e message d'une rafale.
    const dernierClient = core.messages.lastUserMessageId(waId) ?? 0;
    if (dernierClient === 0 || dernierClient <= state.repliedMessageId) {
      logDecision(log, "batch_already_answered", {
        waId,
        dernierClient,
        deja: state.repliedMessageId,
      });
      return { text: null, alertFired: false, niveau4Sent: false };
    }
    // Jacob a repris la main après le dernier message client : le bot se tait.
    if (history.at(-1)?.role === "human") {
      logDecision(log, "human_took_over", { waId });
      return { text: null, alertFired: false, niveau4Sent: false };
    }
    // Client déjà passé en silence (3 demandes hors sujet) : Kimi juge TOUT nouveau message, mais avec une
    // requête minuscule (pas de catalogue ni d'historique). Vraie demande commerciale → reprise normale ;
    // sinon on reste silencieux, sans nouvel avertissement. Jamais de liste de mots-clés.
    if (isOfftopicMuted(core, waId)) {
      const verdict = await this.judgeMuted(analysis.combinedText, signal);
      if (verdict === "hors_sujet") {
        logDecision(log, "offtopic_silence", { waId });
        return { text: null, alertFired: false, niveau4Sent: false };
      }
      clearOfftopic(core, waId);
      logDecision(log, "offtopic_cleared_by_business_request", { waId });
    }
    const messages = toAnthropicMessages(history);

    const toolCtx: ToolContext = {
      waId,
      core,
      wa: this.deps.wa,
      alertDeps: this.deps.alertDeps,
      readBotFile: this.deps.readBotFile,
      state,
      log,
      flags,
      lastClientMessage: analysis.combinedText.slice(0, 300),
    };

    // Mémoire client (§5) : les 20 faits stockables, tous injectés. En n'en
    // passant que 10, la moitié de ce que Jacob voyait au back-office
    // n'atteignait jamais le bot — « il a l'info mais ne s'en sert pas ».
    // Ces lignes ne sont pas mises en cache, mais 20 faits courts pèsent peu
    // face au coût d'une réponse à côté.
    const dynamicContext = buildDynamicContext(
      state,
      core.settings.get("group_link"),
      core.settings.get("contact_direct"),
      core.facts.actifs(waId, 20),
      this.managerContext(waId, analysis),
    ) + (core.alerts.hasOpenFor(waId)
      ? "\n- ALERTE DÉJÀ OUVERTE pour ce client : Jacob est prévenu et va reprendre la conversation ici. Ne recrée pas d'alerte et ne répète pas l'annonce ; continue sur ce que tu peux traiter."
      : "") + (analysis.subjectUnknown ? `\n\n${qualificationHint(analysis.stalledRounds)}` : "");
    // Mode « sections » : sections utiles préchargées (indices du message + sujets déjà abordés avec ce client),
    // Kimi pouvant en demander d'autres avec consulter_connaissances.
    let knowledgeCtx: ToolContext["knowledge"];
    let preloadBlock = "";
    if (this.knowledge && this.consultStore) {
      const previous = this.consultStore.recent(waId, 14 * 86_400_000, 3);
      const text = `${analysis.combinedText} ${state.serviceEnCours ?? ""} ${state.offresPresentees.join(" ")}`;
      const preload = planPreload(this.knowledge, text, previous);
      knowledgeCtx = { split: this.knowledge, provided: new Set(preload), store: this.consultStore };
      if (preload.length > 0) {
        this.consultStore.remember(waId, preload);
        preloadBlock = `# Sections du script déjà chargées pour cette conversation (texte intégral, fait foi)\n\n${renderSections(this.knowledge, preload)}`;
        log.info(`knowledge_preload sections=${preload.join(",")}`);
      }
    }
    toolCtx.knowledge = knowledgeCtx;
    const system: Anthropic.Messages.TextBlockParam[] = [
      { type: "text", text: this.staticPrompt, cache_control: { type: "ephemeral" } },
      ...(preloadBlock ? [{ type: "text" as const, text: preloadBlock }] : []),
      { type: "text", text: dynamicContext },
    ];

    let styleRetried = false;
    let fromRetried = false;
    let budget = this.maxTokens;
    let toolsUsed = false;

    for (let iteration = 0; iteration < this.maxIterations; iteration++) {
      const response = await client.messages.create(
        {
          model,
          max_tokens: budget,
          system,
          tools: exposedTools({ knowledge: Boolean(this.knowledge) }),
          // Prix justes sur un long script : température basse à modérée (notice V9.1, §5).
          temperature: 0.4,
          messages,
          // Kimi raisonne au maximum par défaut (« max »), ce qui rend chaque réponse très lente.
          // Effort réglable (LLM_EFFORT, défaut « low ») : le script contient déjà les réponses.
          ...({ output_config: { effort: process.env.LLM_EFFORT || "low" } } as Record<string, unknown>),
        },
        // Coupe l'appel dès qu'un nouveau message client arrive : inutile de
        // finir (et de payer) une réponse qui sera de toute façon jetée.
        signal ? { signal } : undefined,
      );

      if (response.stop_reason === "refusal") {
        logDecision(log, "agent_refusal", { waId });
        return this.safetyFallback(waId, analysis, "refus du modèle", flags);
      }

      if (response.stop_reason === "max_tokens") {
        if (budget === this.maxTokens) {
          budget = this.maxTokens * 4;
          logDecision(log, "agent_retry_larger_budget", { waId, budget });
          continue;
        }
        logDecision(log, "agent_truncated", { waId });
        return this.safetyFallback(waId, analysis, "réponse tronquée", flags);
      }

      if (response.stop_reason === "tool_use") {
        toolsUsed = true;
        const toolUses = response.content.filter(
          (b): b is Anthropic.Messages.ToolUseBlock => b.type === "tool_use",
        );
        messages.push({ role: "assistant", content: response.content });
        const results: Anthropic.Messages.ToolResultBlockParam[] = [];
        for (const toolUse of toolUses) {
          let output: string;
          let isError = false;
          try {
            output = await executeTool(toolUse.name, toolUse.input, toolCtx);
          } catch (err) {
            log.error({ waId, tool: toolUse.name, err: String(err) }, "tool_error");
            output = "Erreur interne de l'outil. Utilise ask_director.";
            isError = true;
          }
          results.push({
            type: "tool_result",
            tool_use_id: toolUse.id,
            content: output,
            ...(isError ? { is_error: true } : {}),
          });
        }
        messages.push({ role: "user", content: results });
        continue;
      }

      let text = response.content
        .filter((b): b is Anthropic.Messages.TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();

      // Niveau 4 déjà envoyé par l'outil : la réponse texte doit rester vide.
      if (flags.niveau4Sent || flags.escalationAckSent) {
        this.persistTurn(state, "");
        logDecision(log, "agent_reply", { waId, niveau4: flags.niveau4Sent, escalated: flags.escalationAckSent });
        return {
          text: null,
          alertFired: flags.alertFired,
          niveau4Sent: flags.niveau4Sent,
          ...(flags.escalationAckSent ? { escalated: true } : {}),
        };
      }

      if (!text) {
        this.persistTurn(state, "");
        return { text: null, alertFired: flags.alertFired, niveau4Sent: false };
      }

      // Anti-répétition des marqueurs de style : une seule régénération.
      const styleCheck = checkStyleRules(text, state.styleMarkers, state.replyCount);
      if (!styleCheck.ok && !styleRetried) {
        styleRetried = true;
        logDecision(log, "style_regenerate", { waId, violations: styleCheck.violations });
        messages.push({ role: "assistant", content: text });
        messages.push({
          role: "user",
          content: `[Consigne interne, invisible pour le client] Reformule ta dernière réponse SANS expression familière (${styleCheck.violations.join(" ; ")}). Garde exactement le même fond.`,
        });
        continue;
      }
      if (!styleCheck.ok) {
        logDecision(log, "style_violation_sent", { waId, violations: styleCheck.violations });
      }

      // Prix « dès » présenté comme prix ferme : une régénération pour le
      // formuler correctement. Si le modèle s'entête, la réponse part quand
      // même — mieux vaut un « à partir de » manquant qu'une conversation
      // interrompue par un renvoi.
      const fromViolations = this.fromViolations(text);
      if (fromViolations.length > 0 && !fromRetried) {
        fromRetried = true;
        logDecision(log, "from_price_regenerate", { waId, amounts: fromViolations });
        messages.push({ role: "assistant", content: text });
        messages.push({
          role: "user",
          content: `[Consigne interne, invisible pour le client] Ta réponse ci-dessus N'A PAS été envoyée au client. Réécris-la EN ENTIER, avec exactement le même fond, en présentant simplement les montants ${fromViolations.join(", ")} € comme des prix de départ (« à partir de » ou « dès »). C'est ta seule réponse : ne commence pas par « petite précision », ne te corrige pas, n'ajoute pas « le prix final dépend du projet ».`,
        });
        continue;
      }
      if (fromViolations.length > 0) {
        logDecision(log, "from_price_not_qualified", { waId, amounts: fromViolations });
      }

      // Pas d'étoiles ni de mise en forme Markdown (« *gras* », « **titre** », « # », « - ») :
      // jugé moche et pas naturel par Jacob. Le texte reste lisible, juste sans symboles.
      text = stripMarkdown(text);

      // Telegram (décision de Jacob) : aucun lien t.me / telegram.me, aucune mention de Telegram, SAUF la
      // redirection des produits à l'unité vers le revendeur @Ogfactoryshop_bot (script, section 8).
      {
        const before = text;
        // Ancien identifiant du revendeur : remplacé par le nouveau (le client reçoit toujours le bon contact).
        text = text.replace(/@OGFactoryBot/gi, "@Ogfactoryshop_bot");
        text = text
          .split("\n")
          .filter((line) => {
            if (/\b(?:t|telegram)\.me\//i.test(line)) return false;
            if (/telegram/i.test(line) && !/@Ogfactoryshop_bot/i.test(line)) return false;
            return true;
          })
          .join("\n")
          .trim();
        if (text !== before) logDecision(log, "telegram_stripped", { waId });
      }

      // Lien du groupe privé : jamais deux fois dans une conversation.
      const groupLink = core.settings.get("group_link");
      if (groupLink && text.includes(groupLink)) {
        if (state.groupLinkSent) {
          text = text
            .split("\n")
            .filter((line) => !line.includes(groupLink))
            .join("\n")
            .trim();
          logDecision(log, "group_link_stripped", { waId });
        } else {
          state.groupLinkSent = true;
        }
      }

      // Cross-sell : un seul rebond par conversation (détection heuristique).
      if (/\b(si tu veux aussi|je peux aussi te|pense aussi à|en complément)\b/i.test(text)) {
        state.crossSellDone = true;
      }

      const guarded = await this.guardReply(waId, text, analysis);
      if (guarded.blocked) flags.alertFired = true;

      // Case « Veulent payer » : si la réponse donne le numéro de Jacob (paiement ou appel) sans que le modèle
      // ait appelé l'outil, la fiche et la notification sont créées quand même (dédoublonnées).
      if (!guarded.blocked && /778\s?78\s?37\s?01|wa\.me\/33778783701/.test(guarded.text)) {
        await recordPayRequest(
          { core, log, alertDeps: this.deps.alertDeps },
          { waId, type: isCallRequest(analysis.combinedText) ? "appel" : "paiement", dernierMessage: analysis.combinedText.slice(0, 300) },
        ).catch((err) => log.error({ waId, err: String(err) }, "pay_request_fallback_failed"));
      }

      // Le bot ANNONCE qu'il transmet à Jacob (« je transmets ta demande à Jacob », « je fais remonter »…)
      // sans avoir appelé l'outil d'alerte : on crée l'alerte nous-mêmes. Aucune annonce ne doit rester
      // sans demande visible dans l'onglet Jacob.
      if (!guarded.blocked && !flags.alertFired && !analysis.subjectUnknown && isRealQuestion(analysis.combinedText) && claimsHandoffToJacob(guarded.text) && !core.alerts.hasOpenFor(waId)) {
        logDecision(log, "handoff_claim_without_alert", { waId });
        await escalateAndAck(
          { core, wa: this.deps.wa, llm: this.deps.alertDeps.llm, model: this.deps.alertDeps.model, log, readMedia: this.deps.readBotFile, alertDeps: this.deps.alertDeps },
          { waId, question: analysis.combinedText.slice(0, 500), categorie: analysis.categorie, intention: analysis.intent, state, ack: false },
        );
        flags.alertFired = true;
      }

      // Un « je n'ai pas l'information » n'est pas une réponse : vraie escalade interne, un seul
      // message client, aucun numéro.
      if (!guarded.blocked && !analysis.subjectUnknown && isRealQuestion(analysis.combinedText) && (looksLikeNoAnswer(guarded.text) || guarded.text.length === 0)) {
        logDecision(log, "no_answer_reply_converted_to_escalation", { waId });
        const alertMode = core.settings.get("escalation_mode") !== "question";
        await escalateAndAck(
          { core, wa: this.deps.wa, llm: this.deps.alertDeps.llm, model: this.deps.alertDeps.model, log, readMedia: this.deps.readBotFile, alertDeps: this.deps.alertDeps },
          {
            waId,
            question: analysis.combinedText.slice(0, 500),
            categorie: analysis.categorie,
            intention: analysis.intent,
            state,
            // Mode alerte : la réponse du modèle (« je n'ai pas l'info sous la main… ») part telle quelle ;
            // le message figé ne sert qu'en dernier recours, s'il n'y a aucun texte à envoyer.
            ...(alertMode && guarded.text.length === 0 ? { ack: true } : {}),
          },
        );
        if (alertMode && guarded.text.length > 0) {
          return { text: guarded.text, alertFired: true, niveau4Sent: false, commit: () => this.persistTurn(state, guarded.text) };
        }
        flags.alertFired = true;
        this.persistTurn(state, "");
        return { text: null, alertFired: true, niveau4Sent: false, escalated: true };
      }

      logDecision(log, "agent_reply", {
        waId,
        iterations: iteration + 1,
        toolsUsed,
        blocked: guarded.blocked,
      });
      return {
        text: guarded.text,
        alertFired: flags.alertFired,
        niveau4Sent: false,
        commit: () => this.persistTurn(state, guarded.text),
      };
    }

    logDecision(log, "agent_max_iterations", { waId, toolsUsed });
    if (toolsUsed) {
      this.persistTurn(state, "");
      return { text: null, alertFired: flags.alertFired, niveau4Sent: flags.niveau4Sent, ...(flags.escalationAckSent ? { escalated: true } : {}) };
    }
    return this.safetyFallback(waId, analysis, "boucle sans réponse", flags);
  }

  private persistTurn(state: ConversationStateData, sentReply: string): void {
    if (sentReply) {
      state.styleMarkers = registerMarkers(state.styleMarkers, sentReply, state.replyCount);
      state.replyCount += 1;
    }
    this.deps.core.state.save(state);
  }

  private async safetyFallback(
    waId: string,
    analysis: Analysis,
    motif: string,
    flags: { alertFired: boolean; niveau4Sent: boolean; escalationAckSent?: boolean },
  ): Promise<AgentResult> {
    // Incident technique (refus, troncature, boucle) : la demande est transmise à Jacob en
    // interne, le client reçoit UN message d'information — jamais un numéro.
    const state = this.deps.core.state.get(waId);
    logDecision(this.deps.log, "safety_fallback_escalation", { waId, motif });
    await escalateAndAck(
      { core: this.deps.core, wa: this.deps.wa, llm: this.deps.alertDeps.llm, model: this.deps.alertDeps.model, log: this.deps.log, readMedia: this.deps.readBotFile, alertDeps: this.deps.alertDeps },
      // Incident technique : aucun texte du modèle → le message d'information est le dernier recours.
      { waId, question: analysis.combinedText.slice(0, 500) || motif, categorie: analysis.categorie, intention: analysis.intent, state, ack: true },
    );
    this.persistTurn(state, "");
    return { text: null, alertFired: true, niveau4Sent: flags.niveau4Sent, escalated: true };
  }
}
